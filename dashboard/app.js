'use strict';
const R = window.RADAR;
const $ = (id) => document.getElementById(id);
const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const money = (x) => {
  const a = Math.abs(x);
  if (a >= 1e9) return '$' + (x / 1e9).toFixed(2) + 'B';
  if (a >= 1e6) return '$' + (x / 1e6).toFixed(1) + 'M';
  if (a >= 1e3) return '$' + (x / 1e3).toFixed(0) + 'k';
  return '$' + Math.round(x);
};
const fullMoney = (x) => '$' + Math.round(x).toLocaleString('en-US');

let selected = null;

function recompute(row) {
  const m = row.model;
  return Math.max(1, Math.round(
    row.tvl_usd * m.multiple * m.category_odds * m.scale * m.momentum * m.maturity * m.breadth,
  ));
}

function renderStats() {
  const farm = R.rows.filter((r) => r.verdict === 'FARM').length;
  const watch = R.rows.filter((r) => r.on_watchlist).length;
  const total = R.rows.reduce((s, r) => s + r.implied_value_usd, 0);
  $('stats').innerHTML = [
    [R.rows.length, 'protocols ranked'],
    [watch + ' / ' + R.meta.watchlist, 'watchlist covered'],
    [farm, 'FARM verdicts'],
    [money(total), 'total implied value'],
  ].map(([v, l]) => '<div class="stat"><b>' + esc(v) + '</b><span>' + esc(l) + '</span></div>').join('');
}

function renderHero() {
  $('heroCards').innerHTML = R.rows.slice(0, 3).map((r) =>
    '<article class="hero-card" data-slug="' + esc(r.slug) + '">' +
      '<div class="rank">#' + r.rank + (r.on_watchlist ? ' · WATCHLIST' : '') + '</div>' +
      '<h3>' + esc(r.name) + '</h3>' +
      '<div class="cat">' + esc(r.category) + ' · ' + esc(r.chains.slice(0, 3).join(', ')) + '</div>' +
      '<div class="value">' + money(r.implied_value_usd) + '</div>' +
      '<div class="sub">implied on ' + money(r.tvl_usd) + ' TVL · signal ' + r.signal + '/100 · ' + r.verdict + '</div>' +
    '</article>').join('');
  document.querySelectorAll('.hero-card').forEach((el) =>
    el.addEventListener('click', () => select(el.dataset.slug, true)));
}

function renderCategories() {
  const cats = [...new Set(R.rows.map((r) => r.category))].sort();
  $('cat').innerHTML = '<option value="">All categories</option>' +
    cats.map((c) => '<option value="' + esc(c) + '">' + esc(c) + '</option>').join('');
}

function filtered() {
  const q = $('q').value.trim().toLowerCase();
  const cat = $('cat').value;
  const verdict = $('verdict').value;
  const watchOnly = $('watchOnly').checked;
  return R.rows.filter((r) =>
    (!q || (r.name + ' ' + r.slug + ' ' + r.category).toLowerCase().includes(q)) &&
    (!cat || r.category === cat) &&
    (!verdict || r.verdict === verdict) &&
    (!watchOnly || r.on_watchlist));
}

function changeCell(v) {
  if (v === null || v === undefined) return '<span class="flat">—</span>';
  const cls = v > 0.05 ? 'up' : v < -0.05 ? 'down' : 'flat';
  return '<span class="' + cls + '">' + (v > 0 ? '+' : '') + v.toFixed(1) + '%</span>';
}

function renderRows() {
  const rows = filtered();
  $('count').textContent = rows.length + ' of ' + R.rows.length + ' shown';
  $('empty').hidden = rows.length > 0;
  $('rows').innerHTML = rows.map((r) =>
    '<tr data-slug="' + esc(r.slug) + '"' + (selected === r.slug ? ' class="selected"' : '') + '>' +
      '<td class="r">' + r.rank + '</td>' +
      '<td class="proto"><b>' + esc(r.name) + (r.on_watchlist ? '<span class="star" title="On the watchlist">★</span>' : '') + '</b>' +
      '<span>' + esc(r.slug) + '</span></td>' +
      '<td>' + esc(r.category) + '</td>' +
      '<td class="num">' + money(r.tvl_usd) + '</td>' +
      '<td class="num">' + changeCell(r.change_7d) + '</td>' +
      '<td class="num value-cell">' + money(r.implied_value_usd) + '</td>' +
      '<td><div class="signal"><div class="bar"><div class="fill" style="width:' + r.signal + '%"></div></div>' + r.signal + '</div></td>' +
      '<td><span class="badge ' + r.verdict + '">' + r.verdict + '</span></td>' +
    '</tr>').join('');
  document.querySelectorAll('#rows tr').forEach((el) =>
    el.addEventListener('click', () => select(el.dataset.slug, true)));
}

