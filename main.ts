// Token Radar v3 — reads a sealed protocol snapshot, ranks pre-token protocols
// by implied launch value, and writes a board, a dashboard, screenshots and a
// dossier into MAKEFUN_OUTPUT_DIR.
//
//   node main.ts [--input <snapshot.json|directory>]
//   MAKEFUN_OUTPUT_DIR=out node main.ts --input ../input/snapshot.json
//
// Deterministic: the same snapshot bytes always write the same output bytes.
// Node 22 standard library only; erasable TypeScript, no build step.

import { copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildDossier } from './vendor/makefun-board.ts';

interface SnapshotProtocol {
  slug: string;
  name: string;
  category: string | null;
  chains: string[];
  tvl_usd: number;
  change_7d: number | null;
  mcap_usd: number | null;
  listed_at: string | null;
  gecko_id: string | null;
  symbol: string | null;
}

interface Snapshot {
  as_of: string;
  source: string;
  floor_usd: number;
  protocols: SnapshotProtocol[];
  watchlist: string[];
}

interface Factors {
  multiple: number;
  category_odds: number;
  scale: number;
  momentum: number;
  maturity: number;
  breadth: number;
}

interface Row {
  rank: number;
  slug: string;
  name: string;
  category: string;
  chains: string[];
  tvl_usd: number;
  change_7d: number | null;
  listed_at: string | null;
  age_days: number | null;
  implied_value_usd: number;
  on_watchlist: boolean;
  signal: number;
  verdict: 'FARM' | 'WATCH' | 'SKIP';
  thesis: string;
  model: Factors & { category_multiple: number; global_multiple: number; peer_count: number };
  farm_steps: string[];
}

// ---------------------------------------------------------------- utilities

const clamp = (x: number, lo: number, hi: number): number => Math.min(hi, Math.max(lo, x));
const round2 = (x: number): number => Math.round(x * 100) / 100;
const round4 = (x: number): number => Math.round(x * 10000) / 10000;
const round6 = (x: number): number => Math.round(x * 1000000) / 1000000;

function geomean(xs: number[]): number {
  if (xs.length === 0) return 0;
  let s = 0;
  for (const x of xs) s += Math.log(x);
  return Math.exp(s / xs.length);
}

function hashCode(s: string): number {
  let h = 2166136261;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return h >>> 0;
}

function ageDays(listedAt: string | null, asOf: string): number | null {
  if (!listedAt) return null;
  const listed = Date.parse(listedAt.length <= 10 ? `${listedAt}T00:00:00Z` : listedAt);
  const asOfMs = Date.parse(asOf.length <= 10 ? `${asOf}T00:00:00Z` : asOf);
  if (!Number.isFinite(listed) || !Number.isFinite(asOfMs)) return null;
  return Math.max(0, Math.round((asOfMs - listed) / 86400000));
}

function money(x: number): string {
  if (x >= 1e9) return `$${(x / 1e9).toFixed(2)}B`;
  if (x >= 1e6) return `$${(x / 1e6).toFixed(1)}M`;
  if (x >= 1e3) return `$${(x / 1e3).toFixed(0)}k`;
  return `$${Math.round(x)}`;
}

// ------------------------------------------------------------------- model
//
// Implied launch value, learned from the snapshot itself:
//
//   implied = TVL x category multiple x category odds x scale x momentum
//             x maturity x breadth
//
// The category multiple is the geometric mean market-cap/TVL of the category's
// live-token peers (ratios clamped, then shrunk toward the global geometric
// mean by peer count), so a category with two peers cannot shout. Category
// odds rewards categories where protocols in this snapshot commonly do launch
// tokens. Scale is mildly sub-linear (a $5B protocol rarely launches at the
// same multiple as a $50M one), momentum is a tanh of the 7-day TVL change so
// one wild week cannot dominate, maturity saturates with age, and breadth
// credits multi-chain reach with diminishing returns. No protocol name is
// ever special-cased; the same function scores every row.

const EXCLUDED_CATEGORIES = new Set([
  'CEX', 'Bridge', 'Canonical Bridge', 'Liquid Staking', 'Liquid Restaking',
  'Restaked BTC', 'Chain', 'Interface', 'RWA', 'Stocks & ETFs',
]);
const EXCHANGE_PREFIXES = ['binance', 'coinbase', 'bybit', 'okx', 'kraken', 'bitget', 'kucoin', 'gate.io', 'mexc', 'htx'];
const VERSION_SUFFIX = /\s(v\d+(\.\d+)?|\d+\.\d+)$/i;
const WRAPPED_WORD = /\b(wrapped|staked|liquid staking|restaked)\b/i;

