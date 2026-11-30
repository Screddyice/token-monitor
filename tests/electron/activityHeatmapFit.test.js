'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');

const graph = require('../../src/electron/renderer/contributionGraph');

const app = fs.readFileSync(path.join(__dirname, '../../src/electron/renderer/app.js'), 'utf8');
const css = fs.readFileSync(path.join(__dirname, '../../src/electron/renderer/styles.css'), 'utf8');

// Table width for n weeks: label + n days + spacing on both sides of every column.
const tableWidth = (weeks) => 28 + weeks * 10 + (weeks + 2) * 3;

test('fitWeeks gives the most whole weeks that fit beside the weekday labels', () => {
  assert.equal(graph.fitWeeks(0), 0);
  assert.equal(graph.fitWeeks(undefined), 0);
  assert.equal(graph.fitWeeks(Number.NaN), 0);
  assert.equal(graph.fitWeeks(10), 1);
  for (const width of [200, 276, 290, 306, 320, 480, 760]) {
    const weeks = graph.fitWeeks(width);
    assert.ok(tableWidth(weeks) <= width, `${weeks} weeks overflow ${width}px`);
    assert.ok(tableWidth(weeks + 1) > width, `${weeks + 1} weeks would also fit ${width}px`);
  }
  // The geometry fitWeeks assumes is the stylesheet's.
  assert.match(css, /\.gh-contrib-grid \{[^}]*border-spacing: 3px;/);
  assert.match(css, /\.gh-contrib-grid \.gh-corner \{[^}]*width: 28px;/);
  assert.match(css, /\.gh-day \{[^}]*width: 10px;/);
});

test('the table keeps only the newest weeks that fit, ending today', () => {
  const daily = [{ date: '2026-11-30', tokens: 5 }, { date: '2026-01-05', tokens: 9 }];
  const full = graph.contributionGraph(daily, { endDate: '2026-11-30' });
  const fit = graph.contributionGraph(daily, { endDate: '2026-11-30', weeks: 20 });
  const columns = (html) => (html.match(/<tr><th class="gh-dow"[^]*?<\/tr>/) || [''])[0].match(/<td class="gh-day/g).length;
  assert.ok(columns(full.tableHtml) > 50);
  assert.equal(columns(fit.tableHtml), 20);
  assert.match(fit.tableHtml, /data-date="2026-11-30"/);
  assert.doesNotMatch(fit.tableHtml, /data-date="2026-01-05"/);
  // The accessible summary still covers the whole year.
  assert.equal(fit.summary, full.summary);
  assert.match(fit.tableHtml, new RegExp(`aria-label="${full.summary}"`));
  // Month labels span only the kept columns.
  const spans = [...fit.tableHtml.matchAll(/class="gh-month" colspan="(\d+)"/g)].map((m) => Number(m[1]));
  assert.ok(spans.reduce((a, b) => a + b, 0) <= 20);
});

test('lastWeeks leaves a grid that already fits untouched', () => {
  const grid = graph.contributionGrid([], { endDate: '2026-11-30' });
  assert.equal(graph.lastWeeks(grid, 0), grid);
  assert.equal(graph.lastWeeks(grid, grid.weeks), grid);
  assert.equal(graph.lastWeeks(grid, 8).weeks, 8);
});

test('GitHub contributions fit the same way', () => {
  const days = [];
  for (let d = new Date('2025-12-01T00:00:00Z'); d <= new Date('2026-11-30T00:00:00Z'); d.setUTCDate(d.getUTCDate() + 1)) {
    days.push({ date: d.toISOString().slice(0, 10), count: 1, level: 'FIRST_QUARTILE' });
  }
  const view = graph.githubActivityView({ status: 'ready', days, totalContributions: days.length }, { weeks: 12 });
  const firstRow = view.tableHtml.match(/<tr><th class="gh-dow"[^]*?<\/tr>/)[0];
  assert.equal(firstRow.match(/<td class="gh-day/g).length, 12);
});

test('Home measures the card and re-renders once when the fitting week count changes', () => {
  assert.match(app, /const activityWeeks = window\.TokenMonitorContributionGraph\.fitWeeks\(state\.homeActivityWidth \|\| 0\);/);
  assert.match(app, /contributionGraph\(points, \{ endDate: today, weeks: activityWeeks \}\)/);
  assert.match(app, /githubActivityView\(state\.githubContributions, \{ weeks: activityWeeks \}\)/);
  const refit = app.slice(app.indexOf('function homeActivityRefit('), app.indexOf('function setupHomeActivityScroller('));
  assert.match(refit, /graph\.fitWeeks\(width\) !== graph\.fitWeeks\(state\.homeActivityWidth \|\| 0\)/);
  assert.match(refit, /if \(!changed\) return false;\n\s+renderHome\(\);/);
  assert.match(app, /const applySettledLayout = \(\) => \{\n\s+if \(homeActivityRefit\(scroller\)\) return;/);
});

test('the weekday column is transparent while the grid fits unscrolled', () => {
  assert.match(css, /\.home-activity-scroll:not\(\.is-scrolled\) \.gh-contrib-grid \.gh-dow,\n\.home-activity-scroll:not\(\.is-scrolled\) \.gh-contrib-grid \.gh-corner \{\n\s+background: transparent;/);
});
