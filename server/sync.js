/* Delta sync.

   Pull:  everything touched since the client's watermark, tombstones included.
   Push:  last-write-wins upserts.

   MySQL has no `ON CONFLICT ... WHERE`, so each column guards itself with
   IF(VALUES(updated_at) >= updated_at, new, old). The ordering is load-bearing:
   MySQL evaluates ON DUPLICATE KEY UPDATE assignments left to right and later
   expressions observe columns already assigned in the same statement, so
   updated_at is assigned LAST. Move it up and every guard compares against the
   incoming value, always passes, and stale writes silently win.

   Validation rejects the whole request rather than dropping bad rows quietly —
   a sync endpoint that silently discards data is worse than one that errors. */

import { query, one, transaction, now } from './db.js';
import { membershipFor } from './teams.js';

class Invalid extends Error {}
const fail = (msg) => { throw new Invalid(msg); };

const str = (v, field, max, { allowEmpty = false } = {}) => {
  if (typeof v !== 'string') fail(`${field} must be a string`);
  const t = v.trim();
  if (!allowEmpty && !t) fail(`${field} must not be empty`);
  if (t.length > max) fail(`${field} must be ${max} characters or fewer`);
  return t;
};
const int = (v, field, min, max) => {
  const n = Number(v);
  if (!Number.isFinite(n) || !Number.isInteger(n)) fail(`${field} must be a whole number`);
  if (n < min || n > max) fail(`${field} must be between ${min} and ${max}`);
  return n;
};
/* Money, unlike minutes, is not a whole number. Anything finer than the minor
   unit is rounded rather than refused — a stray third decimal is not worth
   blocking a whole sync over. */
const cash = (v, field, max) => {
  const n = Number(v);
  if (!Number.isFinite(n)) fail(`${field} must be a number`);
  if (n < 0 || n > max) fail(`${field} must be between 0 and ${max}`);
  return Math.round(n * 100) / 100;
};
const bool = (v) => (v ? 1 : 0);
const isoDate = (v, field) => {
  const s = str(v, field, 10);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(s)) fail(`${field} must look like YYYY-MM-DD`);
  /* And name a day that exists. The shape on its own lets 2026-13-40 through,
     which reads as a date everywhere it is shown and is arithmetic nobody can
     do: the planner rolls a date on by a month, and a thirteenth month rolls
     into a date further off than the one it came from. */
  const [y, m, d] = s.split('-').map(Number);
  if (m < 1 || m > 12 || d < 1 || d > new Date(Date.UTC(y, m, 0)).getUTCDate()) {
    fail(`${field} is not a real date`);
  }
  return s;
};
/* A date that is allowed not to be there. The planner is full of them — a
   to-do with no day is a note, a due with no date is one nobody has scheduled
   yet — and an empty string has to mean the same as absent, because that is
   what a cleared date input sends. */