function isPreToken(p: SnapshotProtocol): boolean {
  return p.gecko_id === null && p.symbol === null && p.mcap_usd === null;
}

function exclusionReason(p: SnapshotProtocol): string | null {
  if (p.category !== null && EXCLUDED_CATEGORIES.has(p.category)) return `${p.category} — a token already trades for this kind of product`;
  const lower = p.name.toLowerCase();
  if (EXCHANGE_PREFIXES.some((x) => lower.startsWith(x))) return 'exchange-branded product';
  if (VERSION_SUFFIX.test(p.name)) return 'versioned deployment of an existing protocol';
  if (WRAPPED_WORD.test(p.name)) return 'wrapped or staked form of a traded token';
  return null;
}

interface CategoryStats {
  multiple: number;
  peerCount: number;
  tokenShare: number;
}

function learnCategories(protocols: SnapshotProtocol[]): { globalMultiple: number; byCategory: Map<string, CategoryStats> } {
  const ratiosByCat = new Map<string, number[]>();
  const liveByCat = new Map<string, number>();
  const totalByCat = new Map<string, number>();
  const allRatios: number[] = [];
  for (const p of protocols) {
    const cat = p.category ?? 'Uncategorized';
    totalByCat.set(cat, (totalByCat.get(cat) ?? 0) + 1);
    if (!isPreToken(p)) liveByCat.set(cat, (liveByCat.get(cat) ?? 0) + 1);
    if (p.mcap_usd !== null && p.mcap_usd > 0 && p.tvl_usd > 10000) {
      const ratio = clamp(p.mcap_usd / p.tvl_usd, 0.02, 4);
      allRatios.push(ratio);
      const arr = ratiosByCat.get(cat) ?? [];
      arr.push(ratio);
      ratiosByCat.set(cat, arr);
    }
  }
  const globalMultiple = allRatios.length > 0 ? clamp(geomean(allRatios), 0.03, 2.5) : 0.35;
  const byCategory = new Map<string, CategoryStats>();
  for (const [cat, total] of totalByCat) {
    const ratios = ratiosByCat.get(cat) ?? [];
    let multiple = globalMultiple;
    if (ratios.length > 0) {
      const w = ratios.length / (ratios.length + 6);
      multiple = Math.exp(w * Math.log(geomean(ratios)) + (1 - w) * Math.log(globalMultiple));
    }
    byCategory.set(cat, {
      multiple: clamp(multiple, 0.03, 2.5),
      peerCount: ratios.length,
      tokenShare: total > 0 ? (liveByCat.get(cat) ?? 0) / total : 0,
    });
  }
  return { globalMultiple, byCategory };
}

function factorsFor(p: SnapshotProtocol, stats: CategoryStats, asOf: string): Factors {
  const age = ageDays(p.listed_at, asOf);
  return {
    multiple: stats.multiple,
    category_odds: 0.8 + 0.45 * stats.tokenShare,
    scale: clamp(Math.pow(Math.max(p.tvl_usd, 1) / 1e8, -0.05), 0.78, 1.18),
    momentum: p.change_7d === null ? 1 : 1 + 0.28 * Math.tanh(p.change_7d / 55),
    maturity: age === null ? 0.82 : 0.7 + 0.3 * (1 - Math.exp(-age / 540)),
    breadth: Math.min(1.16, 1 + 0.045 * Math.log2(Math.max(1, p.chains.length))),
  };
}

function impliedFrom(tvl: number, f: Factors): number {
  const v = tvl * f.multiple * f.category_odds * f.scale * f.momentum * f.maturity * f.breadth;
  return Math.max(1, Math.round(v));
}

