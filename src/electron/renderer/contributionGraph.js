'use strict';

// Two calendars share GitHub's grid. The token view colors local token totals
// with quartile levels. The GitHub view copies contributionLevel from GitHub's
// calendar (https://docs.github.com/en/graphql/reference/enums#contributionlevel)
// and lets the existing level colors paint the squares. Those colors are
// GitHub's current primer palette; the API's color field is the older hex set.
(function exposeContributionGraph(root, factory) {
  const api = factory();
  if (root) root.TokenMonitorContributionGraph = api;
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
})(typeof window !== 'undefined' ? window : null, function createContributionGraphApi() {
  const CELL = 10;
  const GAP = 3;
  const RADIUS = 2;
  const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
  const MONTHS_LONG = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
  const WEEKDAYS = [
    { long: 'Sunday', short: 'Sun', visible: false },
    { long: 'Monday', short: 'Mon', visible: true },
    { long: 'Tuesday', short: 'Tue', visible: false },
    { long: 'Wednesday', short: 'Wed', visible: true },
    { long: 'Thursday', short: 'Thu', visible: false },
    { long: 'Friday', short: 'Fri', visible: true },
    { long: 'Saturday', short: 'Sat', visible: false }
  ];

  function finiteTokens(value) {
    const n = Number(value);
    return Number.isFinite(n) && n > 0 ? n : 0;
  }

  function localDayKey(date = new Date()) {
    const y = date.getFullYear();
    const m = String(date.getMonth() + 1).padStart(2, '0');
    const d = String(date.getDate()).padStart(2, '0');
    return `${y}-${m}-${d}`;
  }

  function isDayKey(key) {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(key)) return false;
    const time = Date.parse(`${key}T00:00:00Z`);
    return Number.isFinite(time) && new Date(time).toISOString().slice(0, 10) === key;
  }

  function addDaysUTC(key, delta) {
    return new Date(Date.parse(`${key}T00:00:00Z`) + delta * 86400000).toISOString().slice(0, 10);
  }

  function dayOfWeekSun(key) {
    return new Date(Date.parse(`${key}T00:00:00Z`)).getUTCDay();
  }

  // Same calendar day one year earlier. Feb 29 lands on Feb 28 in a non-leap year.
  function oneYearBefore(key) {
    const year = Number(key.slice(0, 4));
    const month = Number(key.slice(5, 7));
    const day = Number(key.slice(8, 10));
    const shifted = new Date(Date.UTC(year - 1, month - 1, day));
    if (shifted.getUTCMonth() !== month - 1) {
      return new Date(Date.UTC(year - 1, month, 0)).toISOString().slice(0, 10);
    }
    return shifted.toISOString().slice(0, 10);
  }

  function grouped(value) {
    return Math.round(value).toLocaleString('en-US');
  }

  function escapeHtml(value) {
    return String(value).replace(/[&<>"]/g, (ch) => (
      ch === '&' ? '&amp;' : ch === '<' ? '&lt;' : ch === '>' ? '&gt;' : '&quot;'
    ));
  }

  function ordinal(day) {
    const teen = day % 100;
    if (teen >= 11 && teen <= 13) return `${day}th`;
    if (day % 10 === 1) return `${day}st`;
    if (day % 10 === 2) return `${day}nd`;
    if (day % 10 === 3) return `${day}rd`;
    return `${day}th`;
  }

  function longDate(key) {
    const month = MONTHS_LONG[Number(key.slice(5, 7)) - 1];
    return `${month} ${ordinal(Number(key.slice(8, 10)))}`;
  }

  // Thresholds are the counts at the 25%, 50%, and 75% ranks of the sorted
  // nonzero days. Comparing counts, not ranks, keeps a tied count on one level.
  function quartileThresholds(values) {
    const sorted = (Array.isArray(values) ? values : []).filter((value) => value > 0).sort((a, b) => a - b);
    const n = sorted.length;
    if (!n) return null;
    const at = (fraction) => sorted[Math.min(n - 1, Math.max(0, Math.ceil(n * fraction) - 1))];
    return { q1: at(0.25), q2: at(0.5), q3: at(0.75) };
  }

  function contributionLevel(tokens, thresholds) {
    const value = finiteTokens(tokens);
    if (value <= 0 || !thresholds) return 0;
    if (value <= thresholds.q1) return 1;
    if (value <= thresholds.q2) return 2;
    if (value <= thresholds.q3) return 3;
    return 4;
  }

  function contributionRange(endDate) {
    const candidate = String(endDate || '').slice(0, 10);
    const end = isDayKey(candidate) ? candidate : localDayKey();
    return { start: oneYearBefore(end), end };
  }

  function contributionTooltip(tokens, date) {
    const key = String(date || '').slice(0, 10);
    const when = isDayKey(key) ? longDate(key) : String(date || '');
    const count = Math.round(finiteTokens(tokens));
    if (count <= 0) return `No tokens on ${when}.`;
    return `${grouped(count)} ${count === 1 ? 'token' : 'tokens'} on ${when}.`;
  }

  function contributionSummary(activeDays, totalTokens) {
    const days = Math.max(0, Math.round(Number(activeDays) || 0));
    const tokens = Math.round(finiteTokens(totalTokens));
    const tokenLabel = tokens === 1 ? '1 token in the last year' : `${grouped(tokens)} tokens in the last year`;
    const dayLabel = days === 1 ? '1 active day' : `${grouped(days)} active days`;
    return `${tokenLabel} · ${dayLabel}`;
  }

  function assembleGrid(cells, start, end, thresholds) {
    const weeks = cells.length ? cells[cells.length - 1].col + 1 : 0;
    const columns = Array.from({ length: weeks }, () => Array(7).fill(null));
    for (const cell of cells) columns[cell.col][cell.row] = cell;
    const monthRuns = [];
    for (let col = 0; col < weeks; col += 1) {
      const first = columns[col].find(Boolean);
      const month = first.date.slice(0, 7);
      const previous = monthRuns[monthRuns.length - 1];
      if (!previous || previous.month !== month) monthRuns.push({ month, span: 1 });
      else previous.span += 1;
    }
    // GitHub drops a month label when that month owns fewer than two week columns.
    const monthLabels = monthRuns
      .filter((run) => run.span >= 2)
      .map((run) => ({
        span: run.span,
        label: MONTHS[Number(run.month.slice(5, 7)) - 1],
        long: MONTHS_LONG[Number(run.month.slice(5, 7)) - 1]
      }));
    return {
      start,
      end,
      cells,
      columns,
      weeks,
      monthLabels,
      thresholds,
      cell: CELL,
      gap: GAP,
      radius: RADIUS,
      activeDays: cells.reduce((count, day) => count + (day.tokens > 0 ? 1 : 0), 0),
      totalTokens: cells.reduce((sum, day) => sum + day.tokens, 0)
    };
  }

  function contributionGrid(daily, options) {
    const endDate = options && options.endDate;
    const { start, end } = contributionRange(endDate);
    const totals = new Map();
    for (const row of Array.isArray(daily) ? daily : []) {
      const key = String(row?.date || '').slice(0, 10);
      if (!isDayKey(key) || key < start || key > end) continue;
      totals.set(key, (totals.get(key) || 0) + finiteTokens(row?.tokens));
    }
    const thresholds = quartileThresholds([...totals.values()]);
    const origin = addDaysUTC(start, -dayOfWeekSun(start));
    const cells = [];
    for (let key = start; key <= end; key = addDaysUTC(key, 1)) {
      const index = Math.round((Date.parse(`${key}T00:00:00Z`) - Date.parse(`${origin}T00:00:00Z`)) / 86400000);
      const tokens = totals.get(key) || 0;
      cells.push({
        date: key,
        tokens,
        level: contributionLevel(tokens, thresholds),
        col: Math.floor(index / 7),
        row: index % 7
      });
    }
    return assembleGrid(cells, start, end, thresholds);
  }

  const GITHUB_LEVEL = {
    NONE: 0,
    FIRST_QUARTILE: 1,
    SECOND_QUARTILE: 2,
    THIRD_QUARTILE: 3,
    FOURTH_QUARTILE: 4
  };

  function githubLevel(level) {
    if (Object.prototype.hasOwnProperty.call(GITHUB_LEVEL, level)) return GITHUB_LEVEL[level];
    const value = Number(level);
    return Number.isInteger(value) && value >= 0 && value <= 4 ? value : 0;
  }

  function githubCount(value) {
    const count = Number(value);
    return Number.isFinite(count) && count > 0 ? Math.round(count) : 0;
  }

  // Days and levels come from GitHub. A local quartile would repaint squares
  // that GitHub has already bucketed, including ties GitHub split differently.
  function githubContributionGrid(days) {
    const byDate = new Map();
    for (const day of Array.isArray(days) ? days : []) {
      const key = String(day?.date || '').slice(0, 10);
      if (!isDayKey(key)) continue;
      byDate.set(key, {
        tokens: githubCount(day?.count ?? day?.contributionCount ?? day?.tokens),
        level: githubLevel(day?.level ?? day?.contributionLevel)
      });
    }
    const keys = [...byDate.keys()].sort();
    if (!keys.length) return assembleGrid([], '', '', null);
    const start = keys[0];
    const end = keys[keys.length - 1];
    const origin = addDaysUTC(start, -dayOfWeekSun(start));
    const cells = [];
    for (let key = start; key <= end; key = addDaysUTC(key, 1)) {
      const index = Math.round((Date.parse(`${key}T00:00:00Z`) - Date.parse(`${origin}T00:00:00Z`)) / 86400000);
      const day = byDate.get(key);
      cells.push({
        date: key,
        tokens: day ? day.tokens : 0,
        level: day ? day.level : 0,
        col: Math.floor(index / 7),
        row: index % 7
      });
    }
    return assembleGrid(cells, start, end, null);
  }

  function githubContributionTooltip(count, date) {
    const key = String(date || '').slice(0, 10);
    const when = isDayKey(key) ? longDate(key) : String(date || '');
    const total = Math.round(githubCount(count));
    if (total <= 0) return `No contributions on ${when}.`;
    if (total === 1) return `1 contribution on ${when}.`;
    return `${grouped(total)} contributions on ${when}.`;
  }

  function githubContributionSummary(totalContributions) {
    const total = Math.max(0, Math.round(Number(totalContributions) || 0));
    if (total === 1) return '1 contribution in the last year';
    return `${grouped(total)} contributions in the last year`;
  }

  function dayCell(day, tooltipFor) {
    if (!day) return '<td class="gh-day gh-day-pad"></td>';
    const tip = (tooltipFor || contributionTooltip)(day.tokens, day.date);
    return `<td class="gh-day" role="gridcell" tabindex="0" aria-selected="false" aria-describedby="gh-legend-${day.level}" data-level="${day.level}" data-date="${day.date}" data-d="${day.date}" data-t="${Math.round(day.tokens)}" data-tip="${escapeHtml(tip)}" aria-label="${escapeHtml(tip)}"></td>`;
  }

  // The table's fixed geometry (styles.css .gh-contrib-grid): a 28px weekday
  // column, 10px days, and 3px border-spacing around every column.
  const TABLE_LABEL = 28;
  const TABLE_SPACING = 3;

  // How many whole week columns fit beside the weekday labels in `width` px.
  // 0 means "unknown, keep every week" (the panel has not been laid out yet).
  function fitWeeks(width) {
    const available = Number(width);
    if (!Number.isFinite(available) || available <= 0) return 0;
    return Math.max(1, Math.floor((available - TABLE_LABEL - TABLE_SPACING * 2) / (CELL + TABLE_SPACING)));
  }

  // Keep only the newest `weeks` columns, so a narrow card shows the latest
  // weeks whole instead of clipping them under the weekday labels.
  function lastWeeks(grid, weeks) {
    const keep = Math.floor(Number(weeks) || 0);
    if (!grid || keep <= 0 || grid.weeks <= keep) return grid;
    const from = grid.weeks - keep;
    const cells = grid.cells.filter((cell) => cell.col >= from).map((cell) => ({ ...cell, col: cell.col - from }));
    return assembleGrid(cells, cells.length ? cells[0].date : grid.start, grid.end, grid.thresholds);
  }

  function contributionTableHtml(model, options) {
    const full = model && Array.isArray(model.columns) ? model : contributionGrid([], model);
    const grid = lastWeeks(full, options && options.weeks);
    const tooltipFor = options && options.tooltip;
    const months = grid.monthLabels.map((mark) => (
      `<td class="gh-month" colspan="${mark.span}"><span class="gh-sr">${escapeHtml(mark.long)}</span><span aria-hidden="true">${escapeHtml(mark.label)}</span></td>`
    )).join('');
    const rows = WEEKDAYS.map((weekday, row) => {
      let last = -1;
      grid.columns.forEach((column, index) => {
        if (column[row]) last = index;
      });
      const cells = grid.columns.slice(0, last + 1).map((column) => dayCell(column[row], tooltipFor)).join('');
      const hidden = weekday.visible ? '' : ' gh-dow-clip';
      return `<tr><th class="gh-dow" scope="row"><span class="gh-sr">${weekday.long}</span><span aria-hidden="true" class="gh-dow-text${hidden}">${weekday.short}</span></th>${cells}</tr>`;
    }).join('');
    const summary = options && options.summary
      ? options.summary
      : contributionSummary(full.activeDays, full.totalTokens);
    const caption = options && options.caption ? options.caption : 'Token activity';
    return `<table class="gh-contrib-grid" role="grid" aria-readonly="true" aria-label="${escapeHtml(summary)}"><caption class="gh-sr">${escapeHtml(caption)}</caption><thead><tr><td class="gh-dow gh-corner"><span class="gh-sr">Day of Week</span></td>${months}</tr></thead><tbody>${rows}</tbody></table>`;
  }

  function contributionLegendHtml(kind) {
    const names = kind === 'github'
      ? ['No contributions.', 'Low contributions.', 'Medium-low contributions.', 'Medium-high contributions.', 'High contributions.']
      : ['No tokens.', 'Low tokens.', 'Medium-low tokens.', 'Medium-high tokens.', 'High tokens.'];
    const swatches = names.map((name, level) => (
      `<span class="gh-swatch" id="gh-legend-${level}" data-level="${level}"><span class="gh-sr">${name}</span></span>`
    )).join('');
    return `<span class="gh-legend-label">Less</span>${swatches}<span class="gh-legend-label">More</span>`;
  }

  function contributionGraph(daily, options) {
    const grid = contributionGrid(daily, options);
    return {
      ...grid,
      summary: contributionSummary(grid.activeDays, grid.totalTokens),
      tableHtml: contributionTableHtml(grid, { weeks: options && options.weeks }),
      legendHtml: contributionLegendHtml()
    };
  }

  function githubContributionGraph(calendar, options) {
    const grid = githubContributionGrid(calendar && calendar.days);
    const reported = Number(calendar && calendar.totalContributions);
    const summary = githubContributionSummary(Number.isFinite(reported) && reported >= 0 ? reported : grid.totalTokens);
    return {
      ...grid,
      summary,
      tableHtml: contributionTableHtml(grid, {
        summary,
        tooltip: githubContributionTooltip,
        caption: 'GitHub contributions',
        weeks: options && options.weeks
      }),
      legendHtml: contributionLegendHtml('github')
    };
  }

  const GITHUB_CONNECT_HINT = 'Connect GitHub (gh auth login)';
  const GITHUB_UNAVAILABLE = 'GitHub contributions are unavailable.';

  function githubActivityView(snapshot, options) {
    const github = snapshot && typeof snapshot === 'object' ? snapshot : {};
    const days = Array.isArray(github.days) ? github.days : [];
    if (github.status === 'ready' || days.length) {
      const graph = githubContributionGraph(github, options);
      return { summary: graph.summary, tableHtml: graph.tableHtml, legendHtml: graph.legendHtml, hint: '' };
    }
    if (github.status === 'unauthenticated') {
      return { summary: '', tableHtml: '', legendHtml: '', hint: GITHUB_CONNECT_HINT };
    }
    if (github.status === 'unavailable') {
      return { summary: '', tableHtml: '', legendHtml: '', hint: GITHUB_UNAVAILABLE };
    }
    return { summary: '', tableHtml: '', legendHtml: '', hint: '' };
  }

  function activitySourceToolbarHtml(source, labels) {
    const selected = source === 'tokens' ? 'tokens' : 'github';
    const githubLabel = labels && labels.github ? labels.github : 'GitHub';
    const tokenLabel = labels && labels.tokens ? labels.tokens : 'Tokens';
    const group = labels && labels.label ? labels.label : 'Activity graph';
    const button = (value, label) => {
      const active = value === selected;
      return `<button type="button" class="gh-source-btn${active ? ' is-active' : ''}" data-activity-source="${value}" aria-pressed="${active ? 'true' : 'false'}">${escapeHtml(label)}</button>`;
    };
    return `<div class="gh-source" role="group" aria-label="${escapeHtml(group)}">${button('github', githubLabel)}${button('tokens', tokenLabel)}</div>`;
  }

  return {
    CELL,
    GAP,
    RADIUS,
    quartileThresholds,
    contributionLevel,
    contributionRange,
    contributionTooltip,
    contributionSummary,
    contributionGrid,
    contributionTableHtml,
    fitWeeks,
    lastWeeks,
    contributionLegendHtml,
    contributionGraph,
    githubLevel,
    githubContributionGrid,
    githubContributionTooltip,
    githubContributionSummary,
    githubContributionGraph,
    githubActivityView,
    activitySourceToolbarHtml,
    GITHUB_CONNECT_HINT
  };
});
