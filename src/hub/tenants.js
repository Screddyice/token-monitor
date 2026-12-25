// @ts-check
'use strict';
// A Node hub that keeps each account's devices apart. Every account gets its own
// hub (its own data file) and its own device key; a request reaches only the hub
// its key belongs to, so one account can never read or change another's devices.
const crypto = require('node:crypto');
const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const { createHub } = require('./server');
const { currentHubBuild } = require('../shared/hubBuildIdentity');
const { requestSecret, sendJson, sendText } = require('../shared/http');
const { readJson, writeJsonAtomic } = require('../shared/config');

const KEY_PREFIX = 'tmk_';

/** @param {string} value */
const sha256 = (value) => crypto.createHash('sha256').update(value, 'utf8').digest('hex');

/** @param {string} email */
function normalizeEmail(email) {
  const normalized = String(email || '').trim().toLowerCase();
  if (!/^[^\s@]+@[^\s@]+$/.test(normalized)) throw new Error('A valid email is required');
  return normalized;
}

/** @param {string} email */
const tenantIdFor = (email) => sha256(normalizeEmail(email)).slice(0, 24);

/**
 * @param {{
 *   dataDir: string,
 *   port?: number,
 *   host?: string,
 *   legacySecret?: string,
 *   ownerEmail?: string,
 *   legacyDataFile?: string,
 *   hubOptions?: Record<string, unknown>,
 *   logger?: Console,
 *   onRequest?: (req: http.IncomingMessage, res: http.ServerResponse, url: URL) => boolean | Promise<boolean>
 * }} options
 */
