import test from 'node:test';
import assert from 'node:assert/strict';

process.env.KV_DRIVER = 'memory';
process.env.SECRET = 'test-secret';
const { default: handler } = await import('../../api/index.js');
const { db } = await import('../../api/_lib/db.js');

const TOKEN = 'ogt_' + 'a'.repeat(64);

async function call(method, url, headers = {}) {
  const res = { headers: {}, setHeader(k, v) { this.headers[k.toLowerCase()] = v; }, end(b) { this.body = b ? JSON.parse(b) : null; } };
  await handler({ method, url, headers }, res);
  return res;
}
const bearer = t => ({ authorization: 'Bearer ' + t });

await db.setMeta({ users: 1, owner: 'u1' });
await db.putUser({ id: 'u1', name: 'owner', owner: true });
await db.putState('u1', { unit: 'kg', workouts: [{ id: 'w' }], reminder: { tz: 'Europe/Lisbon' }, coach: { x: 1 }, _rev: 3 });

test('off until API_TOKEN is set to a well-formed token', async () => {
  for (const value of [undefined, '', 'short', 'ogt_short']) {
    if (value === undefined) delete process.env.API_TOKEN; else process.env.API_TOKEN = value;
    assert.equal((await call('GET', '/api/token/me', bearer(value || ''))).statusCode, 404);
  }
});

test('wrong or missing token is refused', async () => {
  process.env.API_TOKEN = TOKEN;
  assert.equal((await call('GET', '/api/token/data')).statusCode, 401);
  assert.equal((await call('GET', '/api/token/data', bearer(TOKEN + 'b'))).statusCode, 401);
});

test('reads only the training fields', async () => {
  process.env.API_TOKEN = TOKEN;
  const me = await call('GET', '/api/token/me', bearer(TOKEN));
  assert.equal(me.body.token.scopes.workouts, 'read');
  const data = await call('GET', '/api/token/data', bearer(TOKEN));
  assert.equal(data.statusCode, 200);
  assert.deepEqual(data.body, { state: { unit: 'kg', workouts: [{ id: 'w' }] }, rev: 3 });
  assert.equal(data.headers['access-control-allow-origin'], '*');
});

test('preflight is answered, and the token cannot write or read other routes', async () => {
  process.env.API_TOKEN = TOKEN;
  const pre = await call('OPTIONS', '/api/token/data', { origin: 'https://orbit-alpha-ruby.vercel.app' });
  assert.equal(pre.statusCode, 204);
  assert.match(pre.headers['access-control-allow-headers'], /Authorization/);
  assert.equal((await call('PUT', '/api/token/data', bearer(TOKEN))).statusCode, 501);
  assert.equal((await call('GET', '/api/data', bearer(TOKEN))).statusCode, 401);
});
