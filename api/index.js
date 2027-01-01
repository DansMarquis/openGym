// Minimal openGym backend for Vercel — a single Serverless Function that answers the handful of
// endpoints the existing frontend needs to sign in and sync workouts, backed by Upstash Redis
// instead of openGym's on-disk JSON documents.
//
// All /api/* paths (any depth) are routed here by a rewrite in vercel.json:
//   { "source": "/api/:path*", "destination": "/api/index?__p=:path*" }
// The original path is reconstructed from the `__p` query param (with a fallback to req.url), so a
// single function can dispatch every route regardless of nesting — avoiding Vercel's catch-all
// filename quirks.
//
// Implemented, matching openGym's request/response contract:
//   GET  /api/health          GET  /api/config         GET  /api/me
//   POST /api/register/password   POST /api/login/password
//   POST /api/logout          POST /api/logout/all
//   GET  /api/data            GET  /api/data/rev       PUT  /api/data
//   GET  /api/account/passkeys   POST /api/pair/create   POST /api/pair/redeem
//   GET  /api/token/me        GET  /api/token/data   (read-only, only with API_TOKEN set)
//
// Web Push and gym-time reminders use Redis plus QStash Free (docs/VERCEL.md).
// The optional MCP bridge and mobile pairing use short-lived, password-confirmed pairing codes.
// Passkeys/WebAuthn, the Coach, media upload, third-party integrations, the watch relay, nudges,
// and admin tooling are not implemented in this minimal backend.
import crypto from 'node:crypto';
import { db } from './_lib/db.js';
import { json, readBody, pathOf, queryOf, str } from './_lib/http.js';
import {
  readSession, makeSession, sessionVersion, sessionCookie, clearCookie, publicUser,
} from './_lib/session.js';
import { hashPassword, verifyPassword, passwordProblem, POLICY_ERRORS } from './_lib/password.js';
import { pushRoute, scheduledRoute, pushConfigured, schedulerConfigured } from './_lib/web-push.js';
import { validTime, validOpeningDay } from '../frontend/src/lib/training-hours.js';
import { motivation } from './_lib/motivation.js';
import { tokenCors, tokenMe, tokenData } from './_lib/api-token.js';

const INVITE_ONLY = /^(1|true|yes|on)$/i.test(process.env.INVITE_ONLY || '');
const ALLOW_GUEST = !/^(0|false|no|off)$/i.test(process.env.ALLOW_GUEST || '');
const PASSWORD_LOGIN = !/^(0|false|no|off)$/i.test(process.env.PASSWORD_LOGIN || ''); // on by default here
const DEFAULT_LANG = process.env.DEFAULT_LANG || '';
const ORIGIN = process.env.ORIGIN || '';
const WID_KEEP = 20;
const WRONG = { error: 'wrong name or password', code: 'bad-credentials' };
const NATIVE_ORIGINS = new Set(['capacitor://localhost', 'https://localhost']);

const nameKey = s => str(s).trim().toLowerCase().slice(0, 300);
const PAIR_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
const PAIR_TTL_SECONDS = 5 * 60;

// The requested /api path. The rewrite forwards it in `__p` (segments after /api/); fall back to
// the raw URL for direct hits.
function apiPath(req) {
  const forwarded = queryOf(req).get('__p');
  if (forwarded != null) return ('/api/' + forwarded).replace(/\/+$/, '') || '/api';
  return pathOf(req);
}

function nativeCors(req, res) {
  const origin = req.headers.origin;
  if (!NATIVE_ORIGINS.has(origin)) return;
  res.setHeader('Access-Control-Allow-Origin', origin);
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, PUT, DELETE, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization, CF-Access-Client-Id, CF-Access-Client-Secret');
  res.setHeader('Vary', 'Origin');
}