const maybeDate = (v, field) => (v == null || v === '' ? null : isoDate(v, field));
const color = (v, field) => {
  const s = str(v, field, 32);
  if (!/^#[0-9a-fA-F]{6}$/.test(s)) fail(`${field} must be a #rrggbb colour`);
  return s;
};
const stamp = (v, field) => int(v ?? now(), field, 0, 4102444800000);
const list = (v, field) => {
  if (v == null) return [];
  if (!Array.isArray(v)) fail(`${field} must be an array`);
  if (v.length > 5000) fail(`${field} carries too many rows in one request (max 5000)`);
  return v;
};

export const CURRENCIES = ['PHP', 'AED', 'USD', 'EUR', 'SGD', 'HKD'];

/* The watermark a client is sent away with, held a few seconds behind the
   clock on purpose.

   A push stamps its rows before its transaction commits, so there is a moment
   where a row exists with a stamp but is not yet visible to anyone else. A
   reader arriving in that moment would see nothing, take the current time as
   its mark, and never look that far back again — the same permanent loss the
   column was added to prevent, in a narrower window.

   Handing back a slightly stale mark closes it. The cost is that anything
   written in the last few seconds is delivered twice, which the client merges
   onto itself without noticing. */
const SETTLE_MS = 5000;
export const watermark = () => Math.max(0, now() - SETTLE_MS);
// Kept in step with TODO_STATUSES in app.js, which owns the labels and colours.
export const TODO_STATUSES = ['pending', 'doing', 'review', 'done', 'stuck'];
/* The money planner's own set, kept in step with PLAN_STATUSES in app.js.
   'paused' is a subscription that has been stopped without being given up; the
   client only offers it on one, but the server takes it on any row rather than
   knowing which kind a status belongs to. */
export const PLAN_STATUSES = ['planned', 'due', 'paused', 'paid', 'dropped'];
// Which way a planned line's money goes. Same two words the ledger uses.
export const PLAN_DIRS = ['in', 'out'];
/* The planner's three lists, kept in step with PLAN_KINDS in app.js. A
   subscription recurs every month, a due happens on a date, and a note has no
   schedule at all. */
export const PLAN_KINDS = ['sub', 'loan', 'due', 'note'];
// How a line repeats, when it does. Null is a one-off.
export const PLAN_REPEATS = ['month', 'year'];

/* ── pull ── */

/* Everything the server has stamped since the caller's watermark.

   `server_at`, not `updated_at`. The two used to be the same column, and that
   quietly lost rows: a device whose clock ran behind the server wrote rows
   already older than another device's watermark, and a watermark only moves
   forward, so that device never asked for anything that old again. The rows
   were on the server, complete and correct, and delivered to nobody.

   updated_at still decides conflicts — an edit made offline yesterday must
   lose to one made online today, which is a question about when a person
   typed, not about when a packet arrived. server_at only decides delivery. */
export async function changesSince(userId, since) {
  const [entries, money, categories, purposes, todos, plans, user] = await Promise.all([
    query(`SELECT id, date, activity, category, project_id, from_min, to_min, note, updated_at, deleted
             FROM entries WHERE user_id = ? AND server_at > ?`, [userId, since]),
    query(`SELECT id, date, activity, purpose, amount_in, amount_out, off_budget, note, updated_at, deleted
             FROM money_entries WHERE user_id = ? AND server_at > ?`, [userId, since]),
    query(`SELECT name, color, position, updated_at, deleted
             FROM categories WHERE user_id = ? AND server_at > ?`, [userId, since]),
    query(`SELECT name, color, position, updated_at, deleted
             FROM purposes WHERE user_id = ? AND server_at > ?`, [userId, since]),
    query(`SELECT id, body, status, blocked, category, plan_date, created_at, updated_at, deleted
             FROM todos WHERE user_id = ? AND server_at > ?`, [userId, since]),
    query(`SELECT id, body, amount, purpose, dir, status, kind, due_date, day_of, repeat_every,
                  last_paid, total, paid_count, created_at, updated_at, deleted
             FROM plans WHERE user_id = ? AND server_at > ?`, [userId, since]),
    one(`SELECT currency, weight_kg, sleep_min, steps_json, ai_cache_json, tracks_json,
                timer_start, timer_cat, timer_activity, display_name, updated_at, server_at
           FROM users WHERE id = ?`, [userId])
  ]);

  const named = (rows) => rows.map((r) => ({
    name: r.name, color: r.color, position: r.position,
    updatedAt: Number(r.updated_at), deleted: !!r.deleted
  }));

  return {
    entries: entries.map((r) => ({
      id: r.id, date: r.date, activity: r.activity, category: r.category,
      /* Sent only when there is one, like offBudget below: an absent field
         means a personal entry, which is what every row written before teams
         existed was. */
      project: r.project_id || undefined,
      from: r.from_min, to: r.to_min, note: r.note || '',
      updatedAt: Number(r.updated_at), deleted: !!r.deleted
    })),
    money: money.map((r) => ({
      id: r.id, date: r.date, activity: r.activity, purpose: r.purpose,
      in: Number(r.amount_in), out: Number(r.amount_out),
      /* Sent only when true. An absent field means "counts", which is what
         every row written before this column existed meant. */
      offBudget: r.off_budget ? true : undefined,
      note: r.note || '',
      updatedAt: Number(r.updated_at), deleted: !!r.deleted
    })),
    categories: named(categories),
    purposes: named(purposes),
    todos: todos.map((r) => ({
      id: r.id, text: r.body || '', status: r.status || 'pending',
      // Sent only when there is one, like offBudget and project above.
      blocked: r.blocked || undefined,
      category: r.category || undefined,
      // The day it is planned for, absent when it is a note.
      date: r.plan_date || undefined,
      createdAt: Number(r.created_at),
      updatedAt: Number(r.updated_at), deleted: !!r.deleted
    })),
    plans: plans.map((r) => ({
      id: r.id, text: r.body || '', amount: Number(r.amount) || 0,
      // Sent only when there is one, like blocked above.
      purpose: r.purpose || undefined,
      dir: r.dir === 'in' ? 'in' : 'out',
      status: r.status || 'planned',
      /* Which planner list it is in. Always sent, unlike the rest: an absent
         kind on an older client's row would be read as a note and quietly
         disappear from the list it belongs to. */
      kind: PLAN_KINDS.includes(r.kind) ? r.kind : 'due',
      due: r.due_date || undefined,
      day: r.day_of == null ? undefined : Number(r.day_of),
      every: r.repeat_every || undefined,
      lastPaid: r.last_paid || undefined,
      /* A loan's two figures. Sent only when there is something to send, like
         purpose above — every other kind carries the column's zero, and a
         client that predates loans would otherwise be handed two fields it
         has no idea what to do with on every row it owns. */
      total: Number(r.total) > 0 ? Number(r.total) : undefined,
      paid: Number(r.paid_count) > 0 ? Number(r.paid_count) : undefined,
      createdAt: Number(r.created_at),
      updatedAt: Number(r.updated_at), deleted: !!r.deleted
    })),
    currency: user && Number(user.server_at) > since
      ? { value: user.currency, updatedAt: Number(user.updated_at) }
      : null,
    weightKg: user && Number(user.server_at) > since
      ? { value: user.weight_kg == null ? null : Number(user.weight_kg), updatedAt: Number(user.updated_at) }
      : null,
    sleepMin: user && Number(user.server_at) > since
      ? { value: user.sleep_min == null ? null : Number(user.sleep_min), updatedAt: Number(user.updated_at) }
      : null,
    name: user && Number(user.server_at) > since
      ? { value: user.display_name || '', updatedAt: Number(user.updated_at) }
      : null,
    tracks: user && Number(user.server_at) > since && user.tracks_json
      ? { value: typeof user.tracks_json === 'string' ? JSON.parse(user.tracks_json) : user.tracks_json,
          updatedAt: Number(user.updated_at) }
      : null,
    /* A timer is a fact about right now, so it is sent whole every time rather
       than filtered by `since`: a device that pulls after the timer started
       has to learn about it even if nothing else on the row has moved. */
    timer: user
      ? { start: user.timer_start == null ? null : Number(user.timer_start),
          category: user.timer_cat || '', activity: user.timer_activity || '',
          updatedAt: Number(user.updated_at) }
      : null,
    /* Sent whole rather than filtered by `since`: the map carries a stamp per
       date and the client merges on those, so it needs every day it has not
       seen, not only the days touched since it last asked. mysql2 hands back
       JSON already parsed on some versions and as a string on others. */
    steps: user && user.steps_json
      ? (typeof user.steps_json === 'string' ? JSON.parse(user.steps_json) : user.steps_json)
      : null,
    /* Sent whole, like steps and for the same reason: each entry carries its
       own stamp and the client merges on those, so it needs every key it has
       not seen rather than only those touched since it last asked. */
    aiCache: user && user.ai_cache_json
      ? (typeof user.ai_cache_json === 'string' ? JSON.parse(user.ai_cache_json) : user.ai_cache_json)
      : null
  };
}

/* ── push ── */

const guard = (col) => `${col} = IF(VALUES(updated_at) >= updated_at, VALUES(${col}), ${col})`;

/* server_at is assigned on every push, guarded by nothing. Even a write that
   changes no column has to move it: the row was offered, and the point of the
   column is that another device is told to look again. */
const UPSERT_ENTRY = `
  INSERT INTO entries (user_id, id, team_id, date, activity, category, project_id, from_min, to_min, note, updated_at, server_at, deleted)
  VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)
  ON DUPLICATE KEY UPDATE
    ${['team_id', 'date', 'activity', 'category', 'project_id', 'from_min', 'to_min', 'note', 'deleted'].map(guard).join(',\n    ')},
    server_at = VALUES(server_at),
    updated_at = GREATEST(updated_at, VALUES(updated_at))`;

const UPSERT_MONEY = `
  INSERT INTO money_entries (user_id, id, date, activity, purpose, amount_in, amount_out, off_budget, note, updated_at, server_at, deleted)
  VALUES (?,?,?,?,?,?,?,?,?,?,?,?)
  ON DUPLICATE KEY UPDATE
    ${['date', 'activity', 'purpose', 'amount_in', 'amount_out', 'off_budget', 'note', 'deleted'].map(guard).join(',\n    ')},
    server_at = VALUES(server_at),
    updated_at = GREATEST(updated_at, VALUES(updated_at))`;

const UPSERT_TODO = `
  INSERT INTO todos (user_id, id, body, status, blocked, category, plan_date, created_at, updated_at, server_at, deleted)
  VALUES (?,?,?,?,?,?,?,?,?,?,?)
  ON DUPLICATE KEY UPDATE
    ${['body', 'status', 'blocked', 'category', 'plan_date', 'created_at', 'deleted'].map(guard).join(',\n    ')},
    server_at = VALUES(server_at),
    updated_at = GREATEST(updated_at, VALUES(updated_at))`;

const UPSERT_PLAN = `
  INSERT INTO plans (user_id, id, body, amount, purpose, dir, status, kind, due_date, day_of,
                     repeat_every, last_paid, total, paid_count, created_at, updated_at, server_at, deleted)
  VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
  ON DUPLICATE KEY UPDATE
    ${['body', 'amount', 'purpose', 'dir', 'status', 'kind', 'due_date', 'day_of',
    'repeat_every', 'last_paid', 'total', 'paid_count', 'created_at', 'deleted'].map(guard).join(',\n    ')},
    server_at = VALUES(server_at),
    updated_at = GREATEST(updated_at, VALUES(updated_at))`;

const upsertNamed = (table) => `
  INSERT INTO ${table} (user_id, name, color, position, updated_at, server_at, deleted)
  VALUES (?,?,?,?,?,?,?)
  ON DUPLICATE KEY UPDATE
    ${['color', 'position', 'deleted'].map(guard).join(',\n    ')},
    server_at = VALUES(server_at),
    updated_at = GREATEST(updated_at, VALUES(updated_at))`;

/* Validates everything before touching the database, then applies the lot in a
   single transaction — a request either lands whole or not at all. */
export async function applyChanges(userId, changes) {
  const c = changes && typeof changes === 'object' ? changes : {};

  /* A tombstone only has to identify the row and say when it died — the client
     drops the body on delete, so the remaining columns are placeholders. They
     are never read: anything holding this row removes it on sight. */
  /* Which team this person is in, and which projects it owns — read from the
     server, never from the request. A client can say which project an hour
     belongs to; it cannot say which team it belongs to, and it cannot name a
     project that is not its team's. Both would be a way to write a row into
     somebody else's records. */
  /* One reading of the server's clock for the whole request, so every row in
     it lands on the same watermark and a pull cannot fall between two of them.
     Not called `at`: that name is already the field path a row reports its
     errors against, and this is a time. */
  const stampedAt = now();

  const membership = await membershipFor(userId);
  const teamId = membership ? membership.teamId : null;
  const ownProjects = teamId
    ? new Set((await query('SELECT id FROM team_projects WHERE team_id = ? AND deleted = 0', [teamId])).map((r) => r.id))
    : new Set();

  const projectOf = (e, at) => {
    const p = e.project == null ? '' : String(e.project).trim();
    if (!p) return null;
    if (!teamId) throw new Invalid(`${at}.project: you are not in a team.`);
    if (!ownProjects.has(p)) throw new Invalid(`${at}.project: no such project on your team.`);
    return p;
  };

  const entries = list(c.entries, 'entries').map((e, i) => {
    const at = `entries[${i}]`;
    const id = str(e.id, `${at}.id`, 64);
    const when = stamp(e.updatedAt, `${at}.updatedAt`);
    if (e.deleted) return [userId, id, null, '1970-01-01', '', '', null, 0, 0, null, when, stampedAt, 1];
    const project = projectOf(e, at);
    return [userId, id, project ? teamId : null, isoDate(e.date, `${at}.date`),
      str(e.activity, `${at}.activity`, 200, { allowEmpty: true }),
      str(e.category, `${at}.category`, 60),
      project,
      int(e.from, `${at}.from`, 0, 1440), int(e.to, `${at}.to`, 0, 1440),
      str(e.note ?? '', `${at}.note`, 500, { allowEmpty: true }),
      when, stampedAt, 0];
  });

  const money = list(c.money, 'money').map((e, i) => {
    const at = `money[${i}]`;
    const id = str(e.id, `${at}.id`, 64);
    const when = stamp(e.updatedAt, `${at}.updatedAt`);
    if (e.deleted) return [userId, id, '1970-01-01', '', '', 0, 0, 0, null, when, stampedAt, 1];
    return [userId, id, isoDate(e.date, `${at}.date`),
      str(e.activity, `${at}.activity`, 200, { allowEmpty: true }),
      str(e.purpose, `${at}.purpose`, 60),
      cash(e.in ?? 0, `${at}.in`, 1e12), cash(e.out ?? 0, `${at}.out`, 1e12),
      e.offBudget ? 1 : 0,
      str(e.note ?? '', `${at}.note`, 500, { allowEmpty: true }),
      when, stampedAt, 0];
  });

  /* A note carries its own text and nothing else. The status is checked against
     the list rather than stored as sent: it is the one field the server reads
     back to every device, and an unknown value would paint a chip with no
     colour and no label on all of them. */
  const todos = list(c.todos, 'todos').map((t, i) => {
    const at = `todos[${i}]`;
    const id = str(t.id, `${at}.id`, 64);
    const when = stamp(t.updatedAt, `${at}.updatedAt`);
    if (t.deleted) return [userId, id, '', 'pending', null, null, null, 0, when, stampedAt, 1];
    const status = str(t.status ?? 'pending', `${at}.status`, 16);
    if (!TODO_STATUSES.includes(status)) fail(`${at}.status must be one of ${TODO_STATUSES.join(', ')}`);
    const blocked = t.blocked == null || t.blocked === ''
      ? null : str(t.blocked, `${at}.blocked`, 500);
    const category = t.category == null || t.category === ''
      ? null : str(t.category, `${at}.category`, 60);
    return [userId, id,
      str(t.text ?? '', `${at}.text`, 500, { allowEmpty: true }),
      status, blocked, category, maybeDate(t.date, `${at}.date`),
      stamp(t.createdAt, `${at}.createdAt`),
      when, stampedAt, 0];
  });

  /* A planned spend: a line of text, a figure, and where it will be filed.
     The amount goes through the same `cash` check the ledger uses, so a plan
     cannot carry a number that a money row would have refused. */
  const plans = list(c.plans, 'plans').map((t, i) => {
    const at = `plans[${i}]`;
    const id = str(t.id, `${at}.id`, 64);
    const when = stamp(t.updatedAt, `${at}.updatedAt`);
    if (t.deleted) {
      return [userId, id, '', 0, null, 'out', 'planned', 'due', null, null, null, null,
        0, 0, 0, when, stampedAt, 1];
    }
    const status = str(t.status ?? 'planned', `${at}.status`, 16);
    if (!PLAN_STATUSES.includes(status)) fail(`${at}.status must be one of ${PLAN_STATUSES.join(', ')}`);
    const dir = str(t.dir ?? 'out', `${at}.dir`, 3);
    if (!PLAN_DIRS.includes(dir)) fail(`${at}.dir must be one of ${PLAN_DIRS.join(', ')}`);
    const purpose = t.purpose == null || t.purpose === ''
      ? null : str(t.purpose, `${at}.purpose`, 60);
    /* A row sent by a client that predates the planner carries no kind, and it
       is a due — the same answer the column's default gives the rows already
       in the table, so an old device and an old row are read the same way. */
    const kind = str(t.kind ?? 'due', `${at}.kind`, 8);
    if (!PLAN_KINDS.includes(kind)) fail(`${at}.kind must be one of ${PLAN_KINDS.join(', ')}`);
    const every = t.every == null || t.every === '' ? null : str(t.every, `${at}.every`, 8);
    if (every && !PLAN_REPEATS.includes(every)) {
      fail(`${at}.every must be one of ${PLAN_REPEATS.join(', ')}`);
    }
    /* Checked as a day of the month rather than as a day of a particular
       month: 31 is a legal answer, and which months it falls short in is the
       app's business when it works out the next date. */
    const day = t.day == null || t.day === '' ? null : int(t.day, `${at}.day`, 1, 31);
    return [userId, id,
      str(t.text ?? '', `${at}.text`, 500, { allowEmpty: true }),
      cash(t.amount ?? 0, `${at}.amount`, 1e12),
      purpose, dir, status, kind,
      maybeDate(t.due, `${at}.due`), day, every,
      maybeDate(t.lastPaid, `${at}.lastPaid`),
      /* Through the same `cash` check the amount goes through, so a loan
         cannot carry a total the ledger would have refused. The count is
         bounded by the column: a SMALLINT UNSIGNED stops at 65535, and a
         number past that is a mistyped figure rather than a mortgage. */
      cash(t.total ?? 0, `${at}.total`, 1e12),
      t.paid == null || t.paid === '' ? 0 : int(t.paid, `${at}.paid`, 0, 65535),
      stamp(t.createdAt, `${at}.createdAt`),
      when, stampedAt, 0];
  });

  const named = (key) => list(c[key], key).map((r, i) => {
    const at = `${key}[${i}]`;
    const name = str(r.name, `${at}.name`, 60);
    const when = stamp(r.updatedAt, `${at}.updatedAt`);
    if (r.deleted) return [userId, name, '#000000', 0, when, stampedAt, 1];
    return [userId, name, color(r.color, `${at}.color`),
      int(r.position ?? 0, `${at}.position`, 0, 10000), when, stampedAt, 0];
  });
  const categories = named('categories');
  const purposes = named('purposes');

  let currency = null;
  if (c.currency && typeof c.currency === 'object') {
    const value = str(c.currency.value, 'currency.value', 8);
    if (!CURRENCIES.includes(value)) fail(`currency.value must be one of ${CURRENCIES.join(', ')}`);
    currency = [value, stamp(c.currency.updatedAt, 'currency.updatedAt')];
  }

  /* Steps arrive as {date: {v, t}}. Validated key by key — this is the one
     payload the client can grow without bound, and a map of junk would be
     stored verbatim and handed back to every device. */
  let steps = null;
  if (c.steps && typeof c.steps === 'object' && !Array.isArray(c.steps)) {
    const clean = {};
    const keys = Object.keys(c.steps);
    if (keys.length > 3660) fail('steps carries more days than a decade');
    for (const key of keys) {
      if (!/^\d{4}-\d{2}-\d{2}$/.test(key)) fail(`steps key ${key} is not a date`);
      const row = c.steps[key];
      if (!row || typeof row !== 'object') fail(`steps.${key} is not an object`);
      clean[key] = {
        v: int(row.v, `steps.${key}.v`, 0, 200000),
        t: stamp(row.t, `steps.${key}.t`)
      };
    }
    steps = clean;
  }

  /* The food cache: {textKey: {kcal, protein, carbs, fat, items, at}}. Like
     steps it is client-grown, so it is validated key by key and rebuilt rather
     than stored as sent — an unknown shape would otherwise be handed back to
     every device forever. Numbers are clamped, not trusted; items is a short
     list of {line, name, kcal, protein, carbs, fat}; anything else on the
     object is dropped.

     `line` is which meal of the day the item was read on, and it is what lets
     a day's estimate be shown per meal rather than shared out by ratio. It is
     rebuilt like everything else here, and a row written by an older device —
     which had no line on its items — comes back as line 0, which no meal
     claims and which the client reads as "this estimate cannot be split". */
  let aiCache = null;
  if (c.aiCache && typeof c.aiCache === 'object' && !Array.isArray(c.aiCache)) {
    const clean = {};
    const keys = Object.keys(c.aiCache);
    if (keys.length > 400) fail('aiCache carries more meals than the ceiling');
    for (const key of keys) {
      if (typeof key !== 'string' || key.length > 64) fail('aiCache key is not a short string');
      const row = c.aiCache[key];
      if (!row || typeof row !== 'object') fail(`aiCache.${key} is not an object`);
      const items = Array.isArray(row.items)
        ? row.items.slice(0, 60).map((it, i) => ({
          line: int((it && it.line) ?? 0, `aiCache.${key}.items[${i}].line`, 0, 200),
          name: str((it && it.name) ?? '', `aiCache.${key}.items[${i}].name`, 80, { allowEmpty: true }),
          kcal: int((it && it.kcal) ?? 0, `aiCache.${key}.items[${i}].kcal`, 0, 100000),
          protein: int((it && it.protein) ?? 0, `aiCache.${key}.items[${i}].protein`, 0, 100000),
          carbs: int((it && it.carbs) ?? 0, `aiCache.${key}.items[${i}].carbs`, 0, 100000),
          fat: int((it && it.fat) ?? 0, `aiCache.${key}.items[${i}].fat`, 0, 100000)
        }))
        : [];
      clean[key] = {
        /* Which day it was made about. The key is the meal text, which is what
           makes an estimate stop applying the moment a meal is edited; this is
           what lets the app say that out loud rather than quietly reverting.
           Optional — every row written before it existed has none. */
        date: row.date == null || row.date === '' ? null
          : isoDate(row.date, `aiCache.${key}.date`),
        kcal: int(row.kcal ?? 0, `aiCache.${key}.kcal`, 0, 100000),
        protein: int(row.protein ?? 0, `aiCache.${key}.protein`, 0, 100000),
        carbs: int(row.carbs ?? 0, `aiCache.${key}.carbs`, 0, 100000),
        fat: int(row.fat ?? 0, `aiCache.${key}.fat`, 0, 100000),
        items,
        at: stamp(row.at, `aiCache.${key}.at`)
      };
    }
    aiCache = clean;
  }

  let weight = null;
  if (c.weightKg && typeof c.weightKg === 'object') {
    const raw = c.weightKg.value;
    // Null clears it, which is how "prefer not to say" is expressed.
    const value = raw == null || raw === '' ? null : int(raw, 'weightKg.value', 20, 400);
    weight = [value, stamp(c.weightKg.updatedAt, 'weightKg.updatedAt')];
  }

  // Minutes since midnight, so 1439 is the last legal value. Null clears it
  // and puts the day's end back to the 10pm default.
  let sleep = null;
  if (c.sleepMin && typeof c.sleepMin === 'object') {
    const raw = c.sleepMin.value;
    const value = raw == null || raw === '' ? null : int(raw, 'sleepMin.value', 0, 1439);
    sleep = [value, stamp(c.sleepMin.updatedAt, 'sleepMin.updatedAt')];
  }

  let name = null;
  if (c.name && typeof c.name === 'object') {
    const raw = c.name.value;
    const value = raw == null || raw === '' ? null : str(raw, 'name.value', 120);
    name = [value, stamp(c.name.updatedAt, 'name.updatedAt')];
  }

  /* Four known booleans, rebuilt rather than stored as sent: an unknown key
     here would be handed back to every device forever. */
  let tracks = null;
  if (c.tracks && typeof c.tracks === 'object' && c.tracks.value && typeof c.tracks.value === 'object') {
    const v = c.tracks.value;
    tracks = [JSON.stringify({
      time: !!v.time, money: !!v.money, steps: !!v.steps, meals: !!v.meals
    }), stamp(c.tracks.updatedAt, 'tracks.updatedAt')];
  }

  /* The running timer. `start` null means it was stopped, which is a write
     worth making — that is how the other devices find out. */
  let timer = null;
  if (c.timer && typeof c.timer === 'object') {
    const raw = c.timer.start;
    const start = raw == null || raw === '' ? null : stamp(raw, 'timer.start');
    const cat = c.timer.category == null || c.timer.category === ''
      ? null : str(c.timer.category, 'timer.category', 60);
    const act = c.timer.activity == null || c.timer.activity === ''
      ? null : str(c.timer.activity, 'timer.activity', 200);
    timer = [start, cat, act, stamp(c.timer.updatedAt, 'timer.updatedAt')];
  }

  await transaction(async (conn) => {
    const run = async (sql, rows) => { for (const r of rows) await conn.execute(sql, r); };
    await run(UPSERT_ENTRY, entries);
    await run(UPSERT_MONEY, money);
    await run(upsertNamed('categories'), categories);
    await run(upsertNamed('purposes'), purposes);
    await run(UPSERT_TODO, todos);
    await run(UPSERT_PLAN, plans);
    if (currency) {
      await conn.execute('UPDATE users SET currency = ?, updated_at = ?, server_at = ? WHERE id = ? AND updated_at <= ?',
        [currency[0], currency[1], stampedAt, userId, currency[1]]);
    }
    if (weight) {
      await conn.execute('UPDATE users SET weight_kg = ?, updated_at = ?, server_at = ? WHERE id = ? AND updated_at <= ?',
        [weight[0], weight[1], stampedAt, userId, weight[1]]);
    }
    if (sleep) {
      await conn.execute('UPDATE users SET sleep_min = ?, updated_at = ?, server_at = ? WHERE id = ? AND updated_at <= ?',
        [sleep[0], sleep[1], stampedAt, userId, sleep[1]]);
    }
    if (name) {
      await conn.execute('UPDATE users SET display_name = ?, updated_at = ?, server_at = ? WHERE id = ? AND updated_at <= ?',
        [name[0], name[1], stampedAt, userId, name[1]]);
    }
    if (tracks) {
      await conn.execute('UPDATE users SET tracks_json = ?, updated_at = ?, server_at = ? WHERE id = ? AND updated_at <= ?',
        [tracks[0], tracks[1], stampedAt, userId, tracks[1]]);
    }
    if (timer) {
      await conn.execute('UPDATE users SET timer_start = ?, timer_cat = ?, timer_activity = ?, updated_at = ?, server_at = ? WHERE id = ? AND updated_at <= ?',
        [timer[0], timer[1], timer[2], timer[3], stampedAt, userId, timer[3]]);
    }
    /* Merged here rather than overwritten. A device only sends the days it
       knows about, so writing its map wholesale would erase any day recorded
       on another device that this one has not pulled yet — and with the outbox
       already clear, nothing would ever push it back. Locked for the read so
       two devices pushing at once cannot each merge onto the same stale copy. */
    /* Merged, not overwritten, exactly like steps: a device only knows the
       meals it refined, so writing its map wholesale would drop estimates made
       on another device. Newer stamp wins; the read is locked so two pushes
       cannot each merge onto the same stale copy. */
    if (aiCache) {
      const [[row]] = await conn.execute('SELECT ai_cache_json FROM users WHERE id = ? FOR UPDATE', [userId]);
      const held = row && row.ai_cache_json
        ? (typeof row.ai_cache_json === 'string' ? JSON.parse(row.ai_cache_json) : row.ai_cache_json)
        : {};
      const merged = Object.assign({}, held);
      for (const [key, incoming] of Object.entries(aiCache)) {
        const mine = merged[key];
        if (!mine || Number(incoming.at) > Number(mine.at)) merged[key] = incoming;
      }
      // Cap server-side too, oldest first, so the row cannot grow forever.
      const ks = Object.keys(merged);
      if (ks.length > 400) {
        ks.sort((a, b) => (merged[a].at || 0) - (merged[b].at || 0))
          .slice(0, ks.length - 400).forEach((k) => { delete merged[k]; });
      }
      await conn.execute('UPDATE users SET ai_cache_json = ?, updated_at = GREATEST(updated_at, ?), server_at = ? WHERE id = ?',
        [JSON.stringify(merged), stampedAt, stampedAt, userId]);
    }
    if (steps) {
      const [[row]] = await conn.execute('SELECT steps_json FROM users WHERE id = ? FOR UPDATE', [userId]);
      const held = row && row.steps_json
        ? (typeof row.steps_json === 'string' ? JSON.parse(row.steps_json) : row.steps_json)
        : {};
      const merged = Object.assign({}, held);
      for (const [date, incoming] of Object.entries(steps)) {
        const mine = merged[date];
        // Ties keep what is already stored; there is nothing to choose between them.
        if (!mine || Number(incoming.t) > Number(mine.t)) merged[date] = incoming;
      }
      await conn.execute('UPDATE users SET steps_json = ?, updated_at = GREATEST(updated_at, ?), server_at = ? WHERE id = ?',
        [JSON.stringify(merged), stampedAt, stampedAt, userId]);
    }
  });

  return { entries: entries.length, money: money.length, categories: categories.length, purposes: purposes.length, todos: todos.length, plans: plans.length };
}

export { Invalid };
