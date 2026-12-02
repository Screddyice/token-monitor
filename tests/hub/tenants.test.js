'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createTenantHub } = require('../../src/hub/tenants');

function tempDir(t) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'tm-tenants-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  return directory;
}

async function started(t, options) {
  const hub = createTenantHub({ port: 0, host: '127.0.0.1', logger: /** @type {Console} */ (/** @type {unknown} */ ({ error() {}, log() {} })), ...options });
  await hub.start();
  t.after(() => hub.stop());
  const base = `http://127.0.0.1:${hub.server.address().port}`;
  const call = (key, method, route, body) => fetch(base + route, {
    method,
    headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json' },
    ...(body ? { body: JSON.stringify(body) } : {})
  });
  return { hub, base, call };
}

test('each account sees only the devices that reported with its own key', async (t) => {
  const directory = tempDir(t);
  const { hub, call } = await started(t, { dataDir: directory });
  const alice = hub.createTenant('Alice@Example.com');
  const bob = hub.createTenant('bob@example.com');
  assert.notEqual(alice.key, bob.key);

  assert.equal((await call(alice.key, 'POST', '/api/ingest', { deviceId: 'alice-mac', today: { totalTokens: 5 } })).status, 200);
  assert.equal((await call(bob.key, 'POST', '/api/ingest', { deviceId: 'bob-vm', today: { totalTokens: 7 } })).status, 200);

  const aliceDevices = (await (await call(alice.key, 'GET', '/api/devices')).json()).devices.map((device) => device.deviceId);
  const bobDevices = (await (await call(bob.key, 'GET', '/api/devices')).json()).devices.map((device) => device.deviceId);
  assert.deepEqual(aliceDevices, ['alice-mac']);
  assert.deepEqual(bobDevices, ['bob-vm']);

  // Bob cannot delete Alice's device by naming it: his request only reaches his own space.
  await call(bob.key, 'DELETE', '/api/devices/alice-mac');
  assert.deepEqual((await (await call(alice.key, 'GET', '/api/devices')).json()).devices.map((d) => d.deviceId), ['alice-mac']);

  assert.equal((await call('not-a-key', 'GET', '/api/devices')).status, 401);
  assert.equal((await call('', 'GET', '/api/devices')).status, 401);
});

test('the same Google account keeps one space, and a new key replaces the old one', async (t) => {
  const directory = tempDir(t);
  const { hub, call } = await started(t, { dataDir: directory });
  const first = hub.createTenant('carol@example.com');
  await call(first.key, 'POST', '/api/ingest', { deviceId: 'carol-mac', today: { totalTokens: 1 } });
  const again = hub.createTenant('CAROL@example.com');
  assert.equal(again.tenantId, first.tenantId);
  assert.equal((await call(first.key, 'GET', '/api/devices')).status, 401);
  assert.deepEqual((await (await call(again.key, 'GET', '/api/devices')).json()).devices.map((d) => d.deviceId), ['carol-mac']);
});

test('the old shared secret keeps reaching the owner account and its existing data, across restarts', async (t) => {
  const directory = tempDir(t);
  const legacyDataFile = path.join(directory, 'devices.json');
  fs.writeFileSync(legacyDataFile, JSON.stringify({ version: 1, devices: { 'old-mac': { deviceId: 'old-mac', today: { totalTokens: 9 } } } }));
  const options = { dataDir: directory, legacySecret: 'shh', ownerEmail: 'owner@example.com', legacyDataFile };

  const first = await started(t, options);
  assert.deepEqual((await (await first.call('shh', 'GET', '/api/devices')).json()).devices.map((d) => d.deviceId), ['old-mac']);
  const owner = first.hub.createTenant('owner@example.com');
  assert.deepEqual((await (await first.call(owner.key, 'GET', '/api/devices')).json()).devices.map((d) => d.deviceId), ['old-mac']);
  await first.hub.stop();

  const second = await started(t, options);
  assert.equal((await second.call(owner.key, 'GET', '/api/devices')).status, 200);
  assert.equal((await second.call('shh', 'GET', '/api/devices')).status, 200);
  const registry = fs.readFileSync(path.join(directory, 'tenants.json'), 'utf8');
  assert.ok(!registry.includes(owner.key) && !registry.includes('shh'), 'keys are stored only as hashes');
});

test('health stays public and says a key is required', async (t) => {
  const { base } = await started(t, { dataDir: tempDir(t) });
  const health = await (await fetch(base + '/api/health')).json();
  assert.equal(health.ok, true);
  assert.equal(health.secretRequired, true);
  assert.equal(health.role, 'hub');
});
