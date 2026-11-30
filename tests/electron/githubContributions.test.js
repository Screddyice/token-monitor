'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

const github = require('../../src/electron/githubContributions');
const graph = require('../../src/electron/renderer/contributionGraph');

const SECRET = 'ghs_test_secret_do_not_log';

function calendarPayload(ownerKey, days, total) {
  return {
    data: {
      [ownerKey]: {
        login: 'Screddyice',
        contributionsCollection: {
          contributionCalendar: {
            totalContributions: total,
            weeks: [{ contributionDays: days }]
          }
        }
      }
    }
  };
}

test('GraphQL calendar days keep GitHub contributionLevel instead of a local quartile', () => {
  const parsed = github.calendarFromGraphql(calendarPayload('user', [
    { date: '2026-11-29', contributionCount: 100, contributionLevel: 'FIRST_QUARTILE', color: '#9be9a8' },
    { date: '2026-11-30', contributionCount: 1, contributionLevel: 'FOURTH_QUARTILE', color: '#216e39' },
    { date: 'not-a-day', contributionCount: 9, contributionLevel: 'FOURTH_QUARTILE', color: '#216e39' }
  ], 42));
  assert.equal(parsed.login, 'Screddyice');
  assert.equal(parsed.totalContributions, 42);
  assert.deepEqual(parsed.days.map((day) => [day.date, day.count, day.level]), [
    ['2026-11-29', 100, 1],
    ['2026-11-30', 1, 4]
  ]);
  const model = graph.githubContributionGraph(parsed);
  const cells = model.cells.filter((cell) => cell.tokens > 0);
  assert.deepEqual(cells.map((cell) => [cell.date, cell.level]), [
    ['2026-11-29', 1],
    ['2026-11-30', 4]
  ]);
  assert.equal(model.summary, '42 contributions in the last year');
  assert.match(model.tableHtml, /data-level="1"/);
  assert.match(model.tableHtml, /data-tip="100 contributions on November 29th\."/);
  assert.match(model.tableHtml, /data-tip="1 contribution on November 30th\."/);
  assert.doesNotMatch(model.tableHtml, /#9be9a8/);
  const thresholds = graph.quartileThresholds([1, 100]);
  assert.notEqual(graph.contributionLevel(100, thresholds), 1);
});

test('viewer and user payloads share one calendar shape', () => {
  const days = [{ date: '2026-11-29', contributionCount: 0, contributionLevel: 'NONE', color: '#ebedf0' }];
  const fromUser = github.calendarFromGraphql(calendarPayload('user', days, 0));
  const fromViewer = github.calendarFromGraphql(calendarPayload('viewer', days, 0));
  assert.equal(fromViewer.totalContributions, 0);
  assert.deepEqual(fromViewer.days, fromUser.days);
  assert.equal(github.calendarFromGraphql({ data: { user: null }, errors: [{ message: 'nope' }] }), null);
  assert.equal(graph.githubContributionTooltip(0, '2026-11-29'), 'No contributions on November 29th.');
  assert.equal(graph.githubContributionSummary(1), '1 contribution in the last year');
  assert.equal(graph.githubContributionSummary(1145), '1,145 contributions in the last year');
});

test('a recorded GitHub response maps Screddyice day for day', () => {
  const payload = JSON.parse(fs.readFileSync(path.join(__dirname, 'fixtures/screddyice-contributions.json'), 'utf8'));
  const parsed = github.calendarFromGraphql(payload);
  assert.equal(parsed.login, 'Screddyice');
  assert.equal(parsed.totalContributions, 1145);
  assert.equal(parsed.days.length, 366);
  assert.equal(parsed.days[0].date, '2025-11-30');
  assert.equal(parsed.days.at(-1).date, '2026-11-30');
  assert.equal(parsed.days.reduce((sum, day) => sum + day.count, 0), 1145);
  const today = parsed.days.find((day) => day.date === '2026-11-30');
  const yesterday = parsed.days.find((day) => day.date === '2026-11-29');
  assert.equal(today.level, graph.githubLevel('THIRD_QUARTILE'));
  assert.equal(yesterday.level, graph.githubLevel('FOURTH_QUARTILE'));
  const model = graph.githubContributionGraph(parsed);
  assert.equal(model.summary, '1,145 contributions in the last year');
  assert.equal(model.cells[0].date, '2025-11-30');
  assert.equal(model.cells[0].row, 0);
  assert.equal(model.cells.at(-1).date, '2026-11-30');
  assert.equal(model.cells.at(-1).level, 3);
  const view = graph.githubActivityView({ status: 'unauthenticated', days: [] });
  assert.equal(view.hint, 'Connect GitHub (gh auth login)');
  assert.equal(view.tableHtml, '');
  assert.equal(graph.githubActivityView({ status: 'loading' }).hint, '');
});

test('missing token falls back without calling GitHub and keeps a cached calendar', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tm-github-'));
  const cachePath = path.join(dir, 'github-contributions.json');
  let fetches = 0;
  let ghCalls = 0;
  const client = github.createGithubContributions({
    cachePath,
    env: {},
    execFileImpl: (_file, _args, _options, callback) => {
      ghCalls += 1;
      callback(new Error('no gh'));
    },
    fetchImpl: async () => {
      fetches += 1;
      throw new Error('should not fetch');
    },
    writeJson: (file, value) => fs.writeFileSync(file, JSON.stringify(value))
  });
  const first = await client.refresh();
  assert.equal(first.status, 'unauthenticated');
  assert.equal(first.message, github.GITHUB_CONNECT_HINT);
  assert.equal(fetches, 0);
  assert.equal(ghCalls, 1);
  assert.equal(fs.existsSync(cachePath), false);

  const seeded = github.createGithubContributions({
    cachePath,
    env: {},
    login: '',
    execFileImpl: (_file, _args, _options, callback) => callback(new Error('no gh')),
    fetchImpl: async () => { throw new Error(`leaked ${SECRET}`); },
    readJson: () => ({
      version: 1,
      configuredLogin: '',
      login: 'Screddyice',
      totalContributions: 5,
      days: [{ date: '2026-11-29', count: 5, level: 2, color: '#40c463' }],
      fetchedAt: '2026-11-29T00:00:00.000Z',
      token: SECRET
    }),
    writeJson: () => { throw new Error('should not rewrite'); }
  });
  seeded.start();
  const cached = await seeded.refresh();
  assert.equal(cached.status, 'ready');
  assert.equal(cached.totalContributions, 5);
  assert.equal(cached.days[0].level, 2);
  assert.equal(cached.stale, true);
  assert.equal(JSON.stringify(cached).includes(SECRET), false);
  seeded.stop();
});

