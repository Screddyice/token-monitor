'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

const { screddyClaudeHomes, screddyClaudeProjectDirs, withExtraClaudeRoots } = require('../../src/shared/providers/claude/screddyHomes');
const { usageConfigFromSettings } = require('../../src/electron/runtimeConfig');
const { tokscaleExtraDirsEnv } = require('../../src/shared/customScanPaths');

function home(t, settings) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'screddy-homes-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  if (settings) {
    fs.mkdirSync(path.join(dir, '.screddys-ide', 'userdata'), { recursive: true });
    fs.writeFileSync(path.join(dir, '.screddys-ide', 'userdata', 'settings.json'), JSON.stringify(settings));
  }
  return dir;
}

const SETTINGS = {
  providerInstances: {
    claudeAgent: { driver: 'claudeAgent', config: { homePath: '~/.claude-alt' } },
    codex: { driver: 'codex', config: { homePath: '~/.codex-alt' } }
  },
  usageAccounts: { team: { homePath: '~/team-context' } }
};

test('Claude homes come from Claude provider instances and usage accounts only', () => {
  assert.deepEqual(screddyClaudeHomes(SETTINGS, '/h'), [
    path.join('/h', '.claude-alt'),
    path.join('/h', 'team-context')
  ]);
  assert.deepEqual(screddyClaudeHomes(null, '/h'), []);
});

test('the main Claude config dir and missing homes are skipped', (t) => {
  const dir = home(t, SETTINGS);
  fs.mkdirSync(path.join(dir, '.claude-alt', 'projects'), { recursive: true });
  fs.mkdirSync(path.join(dir, 'team-context', 'projects'), { recursive: true });
  const env = { CLAUDE_CONFIG_DIR: path.join(dir, 'team-context') };
  assert.deepEqual(screddyClaudeProjectDirs({ homeDir: dir, env }), [path.join(dir, '.claude-alt', 'projects')]);
  // Without the env override the default ~/.claude is main, so both homes count.
  assert.deepEqual(screddyClaudeProjectDirs({ homeDir: dir, env: {} }), [
    path.join(dir, '.claude-alt', 'projects'),
    path.join(dir, 'team-context', 'projects')
  ]);
  fs.rmSync(path.join(dir, '.claude-alt'), { recursive: true });
  assert.deepEqual(screddyClaudeProjectDirs({ homeDir: dir, env }), []);
});

test('no Screddy settings means no extra roots', (t) => {
  assert.deepEqual(screddyClaudeProjectDirs({ homeDir: home(t, null), env: {} }), []);
});

test('extra roots merge without duplicating a user-chosen root', () => {
  const user = { claude: ['/x/projects'], codex: ['/c'] };
  assert.deepEqual(withExtraClaudeRoots(user, ['/x/projects', '/y/projects']), { claude: ['/x/projects', '/y/projects'], codex: ['/c'] });
  assert.equal(withExtraClaudeRoots(user, []), user);
  assert.deepEqual(withExtraClaudeRoots({}, ['/y/projects'], 1), { claude: ['/y/projects'] });
});

test('usage config forwards Screddy Claude roots to Tokscale extra dirs', () => {
  const config = usageConfigFromSettings({ customScanPaths: {} }, { extraClaudeProjectDirs: ['/h/.claude-alt/projects'] });
  assert.deepEqual(config.customScanPaths, { claude: ['/h/.claude-alt/projects'] });
  assert.equal(tokscaleExtraDirsEnv(config.customScanPaths, '', { platform: 'darwin' }), 'claude:/h/.claude-alt/projects');
  assert.deepEqual(usageConfigFromSettings({}, {}).customScanPaths, {});
});