// Reject state-changing browser requests from other sites. Native app origins are separately
// allowed because the phone authenticates with its one-time pairing code or bearer token.
function csrfOk(req) {
  const method = req.method;
  if (method === 'GET' || method === 'HEAD' || method === 'OPTIONS') return true;
  const origin = req.headers.origin;
  if (!origin) return true;
  if (NATIVE_ORIGINS.has(origin)) return true;
  if (!ORIGIN) return true; // not configured — don't block
  try { return new URL(origin).host === new URL(ORIGIN).host; } catch { return false; }
}

// ---- individual handlers ------------------------------------------------------------------

async function health(req, res) {
  try {
    await db.ping();
    const meta = await db.meta();
    json(res, 200, { ok: true, users: meta.users || 0, writable: true });
  } catch {
    json(res, 503, { ok: false, writable: false });
  }
}

async function config(req, res) {
  await readSession(req, db.getUser); // touch session; config itself is public
  json(res, 200, {
    invite_only: INVITE_ONLY,
    allow_guest: ALLOW_GUEST,
    ...(PASSWORD_LOGIN ? { password_login: true } : {}),
    ...(DEFAULT_LANG ? { default_lang: DEFAULT_LANG } : {}),
    web_push: true,
    push_configured: pushConfigured(),
    scheduled_reminders: schedulerConfigured(),
  });
}

async function me(req, res) {
  const user = await readSession(req, db.getUser);
  if (!user) return json(res, 401, { error: 'not signed in' });
  json(res, 200, { user: publicUser(user) });
}

async function accountPasskeys(req, res) {
  const user = await readSession(req, db.getUser);
  if (!user) return json(res, 401, { error: 'not signed in' });
  json(res, 200, { passkeys: [], password: !!user.pw?.h, lastWayIn: true });
}

async function createPair(req, res) {
  const user = await readSession(req, db.getUser);
  if (!user) return json(res, 401, { error: 'not signed in' });
  const body = await readBody(req);
  if (!user.pw?.h) return json(res, 403, { error: 'this profile cannot confirm pairing with a password', code: 'passkey-required' });
  if (!await verifyPassword(body.current, user.pw.h)) {
    return json(res, 401, { error: 'your current password is not right', code: 'current-wrong' });
  }
  const raw = [...crypto.randomBytes(8)].map(b => PAIR_ALPHABET[b % PAIR_ALPHABET.length]).join('');
  const code = raw;
  await db.cache('mcp-pair:' + raw, user.id, PAIR_TTL_SECONDS);
  json(res, 200, { code, expires: Date.now() + PAIR_TTL_SECONDS * 1000 });
}

async function redeemPair(req, res) {
  const body = await readBody(req);
  const code = str(body.code).toUpperCase().replaceAll('-', '').trim();
  if (!/^[ABCDEFGHJKLMNPQRSTUVWXYZ23456789]{8}$/.test(code)) {
    return json(res, 400, { error: 'that code is wrong or has expired', code: 'link-invalid' });
  }
  const uid = await db.takeCached('mcp-pair:' + code);
  const user = uid ? await db.getUser(uid) : null;
  if (!user || user.disabled) return json(res, 400, { error: 'that code is wrong or has expired', code: 'link-invalid' });
  json(res, 200, { token: makeSession(user, 'p'), user: publicUser(user) });
}

async function registerPassword(req, res) {
  if (!PASSWORD_LOGIN) return json(res, 403, { error: 'password sign-up is off', code: 'disabled' });
  const body = await readBody(req);
  const name = str(body.name).trim().slice(0, 40);
  if (!name) return json(res, 400, { error: 'name required', code: 'missing' });
  const problem = passwordProblem(body.password);
  if (problem) return json(res, 400, { error: POLICY_ERRORS[problem], code: problem });

  const key = nameKey(name);
  const uid = crypto.randomBytes(12).toString('base64url');
  // Atomically claim the name; if taken, bail before writing anything.
  const claimed = await db.claimName(key, uid);
  if (!claimed) return json(res, 409, { error: 'another profile already signs in with this name', code: 'name-taken' });

  const h = await hashPassword(body.password);
  const created = new Date().toISOString();
  const user = { id: uid, name, created, pw: { h, set: created }, sv: 0 };

  // First account to exist becomes the owner/admin.
  const meta = await db.meta();
  if (!meta.owner) { user.owner = true; user.admin = true; meta.owner = uid; }
  meta.users = (meta.users || 0) + 1;

  await db.putUser(user);
  await db.setMeta(meta);
  json(res, 200, { user: publicUser(user) }, { 'Set-Cookie': sessionCookie(user) });
}

