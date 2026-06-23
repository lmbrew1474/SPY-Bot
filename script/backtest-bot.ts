/**
 * Reproducible backtest for the small-account SPY 0DTE bot profile.
 *
 * ─── WHAT THIS RUNS ─────────────────────────────────────────────────────────
 * It drives the REAL bot decision logic — the same modules the live engine uses:
 *   • signalEngine.generateSignals  (setups + MTF gating + 0DTE contract pick)
 *   • riskManager.sizePosition       (cash + max-loss-per-trade sizing)
 *   • riskManager.evaluatePosition   (hard stop / give-back trailing stop, full position)
 *   • paperState.openPaperPosition / updateTrail / closePaperPosition
 *   • config time-of-day entry filters + hard flatten cutoff
 *
 * Nothing here places a real order; paperState is pure simulation.
 *
 * ─── DATA SOURCE (IMPORTANT) ────────────────────────────────────────────────
 * This environment has NO market-data API keys and no network access to a SPY
 * 1m feed, so the backtest CANNOT use live historical bars. Instead it generates
 * a DETERMINISTIC, seeded synthetic 1m SPY tape for the 5 most recent regular
 * sessions (mix of trend + chop days) plus a synthetic same-day 0DTE option
 * chain whose premium is approximated from the underlying move and time decay.
 *
 * Results are therefore ILLUSTRATIVE of how the strategy behaves mechanically —
 * NOT a claim of real-world profitability. The seed is fixed so runs reproduce.
 * Swap `loadSessions()` for a real 1m loader (Polygon/Tradier) to backtest live
 * data; the per-bar driver below is unchanged.
 *
 * Run: npx tsx script/backtest-bot.ts
 */

import fs from "node:fs";
import {
  generateSignals,
  type SnapshotForSignal,
  type Setup,
  type UnusualOption,
} from "../server/bot/signalEngine.js";
import type { MtfCandle } from "../server/bot/marketStructure.js";
import { aggregateCandles } from "../server/bot/marketStructure.js";
import { getBotConfig, type BotConfig } from "../server/bot/config.js";
import { sizePosition, evaluatePosition } from "../server/bot/riskManager.js";
import {
  openPaperPosition,
  updateTrail,
  closePaperPosition,
  resetPaperState,
  type PaperPosition,
} from "../server/bot/paperState.js";

const START_BALANCE = 1326.24;
const OUT_DIR = "/home/user/workspace";

// ─── Deterministic PRNG (mulberry32) so the backtest reproduces exactly ────────
function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

interface Session {
  date: string; // YYYY-MM-DD (NY market date)
  bars: MtfCandle[]; // 1m bars 08:30→15:00 CT
  bias: "Call" | "Put"; // dominant intended direction for the day
  label: string;
}

// CT session is 08:30–15:00 → 390 one-minute bars. We model each bar's time in
// UTC (CDT = UTC-5 in June) so the bot's CT-based time filters behave correctly.
const SESSION_BARS = 390;
const SPY_BASE = 565; // plausible 2026 SPY level

/**
 * Build one synthetic session: a drift+noise 1m random walk. `regime` controls
 * the day's character so the 5-session set mixes clean trends and chop (chop
 * days SHOULD be mostly filtered out by the strict MTF gate — that is the point).
 */
