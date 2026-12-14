/* MySQL / MariaDB via mysql2 — pure JavaScript, so nothing has to compile at
   install time on Windows or on Namecheap.

   Local development talks to XAMPP's MariaDB; production talks to the MySQL
   database cPanel provisions. Same dialect either side, so there is no second
   code path to keep honest. */

import mysql from 'mysql2/promise';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

export const HERE = dirname(fileURLToPath(import.meta.url));

// Node reads server/.env natively; absent in production, where cPanel supplies
// real environment variables instead.
try { process.loadEnvFile(join(HERE, '.env')); } catch { /* no .env — use the environment */ }

/* Where MySQL is listening, which on shared hosting is not always a port.

   cPanel's own tools are PHP, and PHP given the host "localhost" connects
   through a unix socket. Node's driver does not: it reads localhost as TCP and
   dials 127.0.0.1:3306. So a server whose MySQL listens on the socket alone —
   which is how a host hardens one, and how one comes back from a migration —
   serves phpMyAdmin perfectly while refusing this app outright, and the site
   looks broken from every angle except the one that would explain it.

   DB_SOCKET is the answer where it is known. Where it is not, the well-known
   paths are tried after a refused connection and before giving up, because
   somebody watching their sync stop has no reason to suspect any of this. */
const SOCKET_PATHS = ['/var/lib/mysql/mysql.sock', '/var/run/mysqld/mysqld.sock', '/tmp/mysql.sock'];

const CONFIG = {
  host: process.env.DB_HOST || '127.0.0.1',
  port: Number(process.env.DB_PORT) || 3306,
  user: process.env.DB_USER || 'root',
  password: process.env.DB_PASSWORD || '',
  database: process.env.DB_NAME || 'zimpan',
  // Stellar caps concurrent processes hard, so stay modest and let requests
  // queue rather than opening connections the plan will refuse.
  connectionLimit: Number(process.env.DB_POOL) || 5,
  waitForConnections: true,
  charset: 'utf8mb4_general_ci',
  // Keeps BIGINT updated_at values as JS numbers; they are ms timestamps, well
  // inside the safe integer range.
  supportBigNumbers: true,
  bigNumberStrings: false,
  /* ── the other failure a retry cures ──

     A pooled connection MySQL has already hung up on looks exactly like a good
     one from here: the pool does not check before handing it out, so the first
     query after a quiet spell goes down a dead socket and comes back as
     PROTOCOL_CONNECTION_LOST or ECONNRESET. Shared hosting is where this
     bites, because wait_timeout there is measured in minutes rather than the
     eight hours MySQL ships with.

     Two settings, doing different halves of it. Keep-alive probes hold the
     connection open from this side, so an idle one stays alive rather than
     being collected by the server. idleTimeout drops anything that has sat
     unused for a minute anyway, so the pool refills with a fresh connection
     instead of offering a stale one — a minute being comfortably under any
     wait_timeout worth having. */
  enableKeepAlive: true,
  keepAliveInitialDelay: 10000,
  idleTimeout: 60000
};

/* The settings actually in use, and how they were arrived at. Reassigned if
   the socket fallback fires — an exported `let` is a live binding, so every
   module that imported the pool follows it to the new one. */
const socketConfig = (path) => {
  const { host, port, ...rest } = CONFIG;
  return { ...rest, socketPath: path };
};
let live = process.env.DB_SOCKET ? socketConfig(process.env.DB_SOCKET) : CONFIG;
export let pool = mysql.createPool(live);
// "tcp" or "socket" — enough to diagnose, and it names no host and no user.
export let dbVia = live.socketPath ? 'socket' : 'tcp';

/* Opens the connection, moving to a socket if the port refuses one.

   Only on ECONNREFUSED — nothing is listening on that port — and only when no
   socket was named, so an explicit DB_SOCKET that fails stays failed rather
   than being second-guessed. Only paths that exist are tried, and the first
   that answers wins. Loud in the log either way: a connection that came up
   somewhere other than where it was configured has to say so. */