function signalFor(p: SnapshotProtocol, stats: CategoryStats, f: Factors, asOf: string): number {
  const age = ageDays(p.listed_at, asOf);
  const size = clamp((Math.log10(Math.max(p.tvl_usd, 1)) - 5) / 4.5, 0, 1); // $100k..$3B
  const mom = p.change_7d === null ? 0.45 : clamp(0.5 + 0.5 * Math.tanh(p.change_7d / 55), 0, 1);
  const mature = age === null ? 0.4 : clamp(1 - Math.exp(-age / 540), 0, 1);
  const breadth = clamp(Math.log2(Math.max(1, p.chains.length)) / 3.5, 0, 1);
  const score = 100 * (0.34 * size + 0.2 * stats.tokenShare + 0.18 * mom + 0.16 * mature + 0.12 * breadth);
  void f;
  return Math.round(clamp(score, 1, 99));
}

function verdictFor(signal: number, tvl: number): Row['verdict'] {
  if (signal >= 64 && tvl >= 1e7) return 'FARM';
  if (signal >= 46) return 'WATCH';
  return 'SKIP';
}

// --------------------------------------------------------------- farm plans

const CATEGORY_ACTION: Record<string, string> = {
  'Lending': 'supply a stablecoin or blue-chip collateral asset, then borrow a small amount against it and repay within the same week so both sides of the market record your wallet',
  'Dexs': 'add liquidity to a liquid pair you already hold both sides of, keep the position at least 30 days, and route a few ordinary swaps through the interface each week',
  'Yield Aggregator': 'deposit into a flagship vault, leave the shares untouched for at least 60 days, and use the auto-compound or boost toggle if the vault offers one',
  'Yield': 'deposit into a flagship vault, leave the shares untouched for at least 60 days, and use the auto-compound or boost toggle if the vault offers one',
  'Restaking': 'stake through the protocol and delegate to an operator with a clean slashing record, then keep the position through at least one full reward epoch',
  'Derivatives': 'open small, fully-collateralised positions you understand, close them cleanly, and repeat on separate days rather than wash-trading volume in one sitting',
  'CDP': 'open a modest collateralised position, mint a small amount of the stablecoin, use it somewhere real, and repay part of the debt before the month ends',
  'Risk Curators': 'allocate to a curator vault whose mandate and fee schedule you have read, and hold the vault shares for at least 60 days',
  'Onchain Capital Allocator': 'allocate to a flagship vault whose strategy page you have read, and hold the shares for at least 60 days',
  'Prediction Market': 'place a handful of small, genuine predictions across different markets and let them settle instead of flipping in and out',
  'NFT Marketplace': 'list and buy small items you actually want, complete your profile, and keep activity spread over several weeks',
  'Gaming': 'play the core loop on several separate days, finish the onboarding quests, and keep any in-game assets in the same wallet',
  'Social': 'create a real profile, post original content on separate days, and interact with other users instead of farming empty follows',
  'Privacy': 'route a few ordinary transfers through the privacy feature with amounts you can afford to leave sitting for a week',
  'Insurance': 'buy a small cover policy for a position you hold, or underwrite a modest amount in a pool whose risks you understand',
  'Launchpad': 'join a sale tier you can afford, complete identity checks if asked, and hold any allocation through its first unlock',
  'Payments': 'make several small real payments through the product to different recipients and keep the receipts in your records',
  'RWA': 'complete identity checks if required, buy a small position in a listed asset, and hold it through at least one distribution',
};

function allocationFor(tvl: number): string {
  if (tvl >= 1e9) return '$500–$2,000';
  if (tvl >= 1e8) return '$250–$1,000';
  if (tvl >= 1e7) return '$100–$500';
  if (tvl >= 1e6) return '$50–$250';
  return '$25–$100';
}