function buildSession(
  date: string,
  rand: () => number,
  regime: "trend-up" | "trend-down" | "chop",
  open: number,
): Session {
  const bars: MtfCandle[] = [];
  let price = open;
  // Per-bar drift (in $) and noise scale by regime.
  const drift =
    regime === "trend-up" ? 0.012 : regime === "trend-down" ? -0.012 : 0.0;
  const noise = regime === "chop" ? 0.09 : 0.06;

  // Base date at 08:30 CT = 13:30 UTC (CDT).
  const dayStartUtc = new Date(`${date}T13:30:00Z`).getTime();

  for (let i = 0; i < SESSION_BARS; i += 1) {
    const open0 = price;
    // Mild mean-reversion in chop, momentum in trends.
    const shock = (rand() - 0.5) * 2 * noise;
    const momentum = regime === "chop" ? -(price - open) * 0.002 : 0;
    const close0 = open0 + drift + shock + momentum;
    const hi = Math.max(open0, close0) + rand() * 0.05;
    const lo = Math.min(open0, close0) - rand() * 0.05;
    bars.push({
      time: new Date(dayStartUtc + i * 60_000).toISOString(),
      open: round(open0),
      high: round(hi),
      low: round(lo),
      close: round(close0),
      volume: 800_000 + Math.floor(rand() * 600_000),
    });
    price = close0;
  }

  const bias: "Call" | "Put" = regime === "trend-down" ? "Put" : "Call";
  return { date, bars, bias, label: regime };
}

/**
 * The 5 most recent *available* sessions for this run. With no live feed we use
 * the five business days ending 2026-06-02 and assign a regime mix. Replace this
 * with a real loader to backtest actual SPY 1m history.
 */
function loadSessions(): Session[] {
  const rand = mulberry32(0x5be0d7e); // fixed seed → reproducible
  const dates = [
    { date: "2026-05-27", regime: "trend-up" as const },
    { date: "2026-05-28", regime: "chop" as const },
    { date: "2026-05-29", regime: "trend-down" as const },
    { date: "2026-06-01", regime: "trend-up" as const },
    { date: "2026-06-02", regime: "chop" as const },
  ];
  const sessions: Session[] = [];
  let open = SPY_BASE;
  for (const d of dates) {
    const s = buildSession(d.date, rand, d.regime, open);
    sessions.push(s);
    open = s.bars[s.bars.length - 1].close; // carry close→next open (gap-free)
  }
  return sessions;
}

// ─── Synthetic 0DTE option model ───────────────────────────────────────────────
// Approximate a near-ATM 0DTE premium from intrinsic + a time-decayed extrinsic
// component. Premium per share; contract value = premium × 100. This is a coarse
// model (no IV surface) but is monotonic in the right direction and decays to
// expiry, which is what the exit logic is exercised against.
function optionPremium(
  spot: number,
  strike: number,
  side: "Call" | "Put",
  minutesToClose: number,
): number {
  const intrinsic = side === "Call" ? Math.max(0, spot - strike) : Math.max(0, strike - spot);
  // Extrinsic ~ proportional to sqrt(time left) and a vol term; shrinks to 0.
  const tFrac = Math.max(0, minutesToClose) / SESSION_BARS;
  const extrinsic = 0.9 * Math.sqrt(tFrac) * (0.6 + 0.4 * Math.exp(-Math.abs(spot - strike) / 1.5));
  return round(intrinsic + extrinsic);
}

const occStrike = (strike: number) => String(Math.round(strike * 1000)).padStart(8, "0");
const occSymbol = (side: "Call" | "Put", strike: number, date: string) =>
  `SPY${date.slice(2).replace(/-/g, "")}${side === "Call" ? "C" : "P"}${occStrike(strike)}`;

/** Build a small same-day 0DTE chain around spot for one direction. */
function buildChain(
  spot: number,
  side: "Call" | "Put",
  date: string,
  minutesToClose: number,
): UnusualOption[] {
  const atm = Math.round(spot);
  const strikes = [atm - 2, atm - 1, atm, atm + 1, atm + 2];
  return strikes.map((strike) => {
    const prem = optionPremium(spot, strike, side, minutesToClose);
    const bid = round(Math.max(0.01, prem - 0.03));
    const ask = round(prem + 0.03);
    return {
      symbol: occSymbol(side, strike, date),
      expiry: date,
      strike,
      side,
      last: prem,
      bid,
      ask,
      volume: 18_000 + Math.floor(Math.abs(strike - atm) === 1 ? 6000 : 0),
      openInterest: 3000,
      volumeOiRatio: 6,
      premium: prem * 100 * 20000,
      unusualScore: 78,
      flag: "synthetic",
    };
  });
}