async function openConnection() {
  try {
    await pool.query('SELECT 1');
    return;
  } catch (err) {
    if (err.code === 'ER_BAD_DB_ERROR') throw err;
    if (err.code !== 'ECONNREFUSED' || process.env.DB_SOCKET) throw err;
    for (const path of SOCKET_PATHS) {
      if (!existsSync(path)) continue;
      const candidate = mysql.createPool(socketConfig(path));
      try {
        await candidate.query('SELECT 1');
        await pool.end().catch(() => {});
        pool = candidate;
        live = socketConfig(path);
        dbVia = 'socket';
        console.log(`[zimpan] port ${CONFIG.port} refused the connection; using the socket at ${path} instead`);
        return;
      } catch (e) {
        await candidate.end().catch(() => {});
        if (e.code === 'ER_BAD_DB_ERROR') {
          // It answered. The database is simply not made yet, which migrate handles.
          pool = mysql.createPool(socketConfig(path));
          live = socketConfig(path);
          dbVia = 'socket';
          console.log(`[zimpan] port ${CONFIG.port} refused the connection; using the socket at ${path} instead`);
          throw e;
        }
      }
    }
    throw err;
  }
}

export const now = () => Date.now();

export async function query(sql, params = []) {
  const [rows] = await pool.execute(sql, params);
  return rows;
}

export async function one(sql, params = []) {
  const rows = await query(sql, params);
  return rows[0] || null;
}

/* Runs fn against a dedicated connection inside a transaction, rolling back on
   any throw. The connection is always returned to the pool. */
export async function transaction(fn) {
  const conn = await pool.getConnection();
  try {
    await conn.beginTransaction();
    const result = await fn(conn);
    await conn.commit();
    return result;
  } catch (err) {
    try { await conn.rollback(); } catch { /* connection already gone */ }
    throw err;
  } finally {
    conn.release();
  }
}

/* Applies schema.sql. CREATE DATABASE is attempted only when the configured
   database is missing — on shared hosting the database is made in cPanel and
   the account usually lacks the privilege, so a failure there is not fatal. */
/* The step migrate() is on, read by the health endpoint when it fails. Repo
   content only — never a value, a credential, or anything a row holds. */
export let migrateStep = '';
export const migrateAt = () => migrateStep;

export async function migrate() {
  migrateStep = 'connect';
  try {
    await openConnection();
  } catch (err) {
    if (err.code !== 'ER_BAD_DB_ERROR') throw err;
    // Made against whatever the connection settled on, socket or port.
    const admin = await mysql.createConnection({ ...live, database: undefined });
    await admin.query(`CREATE DATABASE IF NOT EXISTS \`${CONFIG.database}\`
                       CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci`);
    await admin.end();
  }

  /* Comments are stripped before splitting, not filtered after: a leading
     comment block shares its chunk with the statement that follows it, so
     skipping chunks that start with '--' would drop that statement too.

     Both kinds now, and this is why. Statements are separated by splitting on
     a semicolon, which knows nothing about what that semicolon is inside — so
     one written in the middle of a block comment cut a table's comment in half
     and handed MySQL two fragments, neither of which was a statement.
     Migration then failed on every boot, and a whole deployment sat behind a
     "the database is temporarily unavailable" banner on account of a semicolon
     in a sentence.

     No string literal in this schema opens a block comment, so a non-greedy
     sweep is safe here. It also makes migrateStep name the DDL line rather
     than the first line of the prose above it, which is what somebody reading
     /api/health actually needs. */
  const sql = readFileSync(join(HERE, 'schema.sql'), 'utf8')
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/^\s*--.*$/gm, '');
  for (const statement of sql.split(';')) {
    const trimmed = statement.trim();
    // multipleStatements stays off, so each DDL statement goes over on its own.
    /* Which statement is running, in a form safe to show: the first line of a
       DDL statement out of this repository names a table and nothing else.
       When migrate fails, "where" is most of the answer — a connection that was
       never opened fails at `connect`, a schema the database will not take
       fails at the table it will not take. */
    if (trimmed) {
      migrateStep = trimmed.split('\n')[0].replace(/\s+/g, ' ').trim().slice(0, 80);
      await pool.query(trimmed);
    }
  }

  migrateStep = 'alterExisting';
  await alterExisting();
  migrateStep = 'seedAdmin';
  await seedAdmin();
  migrateStep = '';
}

/* The first superadmin, created on the boot that first knows about roles.

   Seeded without a password by default: the account is reached through the
   ordinary Forgot Password flow, so no credential is ever written into this
   repository or into a log. That path needs SMTP configured — in production the
   mailer refuses rather than printing reset links — so ADMIN_PASSWORD exists as
   an escape hatch for a server without mail. It is read from the environment
   and never stored anywhere but the hash.

   Only ever promotes; never demotes. Someone who moved the role on to a
   different account should not find it handed back on the next restart. */
