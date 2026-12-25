// @ts-check
'use strict';
// Self-serve accounts for the multi-account hub: a person signs in with Google,
// the hub creates (or re-keys) their account and shows the device key once.
const crypto = require('node:crypto');
const { sendText } = require('../shared/http');

const GOOGLE_AUTH_URL = 'https://accounts.google.com/o/oauth2/v2/auth';
const GOOGLE_TOKEN_URL = 'https://oauth2.googleapis.com/token';
const GOOGLE_ISSUERS = new Set(['accounts.google.com', 'https://accounts.google.com']);
const STATE_COOKIE = 'tm_signin';
const STATE_TTL_MS = 10 * 60_000;
const MAX_PENDING_STATES = 1000;

/** @param {unknown} value */
const escapeHtml = (value) => String(value).replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

/** @param {string} title @param {string} body */
const page = (title, body) => `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>${escapeHtml(title)}</title><style>body{font:16px/1.5 system-ui,sans-serif;max-width:40rem;margin:3rem auto;padding:0 1rem;color:#1d1d1f}code,pre{background:#f2f2f2;border-radius:6px;padding:.15rem .35rem;word-break:break-all}pre{padding:.75rem;white-space:pre-wrap}a.button{display:inline-block;background:#1a73e8;color:#fff;padding:.6rem 1rem;border-radius:6px;text-decoration:none}</style></head><body>${body}</body></html>`;

/** @param {string} header @param {string} name */
function cookieValue(header, name) {
  for (const part of String(header || '').split(';')) {
    const [key, ...rest] = part.trim().split('=');
    if (key === name) return rest.join('=');
  }
  return '';
}

/**
 * @param {{
 *   clientId: string,
 *   clientSecret: string,
 *   publicUrl: string,
 *   createTenant: (email: string) => { tenantId: string, email: string, key: string },
 *   fetchImpl?: typeof fetch,
 *   now?: () => number
 * }} options
 */
function createGoogleSignIn({ clientId, clientSecret, publicUrl, createTenant, fetchImpl = fetch, now = Date.now }) {
  if (!clientId) throw new Error('TOKEN_MONITOR_GOOGLE_CLIENT_ID is required for Google sign-in');
  if (!clientSecret) throw new Error('TOKEN_MONITOR_GOOGLE_CLIENT_SECRET is required for Google sign-in');
  let base;
  try {
    base = new URL(publicUrl);
  } catch {
    throw new Error('TOKEN_MONITOR_PUBLIC_URL must be the hub\'s public https address, such as https://example.com/token-hub');
  }
  const hubUrl = base.href.replace(/\/$/, '');
  const redirectUri = `${hubUrl}/accounts/google/callback`;
  const secureCookie = base.protocol === 'https:' ? '; Secure' : '';
  const cookiePath = `${base.pathname.replace(/\/$/, '')}/accounts/google`;
  /** @type {Map<string, number>} state → expiry */
  const pending = new Map();

  /** @param {import('node:http').ServerResponse} res @param {number} status @param {string} title @param {string} body */
  const html = (res, status, title, body) => sendText(res, status, page(title, body), 'text/html; charset=utf-8');

  /** @param {string} code */
  async function verifiedEmail(code) {
    const response = await fetchImpl(GOOGLE_TOKEN_URL, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ code, client_id: clientId, client_secret: clientSecret, redirect_uri: redirectUri, grant_type: 'authorization_code' }).toString()
    });
    if (!response.ok) throw Object.assign(new Error('Google did not accept the sign-in'), { status: 502 });
    const { id_token: token } = /** @type {{ id_token?: string }} */ (await response.json());
    // The ID token came straight from Google's token endpoint over TLS, so its
    // signature needs no separate check; its claims still must name this app.
    const claims = JSON.parse(Buffer.from(String(token || '').split('.')[1] || '', 'base64url').toString('utf8') || '{}');
    const valid = claims.aud === clientId
      && GOOGLE_ISSUERS.has(claims.iss)
      && Number(claims.exp) * 1000 > now()
      && claims.email_verified === true
      && typeof claims.email === 'string';
    if (!valid) throw Object.assign(new Error('Google did not confirm a verified email for this app'), { status: 403 });
    return claims.email;
  }

  /**
   * @param {import('node:http').IncomingMessage} req
   * @param {import('node:http').ServerResponse} res
   * @param {URL} url
   */
  return async function onRequest(req, res, url) {
    if (req.method !== 'GET') return false;
    if (url.pathname === '/accounts') {
      html(res, 200, 'Token Monitor hub', `<h1>Token Monitor hub</h1><p>Sign in to get your own private space on this hub and a device key for Token Monitor and its headless agent.</p><p>Signing in again gives you a new key, and the old one stops working.</p><p><a class="button" href="${escapeHtml(hubUrl)}/accounts/google">Sign in with Google</a></p>`);
      return true;
    }
    if (url.pathname === '/accounts/google') {
      const at = now();
      for (const [state, expires] of pending) if (expires <= at) pending.delete(state);
      while (pending.size >= MAX_PENDING_STATES) pending.delete(/** @type {string} */ (pending.keys().next().value));
      const state = crypto.randomBytes(24).toString('base64url');
      pending.set(state, at + STATE_TTL_MS);
      const target = new URL(GOOGLE_AUTH_URL);
      target.search = new URLSearchParams({ client_id: clientId, redirect_uri: redirectUri, response_type: 'code', scope: 'openid email', state, prompt: 'select_account' }).toString();
      res.writeHead(302, {
        location: target.href,
        'set-cookie': `${STATE_COOKIE}=${state}; Path=${cookiePath}; Max-Age=${STATE_TTL_MS / 1000}; HttpOnly; SameSite=Lax${secureCookie}`,
        'cache-control': 'no-store'
      });
      res.end();
      return true;
    }
    if (url.pathname === '/accounts/google/callback') {
      const state = url.searchParams.get('state') || '';
      const expires = pending.get(state);
      pending.delete(state);
      const fromBrowser = cookieValue(String(req.headers.cookie || ''), STATE_COOKIE);
      if (!state || !expires || expires <= now() || fromBrowser !== state || !url.searchParams.get('code')) {
        html(res, 400, 'Sign-in expired', `<h1>That sign-in link has expired</h1><p><a href="${escapeHtml(hubUrl)}/accounts">Start again</a>.</p>`);
        return true;
      }
      let email;
      try {
        email = await verifiedEmail(url.searchParams.get('code') || '');
      } catch (error) {
        const status = /** @type {{ status?: number }} */ (error).status || 502;
        html(res, status, 'Sign-in failed', `<h1>Sign-in failed</h1><p>${escapeHtml(/** @type {Error} */ (error).message)}.</p><p><a href="${escapeHtml(hubUrl)}/accounts">Try again</a>.</p>`);
        return true;
      }
      const { email: account, key } = createTenant(email);
      html(res, 200, 'Your device key', `<h1>Signed in as ${escapeHtml(account)}</h1><p>This is your device key. It is shown only once; signing in again replaces it.</p><pre>${escapeHtml(key)}</pre><h2>Token Monitor app</h2><p>Settings → Multi-device Sync → Connect to a hub. Hub URL <code>${escapeHtml(hubUrl)}</code>, secret: the key above.</p><h2>Headless agent (servers and cloud sandboxes)</h2><pre>TOKEN_MONITOR_HUB_URL=${escapeHtml(hubUrl)}\nTOKEN_MONITOR_SECRET=${escapeHtml(key)}\nnpm run agent</pre>`);
      return true;
    }
    return false;
  };
}

module.exports = { createGoogleSignIn };