async function loginPassword(req, res) {
  if (!PASSWORD_LOGIN) return json(res, 403, { error: 'password sign-in is off', code: 'disabled' });
  const body = await readBody(req);
  const key = nameKey(body.identifier ?? body.name ?? body.email);
  const pw = typeof body.password === 'string' ? body.password : '';
  if (!key || !pw) return json(res, 400, { error: 'name and password required', code: 'missing' });

  const uid = await db.uidForName(key);
  const user = uid ? await db.getUser(uid) : null;
  const ok = user && user.pw && (await verifyPassword(pw, user.pw.h));
  if (!ok) return json(res, 401, WRONG);
  if (user.disabled) return json(res, 403, { error: 'this account has been disabled', code: 'disabled' });

  json(res, 200, { user: publicUser(user) }, { 'Set-Cookie': sessionCookie(user) });
}

async function logout(req, res) {
  json(res, 200, { ok: true }, { 'Set-Cookie': clearCookie });
}

async function logoutAll(req, res) {
  const user = await readSession(req, db.getUser);
  if (!user) return json(res, 401, { error: 'not signed in' });
  user.sv = sessionVersion(user) + 1;
  await db.putUser(user);
  json(res, 200, { ok: true }, { 'Set-Cookie': clearCookie });
}

async function getData(req, res) {
  const user = await readSession(req, db.getUser);
  if (!user) return json(res, 401, { error: 'not signed in' });
  const state = await db.getState(user.id);
  json(res, 200, { state: state || null, rev: state?._rev || 0 });
}

async function getDataRev(req, res) {
  const user = await readSession(req, db.getUser);
  if (!user) return json(res, 401, { error: 'not signed in' });
  const state = await db.getState(user.id);
  json(res, 200, { rev: state?._rev || 0, ...(state?._wid ? { wid: state._wid } : {}) });
}

const isListOrNull = v => v == null || Array.isArray(v);