function createTenantHub({
  dataDir,
  port = 17321,
  host = '0.0.0.0',
  legacySecret = '',
  ownerEmail = '',
  legacyDataFile = '',
  hubOptions = {},
  logger = console,
  onRequest
}) {
  const registryFile = path.join(dataDir, 'tenants.json');
  /** @type {{ version: 1, tenants: Record<string, { email: string, keyHash: string | null, dataFile: string, createdAt: string }> }} */
  const registry = readJson(registryFile, null) || { version: 1, tenants: {} };
  if (!registry.tenants || typeof registry.tenants !== 'object') registry.tenants = {};
  const persistRegistry = () => writeJsonAtomic(registryFile, registry, 0);

  const ownerTenantId = ownerEmail ? tenantIdFor(ownerEmail) : '';
  if (legacySecret && !ownerTenantId) throw new Error('A legacy secret needs an owner email to attach its devices to');
  if (ownerTenantId && !registry.tenants[ownerTenantId]) {
    registry.tenants[ownerTenantId] = {
      email: normalizeEmail(ownerEmail),
      keyHash: null,
      dataFile: legacyDataFile || path.join(dataDir, 'tenants', `${ownerTenantId}.json`),
      createdAt: new Date().toISOString()
    };
    persistRegistry();
  }

  /** @type {Map<string, string>} key hash → tenant id */
  const byKeyHash = new Map();
  const indexKeys = () => {
    byKeyHash.clear();
    for (const [id, tenant] of Object.entries(registry.tenants)) if (tenant.keyHash) byKeyHash.set(tenant.keyHash, id);
    if (legacySecret) byKeyHash.set(sha256(legacySecret), ownerTenantId);
  };
  indexKeys();

  /** @type {Map<string, ReturnType<typeof createHub>>} */
  const hubs = new Map();
  /** @param {string} tenantId */
  function hubFor(tenantId) {
    let hub = hubs.get(tenantId);
    if (!hub) {
      fs.mkdirSync(path.dirname(registry.tenants[tenantId].dataFile), { recursive: true });
      // The router authenticates; the per-account hub never listens on its own.
      hub = createHub({ ...hubOptions, secret: '', dataFile: registry.tenants[tenantId].dataFile, logger });
      hubs.set(tenantId, hub);
    }
    return hub;
  }

  /**
   * Creates the account on first sign-in, or issues a fresh key for an existing
   * one; the previous key stops working. The key is returned once and stored only
   * as a hash.
   * @param {string} email
   */
  function createTenant(email) {
    const tenantId = tenantIdFor(email);
    const key = KEY_PREFIX + crypto.randomBytes(24).toString('base64url');
    const existing = registry.tenants[tenantId];
    registry.tenants[tenantId] = {
      email: normalizeEmail(email),
      keyHash: sha256(key),
      dataFile: existing?.dataFile || path.join(dataDir, 'tenants', `${tenantId}.json`),
      createdAt: existing?.createdAt || new Date().toISOString()
    };
    persistRegistry();
    indexKeys();
    return { tenantId, email: registry.tenants[tenantId].email, key };
  }

  /** @param {http.IncomingMessage} req */
  function tenantForRequest(req) {
    const key = requestSecret(req);
    return key ? byKeyHash.get(sha256(key)) : undefined;
  }

  const server = http.createServer((req, res) => {
    handle(req, res).catch((error) => {
      (logger.error || console.error)(error);
      if (!res.headersSent) sendJson(res, 500, { error: 'internal_error' });
    });
  });

  /** @param {http.IncomingMessage} req @param {http.ServerResponse} res */
  async function handle(req, res) {
    if (req.method === 'OPTIONS') return sendText(res, 204, '');
    const url = new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`);
    if (url.pathname === '/api/health') {
      return sendJson(res, 200, {
        ok: true,
        role: 'hub',
        runtime: 'node-hub',
        deployment: 'standalone',
        version: 1,
        hubBuild: currentHubBuild('node-hub'),
        secretRequired: true,
        now: new Date().toISOString()
      });
    }
    if (onRequest && (await onRequest(req, res, url))) return;
    const tenantId = tenantForRequest(req);
    if (!tenantId) return sendJson(res, 401, { error: 'unauthorized' });
    hubFor(tenantId).server.emit('request', req, res);
  }

  function start() {
    return new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(port, host, () => {
        server.off('error', reject);
        resolve(undefined);
      });
    });
  }

  async function stop() {
    await new Promise((resolve) => {
      server.close(() => resolve(undefined));
      server.closeAllConnections();
    });
    await Promise.all([...hubs.values()].map((hub) => hub.stop()));
    hubs.clear();
  }

  return { start, stop, server, createTenant, tenantForRequest };
}

module.exports = { createTenantHub, normalizeEmail };

if (require.main === module) {
  const { loadDotEnv, parseArgs, projectRoot } = require('../shared/config');
  loadDotEnv();
  /** @type {Record<string, string | undefined>} */
  const args = /** @type {any} */ (parseArgs(process.argv.slice(2)));
  const dataDir = String(args.dataDir || process.env.TOKEN_MONITOR_TENANT_DATA_DIR || path.join(projectRoot(), 'data'));
  const googleClientId = String(process.env.TOKEN_MONITOR_GOOGLE_CLIENT_ID || '').trim();
  /** @type {ReturnType<typeof createTenantHub> | undefined} */
  let hubRef;
  const onRequest = googleClientId
    ? require('./googleSignIn').createGoogleSignIn({
      clientId: googleClientId,
      clientSecret: String(process.env.TOKEN_MONITOR_GOOGLE_CLIENT_SECRET || '').trim(),
      publicUrl: String(process.env.TOKEN_MONITOR_PUBLIC_URL || '').trim(),
      createTenant: (email) => /** @type {ReturnType<typeof createTenantHub>} */ (hubRef).createTenant(email)
    })
    : undefined;
  const hub = hubRef = createTenantHub({
    onRequest,
    dataDir,
    port: Number(args.port || process.env.TOKEN_MONITOR_PORT || 17321),
    host: String(args.host || process.env.TOKEN_MONITOR_HOST || '0.0.0.0'),
    legacySecret: String(process.env.TOKEN_MONITOR_SECRET || '').trim(),
    ownerEmail: String(args.ownerEmail || process.env.TOKEN_MONITOR_OWNER_EMAIL || '').trim(),
    legacyDataFile: String(process.env.TOKEN_MONITOR_DATA_FILE || path.join(dataDir, 'devices.json'))
  });
  for (const signal of ['SIGINT', 'SIGTERM']) process.once(signal, () => { hub.stop().catch((error) => { console.error(error); process.exitCode = 1; }); });
  hub.start().then(() => {
    const address = hub.server.address();
    console.log(`Token Monitor multi-account hub listening on port ${typeof address === 'object' && address ? address.port : ''}`);
  }).catch((error) => {
    console.error(`Hub failed to start: ${error.message}`);
    process.exit(1);
  });
}
