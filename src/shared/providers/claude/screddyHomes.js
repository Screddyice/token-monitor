'use strict';

// Screddy's IDE runs Claude sessions under its own config homes (a provider
// instance's `homePath`, or a usage account's), not only the process-wide
// CLAUDE_CONFIG_DIR. Those transcripts never reach the default Claude root, so
// their usage went uncounted. This reads the IDE's settings for those homes and
// returns each one's `projects` directory for Tokscale's extra roots. Tokscale
// dedupes Claude messages across roots, and the main config dir is skipped, so
// a home that is also the main one is never counted twice.

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { resolveClaudeConfigDir } = require('./paths');

function screddySettingsPath(homeDir) {
  return path.join(homeDir, '.screddys-ide', 'userdata', 'settings.json');
}

function expandHome(value, homeDir) {
  const text = typeof value === 'string' ? value.trim() : '';
  if (!text) return '';
  if (text === '~') return homeDir;
  if (text.startsWith('~/')) return path.join(homeDir, text.slice(2));
  return path.isAbsolute(text) ? text : '';
}

function realDir(dir, fsImpl) {
  try { return fsImpl.realpathSync(dir); } catch (_) { return path.resolve(dir); }
}

function isClaudeInstance(id, instance) {
  const label = [id, instance?.driver, instance?.provider, instance?.kind, instance?.type]
    .filter((part) => typeof part === 'string').join(' ');
  return /claude/i.test(label);
}

// Candidate Claude config homes named in Screddy's IDE settings, in settings order.
function screddyClaudeHomes(settings, homeDir) {
  if (!settings || typeof settings !== 'object') return [];
  const homes = [];
  for (const [id, instance] of Object.entries(settings.providerInstances || {})) {
    if (instance && typeof instance === 'object' && isClaudeInstance(id, instance)) {
      homes.push(expandHome(instance.config?.homePath, homeDir));
    }
  }
  for (const account of Object.values(settings.usageAccounts || {})) {
    if (account && typeof account === 'object') homes.push(expandHome(account.homePath, homeDir));
  }
  return homes.filter(Boolean);
}

// `projects` directories of Screddy's Claude homes that exist and are not the
// main Claude config dir.
function screddyClaudeProjectDirs({ homeDir = os.homedir(), env = process.env, fs: fsImpl = fs } = {}) {
  let settings;
  try { settings = JSON.parse(fsImpl.readFileSync(screddySettingsPath(homeDir), 'utf8')); } catch (_) { return []; }
  const main = realDir(resolveClaudeConfigDir({ env, homeDir }), fsImpl);
  const seen = new Set([main]);
  const dirs = [];
  for (const home of screddyClaudeHomes(settings, homeDir)) {
    const real = realDir(home, fsImpl);
    if (seen.has(real)) continue;
    seen.add(real);
    const projects = path.join(home, 'projects');
    // TOKSCALE_EXTRA_DIRS is comma-separated with no escaping.
    if (projects.includes(',')) continue;
    try { if (!fsImpl.statSync(projects).isDirectory()) continue; } catch (_) { continue; }
    dirs.push(projects);
  }
  return dirs;
}

// Adds automatic Claude roots to normalized custom scan paths without
// persisting them; a root the user already chose is not repeated.
function withExtraClaudeRoots(customScanPaths, dirs, limit = Infinity) {
  if (!Array.isArray(dirs) || dirs.length === 0) return customScanPaths;
  const current = Array.isArray(customScanPaths?.claude) ? customScanPaths.claude : [];
  const merged = [...current];
  for (const dir of dirs) {
    if (typeof dir === 'string' && dir && !merged.includes(dir) && merged.length < limit) merged.push(dir);
  }
  if (merged.length === current.length) return customScanPaths;
  return { ...customScanPaths, claude: merged };
}

module.exports = { screddyClaudeHomes, screddyClaudeProjectDirs, withExtraClaudeRoots };