test('env token skips gh, and a failed refresh keeps the cache without the secret', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tm-github-'));
  const cachePath = path.join(dir, 'github-contributions.json');
  let ghCalls = 0;
  /** @type {string[]} */
  const bodies = [];
  const calls = [];
  const client = github.createGithubContributions({
    cachePath,
    env: { GITHUB_TOKEN: SECRET, GH_TOKEN: 'other' },
    userAgent: 'token-monitor-test',
    login: 'Screddyice',
    execFileImpl: () => { ghCalls += 1; },
    fetchImpl: async (url, init) => {
      calls.push({ url, authorization: init.headers.authorization, body: init.body });
      bodies.push(init.body);
      if (calls.length === 1) {
        return {
          ok: true,
          json: async () => calendarPayload('user', [
            { date: '2026-11-29', contributionCount: 5, contributionLevel: 'THIRD_QUARTILE', color: '#30a14e' }
          ], 5)
        };
      }
      throw new Error(`network down ${SECRET}`);
    }
  });
  const ready = await client.refresh();
  assert.equal(ghCalls, 0);
  assert.equal(ready.status, 'ready');
  assert.equal(ready.login, 'Screddyice');
  assert.equal(ready.days[0].level, 3);
  assert.match(bodies[0], /user\(login: \$login\)/);
  assert.match(bodies[0], /contributionLevel/);
  assert.equal(calls[0].authorization, `Bearer ${SECRET}`);
  const stored = fs.readFileSync(cachePath, 'utf8');
  assert.equal(stored.includes(SECRET), false);
  assert.equal(JSON.stringify(ready).includes(SECRET), false);

  const again = await client.refresh();
  assert.equal(again.status, 'ready');
  assert.equal(again.stale, true);
  assert.equal(again.totalContributions, 5);
  assert.equal(JSON.stringify(again).includes(SECRET), false);
  assert.equal(fs.readFileSync(cachePath, 'utf8').includes(SECRET), false);

  const viewer = github.createGithubContributions({
    env: { GH_TOKEN: SECRET },
    execFileImpl: () => { ghCalls += 1; },
    fetchImpl: async (_url, init) => {
      assert.equal(init.headers.authorization, `Bearer ${SECRET}`);
      assert.match(init.body, /viewer \{/);
      assert.doesNotMatch(init.body, /user\(login/);
      return {
        ok: true,
        json: async () => calendarPayload('viewer', [
          { date: '2026-11-30', contributionCount: 1, contributionLevel: 'FIRST_QUARTILE', color: '#9be9a8' }
        ], 1)
      };
    }
  });
  const viewed = await viewer.refresh();
  assert.equal(viewed.totalContributions, 1);
  assert.equal(ghCalls, 0);
});

test('focus and the interval refresh, and a login change drops the previous calendar', async () => {
  let now = 1_000_000;
  let intervalMs = 0;
  let fetches = 0;
  const client = github.createGithubContributions({
    env: { GITHUB_TOKEN: SECRET },
    now: () => now,
    focusMinGapMs: 60_000,
    setIntervalImpl: (_fn, ms) => { intervalMs = ms; return 1; },
    clearIntervalImpl: () => {},
    fetchImpl: async () => {
      fetches += 1;
      return {
        ok: true,
        json: async () => calendarPayload('user', [
          { date: '2026-11-29', contributionCount: fetches, contributionLevel: 'FIRST_QUARTILE', color: '#9be9a8' }
        ], fetches)
      };
    }
  });
  client.start();
  assert.equal(intervalMs, github.REFRESH_INTERVAL_MS);
  await client.refresh();
  const afterStart = fetches;
  now += 1_000;
  await client.noteFocus();
  assert.equal(fetches, afterStart);
  now += 60_000;
  await client.noteFocus();
  assert.equal(fetches, afterStart + 1);
  const switched = await client.setLogin('Other-User');
  assert.equal(switched.configuredLogin, 'Other-User');
  assert.equal(fetches, afterStart + 2);
  client.stop();
  assert.equal(github.normalizeGithubLogin('not a login'), '');
  assert.equal(github.normalizeGithubLogin('Screddyice'), 'Screddyice');
  assert.equal(github.normalizeActivityGraph('tokens'), 'tokens');
  assert.equal(github.normalizeActivityGraph('nope'), 'github');
});