/** Derive a 2m setup card from the recent 1m structure for a direction. */
function buildSetup(bars: MtfCandle[], bias: "Call" | "Put"): Setup {
  const last = bars[bars.length - 1];
  const prior = bars[Math.max(0, bars.length - 6)];
  const slope = last.close - prior.close;
  // Confidence scales with how strongly recent price agrees with the bias.
  const agree = bias === "Call" ? slope : -slope;
  const confidence = Math.max(50, Math.min(80, Math.round(60 + agree * 12)));
  return {
    title: "0DTE momentum setup (synthetic)",
    bias,
    confidence,
    trigger: `${bias === "Call" ? "Up" : "Down"} momentum on 2m`,
    invalidation: "2m close back through VWAP",
    rationale: "backtest-derived",
  };
}

// ─── Trade record ───────────────────────────────────────────────────────────────
interface TradeRecord {
  date: string;
  symbol: string;
  side: "Call" | "Put";
  strike: number;
  contracts: number;
  entryAt: string;
  entryPremium: number;
  exitAt: string;
  exitPremium: number;
  reason: string;
  pnl: number;
  balanceAfter: number;
}

function round(v: number, dp = 2): number {
  const f = 10 ** dp;
  return Math.round(v * f) / f;
}

// ─── Backtest driver ──────────────────────────────────────────────────────────
function run() {
  const cfg: BotConfig = { ...getBotConfig(), accountStartBalance: START_BALANCE };
  const sessions = loadSessions();
  const trades: TradeRecord[] = [];
  let balance = START_BALANCE;
  let dailyLoss = 0;

  for (const session of sessions) {
    resetPaperState();
    dailyLoss = 0;
    let openPos: PaperPosition | null = null;
    let openContract: { strike: number; side: "Call" | "Put" } | null = null;
    let entryBarIndex = -1;

    for (let i = 30; i < session.bars.length; i += 1) {
      const now = new Date(session.bars[i].time);
      const minutesToClose = session.bars.length - i;
      const window = session.bars.slice(0, i + 1);
      const spot = window[window.length - 1].close;

      // ── Manage an open position first (exit logic) ──
      if (openPos && openContract) {
        const mark = optionPremium(spot, openContract.strike, openContract.side, minutesToClose);
        updateTrail(openPos.id, mark);
        const action = evaluatePosition(openPos, mark, cfg, now);
        if (action.kind === "stop" || action.kind === "flatten") {
          const closePrem = action.kind === "stop" || action.kind === "flatten" ? action.closePremium : mark;
          const closed = closePaperPosition(openPos.id, closePrem, action.reason);
          if (closed) {
            const pnl = closed.pnl ?? 0;
            balance += pnl;
            if (pnl < 0) dailyLoss += Math.abs(pnl);
            trades.push({
              date: session.date,
              symbol: closed.symbol,
              side: closed.side,
              strike: closed.strike,
              contracts: closed.contracts,
              entryAt: closed.entryAt,
              entryPremium: closed.entryPremium,
              exitAt: closed.closeAt ?? now.toISOString(),
              exitPremium: closePrem,
              reason: action.reason,
              pnl,
              balanceAfter: round(balance),
            });
          }
          openPos = null;
          openContract = null;
        }
        continue; // one position at a time in this small-account backtest
      }

      // Respect the daily dollar-loss stop.
      if (dailyLoss >= cfg.maxDailyLoss) continue;

      // ── Look for an entry ──
      const chain = buildChain(spot, session.bias, session.date, minutesToClose);
      const snapshot: SnapshotForSignal = {
        spy: {
          price: spot,
          dailyOpen: session.bars[0].open,
          candles: window,
          candles5m: aggregateCandles(window, 5),
          candles15m: aggregateCandles(window, 15),
          candles30m: aggregateCandles(window, 30),
        },
        setups: [buildSetup(window, session.bias)],
        unusualOptions: chain,
        economicCalendar: [],
      };

      const signals = generateSignals(snapshot, cfg, now);
      const actionable = signals.find(
        (s) => s.status === "ACTIONABLE" && s.contract && s.isZeroDte && s.confidence >= cfg.autoMinConfidence,
      );
      if (!actionable || !actionable.contract) continue;

      const entryPremium = actionable.suggestedEntryPremium ?? actionable.contract.ask;
      const sizing = sizePosition(entryPremium, cfg, balance);
      if (!sizing.allowed || sizing.contracts < 1) continue;

      // Cost must fit the running balance (cash-settled buy).
      const cost = entryPremium * 100 * sizing.contracts;
      if (cost > balance) continue;

      openPos = openPaperPosition({
        symbol: actionable.contract.symbol,
        side: actionable.contract.side,
        strike: actionable.contract.strike,
        expiry: actionable.contract.expiry,
        contracts: sizing.contracts,
        entryPremium,
        stopFraction: cfg.stopLossFraction,
        takeProfitFraction: cfg.takeProfitFraction,
        trailStartFraction: cfg.trailStartFraction,
        trailGivebackFraction: cfg.trailGivebackFraction,
        breakevenArmFraction: cfg.breakevenArmFraction,
      });
      openContract = { strike: actionable.contract.strike, side: actionable.contract.side };
      entryBarIndex = i;
      void entryBarIndex;
    }

    // End-of-session: force-close any residual open position at the last mark.
    if (openPos && openContract) {
      const lastSpot = session.bars[session.bars.length - 1].close;
      const mark = optionPremium(lastSpot, openContract.strike, openContract.side, 0);
      const closed = closePaperPosition(openPos.id, mark, "End-of-session flatten (backtest)");
      if (closed) {
        const pnl = closed.pnl ?? 0;
        balance += pnl;
        trades.push({
          date: session.date,
          symbol: closed.symbol,
          side: closed.side,
          strike: closed.strike,
          contracts: closed.contracts,
          entryAt: closed.entryAt,
          entryPremium: closed.entryPremium,
          exitAt: closed.closeAt ?? "",
          exitPremium: mark,
          reason: "End-of-session flatten (backtest)",
          pnl,
          balanceAfter: round(balance),
        });
      }
    }
  }

  return summarize(sessions, trades, balance);
}

