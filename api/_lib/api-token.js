// Read-only access for one outside reader (Orbit), a small subset of upstream openGym's scoped
// tokens (docs/API_TOKENS.md): GET /api/token/me and GET /api/token/data, for the owner profile
// only. The token is the API_TOKEN environment variable. Unset or malformed: both routes are 404.
// Revoke or rotate it by changing the variable and redeploying. Nothing here can write.
import crypto from 'node:crypto';
import { db } from './db.js';
import { json } from './http.js';

const FORMAT = /^ogt_[A-Za-z0-9_-]{32,200}$/;
// Only what a training overview needs; settings, reminders, photos and the rest stay out.
const FIELDS = ['unit', 'workouts', 'routines', 'week', 'dayPlan', 'dayPlanIds', 'bodyweight', 'targetW', 'customEx'];

const digest = s => crypto.createHash('sha256').update(s).digest();

// The token travels in a header and no cookie is read, so any origin may ask.
export function tokenCors(res) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Authorization');
}

async function tokenOwner(req, res) {
  const expected = process.env.API_TOKEN || '';
  if (!FORMAT.test(expected)) { json(res, 404, { error: 'not found' }); return null; }
  const auth = req.headers.authorization || '';
  const given = auth.startsWith('Bearer ') ? auth.slice(7).trim() : '';
  if (!crypto.timingSafeEqual(digest(given), digest(expected))) {
    json(res, 401, { error: 'invalid token' });
    return null;
  }
  const { owner } = await db.meta();
  const user = owner ? await db.getUser(owner) : null;
  if (!user || user.disabled) { json(res, 401, { error: 'invalid token' }); return null; }
  return user;
}

export async function tokenMe(req, res) {
  if (!await tokenOwner(req, res)) return;
  json(res, 200, { token: { scopes: { workouts: 'read', routines: 'read', bodyweight: 'read' }, exp: null } });
}

export async function tokenData(req, res) {
  const user = await tokenOwner(req, res);
  if (!user) return;
  const state = await db.getState(user.id);
  if (!state) return json(res, 200, { state: null, rev: 0 });
  const seen = Object.fromEntries(FIELDS.filter(k => state[k] !== undefined).map(k => [k, state[k]]));
  json(res, 200, { state: seen, rev: state._rev || 0 });
}