const ADMIN_EMAIL = (process.env.ADMIN_EMAIL || 'admin@bigcavestudios.com').trim().toLowerCase();

async function seedAdmin() {
  if (!ADMIN_EMAIL) return;
  const [[row]] = await pool.query('SELECT id, role FROM users WHERE email = ?', [ADMIN_EMAIL]);
  const secret = (process.env.ADMIN_PASSWORD || '').trim();
  /* Imported here rather than at the top of the file: auth.js imports from
     this module, and a static import back would close the cycle at load time.
     By the time this runs, db.js is fully evaluated and the cycle is moot. */
  const hash = secret ? (await import('./auth.js')).hashPassword(secret) : null;
  const t = Date.now();

  if (!row) {
    await pool.query(
      "INSERT INTO users (email, password_hash, role, currency, created_at, updated_at) VALUES (?,?,'superadmin','PHP',?,?)",
      [ADMIN_EMAIL, hash, t, t]);
    console.log(`[zimpan] created superadmin ${ADMIN_EMAIL}${hash ? ' with the password from ADMIN_PASSWORD' : ' with no password — use Forgot Password to set one'}`);
    return;
  }
  if (row.role !== 'superadmin') {
    await pool.query("UPDATE users SET role = 'superadmin', updated_at = ? WHERE id = ?", [t, row.id]);
    console.log(`[zimpan] promoted ${ADMIN_EMAIL} to superadmin`);
  }
  // Only when asked for explicitly, so a stray restart cannot reset a password
  // the owner has since changed from the dashboard.
  if (secret) {
    await pool.query('UPDATE users SET password_hash = ?, updated_at = ? WHERE id = ?', [hash, t, row.id]);
    console.log(`[zimpan] reset ${ADMIN_EMAIL} password from ADMIN_PASSWORD`);
  }
}

/* CREATE TABLE IF NOT EXISTS leaves an existing table exactly as it was, so a
   database created before Google sign-in needs the new columns adding by hand.
   Each step checks first and is safe to run on every boot. */
