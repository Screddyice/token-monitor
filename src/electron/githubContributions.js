// @ts-check
'use strict';

const { execFile } = require('node:child_process');
const fs = require('node:fs');
const { writePrivateJsonAtomic } = require('../shared/credentialStore');

const GITHUB_GRAPHQL = 'https://api.github.com/graphql';
const REQUEST_TIMEOUT_MS = 15 * 1000;
const REFRESH_INTERVAL_MS = 20 * 60 * 1000;
const FOCUS_MIN_GAP_MS = 60 * 1000;
const CACHE_VERSION = 1;
const GITHUB_CONNECT_HINT = 'Connect GitHub (gh auth login)';
const GITHUB_UNAVAILABLE = 'GitHub contributions are unavailable.';

const CALENDAR_FIELDS = `contributionsCollection {
            contributionCalendar {
              totalContributions
              weeks {
                contributionDays {
                  date
                  contributionCount
                  contributionLevel
                  color
                }
              }
            }
          }`;

const USER_QUERY = `query($login: String!) {
        user(login: $login) {
          login
          ${CALENDAR_FIELDS}
        }
      }`;

const VIEWER_QUERY = `query {
        viewer {
          login
          ${CALENDAR_FIELDS}
        }
      }`;

const LEVELS = {
  NONE: 0,
  FIRST_QUARTILE: 1,
  SECOND_QUARTILE: 2,
  THIRD_QUARTILE: 3,
  FOURTH_QUARTILE: 4
};

/**
 * @param {unknown} value
 * @returns {string}
 */
function cleanToken(value) {
  const token = String(value || '').trim();
  if (!token || /[\r\n]/.test(token)) return '';
  return token;
}

/**
 * GitHub logins are 1–39 characters, alphanumeric or inner hyphens.
 * An empty string means the authenticated user.
 * @param {unknown} value
 * @returns {string}
 */
function normalizeGithubLogin(value) {
  const login = String(value || '').trim();
  if (!login) return '';
  return /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,37}[A-Za-z0-9])?$/.test(login) ? login : '';
}

/**
 * @param {unknown} value
 * @returns {'github' | 'tokens'}
 */
function normalizeActivityGraph(value) {
  return value === 'tokens' ? 'tokens' : 'github';
}

/**
 * @param {unknown} level
 * @returns {number}
 */
function mapContributionLevel(level) {
  if (typeof level !== 'string' || !Object.prototype.hasOwnProperty.call(LEVELS, level)) return 0;
  return LEVELS[/** @type {keyof typeof LEVELS} */ (level)];
}

/**
 * @param {unknown} value
 * @returns {string}
 */
function mapColor(value) {
  return typeof value === 'string' && /^#[0-9a-fA-F]{6}$/.test(value) ? value : '';
}

/**
 * @param {unknown} value
 * @returns {number}
 */
function mapCount(value) {
  const count = Number(value);
  return Number.isFinite(count) && count > 0 ? Math.round(count) : 0;
}

/**
 * @param {unknown} payload
 * @returns {{ login: string, totalContributions: number, days: Array<{ date: string, count: number, level: number, color: string }> } | null}
 */