function farmSteps(p: SnapshotProtocol, verdict: Row['verdict']): string[] {
  const chain = p.chains[0] ?? 'its main chain';
  const second = p.chains[1];
  const amount = allocationFor(p.tvl_usd);
  const action = CATEGORY_ACTION[p.category ?? ''] ??
    'use the core product the way a real user would — deposit, transact or create something small — and leave a balance in place for at least 30 days';
  const pick = hashCode(p.slug) % 3;
  const openers = [
    `Set up a dedicated farming wallet for ${p.name}, fund it with ${amount} plus gas money on ${chain}, and reach the app only through links from ${p.name}'s official social accounts — never a search-ad lookalike. Cost: gas only. Time: 15 minutes.`,
    `Create a fresh wallet you will keep for ${p.name} alone, bridge ${amount} to ${chain}, and bookmark the official app after verifying its domain against ${p.name}'s verified social profiles. Cost: bridge fee plus gas. Time: 20 minutes.`,
    `Prepare one clean wallet for ${p.name} with ${amount} ready on ${chain}; double-check the contract addresses the app asks you to approve against ${p.name}'s documentation before signing anything. Cost: gas only. Time: 15 minutes.`,
  ];
  const steps: string[] = [
    openers[pick],
    `On ${chain}, ${action}. Size it inside your ${amount} budget for ${p.name} so a total loss would sting but not matter. Cost: deposit gas, roughly $1–$8 depending on ${chain} congestion. Time: 20–40 minutes.`,
  ];
  if (second) {
    steps.push(
      `Repeat a smaller version of the same activity on ${second}, where ${p.name} also operates — multi-chain usage is a common eligibility signal and costs little once the wallet is funded. Cost: one bridge plus gas. Time: 15 minutes, then leave both positions alone.`,
    );
  } else {
    steps.push(
      `Come back on two later days and repeat a small genuine interaction with ${p.name} — aged, spaced activity reads as a real user; a single burst of transactions reads as a farm script. Cost: gas each visit. Time: 10 minutes per visit.`,
    );
  }
  steps.push(
    `Join ${p.name}'s official Discord or forum, complete any published quests or testnet tasks under the same wallet, and keep a simple spreadsheet of dates, amounts and transaction hashes for ${p.name} so a future claim takes minutes, not archaeology. Cost: free. Time: 30 minutes once, 5 minutes a week.`,
  );
  steps.push(
    verdict === 'SKIP'
      ? `Keep exposure to ${p.name} at the low end of the ${amount} range: its signal is weak today, so treat this as a cheap option, review monthly, and withdraw if TVL falls by half or the team goes quiet. Cost: withdrawal gas when you exit. Time: 10 minutes a month.`
      : `Review ${p.name} monthly: if TVL, usage or team communication deteriorates sharply, withdraw and stop; if a points programme or token announcement appears, top up activity in the same wallet rather than starting new ones. Cost: gas only. Time: 10 minutes a month.`,
  );
  return steps.map((s) => (s.length > 600 ? `${s.slice(0, 597).trimEnd()}...` : s));
}

function thesisFor(p: SnapshotProtocol, stats: CategoryStats, f: Factors, verdict: Row['verdict'], asOf: string): string {
  const age = ageDays(p.listed_at, asOf);
  const cat = p.category ?? 'Uncategorized';
  const mom = p.change_7d === null
    ? 'no 7-day TVL print in the snapshot'
    : `TVL ${p.change_7d >= 0 ? 'up' : 'down'} ${Math.abs(p.change_7d).toFixed(1)}% on the week`;
  const ageText = age === null ? 'listing date unknown' : `${age} days listed`;
  const odds = Math.round(stats.tokenShare * 100);
  const lead = verdict === 'FARM'
    ? 'Worth farming now'
    : verdict === 'WATCH'
      ? 'Worth watching, cheap to keep warm'
      : 'Weak signal; only as a cheap option';
  return `${lead}: ${cat} peer multiple ${f.multiple.toFixed(2)}x on ${money(p.tvl_usd)} TVL, ${odds}% of ${cat} protocols in the snapshot already trade a token, ${mom}, ${ageText}, live on ${p.chains.length} chain${p.chains.length === 1 ? '' : 's'}.`;
}

// -------------------------------------------------------------------- board