async function alterExisting() {
  const [cols] = await pool.query(
    'SELECT COLUMN_NAME AS name, IS_NULLABLE AS nullable FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = ? AND TABLE_NAME = ?',
    [CONFIG.database, 'users']);
  const has = (n) => cols.some((c) => c.name === n);

  if (!has('google_sub')) {
    await pool.query('ALTER TABLE users ADD COLUMN google_sub VARCHAR(64) NULL AFTER password_hash');
    await pool.query('ALTER TABLE users ADD UNIQUE KEY uq_users_google (google_sub)');
  }
  if (!has('display_name')) {
    await pool.query('ALTER TABLE users ADD COLUMN display_name VARCHAR(120) NULL AFTER google_sub');
  }
  if (!has('weight_kg')) {
    await pool.query('ALTER TABLE users ADD COLUMN weight_kg SMALLINT UNSIGNED NULL AFTER currency');
  }
  if (!has('steps_json')) {
    await pool.query('ALTER TABLE users ADD COLUMN steps_json JSON NULL AFTER weight_kg');
  }
  if (!has('ai_cache_json')) {
    await pool.query('ALTER TABLE users ADD COLUMN ai_cache_json JSON NULL AFTER steps_json');
  }
  if (!has('sleep_min')) {
    await pool.query('ALTER TABLE users ADD COLUMN sleep_min SMALLINT UNSIGNED NULL AFTER weight_kg');
  }
  if (!has('tracks_json')) {
    await pool.query('ALTER TABLE users ADD COLUMN tracks_json JSON NULL AFTER steps_json');
  }
  // Added together and only ever read together, so one guard covers both.
  if (!has('timer_start')) {
    await pool.query('ALTER TABLE users ADD COLUMN timer_start BIGINT NULL AFTER steps_json');
    await pool.query('ALTER TABLE users ADD COLUMN timer_cat VARCHAR(60) NULL AFTER timer_start');
  }
  if (!has('timer_activity')) {
    await pool.query('ALTER TABLE users ADD COLUMN timer_activity VARCHAR(200) NULL AFTER timer_cat');
  }
  if (!has('role')) {
    await pool.query("ALTER TABLE users ADD COLUMN role VARCHAR(16) NOT NULL DEFAULT 'user' AFTER steps_json");
  }
  /* Which product this account belongs to. 'personal' for every row that
     already exists, which is what they all are: Zimpan for Teams did not exist
     when they were made, and an account cannot be moved between the two — the
     whole point of the column is that it is decided once, at sign-up. */
  if (!has('kind')) {
    await pool.query("ALTER TABLE users ADD COLUMN kind VARCHAR(16) NOT NULL DEFAULT 'personal' AFTER role");
  }
  if (!has('last_seen_at')) {
    await pool.query('ALTER TABLE users ADD COLUMN last_seen_at BIGINT NULL AFTER role');
  }
  if (!has('donate_clicks')) {
    await pool.query('ALTER TABLE users ADD COLUMN donate_clicks INT UNSIGNED NOT NULL DEFAULT 0 AFTER last_seen_at');
    await pool.query('ALTER TABLE users ADD COLUMN donated_click_at BIGINT NULL AFTER donate_clicks');
  }
  // A Google-only account stores no password, so the column must accept NULL.
  const pw = cols.find((c) => c.name === 'password_hash');
  if (pw && pw.nullable === 'NO') {
    await pool.query('ALTER TABLE users MODIFY password_hash VARCHAR(255) NULL');
  }

  /* Amounts began as BIGINT, which silently forbade cents. Widening to
     DECIMAL(15,2) leaves existing whole values untouched — 23580 becomes
     23580.00, the same number — so there is nothing to convert. */
  const [amounts] = await pool.query(
    'SELECT COLUMN_NAME AS name, COLUMN_TYPE AS type FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = ? AND TABLE_NAME = ? AND COLUMN_NAME IN (?, ?)',
    [CONFIG.database, 'money_entries', 'amount_in', 'amount_out']);
  for (const col of amounts) {
    if (/^bigint/i.test(col.type)) {
      await pool.query(`ALTER TABLE money_entries MODIFY ${col.name} DECIMAL(15,2) NOT NULL DEFAULT 0`);
    }
  }

  /* The loan columns, for a `plans` table created before there were loans.
     CREATE TABLE IF NOT EXISTS does nothing to a table that already exists, so
     a column added to schema.sql reaches a new install and nobody else. */
  for (const [name, spec] of [
    ['total', 'DECIMAL(15,2) NOT NULL DEFAULT 0 AFTER last_paid'],
    ['paid_count', 'SMALLINT UNSIGNED NOT NULL DEFAULT 0 AFTER total']
  ]) {
    const [held] = await pool.query(
      'SELECT COLUMN_NAME AS name FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = ? AND TABLE_NAME = ? AND COLUMN_NAME = ?',
      [CONFIG.database, 'plans', name]);
    if (!held.length) await pool.query(`ALTER TABLE plans ADD COLUMN ${name} ${spec}`);
  }

  const [budget] = await pool.query(
    'SELECT COLUMN_NAME AS name FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = ? AND TABLE_NAME = ? AND COLUMN_NAME = ?',
    [CONFIG.database, 'money_entries', 'off_budget']);
  if (!budget.length) {
    await pool.query('ALTER TABLE money_entries ADD COLUMN off_budget TINYINT(1) NOT NULL DEFAULT 0 AFTER amount_out');
  }

  /* The server's own clock on each synced row, and what a pull is measured
     against from now on. See the note by `categories` in schema.sql.

     Backfilled to the moment of the migration rather than from updated_at.
     Copying updated_at would preserve the fault for every row already written
     — a row stamped by a slow clock stays behind the other device's mark, and
     stays undeliverable for good. One shared stamp, later than every watermark
     any device is holding, offers the whole account to every device once. They
     merge it onto what they already have and settle; the cost is a single
     re-read of a history they mostly have, which is the same work a new device
     does on its first sync.

     The index matters: this column is the WHERE of every pull. */
  const settled = Date.now();
  for (const table of ['entries', 'money_entries', 'categories', 'purposes', 'todos', 'users']) {
    const [t] = await pool.query(
      'SELECT TABLE_NAME AS name FROM information_schema.TABLES WHERE TABLE_SCHEMA = ? AND TABLE_NAME = ?',
      [CONFIG.database, table]);
    if (!t.length) continue;
    const [c] = await pool.query(
      'SELECT COLUMN_NAME AS name FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = ? AND TABLE_NAME = ? AND COLUMN_NAME = ?',
      [CONFIG.database, table, 'server_at']);
    if (c.length) continue;
    await pool.query(`ALTER TABLE ${table} ADD COLUMN server_at BIGINT NOT NULL DEFAULT 0`);
    await pool.query(`UPDATE ${table} SET server_at = ?`, [settled]);
    if (table !== 'users') {
      const [k] = await pool.query(
        'SELECT INDEX_NAME AS name FROM information_schema.STATISTICS WHERE TABLE_SCHEMA = ? AND TABLE_NAME = ? AND INDEX_NAME = ?',
        [CONFIG.database, table, `idx_${table}_server`]);
      if (!k.length) await pool.query(`ALTER TABLE ${table} ADD KEY idx_${table}_server (user_id, server_at)`);
    }
  }

  /* Why a to-do is stuck. Added after the pad shipped, so an install that
     already has the table needs the column rather than the table. */
  const [why] = await pool.query(
    'SELECT COLUMN_NAME AS name FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = ? AND TABLE_NAME = ? AND COLUMN_NAME = ?',
    [CONFIG.database, 'todos', 'blocked']);
  if (!why.length) {
    const [t] = await pool.query(
      'SELECT TABLE_NAME AS name FROM information_schema.TABLES WHERE TABLE_SCHEMA = ? AND TABLE_NAME = ?',
      [CONFIG.database, 'todos']);
    if (t.length) await pool.query('ALTER TABLE todos ADD COLUMN blocked VARCHAR(500) NULL AFTER status');
  }

  /* What a to-do is filed under. Added after the pad shipped, so an install
     that already has the table needs the column rather than the table, and
     every note already in it is unfiled — which is what NULL says. */
  const [filed] = await pool.query(
    'SELECT COLUMN_NAME AS name FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = ? AND TABLE_NAME = ? AND COLUMN_NAME = ?',
    [CONFIG.database, 'todos', 'category']);
  if (!filed.length) {
    const [t] = await pool.query(
      'SELECT TABLE_NAME AS name FROM information_schema.TABLES WHERE TABLE_SCHEMA = ? AND TABLE_NAME = ?',
      [CONFIG.database, 'todos']);
    if (t.length) await pool.query('ALTER TABLE todos ADD COLUMN category VARCHAR(60) NULL AFTER blocked');
  }

  /* Which way a planned line's money goes. Added after the money pad shipped,
     so an install that already has the table needs the column rather than the
     table — and every row already in it is money going out, which is what the
     default says. */
  const [way] = await pool.query(
    'SELECT COLUMN_NAME AS name FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = ? AND TABLE_NAME = ? AND COLUMN_NAME = ?',
    [CONFIG.database, 'plans', 'dir']);
  if (!way.length) {
    const [t] = await pool.query(
      'SELECT TABLE_NAME AS name FROM information_schema.TABLES WHERE TABLE_SCHEMA = ? AND TABLE_NAME = ?',
      [CONFIG.database, 'plans']);
    if (t.length) await pool.query("ALTER TABLE plans ADD COLUMN dir VARCHAR(3) NOT NULL DEFAULT 'out' AFTER purpose");
  }

  /* The planner's own columns, added when the two pads became planners.

     One loop rather than a block each, because every one of them is the same
     migration: a nullable column on a table an older install already has, with
     a default that says what every row already in it means. `kind` is the only
     one that is NOT NULL, and its default is the answer for those rows — a
     line written before the planner existed is a due. */
  const ADDED = [
    ['todos', 'plan_date', 'CHAR(10) NULL AFTER category'],
    ['plans', 'kind', "VARCHAR(8) NOT NULL DEFAULT 'due' AFTER status"],
    ['plans', 'due_date', 'CHAR(10) NULL AFTER kind'],
    ['plans', 'day_of', 'TINYINT UNSIGNED NULL AFTER due_date'],
    ['plans', 'repeat_every', 'VARCHAR(8) NULL AFTER day_of'],
    ['plans', 'last_paid', 'CHAR(10) NULL AFTER repeat_every']
  ];
  for (const [table, column, spec] of ADDED) {
    const [c] = await pool.query(
      'SELECT COLUMN_NAME AS name FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = ? AND TABLE_NAME = ? AND COLUMN_NAME = ?',
      [CONFIG.database, table, column]);
    if (c.length) continue;
    const [t] = await pool.query(
      'SELECT TABLE_NAME AS name FROM information_schema.TABLES WHERE TABLE_SCHEMA = ? AND TABLE_NAME = ?',
      [CONFIG.database, table]);
    if (t.length) await pool.query(`ALTER TABLE ${table} ADD COLUMN ${column} ${spec}`);
  }

  for (const table of ['entries', 'money_entries']) {
    const [c] = await pool.query(
      'SELECT COLUMN_NAME AS name FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = ? AND TABLE_NAME = ? AND COLUMN_NAME = ?',
      [CONFIG.database, table, 'note']);
    if (!c.length) await pool.query(`ALTER TABLE ${table} ADD COLUMN note VARCHAR(500) NULL AFTER activity`);
  }

  /* What makes a time entry a team entry: the project it was logged against.

     Nullable, and null on every row that already exists, which is the whole
     migration — a personal entry is one with no project, and that is also
     exactly the rule an admin is held to. An entry an admin may read is an
     entry with a project on it, so the column is the permission.

     team_id rides alongside rather than being looked up through the project,
     so the authorization check is one predicate on the row itself and does not
     depend on a join that could be got wrong. */
  /* The end of a team's trial. Nullable, and null on any team made before this
     existed — teamStatus reads a missing date as "still in the trial" rather
     than as expired, so nobody is cut off by a migration. */
  const [tt] = await pool.query(
    'SELECT COLUMN_NAME AS name FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = ? AND TABLE_NAME = ? AND COLUMN_NAME = ?',
    [CONFIG.database, 'teams', 'trial_ends_at']);
  if (!tt.length) {
    await pool.query('ALTER TABLE teams ADD COLUMN trial_ends_at BIGINT NULL AFTER seat_cap');
  }

  /* The blog's meta fields, added after the table existed. Nullable and read
     with a fallback to the post's own title and excerpt, so a post written
     before these columns is not suddenly missing its description. */
  const [blogCols] = await pool.query(
    'SELECT COLUMN_NAME AS name FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = ? AND TABLE_NAME = ?',
    [CONFIG.database, 'blog_posts']);
  if (blogCols.length) {
    const hasBlogCol = (n) => blogCols.some((c) => c.name === n);
    if (!hasBlogCol('meta_title')) {
      await pool.query('ALTER TABLE blog_posts ADD COLUMN meta_title VARCHAR(200) NULL AFTER cover_url');
    }
    if (!hasBlogCol('meta_desc')) {
      await pool.query('ALTER TABLE blog_posts ADD COLUMN meta_desc VARCHAR(400) NULL AFTER meta_title');
    }
    if (!hasBlogCol('meta_words')) {
      await pool.query('ALTER TABLE blog_posts ADD COLUMN meta_words VARCHAR(400) NULL AFTER meta_desc');
    }
  }

  /* A ticket's status, added after the table. Whoever last moved it and when
     go alongside it: a status set three weeks ago and never touched since is a
     different thing from one set this morning, and a bare word cannot tell
     them apart. */
  const [tix] = await pool.query(
    'SELECT COLUMN_NAME AS name FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = ? AND TABLE_NAME = ?',
    [CONFIG.database, 'support_tickets']);
  if (tix.length) {
    const hasTix = (n) => tix.some((c) => c.name === n);
    if (!hasTix('status')) {
      await pool.query("ALTER TABLE support_tickets ADD COLUMN status VARCHAR(16) NOT NULL DEFAULT 'unanswered' AFTER delivered");
      await pool.query('ALTER TABLE support_tickets ADD KEY idx_ticket_status (status)');
    }
    if (!hasTix('status_at')) {
      await pool.query('ALTER TABLE support_tickets ADD COLUMN status_at BIGINT NULL AFTER status');
      await pool.query('ALTER TABLE support_tickets ADD COLUMN status_by VARCHAR(190) NULL AFTER status_at');
    }
  }

  const [proj] = await pool.query(
    'SELECT COLUMN_NAME AS name FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = ? AND TABLE_NAME = ? AND COLUMN_NAME IN (?, ?)',
    [CONFIG.database, 'entries', 'project_id', 'team_id']);
  const hasEntryCol = (n) => proj.some((c) => c.name === n);
  if (!hasEntryCol('team_id')) {
    await pool.query('ALTER TABLE entries ADD COLUMN team_id VARCHAR(64) NULL AFTER user_id');
  }
  if (!hasEntryCol('project_id')) {
    await pool.query('ALTER TABLE entries ADD COLUMN project_id VARCHAR(64) NULL AFTER category');
    await pool.query('ALTER TABLE entries ADD KEY idx_entries_team (team_id, date)');
  }
}