interface Summary {
  startBalance: number;
  endBalance: number;
  netPnl: number;
  returnPct: number;
  totalTrades: number;
  wins: number;
  losses: number;
  winRate: number;
  avgWin: number;
  avgLoss: number;
  profitFactor: number | null;
  maxDrawdown: number;
  bestTrade: number;
  worstTrade: number;
  perSession: Array<{ date: string; label: string; trades: number; pnl: number }>;
}

function summarize(sessions: Session[], trades: TradeRecord[], endBalance: number): { summary: Summary; trades: TradeRecord[] } {
  const wins = trades.filter((t) => t.pnl > 0);
  const losses = trades.filter((t) => t.pnl < 0);
  const grossWin = wins.reduce((s, t) => s + t.pnl, 0);
  const grossLoss = Math.abs(losses.reduce((s, t) => s + t.pnl, 0));

  // Max drawdown on the running balance.
  let peak = START_BALANCE;
  let maxDd = 0;
  let bal = START_BALANCE;
  for (const t of trades) {
    bal = t.balanceAfter;
    if (bal > peak) peak = bal;
    const dd = peak - bal;
    if (dd > maxDd) maxDd = dd;
  }

  const perSession = sessions.map((s) => {
    const st = trades.filter((t) => t.date === s.date);
    return {
      date: s.date,
      label: s.label,
      trades: st.length,
      pnl: round(st.reduce((a, t) => a + t.pnl, 0)),
    };
  });

  const summary: Summary = {
    startBalance: START_BALANCE,
    endBalance: round(endBalance),
    netPnl: round(endBalance - START_BALANCE),
    returnPct: round(((endBalance - START_BALANCE) / START_BALANCE) * 100),
    totalTrades: trades.length,
    wins: wins.length,
    losses: losses.length,
    winRate: trades.length ? round((wins.length / trades.length) * 100) : 0,
    avgWin: wins.length ? round(grossWin / wins.length) : 0,
    avgLoss: losses.length ? round(grossLoss / losses.length) : 0,
    profitFactor: grossLoss > 0 ? round(grossWin / grossLoss) : null,
    maxDrawdown: round(maxDd),
    bestTrade: trades.length ? round(Math.max(...trades.map((t) => t.pnl))) : 0,
    worstTrade: trades.length ? round(Math.min(...trades.map((t) => t.pnl))) : 0,
    perSession,
  };
  return { summary, trades };
}