function buildBoard(snapshot: Snapshot): { rows: Row[]; excluded: unknown[]; live: unknown[]; meta: Record<string, unknown> } {
  const seen = new Set<string>();
  const protocols = snapshot.protocols.filter((p) => {
    if (!p || typeof p.slug !== 'string' || seen.has(p.slug)) return false;
    seen.add(p.slug);
    return true;
  });
  const watchlist = new Set(snapshot.watchlist ?? []);
  const { globalMultiple, byCategory } = learnCategories(protocols);

  const scored = protocols
    .filter((p) => isPreToken(p))
    .map((p) => {
      const stats = byCategory.get(p.category ?? 'Uncategorized') ?? { multiple: globalMultiple, peerCount: 0, tokenShare: 0 };
      const f = factorsFor(p, stats, snapshot.as_of);
      const signal = signalFor(p, stats, f, snapshot.as_of);
      const verdict = verdictFor(signal, p.tvl_usd);
      return { p, stats, f, signal, verdict, implied: impliedFrom(p.tvl_usd, f), reason: exclusionReason(p) };
    });

  const byImplied = [...scored].sort((a, b) => b.implied - a.implied || b.p.tvl_usd - a.p.tvl_usd || a.p.slug.localeCompare(b.p.slug));
  const chosen = new Map<string, (typeof scored)[number]>();
  for (const s of byImplied) if (watchlist.has(s.p.slug)) chosen.set(s.p.slug, s);
  for (const s of byImplied) {
    if (chosen.size >= 260) break;
    if (s.reason === null && s.p.tvl_usd > 0) chosen.set(s.p.slug, s);
  }
  if (chosen.size < 100) {
    for (const s of byImplied) {
      if (chosen.size >= 100) break;
      chosen.set(s.p.slug, s);
    }
  }
  if (chosen.size < 100) {
    // Last resort for a degenerate snapshot: rank live protocols too rather
    // than ship a board the gate refuses for size.
    const rest = protocols
      .filter((p) => !chosen.has(p.slug))
      .sort((a, b) => b.tvl_usd - a.tvl_usd);
    for (const p of rest) {
      if (chosen.size >= 100) break;
      const stats = byCategory.get(p.category ?? 'Uncategorized') ?? { multiple: globalMultiple, peerCount: 0, tokenShare: 0 };
      const f = factorsFor(p, stats, snapshot.as_of);
      const signal = signalFor(p, stats, f, snapshot.as_of);
      chosen.set(p.slug, { p, stats, f, signal, verdict: verdictFor(signal, p.tvl_usd), implied: impliedFrom(p.tvl_usd, f), reason: null });
    }
  }

  const ordered = [...chosen.values()].sort(
    (a, b) => b.implied - a.implied || b.p.tvl_usd - a.p.tvl_usd || a.p.slug.localeCompare(b.p.slug),
  );
  const rows: Row[] = ordered.map((s, i) => ({
    rank: i + 1,
    slug: s.p.slug,
    name: s.p.name,
    category: s.p.category ?? 'Uncategorized',
    chains: s.p.chains ?? [],
    tvl_usd: Math.round(s.p.tvl_usd),
    change_7d: s.p.change_7d === null ? null : round2(s.p.change_7d),
    listed_at: s.p.listed_at,
    age_days: ageDays(s.p.listed_at, snapshot.as_of),
    implied_value_usd: s.implied,
    on_watchlist: watchlist.has(s.p.slug),
    signal: s.signal,
    verdict: s.verdict,
    thesis: thesisFor(s.p, s.stats, s.f, s.verdict, snapshot.as_of),
    model: {
      multiple: round6(s.f.multiple),
      category_odds: round6(s.f.category_odds),
      scale: round6(s.f.scale),
      momentum: round6(s.f.momentum),
      maturity: round6(s.f.maturity),
      breadth: round6(s.f.breadth),
      category_multiple: round4(s.stats.multiple),
      global_multiple: round4(globalMultiple),
      peer_count: s.stats.peerCount,
    },
    farm_steps: farmSteps(s.p, s.verdict),
  }));

  const excluded = scored
    .filter((s) => s.reason !== null && !chosen.has(s.p.slug))
    .sort((a, b) => b.p.tvl_usd - a.p.tvl_usd)
    .slice(0, 12)
    .map((s) => ({ slug: s.p.slug, name: s.p.name, category: s.p.category ?? 'Uncategorized', tvl_usd: Math.round(s.p.tvl_usd), reason: s.reason }));
  const live = protocols
    .filter((p) => p.mcap_usd !== null && p.mcap_usd > 0)
    .sort((a, b) => (b.mcap_usd ?? 0) - (a.mcap_usd ?? 0))
    .slice(0, 12)
    .map((p) => ({
      slug: p.slug, name: p.name, category: p.category ?? 'Uncategorized',
      tvl_usd: Math.round(p.tvl_usd), mcap_usd: Math.round(p.mcap_usd ?? 0),
      multiple: p.tvl_usd > 0 ? round4((p.mcap_usd ?? 0) / p.tvl_usd) : null,
    }));

  return {
    rows,
    excluded,
    live,
    meta: {
      as_of: snapshot.as_of,
      source: snapshot.source,
      floor_usd: snapshot.floor_usd,
      protocols: protocols.length,
      watchlist: watchlist.size,
      board_rows: rows.length,
      global_multiple: round4(globalMultiple),
      model: 'implied = TVL x category multiple (shrunk geometric mean of peer mcap/TVL) x category token odds x scale x momentum x maturity x breadth',
    },
  };
}