function calendarFromGraphql(payload) {
  const root = payload && typeof payload === 'object' ? /** @type {Record<string, unknown>} */ (payload) : null;
  const data = root && root.data && typeof root.data === 'object' ? /** @type {Record<string, unknown>} */ (root.data) : null;
  const owner = data && (data.user || data.viewer);
  if (!owner || typeof owner !== 'object') return null;
  const collection = /** @type {Record<string, unknown>} */ (owner).contributionsCollection;
  const calendar = collection && typeof collection === 'object'
    ? /** @type {Record<string, unknown>} */ (collection).contributionCalendar
    : null;
  if (!calendar || typeof calendar !== 'object') return null;
  const weeks = /** @type {Record<string, unknown>} */ (calendar).weeks;
  if (!Array.isArray(weeks)) return null;
  /** @type {Array<{ date: string, count: number, level: number, color: string }>} */
  const days = [];
  for (const week of weeks) {
    const contributionDays = week && typeof week === 'object'
      ? /** @type {Record<string, unknown>} */ (week).contributionDays
      : null;
    if (!Array.isArray(contributionDays)) continue;
    for (const day of contributionDays) {
      if (!day || typeof day !== 'object') continue;
      const record = /** @type {Record<string, unknown>} */ (day);
      const date = String(record.date || '').slice(0, 10);
      if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) continue;
      days.push({
        date,
        count: mapCount(record.contributionCount),
        level: mapContributionLevel(record.contributionLevel),
        color: mapColor(record.color)
      });
    }
  }
  const reported = Number(/** @type {Record<string, unknown>} */ (calendar).totalContributions);
  const totalContributions = Number.isFinite(reported) && reported >= 0
    ? Math.round(reported)
    : days.reduce((sum, day) => sum + day.count, 0);
  const login = typeof /** @type {Record<string, unknown>} */ (owner).login === 'string'
    ? /** @type {string} */ (/** @type {Record<string, unknown>} */ (owner).login)
    : '';
  return { login, totalContributions, days };
}

/**
 * Prefer GITHUB_TOKEN, then GH_TOKEN, then `gh auth token`.
 * The return value is the secret. Callers must not log, persist, or return it.
 * @param {{ env?: NodeJS.ProcessEnv, execFileImpl?: typeof execFile }} [options]
 * @returns {Promise<string>}
 */
function resolveGithubToken(options = {}) {
  const env = options.env || process.env;
  const fromEnv = cleanToken(env.GITHUB_TOKEN) || cleanToken(env.GH_TOKEN);
  if (fromEnv) return Promise.resolve(fromEnv);
  const execFileImpl = options.execFileImpl || execFile;
  return new Promise((resolve) => {
    let settled = false;
    const finish = (/** @type {unknown} */ value) => {
      if (settled) return;
      settled = true;
      resolve(cleanToken(value));
    };
    try {
      execFileImpl('gh', ['auth', 'token'], {
        encoding: 'utf8',
        timeout: 5000,
        windowsHide: true,
        maxBuffer: 8 * 1024
      }, (error, stdout) => finish(error ? '' : stdout));
    } catch {
      finish('');
    }
  });
}

/**
 * @param {unknown} value
 * @returns {{ version: number, configuredLogin: string, login: string, totalContributions: number, days: Array<{ date: string, count: number, level: number, color: string }>, fetchedAt: string } | null}
 */
function cacheFromDisk(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const record = /** @type {Record<string, unknown>} */ (value);
  if (record.version !== CACHE_VERSION || !Array.isArray(record.days)) return null;
  const calendar = calendarFromGraphql({
    data: {
      user: {
        login: record.login,
        contributionsCollection: {
          contributionCalendar: {
            totalContributions: record.totalContributions,
            weeks: [{ contributionDays: record.days.map((day) => {
              const row = day && typeof day === 'object' ? /** @type {Record<string, unknown>} */ (day) : {};
              return {
                date: row.date,
                contributionCount: row.count,
                contributionLevel: Object.keys(LEVELS).find((name) => LEVELS[/** @type {keyof typeof LEVELS} */ (name)] === row.level) || 'NONE',
                color: row.color
              };
            }) }]
          }
        }
      }
    }
  });
  if (!calendar) return null;
  const fetchedAt = typeof record.fetchedAt === 'string' ? record.fetchedAt : '';
  if (!fetchedAt) return null;
  return {
    version: CACHE_VERSION,
    configuredLogin: normalizeGithubLogin(record.configuredLogin),
    login: calendar.login,
    totalContributions: calendar.totalContributions,
    days: calendar.days,
    fetchedAt
  };
}