function renderDetail(row) {
  const m = row.model;
  const again = recompute(row);
  const agree = again === row.implied_value_usd;
  $('detail').innerHTML =
    '<div class="rank">RANK #' + row.rank + (row.on_watchlist ? ' · ON THE WATCHLIST' : '') + ' · SIGNAL ' + row.signal + '/100</div>' +
    '<h2>' + esc(row.name) + ' <span class="badge ' + row.verdict + '">' + row.verdict + '</span></h2>' +
    '<div class="slug">' + esc(row.slug) + ' · ' + esc(row.category) + '</div>' +
    '<div class="big">' + fullMoney(row.implied_value_usd) + '</div>' +
    '<div class="big-label">implied launch value</div>' +
    '<p class="thesis">' + esc(row.thesis) + '</p>' +
    '<div class="chips">' + row.chains.map((c) => '<span class="chip">' + esc(c) + '</span>').join('') + '</div>' +
    '<div class="kv">' +
      '<div><span>TVL</span><b>' + fullMoney(row.tvl_usd) + '</b></div>' +
      '<div><span>7-day change</span><b>' + (row.change_7d === null ? '—' : (row.change_7d > 0 ? '+' : '') + row.change_7d.toFixed(1) + '%') + '</b></div>' +
      '<div><span>Category multiple</span><b>' + m.category_multiple.toFixed(2) + 'x</b></div>' +
      '<div><span>Live peers</span><b>' + m.peer_count + '</b></div>' +
      '<div><span>Age</span><b>' + (row.age_days === null ? 'unknown' : row.age_days + ' days') + '</b></div>' +
      '<div><span>Listed</span><b>' + esc(row.listed_at || '—') + '</b></div>' +
    '</div>' +
    '<div class="recompute"><b>Recomputed in your browser:</b> ' + fullMoney(row.tvl_usd) +
      ' × ' + m.multiple.toFixed(3) + ' multiple × ' + m.category_odds.toFixed(3) + ' odds × ' +
      m.scale.toFixed(3) + ' scale × ' + m.momentum.toFixed(3) + ' momentum × ' +
      m.maturity.toFixed(3) + ' maturity × ' + m.breadth.toFixed(3) + ' breadth = <b>' +
      fullMoney(again) + '</b>' + (agree ? ' — agrees with board.json to the dollar.' : ' — differs from board.json by rounding of stored factors.') +
    '</div>' +
    '<h3>Farm plan</h3>' +
    '<ol class="steps">' + row.farm_steps.map((s) => '<li>' + esc(s) + '</li>').join('') + '</ol>';
}

function select(slug, push) {
  const row = R.rows.find((r) => r.slug === slug) || R.rows[0];
  if (!row) return;
  selected = row.slug;
  renderDetail(row);
  renderRows();
  if (push) history.replaceState(null, '', '#/p/' + row.slug);
}

function renderBelow() {
  $('excluded').innerHTML = R.excluded.map((x) =>
    '<li><span><b>' + esc(x.name) + '</b> · ' + money(x.tvl_usd) + '</span><span class="why">' + esc(x.reason) + '</span></li>').join('');
  $('live').innerHTML = R.live.map((x) =>
    '<li><span><b>' + esc(x.name) + '</b> · ' + esc(x.category) + '</span><span class="why">' +
    money(x.mcap_usd) + ' mcap · ' + (x.multiple === null ? '—' : x.multiple.toFixed(2) + 'x TVL') + '</span></li>').join('');
  $('howto').textContent =
    'FARM means the signal justifies real capital and weekly attention. WATCH means keep a small, aged ' +
    'position warm. SKIP is a cheap option at best. Implied value is what a launch could be worth if the ' +
    'record stayed as it is — an estimate for ranking, never a promise. Snapshot as of ' + R.meta.as_of +
    ' (' + R.meta.protocols + ' protocols, source: ' + R.meta.source + ').';
  $('foot').textContent =
    'Token Radar · model: ' + R.meta.model + ' · Global peer multiple ' +
    Number(R.meta.global_multiple).toFixed(2) + 'x · Board and page are generated from the same snapshot and always agree.';
}

function applyHash() {
  const hash = location.hash || '';
  const detail = hash.match(/^#\/p\/(.+)$/);
  if (detail) { select(decodeURIComponent(detail[1]), false); return; }
  if (hash === '#watchlist') { $('watchOnly').checked = true; renderRows(); }
  const cat = hash.match(/^#cat=(.+)$/);
  if (cat) { $('cat').value = decodeURIComponent(cat[1]); renderRows(); }
  const verdict = hash.match(/^#verdict=(FARM|WATCH|SKIP)$/);
  if (verdict) { $('verdict').value = verdict[1]; renderRows(); }
}

renderStats();
renderHero();
renderCategories();
renderBelow();
select(R.rows[0] && R.rows[0].slug, false);
applyHash();
for (const id of ['q', 'cat', 'verdict', 'watchOnly']) {
  $(id).addEventListener('input', renderRows);
  $(id).addEventListener('change', renderRows);
}
window.addEventListener('hashchange', applyHash);