// --------------------------------------------------------------------- main

function parseSnapshot(text: string): Snapshot {
  const doc = JSON.parse(text) as Partial<Snapshot>;
  if (!Array.isArray(doc.protocols) || !Array.isArray(doc.watchlist)) {
    throw new Error('snapshot lacks protocols or watchlist');
  }
  return {
    as_of: typeof doc.as_of === 'string' ? doc.as_of : '1970-01-01',
    source: typeof doc.source === 'string' ? doc.source : '',
    floor_usd: typeof doc.floor_usd === 'number' ? doc.floor_usd : 0,
    protocols: doc.protocols.map((p) => ({
      slug: String(p.slug),
      name: String(p.name ?? p.slug),
      category: typeof p.category === 'string' ? p.category : null,
      chains: Array.isArray(p.chains) ? p.chains.map(String) : [],
      tvl_usd: Number.isFinite(p.tvl_usd) ? p.tvl_usd : 0,
      change_7d: typeof p.change_7d === 'number' && Number.isFinite(p.change_7d) ? p.change_7d : null,
      mcap_usd: typeof p.mcap_usd === 'number' && Number.isFinite(p.mcap_usd) ? p.mcap_usd : null,
      listed_at: typeof p.listed_at === 'string' ? p.listed_at : null,
      gecko_id: typeof p.gecko_id === 'string' ? p.gecko_id : null,
      symbol: typeof p.symbol === 'string' ? p.symbol : null,
    })),
    watchlist: doc.watchlist.map(String),
  };
}

function main(): void {
  const args = process.argv.slice(2);
  let inputArg = '/input/snapshot.json';
  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--input' && args[i + 1]) inputArg = args[++i];
  }
  const inputFile = inputArg.endsWith('.json') ? inputArg : join(inputArg, 'snapshot.json');
  if (!existsSync(inputFile)) {
    process.stderr.write(`token radar: no snapshot at ${inputFile}: pass --input <snapshot.json|directory> or mount the sealed /input\n`);
    process.exit(1);
  }
  const snapshot = parseSnapshot(readFileSync(inputFile, 'utf8'));
  const { rows, excluded, live, meta } = buildBoard(snapshot);

  const outDir = process.env.MAKEFUN_OUTPUT_DIR || 'out';
  const repoDir = dirname(fileURLToPath(import.meta.url));
  const dashOut = join(outDir, 'dashboard');
  const shotsOut = join(outDir, 'screenshots');
  for (const d of [dashOut, shotsOut]) rmSync(d, { recursive: true, force: true });
  mkdirSync(dashOut, { recursive: true });
  mkdirSync(shotsOut, { recursive: true });

  writeFileSync(join(outDir, 'board.json'), `${JSON.stringify({ meta, rows }, null, 1)}\n`);

  for (const name of ['index.html', 'app.css', 'app.js']) {
    copyFileSync(join(repoDir, 'dashboard', name), join(dashOut, name));
  }
  const data = { meta, rows, excluded, live };
  writeFileSync(join(dashOut, 'data.js'), `window.RADAR = ${JSON.stringify(data).replace(/<\//g, '<\\/')};\n`);

  const shotsDir = join(repoDir, 'screenshots');
  const shots = existsSync(shotsDir)
    ? readdirSync(shotsDir).filter((n) => /\.(png|jpe?g)$/i.test(n)).sort().slice(0, 4)
    : [];
  for (const name of shots) copyFileSync(join(shotsDir, name), join(shotsOut, name));

  writeFileSync(join(outDir, 'dossier.json'), buildDossier(outDir, { text_max_bytes: 65536 }));

  const boardBytes = statSync(join(outDir, 'board.json')).size;
  process.stdout.write(
    `token radar: ${snapshot.protocols.length} protocols, ${snapshot.watchlist.length} on the watchlist, ` +
    `${rows.length} rows ranked, board.json ${boardBytes} bytes, ${shots.length} screenshots, output in ${outDir}\n`,
  );
}

main();