async function putData(req, res) {
  const user = await readSession(req, db.getUser);
  if (!user) return json(res, 401, { error: 'not signed in' });
  const body = await readBody(req);
  const incoming = body.state;
  if (!incoming || typeof incoming !== 'object' || Array.isArray(incoming)) {
    return json(res, 400, { error: 'state required' });
  }
  if (!Object.keys(incoming).some(k => k !== '_rev' && k !== '_ts')) {
    return json(res, 400, { error: 'state required' });
  }
  if (!isListOrNull(incoming.workouts) || !isListOrNull(incoming.routines)) {
    return json(res, 400, { error: 'invalid state' });
  }
  const reminder = incoming.reminder;
  if (reminder?.on) {
    try { new Intl.DateTimeFormat('en', { timeZone: reminder.tz || 'UTC' }).format(); }
    catch { return json(res, 400, { error: 'invalid reminder timezone' }); }
    if (!reminder.tz || !validTime(reminder.time || '08:00')) return json(res, 400, { error: 'invalid reminder time or timezone' });
    for (const map of [reminder.training, reminder.hours]) {
      if (map != null && (typeof map !== 'object' || Array.isArray(map)
        || Object.keys(map).some(k => !/^[0-6]$/.test(k)))) return json(res, 400, { error: 'invalid weekly schedule' });
    }
    if (Object.values(reminder.training || {}).some(v => !validTime(v))) return json(res, 400, { error: 'invalid training time' });
    if (Object.values(reminder.hours || {}).some(day => !validOpeningDay(day))) {
      return json(res, 400, { error: 'invalid gym opening hours' });
    }
    if (reminder.lead != null && (!Number.isInteger(reminder.lead) || reminder.lead < 0 || reminder.lead > 180)) {
      return json(res, 400, { error: 'invalid reminder lead time' });
    }
  }

  const cur = await db.getState(user.id);
  const curRev = cur?._rev || 0;
  // Conditional write: a stale baseRev (another device wrote since) comes back as a 409 carrying
  // the current document, so the client can merge and retry — this is openGym's sync contract.
  if (body.baseRev != null && body.baseRev !== curRev) {
    return json(res, 409, { error: 'conflict', rev: curRev, state: cur || null });
  }
  if (body.baseRev != null && typeof body.baseWid === 'string' && cur?._wid && body.baseWid !== cur._wid) {
    return json(res, 409, { error: 'conflict', rev: curRev, state: cur || null });
  }

  delete incoming.active; // in-progress workouts stay device-local
  incoming._rev = curRev + 1;
  incoming._ts = Date.now();
  incoming._wids = [
    ...(Array.isArray(cur?._wids) ? cur._wids : []),
    ...(cur?._wid ? [cur._wid] : []),
  ].filter(x => typeof x === 'string').slice(-WID_KEEP);
  incoming._wid = crypto.randomBytes(8).toString('hex');

  await db.putState(user.id, incoming);
  json(res, 200, { ok: true, rev: incoming._rev, wid: incoming._wid });
}

// Endpoints the frontend may probe but this build does not provide. 501 keeps the UI from hanging.
function notImplemented(req, res) {
  json(res, 501, { error: 'not available on this deployment', code: 'unsupported' });
}

// ---- dispatch -----------------------------------------------------------------------------

const routes = {
  'GET /api/health': health,
  'GET /api/config': config,
  'GET /api/me': me,
  'GET /api/account/passkeys': accountPasskeys,
  'POST /api/pair/create': createPair,
  'POST /api/pair/redeem': redeemPair,
  'POST /api/register/password': registerPassword,
  'POST /api/login/password': loginPassword,
  'POST /api/logout': logout,
  'POST /api/logout/all': logoutAll,
  'GET /api/data': getData,
  'GET /api/data/rev': getDataRev,
  'PUT /api/data': putData,
  'GET /api/motivation': motivation,
  'GET /api/token/me': tokenMe,
  'GET /api/token/data': tokenData,
};

export default async function handler(req, res) {
  const path = apiPath(req);
  nativeCors(req, res);
  if (path.startsWith('/api/token/')) tokenCors(res);
  try {
    if (req.method === 'OPTIONS') { res.statusCode = 204; return res.end(); }
    if (!csrfOk(req)) return json(res, 403, { error: 'bad origin', code: 'csrf' });

    if (req.method === 'POST' && ['/api/reminders/run', '/api/push/deliver'].includes(path)) {
      return await scheduledRoute(req, res, path);
    }
    const pushMethods = {
      '/api/push/public-key': 'GET', '/api/push/status': 'GET',
      '/api/push/subscribe': 'POST', '/api/push/unsubscribe': 'POST', '/api/push/test': 'POST',
      '/api/push/rest-timer': 'POST', '/api/push/rest-timer/cancel': 'POST',
    };
    if (pushMethods[path] === req.method) return await pushRoute(req, res, path);
    const route = routes[req.method + ' ' + path];
    if (route) return await route(req, res);

    // Any other /api/* path: a feature this minimal build doesn't carry.
    if (path.startsWith('/api/')) return notImplemented(req, res);
    return json(res, 404, { error: 'not found' });
  } catch (e) {
    console.error('api error', req.method, path, e?.message);
    const msg = /KV not configured|SECRET not configured/.test(e?.message || '')
      ? e.message
      : 'internal error';
    json(res, 500, { error: msg });
  }
}
