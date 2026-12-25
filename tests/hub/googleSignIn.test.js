'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createTenantHub } = require('../../src/hub/tenants');
const { createGoogleSignIn } = require('../../src/hub/googleSignIn');

const CLIENT_ID = 'client-123.apps.googleusercontent.com';
const PUBLIC_URL = 'https://hub.example.com/token-hub';
const quiet = /** @type {Console} */ (/** @type {unknown} */ ({ error() {}, log() {} }));

const idToken = (claims) => ['e30', Buffer.from(JSON.stringify(claims)).toString('base64url'), 'sig'].join('.');

async function setup(t, claims) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'tm-google-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const exchanges = [];
  /** @type {ReturnType<typeof createTenantHub>} */
  let hub;
  const signIn = createGoogleSignIn({
    clientId: CLIENT_ID,
    clientSecret: 'client-secret',
    publicUrl: PUBLIC_URL,
    createTenant: (email) => hub.createTenant(email),
    fetchImpl: async (url, init) => {
      exchanges.push({ url: String(url), body: String(init?.body) });
      return new Response(JSON.stringify({ id_token: idToken(claims) }), { status: 200 });
    }
  });
  hub = createTenantHub({ dataDir: directory, port: 0, host: '127.0.0.1', logger: quiet, onRequest: signIn });
  await hub.start();
  t.after(() => hub.stop());
  const base = `http://127.0.0.1:${hub.server.address().port}`;
  const get = (route, cookie) => fetch(base + route, { redirect: 'manual', headers: cookie ? { cookie } : {} });
  return { hub, base, get, exchanges };
}

async function startSignIn(get) {
  const redirect = await get('/accounts/google');
  assert.equal(redirect.status, 302);
  const location = new URL(redirect.headers.get('location'));
  assert.equal(location.origin + location.pathname, 'https://accounts.google.com/o/oauth2/v2/auth');
  assert.equal(location.searchParams.get('client_id'), CLIENT_ID);
  assert.equal(location.searchParams.get('redirect_uri'), `${PUBLIC_URL}/accounts/google/callback`);
  const cookie = redirect.headers.get('set-cookie').split(';')[0];
  return { state: location.searchParams.get('state'), cookie };
}

const validClaims = () => ({
  iss: 'https://accounts.google.com',
  aud: CLIENT_ID,
  email: 'Shawn@Example.com',
  email_verified: true,
  exp: Math.floor(Date.now() / 1000) + 600
});

test('signing in with Google creates the account and shows its device key once', async (t) => {
  const { get, exchanges, base } = await setup(t, validClaims());
  const page = await (await get('/accounts')).text();
  assert.match(page, /Sign in with Google/);

  const { state, cookie } = await startSignIn(get);
  const callback = await get(`/accounts/google/callback?state=${state}&code=abc`, cookie);
  assert.equal(callback.status, 200);
  const html = await callback.text();
  const key = /(tmk_[A-Za-z0-9_-]+)/.exec(html)?.[1];
  assert.ok(key, 'the page shows the new key');
  assert.match(html, /shawn@example\.com/);
  assert.match(html, new RegExp(PUBLIC_URL.replace(/[.]/g, '\\.')));
  assert.match(exchanges[0].body, /code=abc/);

  const devices = await fetch(base + '/api/devices', { headers: { authorization: `Bearer ${key}` } });
  assert.equal(devices.status, 200);

  // The same state cannot be used twice.
  assert.equal((await get(`/accounts/google/callback?state=${state}&code=abc`, cookie)).status, 400);
});

test('a callback without the matching browser state is refused before talking to Google', async (t) => {
  const { get, exchanges } = await setup(t, validClaims());
  const { state } = await startSignIn(get);
  assert.equal((await get(`/accounts/google/callback?state=${state}&code=abc`)).status, 400);
  assert.equal((await get(`/accounts/google/callback?state=forged&code=abc`, 'tm_signin=forged')).status, 400);
  assert.equal(exchanges.length, 0);
});

for (const [name, change] of [
  ['an unverified email', { email_verified: false }],
  ['a token issued to another app', { aud: 'someone-else.apps.googleusercontent.com' }],
  ['an expired token', { exp: Math.floor(Date.now() / 1000) - 10 }],
  ['a token from another issuer', { iss: 'https://evil.example.com' }]
]) {
  test(`${name} creates no account`, async (t) => {
    const { get, hub } = await setup(t, { ...validClaims(), ...change });
    const { state, cookie } = await startSignIn(get);
    const response = await get(`/accounts/google/callback?state=${state}&code=abc`, cookie);
    assert.equal(response.status, 403);
    assert.doesNotMatch(await response.text(), /tmk_/);
    assert.equal(hub.tenantForRequest(/** @type {any} */ ({ headers: {} })), undefined);
  });
}

test('the sign-in settings must all be present', () => {
  assert.throws(() => createGoogleSignIn({ clientId: CLIENT_ID, clientSecret: '', publicUrl: PUBLIC_URL, createTenant() { return { tenantId: '', email: '', key: '' }; } }), /TOKEN_MONITOR_GOOGLE_CLIENT_SECRET/);
  assert.throws(() => createGoogleSignIn({ clientId: CLIENT_ID, clientSecret: 's', publicUrl: 'not a url', createTenant() { return { tenantId: '', email: '', key: '' }; } }), /TOKEN_MONITOR_PUBLIC_URL/);
});
