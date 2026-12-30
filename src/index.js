// Move Club — Cloudflare Worker serving a JSON API under /api and static files from ./public.

const SESSION_DAYS = 30;
const PALETTE = ['#4f7cff', '#ff6b6b', '#2bb673', '#f5a623', '#9b59b6', '#00b8d9', '#ff8fab', '#8a9a2b', '#e67e22', '#16a085'];
const SUGGESTED_TYPES = ['run', 'walk', 'ride', 'gym', 'swim', 'hike', 'sport', 'yoga', 'other'];

// ---------- small helpers ----------

class HttpError extends Error {
  constructor(status, message) { super(message); this.status = status; }
}

const json = (data, status = 200, headers = {}) =>
  new Response(JSON.stringify(data), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', ...headers },
  });

const enc = new TextEncoder();
const toHex = (buf) => [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, '0')).join('');
const fromHex = (hex) => new Uint8Array(hex.match(/.{2}/g).map((h) => parseInt(h, 16)));
const randomHex = (bytes = 32) => toHex(crypto.getRandomValues(new Uint8Array(bytes)));
const sha256 = async (s) => toHex(await crypto.subtle.digest('SHA-256', enc.encode(s)));
const nowIso = () => new Date().toISOString();

// Dates without a time are interpreted in the club's time zone (TIMEZONE var, e.g. Pacific/Auckland).
const tzName = (env) => env.TIMEZONE || 'UTC';
function tzOffsetMs(date, timeZone) {
  const parts = Object.fromEntries(
    new Intl.DateTimeFormat('en-US', { timeZone, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit' })
      .formatToParts(date).map((p) => [p.type, p.value])
  );
  return Date.UTC(+parts.year, +parts.month - 1, +parts.day, +parts.hour, +parts.minute, +parts.second) - Math.floor(date.getTime() / 1000) * 1000;
}
const todayIn = (env) => new Intl.DateTimeFormat('en-CA', { timeZone: tzName(env) }).format(new Date()); // YYYY-MM-DD
function middayIso(date, env) {
  const [y, m, d] = date.split('-').map(Number);
  const guess = new Date(Date.UTC(y, m - 1, d, 12));
  return new Date(guess.getTime() - tzOffsetMs(guess, tzName(env))).toISOString();
}

function safeEqual(a, b) {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

async function pbkdf2(password, salt, iterations) {
  const key = await crypto.subtle.importKey('raw', enc.encode(password), 'PBKDF2', false, ['deriveBits']);
  const bits = await crypto.subtle.deriveBits({ name: 'PBKDF2', hash: 'SHA-256', salt, iterations }, key, 256);
  return toHex(bits);
}

async function hashPassword(password, env) {
  // Kept modest so login fits inside the Workers free-plan CPU budget. Raise via PBKDF2_ITERATIONS on a paid plan.
  const iterations = Math.min(Number(env.PBKDF2_ITERATIONS) || 10000, 100000);
  const salt = crypto.getRandomValues(new Uint8Array(16));
  return `pbkdf2$${iterations}$${toHex(salt)}$${await pbkdf2(password, salt, iterations)}`;
}

async function verifyPassword(password, stored) {
  const [scheme, iter, saltHex, hashHex] = String(stored).split('$');
  if (scheme !== 'pbkdf2') return false;
  return safeEqual(await pbkdf2(password, fromHex(saltHex), Number(iter)), hashHex);
}

function getCookie(req, name) {
  const header = req.headers.get('cookie') || '';
  for (const part of header.split(';')) {
    const [k, ...v] = part.trim().split('=');
    if (k === name) return v.join('=');
  }
  return null;
}

const isLocalRequest = (url) =>
  url?.hostname === 'localhost' || url?.hostname === '127.0.0.1' || url?.hostname === '[::1]';

const sessionCookie = (token, maxAge, url) => {
  const secure = url?.protocol === 'http:' && isLocalRequest(url) ? '' : '; Secure';
  return `sid=${token}; Path=/; HttpOnly${secure}; SameSite=Lax; Max-Age=${maxAge}`;
};

// ---------- orchard ----------
// Each person grows a fruit tree through seasons. Every activity moves the tree one step:
//   grow (first season only) -> leaves -> flowers -> fruit -> fall -> leaves -> ...
// In the fruit stage each activity feeds one unripe fruit (usually the ripest, sometimes a random one); a ripe fruit
// drops into the basket. When the whole crop is in, the leaves fall and a new season starts.
// All randomness is a hash of (user, activity id / season), so the tree is identical on every load.
const ORCHARD = {
  grow: 12, leaves: 6, flowers: 6, fall: 6,   // activities per stage
  cropMin: 4, cropMax: 6,                     // fruit per season
  needMin: 8, needMax: 12,                    // feeds for one fruit to ripen
  focus: 0.7,                                 // share of feeds that go to the ripest fruit
};
const FRUITS = ['apple', 'pear', 'orange', 'lemon', 'feijoa', 'plum', 'cherry', 'peach', 'avocado'];

function hash32(str) {
  let h = 0x811c9dc5;
  for (let i = 0; i < str.length; i++) { h ^= str.charCodeAt(i); h = Math.imul(h, 0x01000193); }
  h ^= h >>> 15; h = Math.imul(h, 0x2c1b3c6d); h ^= h >>> 12;
  return h >>> 0;
}
const between = (h, min, max) => min + (h % (max - min + 1));

function growOrchard(userId, activityIds) {
  const O = ORCHARD;
  let stage = 'grow', step = 0, season = 1, basket = 0, fruit = [];
  const ripenedIds = [];
  const stageIds = {}; // activity id -> stage it started
  const enter = (next, id) => { stage = next; step = 0; stageIds[id] = next; };
  const setCrop = () => {
    const crop = between(hash32(`crop:${userId}:${season}`), O.cropMin, O.cropMax);
    fruit = Array.from({ length: crop }, (_, i) => ({ growth: 0, need: between(hash32(`need:${userId}:${season}:${i}`), O.needMin, O.needMax), done: false }));
  };
  for (const id of activityIds) {
    if (stage === 'grow') { if (++step >= O.grow) enter('leaves', id); }
    else if (stage === 'leaves') { if (++step >= O.leaves) { setCrop(); enter('flowers', id); } }
    else if (stage === 'flowers') { if (++step >= O.flowers) enter('fruit', id); }
    else if (stage === 'fruit') {
      const open = fruit.filter((f) => !f.done);
      const r = hash32(`feed:${userId}:${id}`);
      let f = open[(r >>> 10) % open.length];
      if ((r % 1000) / 1000 < O.focus) f = open.reduce((a, b) => (b.growth / b.need > a.growth / a.need ? b : a));
      if (++f.growth >= f.need) {
        f.done = true;
        basket++;
        ripenedIds.push(id);
        if (fruit.every((x) => x.done)) enter('fall', id);
      }
    } else if (stage === 'fall') { if (++step >= O.fall) { season++; fruit = []; enter('leaves', id); } }
  }
  const len = { grow: O.grow, leaves: O.leaves, flowers: O.flowers, fall: O.fall }[stage];
  return {
    basket, season, stage,
    activities: activityIds.length,
    progress: stage === 'fruit' ? fruit.filter((f) => f.done).length / fruit.length : step / len,
    steps_left: stage === 'fruit' ? null : len - step,
    crop: fruit.length || null,
    fruit: fruit.map(({ growth, need, done }) => ({ growth, need, done })),
    ripenedIds, stageIds,
  };
}

async function orchardsFor(env, userIds) {
  const { results } = await env.DB.prepare('SELECT user_id, id FROM activities ORDER BY id').all();
  const ids = {};
  for (const r of results) (ids[r.user_id] ||= []).push(r.id);
  return Object.fromEntries((userIds ?? Object.keys(ids).map(Number)).map((uid) => [uid, growOrchard(uid, ids[uid] || [])]));
}

// ---------- validation ----------

function str(v, field, min, max) {
  if (typeof v !== 'string') throw new HttpError(400, `${field} must be text`);
  const s = v.trim();
  if (s.length < min) throw new HttpError(400, min === 1 ? `${field} is required` : `${field} must be at least ${min} characters`);
  if (s.length > max) throw new HttpError(400, `${field} must be at most ${max} characters`);
  return s;
}

function num(v, field, min, max, { integer = false } = {}) {
  if (v === null || v === '' || v === undefined) return null;
  const n = Number(v);
  if (!Number.isFinite(n)) throw new HttpError(400, `${field} must be a number`);
  if (integer && !Number.isInteger(n)) throw new HttpError(400, `${field} must be a whole number`);
  if (n < min || n > max) throw new HttpError(400, `${field} must be between ${min} and ${max}`);
  return n;
}

function isoTime(v, field) {
  const d = new Date(v);
  if (typeof v !== 'string' || Number.isNaN(d.getTime())) throw new HttpError(400, `${field} must be an ISO 8601 date-time`);
  if (d.getTime() > Date.now() + 36 * 3600 * 1000) throw new HttpError(400, `${field} can't be in the future`);
  return d.toISOString();
}

function dateOnly(v, field) {
  if (typeof v !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(v) || Number.isNaN(new Date(v + 'T00:00:00Z').getTime()))
    throw new HttpError(400, `${field} must be a date like 2026-10-23`);
  return v;
}

function validateActivity(b, partial, env) {
  const out = {};
  if (!partial || 'title' in b) out.title = str(b.title ?? '', 'title', 1, 80);
  if ('description' in b) out.description = str(b.description ?? '', 'description', 0, 500);
  if ('type' in b || !partial) {
    const t = String(b.type ?? 'other').trim().toLowerCase() || 'other';
    if (!/^[a-z][a-z0-9 -]{0,29}$/.test(t)) throw new HttpError(400, 'type must be a short word like "run" or "gym"');
    out.type = t;
  }
  if (!partial || 'duration_min' in b) {
    out.duration_min = num(b.duration_min, 'duration_min', 1, 1440, { integer: true });
    if (out.duration_min === null) throw new HttpError(400, 'duration_min (how many minutes) is required');
  }
  if ('distance_km' in b) out.distance_km = num(b.distance_km, 'distance_km', 0, 1000);
  if ('date' in b && !('occurred_at' in b)) out.occurred_at = isoTime(middayIso(dateOnly(b.date, 'date'), env), 'date');
  else if ('occurred_at' in b) out.occurred_at = isoTime(b.occurred_at, 'occurred_at');
  else if (!partial) out.occurred_at = middayIso(todayIn(env), env);
  return out;
}

// ---------- serializers ----------

const ACTIVITY_SELECT = `SELECT a.id, a.title, a.description, a.type, a.duration_min, a.distance_km, a.occurred_at, a.created_at,
  u.username, u.display_name, u.color, u.fruit FROM activities a JOIN users u ON u.id = a.user_id`;

const activityOut = (r, env) => ({
  id: r.id, username: r.username, display_name: r.display_name, color: r.color, fruit: r.fruit,
  title: r.title, description: r.description, type: r.type,
  duration_min: r.duration_min, distance_km: r.distance_km,
  occurred_at: r.occurred_at, created_at: r.created_at,
});

const userOut = (u, env) => {
  const out = {
    username: u.username, display_name: u.display_name, color: u.color,
    height_cm: u.height_cm, target_weight_kg: u.target_weight_kg, maori_mode: !!u.maori_mode, bio: u.bio, created_at: u.created_at,
  };
  out.fruit = u.fruit || 'apple';
  if (u.orchard) { const { ripenedIds, stageIds, ...o } = u.orchard; out.orchard = o; }
  if ('activity_count' in u) {
    out.activity_count = u.activity_count;
    out.last_active_at = u.last_active_at;
    out.latest_weight_kg = u.latest_weight_kg;
  }
  return out;
};

const USER_STATS_SELECT = `SELECT u.*,
  (SELECT COUNT(*) FROM activities a WHERE a.user_id = u.id) AS activity_count,
  (SELECT MAX(occurred_at) FROM activities a WHERE a.user_id = u.id) AS last_active_at,
  (SELECT weight_kg FROM metrics m WHERE m.user_id = u.id AND m.weight_kg IS NOT NULL ORDER BY date DESC LIMIT 1) AS latest_weight_kg
  FROM users u`;

// ---------- auth ----------

async function startSession(env, userId, url) {
  const token = randomHex(32);
  const expires = new Date(Date.now() + SESSION_DAYS * 86400 * 1000).toISOString();
  await env.DB.batch([
    env.DB.prepare('DELETE FROM sessions WHERE expires_at < ?').bind(nowIso()),
    env.DB.prepare('INSERT INTO sessions (token_hash, user_id, expires_at) VALUES (?, ?, ?)').bind(await sha256(token), userId, expires),
  ]);
  return sessionCookie(token, SESSION_DAYS * 86400, url);
}

async function authenticate(req, env) {
  const auth = req.headers.get('authorization') || '';
  if (auth.toLowerCase().startsWith('bearer ')) {
    const key = auth.slice(7).trim();
    const user = await env.DB.prepare('SELECT * FROM users WHERE api_key_hash = ?').bind(await sha256(key)).first();
    if (!user) throw new HttpError(401, 'Invalid API key');
    return { user, via: 'api_key' };
  }
  const sid = getCookie(req, 'sid');
  if (sid) {
    const user = await env.DB.prepare(
      'SELECT u.* FROM sessions s JOIN users u ON u.id = s.user_id WHERE s.token_hash = ? AND s.expires_at > ?'
    ).bind(await sha256(sid), nowIso()).first();
    if (user) return { user, via: 'session' };
  }
  return null;
}

// ---------- handlers ----------

async function register({ env, body, url }) {
  if (!env.INVITE_CODE) throw new HttpError(403, 'Sign-up is closed (no INVITE_CODE configured)');
  if (!safeEqual(String(body.invite_code ?? ''), String(env.INVITE_CODE))) throw new HttpError(403, 'That invite code is not right');
  const username = str(body.username ?? '', 'username', 3, 20).toLowerCase();
  if (!/^[a-z0-9_]+$/.test(username)) throw new HttpError(400, 'username can only use letters, numbers and _');
  const password = String(body.password ?? '');
  if (password.length < 8) throw new HttpError(400, 'password must be at least 8 characters');
  const display = str(body.display_name || username, 'display_name', 1, 40);
  const exists = await env.DB.prepare('SELECT 1 FROM users WHERE username = ?').bind(username).first();
  if (exists) throw new HttpError(409, 'That username is taken');
  const { n } = await env.DB.prepare('SELECT COUNT(*) AS n FROM users').first();
  const color = PALETTE[n % PALETTE.length];
  const res = await env.DB.prepare('INSERT INTO users (username, display_name, password_hash, color) VALUES (?, ?, ?, ?)')
    .bind(username, display, await hashPassword(password, env), color).run();
  const user = await env.DB.prepare('SELECT * FROM users WHERE id = ?').bind(res.meta.last_row_id).first();
  return json({ user: userOut(user, env) }, 201, { 'set-cookie': await startSession(env, user.id, url) });
}

async function login({ env, body, url }) {
  const username = String(body.username ?? '').trim().toLowerCase();
  const password = String(body.password ?? '');
  const user = await env.DB.prepare('SELECT * FROM users WHERE username = ?').bind(username).first();
  const devOverride =
    isLocalRequest(url) &&
    typeof env.DEV_LOGIN_PASSWORD === 'string' &&
    env.DEV_LOGIN_PASSWORD.length > 0 &&
    safeEqual(password, env.DEV_LOGIN_PASSWORD);
  if (!user || (!devOverride && !(await verifyPassword(password, user.password_hash))))
    throw new HttpError(401, 'Wrong username or password');
  return json({ user: userOut(user, env) }, 200, { 'set-cookie': await startSession(env, user.id, url) });
}

async function logout({ req, env, url }) {
  const sid = getCookie(req, 'sid');
  if (sid) await env.DB.prepare('DELETE FROM sessions WHERE token_hash = ?').bind(await sha256(sid)).run();
  return json({ ok: true }, 200, { 'set-cookie': sessionCookie('', 0, url) });
}

async function getMe({ env, user }) {
  return json({ user: { ...userOut(user, env), has_api_key: !!user.api_key_hash } });
}

async function updateMe({ env, user, body }) {
  const sets = {};
  if ('display_name' in body) sets.display_name = str(body.display_name ?? '', 'display_name', 1, 40);
  if ('bio' in body) sets.bio = str(body.bio ?? '', 'bio', 0, 300);
  if ('height_cm' in body) sets.height_cm = num(body.height_cm, 'height_cm', 50, 260);
  if ('fruit' in body) {
    if (!FRUITS.includes(body.fruit)) throw new HttpError(400, `fruit must be one of: ${FRUITS.join(', ')}`);
    sets.fruit = body.fruit;
  }
  if ('maori_mode' in body) {
    if (typeof body.maori_mode !== 'boolean') throw new HttpError(400, 'maori_mode must be true or false');
    sets.maori_mode = body.maori_mode ? 1 : 0;
  }
  if ('target_weight_kg' in body) sets.target_weight_kg = num(body.target_weight_kg, 'target_weight_kg', 20, 400);
  if ('color' in body) {
    if (!/^#[0-9a-fA-F]{6}$/.test(String(body.color))) throw new HttpError(400, 'color must look like #4f7cff');
    sets.color = body.color;
  }
  const keys = Object.keys(sets);
  if (keys.length) {
    await env.DB.prepare(`UPDATE users SET ${keys.map((k) => `${k} = ?`).join(', ')} WHERE id = ?`)
      .bind(...keys.map((k) => sets[k]), user.id).run();
  }
  const fresh = await env.DB.prepare('SELECT * FROM users WHERE id = ?').bind(user.id).first();
  return json({ user: { ...userOut(fresh, env), has_api_key: !!fresh.api_key_hash } });
}

async function changePassword({ env, user, body, url }) {
  if (!(await verifyPassword(String(body.current_password ?? ''), user.password_hash)))
    throw new HttpError(400, 'Current password is wrong');
  const pw = String(body.new_password ?? '');
  if (pw.length < 8) throw new HttpError(400, 'New password must be at least 8 characters');
  await env.DB.batch([
    env.DB.prepare('UPDATE users SET password_hash = ? WHERE id = ?').bind(await hashPassword(pw, env), user.id),
    env.DB.prepare('DELETE FROM sessions WHERE user_id = ?').bind(user.id),
  ]);
  return json({ ok: true }, 200, { 'set-cookie': await startSession(env, user.id, url) });
}

async function createApiKey({ env, user, via }) {
  if (via !== 'session') throw new HttpError(403, 'Log in on the website to manage API keys');
  const key = `mc_${randomHex(24)}`;
  await env.DB.prepare('UPDATE users SET api_key_hash = ? WHERE id = ?').bind(await sha256(key), user.id).run();
  return json({ api_key: key, note: 'Store this now — it will not be shown again.' }, 201);
}

async function revokeApiKey({ env, user, via }) {
  if (via !== 'session') throw new HttpError(403, 'Log in on the website to manage API keys');
  await env.DB.prepare('UPDATE users SET api_key_hash = NULL WHERE id = ?').bind(user.id).run();
  return json({ ok: true });
}

async function listUsers({ env }) {
  const { results } = await env.DB.prepare(`${USER_STATS_SELECT} ORDER BY activity_count DESC, u.display_name`).all();
  const orchards = await orchardsFor(env, results.map((u) => u.id));
  return json({ users: results.map((u) => userOut({ ...u, orchard: orchards[u.id] }, env)) });
}

async function getUser({ env, params }) {
  const u = await env.DB.prepare(`${USER_STATS_SELECT} WHERE u.username = ?`).bind(params.username.toLowerCase()).first();
  if (!u) throw new HttpError(404, 'No such person');
  const [acts, mets, ids] = await Promise.all([
    env.DB.prepare(`${ACTIVITY_SELECT} WHERE a.user_id = ? ORDER BY a.occurred_at DESC LIMIT 1000`).bind(u.id).all(),
    env.DB.prepare('SELECT date, weight_kg, updated_at FROM metrics WHERE user_id = ? AND weight_kg IS NOT NULL ORDER BY date DESC LIMIT 1000').bind(u.id).all(),
    env.DB.prepare('SELECT id FROM activities WHERE user_id = ? ORDER BY id').bind(u.id).all(),
  ]);
  const orchard = growOrchard(u.id, ids.results.map((r) => r.id));
  const ripe = new Set(orchard.ripenedIds);
  return json({
    user: userOut({ ...u, orchard }, env),
    activities: acts.results.map((r) => ({ ...activityOut(r, env), ripened: ripe.has(r.id), stage_started: orchard.stageIds[r.id] || null })),
    weight: mets.results,
  });
}

async function listActivities({ env, url }) {
  const q = url.searchParams;
  const where = [];
  const args = [];
  if (q.get('user')) { where.push('u.username = ?'); args.push(q.get('user').toLowerCase()); }
  if (q.get('type')) { where.push('a.type = ?'); args.push(q.get('type').toLowerCase()); }
  if (q.get('since')) { where.push('a.occurred_at >= ?'); args.push(isoTime(q.get('since'), 'since')); }
  if (q.get('until')) { where.push('a.occurred_at < ?'); args.push(new Date(q.get('until')).toISOString()); }
  const limit = Math.min(Math.max(Number(q.get('limit')) || 100, 1), 2000);
  const sql = `${ACTIVITY_SELECT} ${where.length ? 'WHERE ' + where.join(' AND ') : ''} ORDER BY a.occurred_at DESC LIMIT ${limit}`;
  const { results } = await env.DB.prepare(sql).bind(...args).all();
  return json({ activities: results.map((r) => activityOut(r, env)) });
}

async function getActivity({ env, params }) {
  const r = await env.DB.prepare(`${ACTIVITY_SELECT} WHERE a.id = ?`).bind(Number(params.id)).first();
  if (!r) throw new HttpError(404, 'No such activity');
  return json({ activity: activityOut(r, env) });
}

async function createActivity({ env, user, body }) {
  const a = validateActivity(body, false, env);
  const res = await env.DB.prepare(
    'INSERT INTO activities (user_id, title, description, type, duration_min, distance_km, occurred_at) VALUES (?, ?, ?, ?, ?, ?, ?)'
  ).bind(user.id, a.title, a.description ?? '', a.type, a.duration_min ?? null, a.distance_km ?? null, a.occurred_at).run();
  const [r, ids] = await Promise.all([
    env.DB.prepare(`${ACTIVITY_SELECT} WHERE a.id = ?`).bind(res.meta.last_row_id).first(),
    env.DB.prepare('SELECT id FROM activities WHERE user_id = ? ORDER BY id').bind(user.id).all(),
  ]);
  const allIds = ids.results.map((x) => x.id);
  const orchard = growOrchard(user.id, allIds);
  const before = growOrchard(user.id, allIds.filter((id) => id !== r.id));
  const ripened = orchard.basket > before.basket;
  const { ripenedIds, stageIds, ...o } = orchard;
  return json({ activity: activityOut(r, env), orchard: o, ripened, stage_changed: before.stage !== orchard.stage || before.season !== orchard.season }, 201);
}

async function ownActivity(env, user, id) {
  const row = await env.DB.prepare('SELECT user_id FROM activities WHERE id = ?').bind(Number(id)).first();
  if (!row) throw new HttpError(404, 'No such activity');
  if (row.user_id !== user.id) throw new HttpError(403, "You can only change your own activities");
}

async function updateActivity({ env, user, params, body }) {
  await ownActivity(env, user, params.id);
  const a = validateActivity(body, true, env);
  const keys = Object.keys(a);
  if (keys.length) {
    await env.DB.prepare(`UPDATE activities SET ${keys.map((k) => `${k} = ?`).join(', ')} WHERE id = ?`)
      .bind(...keys.map((k) => a[k]), Number(params.id)).run();
  }
  return getActivity({ env, params });
}

async function deleteActivity({ env, user, params }) {
  await ownActivity(env, user, params.id);
  await env.DB.prepare('DELETE FROM activities WHERE id = ?').bind(Number(params.id)).run();
  return json({ ok: true });
}

async function listMetrics({ env, url }) {
  const q = url.searchParams;
  const where = ['m.weight_kg IS NOT NULL'];
  const args = [];
  if (q.get('user')) { where.push('u.username = ?'); args.push(q.get('user').toLowerCase()); }
  if (q.get('since')) { where.push('m.date >= ?'); args.push(dateOnly(q.get('since'), 'since')); }
  const limit = Math.min(Math.max(Number(q.get('limit')) || 500, 1), 5000);
  const { results } = await env.DB.prepare(
    `SELECT m.date, m.weight_kg, m.updated_at, u.username, u.display_name, u.color
     FROM metrics m JOIN users u ON u.id = m.user_id ${where.length ? 'WHERE ' + where.join(' AND ') : ''}
     ORDER BY m.date DESC LIMIT ${limit}`
  ).bind(...args).all();
  return json({ weight: results });
}

async function upsertMetrics({ env, user, body }) {
  const date = dateOnly(body.date ?? todayIn(env), 'date');
  const weight = num(body.weight_kg, 'weight_kg', 20, 400);
  if (weight === null) throw new HttpError(400, 'weight_kg is required');
  await env.DB.prepare(
    `INSERT INTO metrics (user_id, date, weight_kg, updated_at) VALUES (?, ?, ?, ?)
     ON CONFLICT(user_id, date) DO UPDATE SET weight_kg = excluded.weight_kg, updated_at = excluded.updated_at`
  ).bind(user.id, date, weight, nowIso()).run();
  const row = await env.DB.prepare('SELECT date, weight_kg, updated_at FROM metrics WHERE user_id = ? AND date = ?').bind(user.id, date).first();
  return json({ weight: { ...row, username: user.username } }, 201);
}

async function deleteMetric({ env, user, params }) {
  await env.DB.prepare('DELETE FROM metrics WHERE user_id = ? AND date = ?').bind(user.id, dateOnly(params.date, 'date')).run();
  return json({ ok: true });
}

async function feed({ env, url }) {
  const limit = Math.min(Math.max(Number(url.searchParams.get('limit')) || 40, 1), 200);
  const [acts, mets, orchards] = await Promise.all([
    env.DB.prepare(`${ACTIVITY_SELECT} ORDER BY a.occurred_at DESC LIMIT ?`).bind(limit).all(),
    env.DB.prepare(
      `SELECT m.date, m.weight_kg, m.updated_at, u.username, u.display_name, u.color
       FROM metrics m JOIN users u ON u.id = m.user_id WHERE m.weight_kg IS NOT NULL ORDER BY m.date DESC, m.updated_at DESC LIMIT ?`
    ).bind(limit).all(),
    orchardsFor(env),
  ]);
  const ripe = new Set(Object.values(orchards).flatMap((o) => o.ripenedIds));
  const stageAt = Object.assign({}, ...Object.values(orchards).map((o) => o.stageIds));
  // Stats sort by when they were saved, but never later than the day they're for (so back-filled days stay in place).
  const metricAt = (m) => { const cap = `${m.date}T23:59:59.999Z`; return m.updated_at < cap ? m.updated_at : cap; };
  const items = [
    ...acts.results.map((r) => ({ kind: 'activity', at: r.occurred_at, ...activityOut(r, env), ripened: ripe.has(r.id), stage_started: stageAt[r.id] || null })),
    ...mets.results.map((m) => ({ kind: 'metrics', at: metricAt(m), ...m })),
  ].sort((a, b) => (a.at < b.at ? 1 : -1)).slice(0, limit);
  return json({ items });
}

async function config({ env }) {
  return json({
    app_name: env.APP_NAME || 'Move Club',
    orchard: ORCHARD,
    fruits: FRUITS,
    suggested_types: SUGGESTED_TYPES,
    signup_open: !!env.INVITE_CODE,
  });
}

// ---------- gym (strictly private per user) ----------

const GYM_UNITS = ['kg', 'lb'];

function parsePositiveId(v, label = 'id') {
  const n = Number(v);
  if (!Number.isInteger(n) || n <= 0) throw new HttpError(404, `No such ${label}`);
  return n;
}

function validateIdList(raw, field) {
  if (raw === undefined || raw === null) return [];
  if (!Array.isArray(raw)) throw new HttpError(400, `${field} must be a list`);
  if (raw.length > 100) throw new HttpError(400, `${field} can contain at most 100 items`);
  const seen = new Set();
  const out = [];
  for (const item of raw) {
    const n = Number(item);
    if (!Number.isInteger(n) || n <= 0) throw new HttpError(400, `${field} must contain valid IDs`);
    if (!seen.has(n)) { seen.add(n); out.push(n); }
  }
  return out;
}

function validateGymSets(raw) {
  if (!Array.isArray(raw) || raw.length === 0) throw new HttpError(400, 'Add at least one set');
  if (raw.length > 50) throw new HttpError(400, 'At most 50 sets per exercise log');
  return raw.map((s, idx) => {
    if (!s || typeof s !== 'object' || Array.isArray(s)) throw new HttpError(400, `Set ${idx + 1} is invalid`);
    const weight = num(s.weight, `Set ${idx + 1} weight`, 0, 2000);
    if (weight === null) throw new HttpError(400, `Set ${idx + 1} weight is required`);
    const isFailure = s.is_failure ? 1 : 0;
    const reps = num(s.reps, `Set ${idx + 1} reps`, isFailure ? 0 : 1, 1000, { integer: true });
    if (reps === null) throw new HttpError(400, `Set ${idx + 1} reps is required`);
    const notes = s.notes == null ? '' : str(String(s.notes), `Set ${idx + 1} notes`, 0, 300);
    return { set_number: idx + 1, weight, reps, is_failure: isFailure, notes };
  });
}

function validateGymUnit(v) {
  const u = String(v ?? '').trim().toLowerCase();
  if (!GYM_UNITS.includes(u)) throw new HttpError(400, 'unit must be "kg" or "lb"');
  return u;
}

async function assertOwnedIds(env, table, userId, ids, label) {
  if (!ids.length) return;
  for (let i = 0; i < ids.length; i += 80) {
    const chunk = ids.slice(i, i + 80);
    const { results } = await env.DB.prepare(
      `SELECT id FROM ${table} WHERE user_id = ? AND id IN (${chunk.map(() => '?').join(',')})`
    ).bind(userId, ...chunk).all();
    if (results.length !== chunk.length) throw new HttpError(404, `One or more ${label} were not found`);
  }
}

async function fetchSetsByLogIds(env, logIds) {
  const map = new Map();
  const unique = [...new Set(logIds.filter((id) => id != null))];
  for (let i = 0; i < unique.length; i += 80) {
    const chunk = unique.slice(i, i + 80);
    const { results } = await env.DB.prepare(
      `SELECT id, log_id, set_number, weight, reps, is_failure, notes
       FROM gym_sets WHERE log_id IN (${chunk.map(() => '?').join(',')}) ORDER BY log_id, set_number`
    ).bind(...chunk).all();
    for (const s of results) {
      if (!map.has(s.log_id)) map.set(s.log_id, []);
      map.get(s.log_id).push({
        id: s.id,
        set_number: s.set_number,
        weight: s.weight,
        reps: s.reps,
        is_failure: !!s.is_failure,
        notes: s.notes,
      });
    }
  }
  return map;
}

const gymLogOut = (r, setsByLog) => ({
  id: r.id,
  exercise_id: r.exercise_id,
  exercise_name: r.exercise_name,
  routine_id: r.routine_id,
  routine_name: r.routine_name ?? null,
  unit: r.unit,
  notes: r.notes,
  performed_at: r.performed_at,
  created_at: r.created_at,
  sets: setsByLog.get(r.id) || [],
});

const isUniqueErr = (e) => String(e?.message || '').toLowerCase().includes('unique constraint');

async function getGymOverview({ env, user }) {
  const [exRes, rtRes, linkRes, statsRes, bestRes, recentRes] = await Promise.all([
    env.DB.prepare('SELECT id, name, unit, notes, created_at FROM gym_exercises WHERE user_id = ? ORDER BY lower(name)').bind(user.id).all(),
    env.DB.prepare('SELECT id, name, description, created_at FROM gym_routines WHERE user_id = ? ORDER BY lower(name)').bind(user.id).all(),
    env.DB.prepare(
      `SELECT re.routine_id, re.exercise_id, re.sort_order
       FROM gym_routine_exercises re
       JOIN gym_routines r ON r.id = re.routine_id
       JOIN gym_exercises e ON e.id = re.exercise_id
       WHERE r.user_id = ? AND e.user_id = ?
       ORDER BY re.sort_order, lower(e.name)`
    ).bind(user.id, user.id).all(),
    env.DB.prepare(
      `SELECT exercise_id, COUNT(*) AS log_count
       FROM gym_logs WHERE user_id = ? GROUP BY exercise_id`
    ).bind(user.id).all(),
    env.DB.prepare(
      `SELECT l.exercise_id, MAX(s.weight) AS best_weight
       FROM gym_logs l
       JOIN gym_exercises e ON e.id = l.exercise_id
       JOIN gym_sets s ON s.log_id = l.id
       WHERE l.user_id = ? AND l.unit = e.unit
       GROUP BY l.exercise_id`
    ).bind(user.id).all(),
    env.DB.prepare(
      `SELECT l.id, l.exercise_id, e.name AS exercise_name, l.routine_id, r.name AS routine_name,
              l.unit, l.notes, l.performed_at, l.created_at
       FROM gym_logs l
       JOIN gym_exercises e ON e.id = l.exercise_id
       LEFT JOIN gym_routines r ON r.id = l.routine_id AND r.user_id = l.user_id
       WHERE l.user_id = ?
       ORDER BY l.performed_at DESC, l.id DESC
       LIMIT 30`
    ).bind(user.id).all(),
  ]);

  // Fetch the most recent log per exercise so every exercise can pre-fill last time's sets.
  const latestRes = await env.DB.prepare(
    `SELECT l.id, l.exercise_id, e.name AS exercise_name, l.routine_id, r.name AS routine_name,
            l.unit, l.notes, l.performed_at, l.created_at
     FROM (
       SELECT id, ROW_NUMBER() OVER (PARTITION BY exercise_id ORDER BY performed_at DESC, id DESC) AS rn
       FROM gym_logs WHERE user_id = ?
     ) ranked
     JOIN gym_logs l ON l.id = ranked.id
     JOIN gym_exercises e ON e.id = l.exercise_id
     LEFT JOIN gym_routines r ON r.id = l.routine_id AND r.user_id = l.user_id
     WHERE ranked.rn = 1`
  ).bind(user.id).all();

  const setsByLog = await fetchSetsByLogIds(env, [
    ...recentRes.results.map((r) => r.id),
    ...latestRes.results.map((r) => r.id),
  ]);

  const routineIdsByEx = new Map();
  const exIdsByRoutine = new Map();
  for (const link of linkRes.results) {
    if (!routineIdsByEx.has(link.exercise_id)) routineIdsByEx.set(link.exercise_id, []);
    routineIdsByEx.get(link.exercise_id).push(link.routine_id);
    if (!exIdsByRoutine.has(link.routine_id)) exIdsByRoutine.set(link.routine_id, []);
    exIdsByRoutine.get(link.routine_id).push(link.exercise_id);
  }
  const countByEx = new Map(statsRes.results.map((r) => [r.exercise_id, r.log_count]));
  const bestByEx = new Map(bestRes.results.map((r) => [r.exercise_id, r.best_weight]));
  const lastByEx = new Map(latestRes.results.map((r) => [r.exercise_id, gymLogOut(r, setsByLog)]));

  return json({
    exercises: exRes.results.map((e) => ({
      id: e.id,
      name: e.name,
      unit: e.unit,
      notes: e.notes,
      created_at: e.created_at,
      routine_ids: routineIdsByEx.get(e.id) || [],
      log_count: countByEx.get(e.id) || 0,
      best_weight: bestByEx.has(e.id) ? bestByEx.get(e.id) : null,
      last_log: lastByEx.get(e.id) || null,
    })),
    routines: rtRes.results.map((r) => ({
      id: r.id,
      name: r.name,
      description: r.description,
      created_at: r.created_at,
      exercise_ids: exIdsByRoutine.get(r.id) || [],
    })),
    recent_logs: recentRes.results.map((r) => gymLogOut(r, setsByLog)),
  });
}

async function createGymExercise({ env, user, body }) {
  const name = str(body.name ?? '', 'name', 1, 80);
  const unit = validateGymUnit(body.unit ?? 'kg');
  const notes = body.notes == null ? '' : str(body.notes, 'notes', 0, 500);
  const routineIds = validateIdList(body.routine_ids, 'routine_ids');
  await assertOwnedIds(env, 'gym_routines', user.id, routineIds, 'routines');

  let res;
  try {
    res = await env.DB.prepare(
      'INSERT INTO gym_exercises (user_id, name, unit, notes) VALUES (?, ?, ?, ?)'
    ).bind(user.id, name, unit, notes).run();
  } catch (e) {
    if (isUniqueErr(e)) throw new HttpError(409, 'You already have an exercise with that name');
    throw e;
  }
  const exId = res.meta.last_row_id;

  if (routineIds.length) {
    const stmts = routineIds.map((rid) =>
      env.DB.prepare(
        `INSERT OR IGNORE INTO gym_routine_exercises (routine_id, exercise_id, sort_order)
         VALUES (?, ?, COALESCE((SELECT MAX(sort_order) + 1 FROM gym_routine_exercises WHERE routine_id = ?), 0))`
      ).bind(rid, exId, rid)
    );
    await env.DB.batch(stmts);
  }

  const exercise = await env.DB.prepare(
    'SELECT id, name, unit, notes, created_at FROM gym_exercises WHERE id = ? AND user_id = ?'
  ).bind(exId, user.id).first();
  return json({ exercise: { ...exercise, routine_ids: routineIds, log_count: 0, best_weight: null, last_log: null } }, 201);
}

async function getGymExercise({ env, user, params }) {
  const exId = parsePositiveId(params.id, 'exercise');
  const ex = await env.DB.prepare(
    'SELECT id, name, unit, notes, created_at FROM gym_exercises WHERE id = ? AND user_id = ?'
  ).bind(exId, user.id).first();
  if (!ex) throw new HttpError(404, 'No such exercise');

  const [linksRes, logsRes, setsRes] = await Promise.all([
    env.DB.prepare(
      `SELECT re.routine_id FROM gym_routine_exercises re
       JOIN gym_routines r ON r.id = re.routine_id
       WHERE re.exercise_id = ? AND r.user_id = ?`
    ).bind(exId, user.id).all(),
    env.DB.prepare(
      `SELECT l.id, l.exercise_id, e.name AS exercise_name, l.routine_id, r.name AS routine_name,
              l.unit, l.notes, l.performed_at, l.created_at
       FROM gym_logs l
       JOIN gym_exercises e ON e.id = l.exercise_id
       LEFT JOIN gym_routines r ON r.id = l.routine_id AND r.user_id = l.user_id
       WHERE l.user_id = ? AND l.exercise_id = ?
       ORDER BY l.performed_at DESC, l.id DESC
       LIMIT 500`
    ).bind(user.id, exId).all(),
    env.DB.prepare(
      `SELECT s.id, s.log_id, s.set_number, s.weight, s.reps, s.is_failure, s.notes
       FROM gym_sets s
       JOIN gym_logs l ON l.id = s.log_id
       WHERE l.user_id = ? AND l.exercise_id = ?
       ORDER BY s.log_id, s.set_number`
    ).bind(user.id, exId).all(),
  ]);

  const setsByLog = new Map();
  for (const s of setsRes.results) {
    if (!setsByLog.has(s.log_id)) setsByLog.set(s.log_id, []);
    setsByLog.get(s.log_id).push({
      id: s.id, set_number: s.set_number, weight: s.weight, reps: s.reps, is_failure: !!s.is_failure, notes: s.notes,
    });
  }
  const logs = logsRes.results.map((r) => gymLogOut(r, setsByLog));
  const routineIds = linksRes.results.map((r) => r.routine_id);
  return json({ exercise: { ...ex, routine_ids: routineIds }, logs });
}

async function updateGymExercise({ env, user, params, body }) {
  const exId = parsePositiveId(params.id, 'exercise');
  const existing = await env.DB.prepare('SELECT id FROM gym_exercises WHERE id = ? AND user_id = ?').bind(exId, user.id).first();
  if (!existing) throw new HttpError(404, 'No such exercise');

  const sets = {};
  if ('name' in body) sets.name = str(body.name ?? '', 'name', 1, 80);
  if ('unit' in body) sets.unit = validateGymUnit(body.unit);
  if ('notes' in body) sets.notes = str(body.notes ?? '', 'notes', 0, 500);

  const keys = Object.keys(sets);
  if (keys.length) {
    try {
      await env.DB.prepare(`UPDATE gym_exercises SET ${keys.map((k) => `${k} = ?`).join(', ')} WHERE id = ? AND user_id = ?`)
        .bind(...keys.map((k) => sets[k]), exId, user.id).run();
    } catch (e) {
      if (isUniqueErr(e)) throw new HttpError(409, 'You already have an exercise with that name');
      throw e;
    }
  }

  if ('routine_ids' in body) {
    const routineIds = validateIdList(body.routine_ids, 'routine_ids');
    await assertOwnedIds(env, 'gym_routines', user.id, routineIds, 'routines');
    const curLinks = await env.DB.prepare(
      `SELECT re.routine_id FROM gym_routine_exercises re
       JOIN gym_routines r ON r.id = re.routine_id
       WHERE re.exercise_id = ? AND r.user_id = ?`
    ).bind(exId, user.id).all();
    const curSet = new Set(curLinks.results.map((r) => r.routine_id));
    const nextSet = new Set(routineIds);
    const stmts = [];
    for (const oldRid of curSet) {
      if (!nextSet.has(oldRid)) {
        stmts.push(env.DB.prepare('DELETE FROM gym_routine_exercises WHERE routine_id = ? AND exercise_id = ?').bind(oldRid, exId));
      }
    }
    for (const newRid of nextSet) {
      if (!curSet.has(newRid)) {
        stmts.push(env.DB.prepare(
          `INSERT OR IGNORE INTO gym_routine_exercises (routine_id, exercise_id, sort_order)
           VALUES (?, ?, COALESCE((SELECT MAX(sort_order) + 1 FROM gym_routine_exercises WHERE routine_id = ?), 0))`
        ).bind(newRid, exId, newRid));
      }
    }
    if (stmts.length) await env.DB.batch(stmts);
  }

  const [fresh, links] = await Promise.all([
    env.DB.prepare('SELECT id, name, unit, notes, created_at FROM gym_exercises WHERE id = ? AND user_id = ?').bind(exId, user.id).first(),
    env.DB.prepare(
      `SELECT re.routine_id FROM gym_routine_exercises re
       JOIN gym_routines r ON r.id = re.routine_id
       WHERE re.exercise_id = ? AND r.user_id = ?`
    ).bind(exId, user.id).all(),
  ]);
  return json({ exercise: { ...fresh, routine_ids: links.results.map((r) => r.routine_id) } });
}

async function deleteGymExercise({ env, user, params }) {
  const exId = parsePositiveId(params.id, 'exercise');
  const res = await env.DB.prepare('DELETE FROM gym_exercises WHERE id = ? AND user_id = ?').bind(exId, user.id).run();
  if (!res.meta.changes) throw new HttpError(404, 'No such exercise');
  return json({ ok: true });
}

async function createGymRoutine({ env, user, body }) {
  const name = str(body.name ?? '', 'name', 1, 60);
  const description = body.description == null ? '' : str(body.description, 'description', 0, 300);
  const exerciseIds = validateIdList(body.exercise_ids, 'exercise_ids');
  await assertOwnedIds(env, 'gym_exercises', user.id, exerciseIds, 'exercises');

  let res;
  try {
    res = await env.DB.prepare(
      'INSERT INTO gym_routines (user_id, name, description) VALUES (?, ?, ?)'
    ).bind(user.id, name, description).run();
  } catch (e) {
    if (isUniqueErr(e)) throw new HttpError(409, 'You already have a routine with that name');
    throw e;
  }
  const rtId = res.meta.last_row_id;
  if (exerciseIds.length) {
    await env.DB.batch(exerciseIds.map((exId, idx) =>
      env.DB.prepare('INSERT INTO gym_routine_exercises (routine_id, exercise_id, sort_order) VALUES (?, ?, ?)').bind(rtId, exId, idx)
    ));
  }
  const routine = await env.DB.prepare('SELECT id, name, description, created_at FROM gym_routines WHERE id = ? AND user_id = ?').bind(rtId, user.id).first();
  return json({ routine: { ...routine, exercise_ids: exerciseIds } }, 201);
}

async function updateGymRoutine({ env, user, params, body }) {
  const rtId = parsePositiveId(params.id, 'routine');
  const existing = await env.DB.prepare('SELECT id FROM gym_routines WHERE id = ? AND user_id = ?').bind(rtId, user.id).first();
  if (!existing) throw new HttpError(404, 'No such routine');

  const sets = {};
  if ('name' in body) sets.name = str(body.name ?? '', 'name', 1, 60);
  if ('description' in body) sets.description = str(body.description ?? '', 'description', 0, 300);
  const keys = Object.keys(sets);
  if (keys.length) {
    try {
      await env.DB.prepare(`UPDATE gym_routines SET ${keys.map((k) => `${k} = ?`).join(', ')} WHERE id = ? AND user_id = ?`)
        .bind(...keys.map((k) => sets[k]), rtId, user.id).run();
    } catch (e) {
      if (isUniqueErr(e)) throw new HttpError(409, 'You already have a routine with that name');
      throw e;
    }
  }
  if ('exercise_ids' in body) {
    const exerciseIds = validateIdList(body.exercise_ids, 'exercise_ids');
    await assertOwnedIds(env, 'gym_exercises', user.id, exerciseIds, 'exercises');
    await env.DB.batch([
      env.DB.prepare('DELETE FROM gym_routine_exercises WHERE routine_id = ?').bind(rtId),
      ...exerciseIds.map((exId, idx) =>
        env.DB.prepare('INSERT INTO gym_routine_exercises (routine_id, exercise_id, sort_order) VALUES (?, ?, ?)').bind(rtId, exId, idx)
      ),
    ]);
  }
  const [fresh, links] = await Promise.all([
    env.DB.prepare('SELECT id, name, description, created_at FROM gym_routines WHERE id = ? AND user_id = ?').bind(rtId, user.id).first(),
    env.DB.prepare(
      `SELECT re.exercise_id FROM gym_routine_exercises re
       JOIN gym_exercises e ON e.id = re.exercise_id
       WHERE re.routine_id = ? AND e.user_id = ?
       ORDER BY re.sort_order, lower(e.name)`
    ).bind(rtId, user.id).all(),
  ]);
  return json({ routine: { ...fresh, exercise_ids: links.results.map((r) => r.exercise_id) } });
}

async function deleteGymRoutine({ env, user, params }) {
  const rtId = parsePositiveId(params.id, 'routine');
  const res = await env.DB.prepare('DELETE FROM gym_routines WHERE id = ? AND user_id = ?').bind(rtId, user.id).run();
  if (!res.meta.changes) throw new HttpError(404, 'No such routine');
  return json({ ok: true });
}

async function createGymLog({ env, user, body }) {
  const exId = parsePositiveId(body.exercise_id, 'exercise');
  const ex = await env.DB.prepare('SELECT id, name, unit FROM gym_exercises WHERE id = ? AND user_id = ?').bind(exId, user.id).first();
  if (!ex) throw new HttpError(404, 'No such exercise');

  let routineId = null;
  if (body.routine_id !== undefined && body.routine_id !== null && body.routine_id !== '') {
    routineId = parsePositiveId(body.routine_id, 'routine');
    await assertOwnedIds(env, 'gym_routines', user.id, [routineId], 'routines');
  }
  const performedAt = 'performed_at' in body && body.performed_at ? isoTime(body.performed_at, 'performed_at') : nowIso();
  const notes = body.notes == null ? '' : str(body.notes, 'notes', 0, 500);
  const sets = validateGymSets(body.sets);

  const res = await env.DB.prepare(
    'INSERT INTO gym_logs (user_id, exercise_id, routine_id, unit, notes, performed_at) VALUES (?, ?, ?, ?, ?, ?)'
  ).bind(user.id, ex.id, routineId, ex.unit, notes, performedAt).run();
  const logId = res.meta.last_row_id;

  await env.DB.batch(sets.map((s) =>
    env.DB.prepare(
      'INSERT INTO gym_sets (log_id, set_number, weight, reps, is_failure, notes) VALUES (?, ?, ?, ?, ?, ?)'
    ).bind(logId, s.set_number, s.weight, s.reps, s.is_failure, s.notes)
  ));

  const row = await env.DB.prepare(
    `SELECT l.id, l.exercise_id, e.name AS exercise_name, l.routine_id, r.name AS routine_name,
            l.unit, l.notes, l.performed_at, l.created_at
     FROM gym_logs l
     JOIN gym_exercises e ON e.id = l.exercise_id
     LEFT JOIN gym_routines r ON r.id = l.routine_id AND r.user_id = l.user_id
     WHERE l.id = ? AND l.user_id = ?`
  ).bind(logId, user.id).first();
  const setsByLog = await fetchSetsByLogIds(env, [logId]);
  return json({ log: gymLogOut(row, setsByLog) }, 201);
}

async function updateGymLog({ env, user, params, body }) {
  const logId = parsePositiveId(params.id, 'log');
  const existing = await env.DB.prepare('SELECT id FROM gym_logs WHERE id = ? AND user_id = ?').bind(logId, user.id).first();
  if (!existing) throw new HttpError(404, 'No such workout log');

  const updates = {};
  if ('performed_at' in body) updates.performed_at = isoTime(body.performed_at, 'performed_at');
  if ('notes' in body) updates.notes = str(body.notes ?? '', 'notes', 0, 500);
  if ('routine_id' in body) {
    if (body.routine_id === null || body.routine_id === '') {
      updates.routine_id = null;
    } else {
      const rid = parsePositiveId(body.routine_id, 'routine');
      await assertOwnedIds(env, 'gym_routines', user.id, [rid], 'routines');
      updates.routine_id = rid;
    }
  }
  const stmts = [];
  const keys = Object.keys(updates);
  if (keys.length) {
    stmts.push(env.DB.prepare(`UPDATE gym_logs SET ${keys.map((k) => `${k} = ?`).join(', ')} WHERE id = ? AND user_id = ?`)
      .bind(...keys.map((k) => updates[k]), logId, user.id));
  }
  if ('sets' in body) {
    const sets = validateGymSets(body.sets);
    stmts.push(env.DB.prepare('DELETE FROM gym_sets WHERE log_id = ?').bind(logId));
    for (const s of sets) {
      stmts.push(env.DB.prepare(
        'INSERT INTO gym_sets (log_id, set_number, weight, reps, is_failure, notes) VALUES (?, ?, ?, ?, ?, ?)'
      ).bind(logId, s.set_number, s.weight, s.reps, s.is_failure, s.notes));
    }
  }
  if (stmts.length) await env.DB.batch(stmts);

  const row = await env.DB.prepare(
    `SELECT l.id, l.exercise_id, e.name AS exercise_name, l.routine_id, r.name AS routine_name,
            l.unit, l.notes, l.performed_at, l.created_at
     FROM gym_logs l
     JOIN gym_exercises e ON e.id = l.exercise_id
     LEFT JOIN gym_routines r ON r.id = l.routine_id AND r.user_id = l.user_id
     WHERE l.id = ? AND l.user_id = ?`
  ).bind(logId, user.id).first();
  const setsByLog = await fetchSetsByLogIds(env, [logId]);
  return json({ log: gymLogOut(row, setsByLog) });
}

async function deleteGymLog({ env, user, params }) {
  const logId = parsePositiveId(params.id, 'log');
  const res = await env.DB.prepare('DELETE FROM gym_logs WHERE id = ? AND user_id = ?').bind(logId, user.id).run();
  if (!res.meta.changes) throw new HttpError(404, 'No such workout log');
  return json({ ok: true });
}

function parseCsvRows(text) {
  const clean = text.replace(/^\uFEFF/, '');
  const rows = [];
  let row = [];
  let field = '';
  let inQuotes = false;
  for (let i = 0; i < clean.length; i++) {
    const ch = clean[i];
    if (inQuotes) {
      if (ch === '"') {
        if (clean[i + 1] === '"') { field += '"'; i++; }
        else inQuotes = false;
      } else {
        field += ch;
      }
    } else if (ch === '"') {
      inQuotes = true;
    } else if (ch === ',') {
      row.push(field);
      field = '';
    } else if (ch === '\n' || ch === '\r') {
      if (ch === '\r' && clean[i + 1] === '\n') i++;
      row.push(field);
      field = '';
      if (row.some((cell) => cell.trim() !== '')) rows.push(row);
      row = [];
    } else {
      field += ch;
    }
  }
  if (inQuotes) throw new HttpError(400, 'CSV has an unclosed quoted field');
  row.push(field);
  if (row.some((cell) => cell.trim() !== '')) rows.push(row);
  return rows;
}

function parseBoolYesNo(val, rowNum) {
  const v = String(val ?? '').trim().toLowerCase();
  if (v === '' || v === 'no' || v === 'n' || v === 'false' || v === '0') return 0;
  if (v === 'yes' || v === 'y' || v === 'true' || v === '1') return 1;
  throw new HttpError(400, `Row ${rowNum}: Failed_Set must be Yes or No`);
}

function logSignature(performedAt, sets) {
  const s = sets.map((x) => `${x.weight}|${x.reps}|${x.is_failure ? 1 : 0}|${x.notes || ''}`).join(';');
  return `${performedAt}::${s}`;
}

async function importGymCsv({ env, user, body }) {
  const csv = typeof body.csv === 'string' ? body.csv : '';
  if (!csv.trim()) throw new HttpError(400, 'CSV content is empty');
  if (csv.length > 500_000) throw new HttpError(400, 'CSV file is too large (max 500 KB)');

  const rows = parseCsvRows(csv);
  if (rows.length < 2) throw new HttpError(400, 'CSV must include a header row and at least one data row');
  if (rows.length > 2001) throw new HttpError(400, 'CSV has too many rows (max 2000 set rows per import)');

  const header = rows[0].map((h) => h.trim().toLowerCase());
  const col = (name) => header.indexOf(name);
  const idxDate = col('date');
  const idxSession = col('session');
  const idxExercise = col('exercise');
  const idxSet = col('set');
  const idxReps = col('reps');
  const idxWeight = col('weight');
  const idxUnit = col('unit');
  const idxFail = col('failed_set');
  const idxNotes = col('notes');

  const missing = ['date', 'exercise', 'reps', 'weight', 'unit'].filter((h) => col(h) === -1);
  if (missing.length) throw new HttpError(400, `CSV is missing required column(s): ${missing.join(', ')}`);

  // Group set rows into workout logs by (date, session, exercise) in CSV order.
  const groups = new Map();
  const groupOrder = [];
  const exUnitSeen = new Map();
  const dateCount = new Map();

  for (let i = 1; i < rows.length; i++) {
    const r = rows[i];
    const rowNum = i + 1;
    const date = dateOnly(String(r[idxDate] ?? '').trim(), `Row ${rowNum} Date`);
    const session = idxSession >= 0 ? str(String(r[idxSession] ?? ''), `Row ${rowNum} Session`, 0, 60) : '';
    const exercise = str(String(r[idxExercise] ?? ''), `Row ${rowNum} Exercise`, 1, 80);
    const unit = validateGymUnit(r[idxUnit]);
    const exKey = exercise.toLowerCase();
    if (exUnitSeen.has(exKey) && exUnitSeen.get(exKey) !== unit) {
      throw new HttpError(400, `Row ${rowNum}: "${exercise}" mixes ${exUnitSeen.get(exKey)} and ${unit} in this CSV`);
    }
    exUnitSeen.set(exKey, unit);

    const isFailure = idxFail >= 0 ? parseBoolYesNo(r[idxFail], rowNum) : 0;
    const weight = num(r[idxWeight], `Row ${rowNum} Weight`, 0, 2000);
    if (weight === null) throw new HttpError(400, `Row ${rowNum}: Weight is required`);
    const reps = num(r[idxReps], `Row ${rowNum} Reps`, isFailure ? 0 : 1, 1000, { integer: true });
    if (reps === null) throw new HttpError(400, `Row ${rowNum}: Reps is required`);
    const setOrder = idxSet >= 0 && String(r[idxSet] ?? '').trim() !== ''
      ? num(r[idxSet], `Row ${rowNum} Set`, 1, 1000, { integer: true })
      : null;
    const notes = idxNotes >= 0 ? str(String(r[idxNotes] ?? ''), `Row ${rowNum} Notes`, 0, 300) : '';

    const gKey = `${date}\0${session.toLowerCase()}\0${exKey}`;
    if (!groups.has(gKey)) {
      const offsetMin = dateCount.get(date) || 0;
      dateCount.set(date, offsetMin + 1);
      const performedAt = new Date(Date.parse(middayIso(date, env)) + offsetMin * 60_000).toISOString();
      groups.set(gKey, { date, performedAt, session, exercise, unit, sets: [] });
      groupOrder.push(gKey);
    }
    const g = groups.get(gKey);
    g.sets.push({ _order: setOrder ?? g.sets.length + 1, _idx: i, weight, reps, is_failure: isFailure, notes });
  }

  for (const gKey of groupOrder) {
    const g = groups.get(gKey);
    if (g.sets.length > 50) throw new HttpError(400, `${g.exercise} on ${g.date} has more than 50 sets`);
    g.sets.sort((a, b) => a._order - b._order || a._idx - b._idx);
    g.sets = g.sets.map((s, idx) => ({ set_number: idx + 1, weight: s.weight, reps: s.reps, is_failure: s.is_failure, notes: s.notes }));
  }

  // Load existing routines, exercises, links, and logs for this user only.
  const [exRes, rtRes, linkRes, existingLogsRes] = await Promise.all([
    env.DB.prepare('SELECT id, name, unit FROM gym_exercises WHERE user_id = ?').bind(user.id).all(),
    env.DB.prepare('SELECT id, name FROM gym_routines WHERE user_id = ?').bind(user.id).all(),
    env.DB.prepare(
      `SELECT re.routine_id, re.exercise_id, re.sort_order
       FROM gym_routine_exercises re
       JOIN gym_routines r ON r.id = re.routine_id
       WHERE r.user_id = ?`
    ).bind(user.id).all(),
    env.DB.prepare('SELECT id, exercise_id, performed_at FROM gym_logs WHERE user_id = ?').bind(user.id).all(),
  ]);

  const exByKey = new Map(exRes.results.map((e) => [e.name.toLowerCase(), e]));
  const rtByKey = new Map(rtRes.results.map((r) => [r.name.toLowerCase(), r]));
  const existingLinks = new Set(linkRes.results.map((l) => `${l.routine_id}:${l.exercise_id}`));
  const maxOrderByRt = new Map();
  for (const l of linkRes.results) {
    maxOrderByRt.set(l.routine_id, Math.max(maxOrderByRt.get(l.routine_id) ?? -1, l.sort_order));
  }

  const existingSetsByLog = await fetchSetsByLogIds(env, existingLogsRes.results.map((l) => l.id));
  const existingLogSigs = new Set(
    existingLogsRes.results.map((l) => `${l.exercise_id}::${logSignature(l.performed_at, existingSetsByLog.get(l.id) || [])}`)
  );

  let routinesCreated = 0;
  let exercisesCreated = 0;
  let logsImported = 0;
  let logsSkipped = 0;
  let setsImported = 0;
  const linkStmts = [];

  for (const gKey of groupOrder) {
    const g = groups.get(gKey);
    let routineId = null;
    if (g.session) {
      const rKey = g.session.toLowerCase();
      if (!rtByKey.has(rKey)) {
        const res = await env.DB.prepare('INSERT INTO gym_routines (user_id, name) VALUES (?, ?)').bind(user.id, g.session).run();
        const rt = { id: res.meta.last_row_id, name: g.session };
        rtByKey.set(rKey, rt);
        routinesCreated++;
      }
      routineId = rtByKey.get(rKey).id;
    }

    const eKey = g.exercise.toLowerCase();
    if (!exByKey.has(eKey)) {
      const res = await env.DB.prepare('INSERT INTO gym_exercises (user_id, name, unit) VALUES (?, ?, ?)').bind(user.id, g.exercise, g.unit).run();
      const ex = { id: res.meta.last_row_id, name: g.exercise, unit: g.unit };
      exByKey.set(eKey, ex);
      exercisesCreated++;
    }
    const exerciseId = exByKey.get(eKey).id;

    if (routineId !== null) {
      const lk = `${routineId}:${exerciseId}`;
      if (!existingLinks.has(lk)) {
        const nextOrder = (maxOrderByRt.get(routineId) ?? -1) + 1;
        maxOrderByRt.set(routineId, nextOrder);
        existingLinks.add(lk);
        linkStmts.push(
          env.DB.prepare('INSERT OR IGNORE INTO gym_routine_exercises (routine_id, exercise_id, sort_order) VALUES (?, ?, ?)')
            .bind(routineId, exerciseId, nextOrder)
        );
      }
    }

    const sig = `${exerciseId}::${logSignature(g.performedAt, g.sets)}`;
    if (existingLogSigs.has(sig)) {
      logsSkipped++;
      continue;
    }
    existingLogSigs.add(sig);

    const logRes = await env.DB.prepare(
      'INSERT INTO gym_logs (user_id, exercise_id, routine_id, unit, notes, performed_at) VALUES (?, ?, ?, ?, ?, ?)'
    ).bind(user.id, exerciseId, routineId, g.unit, '', g.performedAt).run();
    const logId = logRes.meta.last_row_id;

    await env.DB.batch(g.sets.map((s) =>
      env.DB.prepare(
        'INSERT INTO gym_sets (log_id, set_number, weight, reps, is_failure, notes) VALUES (?, ?, ?, ?, ?, ?)'
      ).bind(logId, s.set_number, s.weight, s.reps, s.is_failure, s.notes)
    ));
    logsImported++;
    setsImported += g.sets.length;
  }

  if (linkStmts.length) await env.DB.batch(linkStmts);

  return json({
    routines_created: routinesCreated,
    exercises_created: exercisesCreated,
    logs_imported: logsImported,
    logs_skipped: logsSkipped,
    sets_imported: setsImported,
  }, 201);
}

// ---------- router ----------

const routes = [
  ['GET', '/api/config', config, false],
  ['POST', '/api/auth/register', register, false],
  ['POST', '/api/auth/login', login, false],
  ['POST', '/api/auth/logout', logout, false],
  ['GET', '/api/me', getMe, true],
  ['PATCH', '/api/me', updateMe, true],
  ['POST', '/api/me/password', changePassword, true],
  ['POST', '/api/me/api-key', createApiKey, true],
  ['DELETE', '/api/me/api-key', revokeApiKey, true],
  ['GET', '/api/users', listUsers, true],
  ['GET', '/api/users/:username', getUser, true],
  ['GET', '/api/feed', feed, true],
  ['GET', '/api/activities', listActivities, true],
  ['POST', '/api/activities', createActivity, true],
  ['GET', '/api/activities/:id', getActivity, true],
  ['PATCH', '/api/activities/:id', updateActivity, true],
  ['DELETE', '/api/activities/:id', deleteActivity, true],
  ['GET', '/api/weight', listMetrics, true],
  ['POST', '/api/weight', upsertMetrics, true],
  ['DELETE', '/api/weight/:date', deleteMetric, true],
  ['GET', '/api/gym/overview', getGymOverview, true],
  ['POST', '/api/gym/import', importGymCsv, true],
  ['POST', '/api/gym/exercises', createGymExercise, true],
  ['GET', '/api/gym/exercises/:id', getGymExercise, true],
  ['PATCH', '/api/gym/exercises/:id', updateGymExercise, true],
  ['DELETE', '/api/gym/exercises/:id', deleteGymExercise, true],
  ['POST', '/api/gym/routines', createGymRoutine, true],
  ['PATCH', '/api/gym/routines/:id', updateGymRoutine, true],
  ['DELETE', '/api/gym/routines/:id', deleteGymRoutine, true],
  ['POST', '/api/gym/logs', createGymLog, true],
  ['PATCH', '/api/gym/logs/:id', updateGymLog, true],
  ['DELETE', '/api/gym/logs/:id', deleteGymLog, true],
].map(([method, path, handler, auth]) => {
  const names = [];
  const re = new RegExp('^' + path.replace(/:(\w+)/g, (_, n) => (names.push(n), '([^/]+)')) + '/?$');
  return { method, re, names, handler, auth };
});

async function handleApi(req, env, url) {
  const matches = routes.filter((r) => r.re.test(url.pathname));
  if (!matches.length) throw new HttpError(404, 'Not found');
  const route = matches.find((r) => r.method === req.method);
  if (!route) throw new HttpError(405, 'Method not allowed');

  const m = url.pathname.match(route.re);
  const params = Object.fromEntries(route.names.map((n, i) => [n, decodeURIComponent(m[i + 1])]));

  let body = {};
  if (req.method === 'POST' || req.method === 'PATCH') {
    // Requiring JSON also blocks cross-site form posts (a simple CSRF guard).
    if (!(req.headers.get('content-type') || '').includes('application/json'))
      throw new HttpError(415, 'Send a JSON body with Content-Type: application/json');
    const text = await req.text();
    if (text) {
      try { body = JSON.parse(text); } catch { throw new HttpError(400, 'Body is not valid JSON'); }
      if (!body || typeof body !== 'object' || Array.isArray(body)) throw new HttpError(400, 'Body must be a JSON object');
    }
  }

  const ctx = { req, env, url, params, body };
  if (route.auth) {
    const auth = await authenticate(req, env);
    if (!auth) throw new HttpError(401, 'Not logged in');
    ctx.user = auth.user;
    ctx.via = auth.via;
  }
  return route.handler(ctx);
}

export default {
  async fetch(req, env) {
    const url = new URL(req.url);
    if (!url.pathname.startsWith('/api/')) return env.ASSETS.fetch(req);
    try {
      return await handleApi(req, env, url);
    } catch (e) {
      if (e instanceof HttpError) return json({ error: e.message }, e.status);
      console.error(e);
      return json({ error: 'Something went wrong on the server' }, 500);
    }
  },
};