// ─── Output writers ─────────────────────────────────────────────────────────────
function writeReports(summary: Summary, trades: TradeRecord[]) {
  fs.writeFileSync(
    `${OUT_DIR}/spy_bot_trail35_giveback5_backtest_results.json`,
    JSON.stringify({ generatedAt: new Date().toISOString(), summary, trades }, null, 2),
  );

  const header = "date,symbol,side,strike,contracts,entryAt,entryPremium,exitAt,exitPremium,pnl,balanceAfter,reason";
  const rows = trades.map((t) =>
    [
      t.date,
      t.symbol,
      t.side,
      t.strike,
      t.contracts,
      t.entryAt,
      t.entryPremium,
      t.exitAt,
      t.exitPremium,
      t.pnl,
      t.balanceAfter,
      `"${t.reason.replace(/"/g, "'")}"`,
    ].join(","),
  );
  fs.writeFileSync(`${OUT_DIR}/spy_bot_trail35_giveback5_backtest_trades.csv`, [header, ...rows].join("\n") + "\n");

  const md = renderMarkdown(summary, trades);
  fs.writeFileSync(`${OUT_DIR}/spy_bot_trail35_giveback5_backtest_report.md`, md);
}

function renderMarkdown(s: Summary, trades: TradeRecord[]): string {
  const lines: string[] = [];
  lines.push("# SPY 0DTE Bot — Trailing-Stop Backtest ($1,326.24)");
  lines.push("");
  lines.push(`Generated: ${new Date().toISOString()}`);
  lines.push("");
  lines.push("> ⚠ **Synthetic data fallback.** No market-data API keys or SPY 1m history feed were");
  lines.push("> available in this environment, so the backtest runs the **real bot logic** over a");
  lines.push("> **deterministic, seeded synthetic** 1m SPY tape (5 sessions: trend/chop mix) and a");
  lines.push("> synthetic same-day 0DTE chain. Numbers are **illustrative of strategy mechanics**,");
  lines.push("> not a claim of real-world profitability. Replace `loadSessions()` with a real 1m");
  lines.push("> loader to backtest live history. **0DTE options can expire worthless — not advice.**");
  lines.push("");
  lines.push("## Headline");
  lines.push("");
  lines.push("| Metric | Value |");
  lines.push("| --- | --- |");
  lines.push(`| Start balance | $${s.startBalance.toFixed(2)} |`);
  lines.push(`| End balance | $${s.endBalance.toFixed(2)} |`);
  lines.push(`| Net P&L | $${s.netPnl.toFixed(2)} |`);
  lines.push(`| Return | ${s.returnPct.toFixed(2)}% |`);
  lines.push(`| Total trades | ${s.totalTrades} |`);
  lines.push(`| Win rate | ${s.winRate.toFixed(1)}% (${s.wins}W / ${s.losses}L) |`);
  lines.push(`| Avg win | $${s.avgWin.toFixed(2)} |`);
  lines.push(`| Avg loss | $${s.avgLoss.toFixed(2)} |`);
  lines.push(`| Profit factor | ${s.profitFactor === null ? "n/a (no losses)" : s.profitFactor.toFixed(2)} |`);
  lines.push(`| Max drawdown | $${s.maxDrawdown.toFixed(2)} |`);
  lines.push(`| Best / worst trade | $${s.bestTrade.toFixed(2)} / $${s.worstTrade.toFixed(2)} |`);
  lines.push("");
  lines.push("## Risk profile under test");
  lines.push("");
  const rc = getBotConfig();
  const armPct = Math.round(rc.trailStartFraction * 100);
  const gbPct = Math.round(rc.trailGivebackFraction * 100);
  const stopPct = Math.round(rc.stopLossFraction * 100);
  lines.push(`- Hard stop loss: ${stopPct}% of premium · NO fixed take-profit (let winners run)`);
  lines.push(`- Trailing stop: arms at +${armPct}%, exits on a ${gbPct}% give-back from the post-arm peak`);
  lines.push(`- All sizes (${rc.minContractsPerTrade}–${rc.preferredContractsPerTrade} contract ladder): full position runs together, no partial trims`);
  lines.push(`- Exits: hard stop -${stopPct}% · +${armPct}% arm / ${gbPct}% give-back trailing stop · flatten/invalidation`);
  lines.push("- Max loss per trade: $100 (~7.5% of account) · Daily loss stop (backtest): $1000");
  lines.push("- Entry filters: 30m+15m trend alignment, 5m setup + 1m trigger required;");
  lines.push("  no time-of-day entry blockers; hard flatten 14:30 CT");
  lines.push(`- Quality filters: min option premium $${rc.minOptionPremium.toFixed(2)}, max spread ${Math.round(rc.maxSpreadPct * 100)}% of mid`);
  lines.push(`- Sizing ladder: preferred ${rc.preferredContractsPerTrade} → fallback steps down to minimum ${rc.minContractsPerTrade} (blocks below ${rc.minContractsPerTrade}), capped by cash and per-trade stop risk`);
  lines.push("");
  lines.push("## Per-session");
  lines.push("");
  lines.push("| Date | Regime | Trades | P&L |");
  lines.push("| --- | --- | --- | --- |");
  for (const p of s.perSession) {
    lines.push(`| ${p.date} | ${p.label} | ${p.trades} | $${p.pnl.toFixed(2)} |`);
  }
  lines.push("");
  lines.push("## Trades");
  lines.push("");
  if (!trades.length) {
    lines.push("_No trades were taken — the strict entry filters blocked every bar (e.g. chop-only)._");
  } else {
    lines.push("| Date | Side | Strike | Qty | Entry | Exit | P&L | Reason |");
    lines.push("| --- | --- | --- | --- | --- | --- | --- | --- |");
    for (const t of trades) {
      lines.push(
        `| ${t.date} | ${t.side} | ${t.strike} | ${t.contracts} | ${t.entryPremium.toFixed(2)} | ${t.exitPremium.toFixed(2)} | $${t.pnl.toFixed(2)} | ${t.reason.slice(0, 60)} |`,
      );
    }
  }
  lines.push("");
  return lines.join("\n");
}

const { summary, trades } = run();
writeReports(summary, trades);
console.log("Backtest complete.");
console.log(JSON.stringify(summary, null, 2));
console.log("\nReports written to:");
console.log(`  ${OUT_DIR}/spy_bot_trail35_giveback5_backtest_report.md`);
console.log(`  ${OUT_DIR}/spy_bot_trail35_giveback5_backtest_results.json`);
console.log(`  ${OUT_DIR}/spy_bot_trail35_giveback5_backtest_trades.csv`);