/**
 * @param {{
 *   cachePath?: string,
 *   fetchImpl?: typeof fetch,
 *   execFileImpl?: typeof execFile,
 *   env?: NodeJS.ProcessEnv,
 *   now?: () => number,
 *   setIntervalImpl?: typeof setInterval,
 *   clearIntervalImpl?: typeof clearInterval,
 *   intervalMs?: number,
 *   focusMinGapMs?: number,
 *   readJson?: (file: string) => unknown,
 *   writeJson?: (file: string, value: unknown) => void,
 *   userAgent?: string,
 *   login?: string,
 *   onUpdate?: (snapshot: ContributionSnapshot) => void
 * }} [options]
 */
function createGithubContributions(options = {}) {
  const cachePath = options.cachePath || '';
  const fetchImpl = options.fetchImpl || fetch;
  const execFileImpl = options.execFileImpl || execFile;
  const env = options.env || process.env;
  const now = options.now || Date.now;
  const setIntervalImpl = options.setIntervalImpl || setInterval;
  const clearIntervalImpl = options.clearIntervalImpl || clearInterval;
  const intervalMs = options.intervalMs || REFRESH_INTERVAL_MS;
  const focusMinGapMs = options.focusMinGapMs ?? FOCUS_MIN_GAP_MS;
  const readJson = options.readJson || ((file) => JSON.parse(fs.readFileSync(file, 'utf8')));
  const writeJson = options.writeJson || ((file, value) => writePrivateJsonAtomic(file, value));
  const userAgent = options.userAgent || 'token-monitor';
  const onUpdate = options.onUpdate;

  let configuredLogin = normalizeGithubLogin(options.login);
  /** @type {ReturnType<typeof cacheFromDisk> & { stale?: boolean } | null} */
  let cache = null;
  /** @type {'loading' | 'ready' | 'unauthenticated' | 'unavailable'} */
  let lastStatus = 'loading';
  let lastAttemptAt = 0;
  let generation = 0;
  /** @type {Promise<ContributionSnapshot> | null} */
  let pending = null;
  /** @type {string | null} */
  let pendingLogin = null;
  /** @type {ReturnType<typeof setInterval> | null} */
  let timer = null;

  function loadCache() {
    if (!cachePath) return;
    try {
      const stored = cacheFromDisk(readJson(cachePath));
      if (!stored || stored.configuredLogin !== configuredLogin) return;
      cache = stored;
      lastStatus = 'ready';
    } catch {
      cache = null;
    }
  }

  function storeCache() {
    if (!cachePath || !cache) return;
    try {
      writeJson(cachePath, {
        version: CACHE_VERSION,
        configuredLogin: cache.configuredLogin,
        login: cache.login,
        totalContributions: cache.totalContributions,
        days: cache.days,
        fetchedAt: cache.fetchedAt
      });
    } catch {
      // The in-memory calendar still renders. The token is not part of this record.
    }
  }

  /** @returns {ContributionSnapshot} */
  function snapshot() {
    if (cache && lastStatus === 'ready') {
      return {
        status: 'ready',
        configuredLogin: cache.configuredLogin,
        login: cache.login,
        totalContributions: cache.totalContributions,
        days: cache.days.map((day) => ({ ...day })),
        fetchedAt: cache.fetchedAt,
        stale: cache.stale === true,
        message: ''
      };
    }
    if (lastStatus === 'unauthenticated') {
      return emptySnapshot('unauthenticated', GITHUB_CONNECT_HINT);
    }
    if (lastStatus === 'unavailable') {
      return emptySnapshot('unavailable', GITHUB_UNAVAILABLE);
    }
    return emptySnapshot('loading', '');
  }

  /**
   * @param {'loading' | 'unauthenticated' | 'unavailable'} status
   * @param {string} message
   * @returns {ContributionSnapshot}
   */
  function emptySnapshot(status, message) {
    return {
      status,
      configuredLogin,
      login: '',
      totalContributions: 0,
      days: [],
      fetchedAt: null,
      stale: false,
      message
    };
  }

  function publish() {
    const next = snapshot();
    onUpdate?.(next);
    return next;
  }

  /**
   * @param {string} token
   * @param {string} login
   */
  async function fetchCalendar(token, login) {
    const controller = new AbortController();
    const timerId = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
    try {
      const response = await fetchImpl(GITHUB_GRAPHQL, {
        method: 'POST',
        signal: controller.signal,
        headers: {
          accept: 'application/json',
          authorization: `Bearer ${token}`,
          'content-type': 'application/json',
          'user-agent': userAgent
        },
        body: JSON.stringify(login
          ? { query: USER_QUERY, variables: { login } }
          : { query: VIEWER_QUERY })
      });
      if (!response.ok) throw new Error(`github-http-${response.status}`);
      const calendar = calendarFromGraphql(await response.json());
      if (!calendar) throw new Error('github-calendar-missing');
      return calendar;
    } finally {
      clearTimeout(timerId);
    }
  }

  /**
   * @param {number} ticket
   * @param {string} login
   */
  async function doRefresh(ticket, login) {
    lastAttemptAt = now();
    try {
      const token = await resolveGithubToken({ env, execFileImpl });
      if (ticket !== generation) return snapshot();
      if (!token) {
        if (cache) {
          cache.stale = true;
          lastStatus = 'ready';
        } else {
          lastStatus = 'unauthenticated';
        }
        return publish();
      }
      const calendar = await fetchCalendar(token, login);
      if (ticket !== generation || login !== configuredLogin) return snapshot();
      cache = {
        version: CACHE_VERSION,
        configuredLogin: login,
        login: calendar.login,
        totalContributions: calendar.totalContributions,
        days: calendar.days,
        fetchedAt: new Date(now()).toISOString(),
        stale: false
      };
      lastStatus = 'ready';
      storeCache();
      return publish();
    } catch {
      if (ticket !== generation) return snapshot();
      if (cache && cache.configuredLogin === login) {
        cache.stale = true;
        lastStatus = 'ready';
      } else {
        cache = null;
        lastStatus = 'unavailable';
      }
      return publish();
    }
  }

  function refresh() {
    const login = configuredLogin;
    if (pending && pendingLogin === login) return pending;
    const ticket = ++generation;
    pendingLogin = login;
    const run = doRefresh(ticket, login).finally(() => {
      if (pending === run) {
        pending = null;
        pendingLogin = null;
      }
    });
    pending = run;
    return run;
  }

  /**
   * @param {unknown} login
   */
  function setLogin(login) {
    const next = normalizeGithubLogin(login);
    if (next === configuredLogin) return Promise.resolve(snapshot());
    configuredLogin = next;
    if (cache && cache.configuredLogin !== next) {
      cache = null;
      lastStatus = 'loading';
    }
    return refresh();
  }

  function noteFocus() {
    if (now() - lastAttemptAt < focusMinGapMs) return Promise.resolve(snapshot());
    return refresh();
  }

  function start() {
    if (!timer) {
      loadCache();
      timer = setIntervalImpl(() => { void refresh(); }, intervalMs);
      if (timer && typeof timer.unref === 'function') timer.unref();
      void refresh();
    }
    return snapshot();
  }

  function stop() {
    if (timer) clearIntervalImpl(timer);
    timer = null;
  }

  function get() {
    return snapshot();
  }

  return { get, refresh, setLogin, noteFocus, start, stop };
}

/**
 * @typedef {object} ContributionSnapshot
 * @property {'loading' | 'ready' | 'unauthenticated' | 'unavailable'} status
 * @property {string} configuredLogin
 * @property {string} login
 * @property {number} totalContributions
 * @property {Array<{ date: string, count: number, level: number, color: string }>} days
 * @property {string | null} fetchedAt
 * @property {boolean} stale
 * @property {string} message
 */

module.exports = {
  GITHUB_GRAPHQL,
  REFRESH_INTERVAL_MS,
  FOCUS_MIN_GAP_MS,
  GITHUB_CONNECT_HINT,
  GITHUB_UNAVAILABLE,
  USER_QUERY,
  VIEWER_QUERY,
  normalizeGithubLogin,
  normalizeActivityGraph,
  calendarFromGraphql,
  resolveGithubToken,
  createGithubContributions
};
