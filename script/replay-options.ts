/**
 * Phase 2 — single-session SPY 0DTE replay with OPTIONAL real options quotes.
 *
 * Drives the REAL bot decision modules (same as the live engine):
 *   • inferSetups       (server/setups.ts)
 *   • generateSignals   (server/bot/signalEngine.ts)
 *   • canOpenPosition   (server/bot/riskManager.ts)
 *   • sizePosition      (server/bot/riskManager.ts)
 *   • evaluatePosition  (server/bot/riskManager.ts)
 *   • paperState        (server/bot/paperState.ts) — pure simulation, NO live orders
 *
 * The MODELED premium path (intrinsic + sqrt-time extrinsic, fixed $0.06 spread)
 * is byte-faithful to the prior single-day harness: with replay DISABLED (or no
 * quote files present) this reproduces netPnl $1688 / 26 trades on
 * SPY_2026-06-11_1min.csv. Modeled premiums ALWAYS drive sizing, cost, and P&L.
 *
 * When BOT_OPTIONS_REPLAY_ENABLED=true and a quote file exists for the session,
 * real bid/ask quotes are aligned to each candle and a conservative fill is
 * computed (entry=ask, exit=bid by default). Real fills are REPORT-ONLY: they
 * populate the model-vs-real fill comparison but never change modeled P&L.
 *
 * Nothing here places a real order or calls any live Tradier order endpoint.
 */

import fs from "node:fs";
import {
  generateSignals,
  type SnapshotForSignal,
  type UnusualOption,
  type BotSignal,
} from "../server/bot/signalEngine.js";
import { inferSetups, type Candle, type SetupSentiment, type SetupLiquidity } from "../server/setups.js";
import { detectMarketRegime, type MtfCandle } from "../server/bot/marketStructure.js";
import { getBotConfig, type BotConfig } from "../server/bot/config.js";
import { sizePosition, evaluatePosition, canOpenPosition } from "../server/bot/riskManager.js";
import {
  openPaperPosition,
  updateTrail,
  closePaperPosition,
  resetPaperState,
  recordHardStop,
  classifyExitReason,
  type PaperPosition,
} from "../server/bot/paperState.js";
import {
  loadOptionQuotes,
  buildQuoteIndex,
  alignQuote,
  fillPremium,
  aggregateFillComparison,
  type QuoteIndex,
  type FillModel,
  type FillComparisonInput,
  type FillSource,
} from "../server/bot/optionsReplay.js";

const CSV = process.env.SPY_CSV ?? "/home/user/workspace/market_data/SPY_2026-06-11_1min.csv";
const START_BALANCE = 1371.04;
const SESSION_BARS = 390;

// ── helpers replicated verbatim from the prior harness / server/routes.ts ──────
function round(value: number, decimals = 2) {
  const f = 10 ** decimals;
  return Math.round(value * f) / f;
}
function clamp(value: number, min: number, max: number) {
  return Math.max(min, Math.min(max, value));
}
function maxWickPct() { return 0.002; }
function maxWickAbs() { return 1.5; }
function marketLabel(date: Date) {
  return date.toLocaleTimeString("en-US", { hour: "numeric", minute: "2-digit", timeZone: "America/Chicago" });
}
function sanitizeCandle(candle: Candle): Candle {
  const priceRef = Math.abs(candle.open + candle.close) / 2 || 1;
  const maxWick = Math.min(priceRef * maxWickPct(), maxWickAbs());
  const bodyHigh = Math.max(candle.open, candle.close);
  const bodyLow = Math.min(candle.open, candle.close);
  const fallbackWickHigh = 0.05;
  const fallbackWickLow = 0.05;
  const safeHigh =
    !Number.isFinite(candle.high) || candle.high < bodyHigh || candle.high > bodyHigh + maxWick
      ? bodyHigh + fallbackWickHigh : candle.high;
  const safeLow =
    !Number.isFinite(candle.low) || candle.low > bodyLow || candle.low < bodyLow - maxWick
      ? bodyLow - fallbackWickLow : candle.low;
  if (safeHigh === candle.high && safeLow === candle.low) return candle;
  return { ...candle, high: round(safeHigh, 2), low: round(safeLow, 2) };
}

function addIndicators(candles: Candle[]): Candle[] {
  let cumulativePriceVolume = 0;
  let cumulativeVolume = 0;
  let ema12 = candles[0]?.close ?? 0;
  let ema26 = candles[0]?.close ?? 0;
  let macdSignal = 0;
  let ema200 = candles[0]?.close ?? 0;
  return candles.map(sanitizeCandle).map((candle, index) => {
    const typical = (candle.high + candle.low + candle.close) / 3;
    cumulativePriceVolume += typical * candle.volume;
    cumulativeVolume += candle.volume;
    const k12 = 2 / 13, k26 = 2 / 27, k9 = 2 / 10, k200 = 2 / 201;
    ema12 = candle.close * k12 + ema12 * (1 - k12);
    ema26 = candle.close * k26 + ema26 * (1 - k26);
    const macd = ema12 - ema26;
    macdSignal = macd * k9 + macdSignal * (1 - k9);
    ema200 = candle.close * k200 + ema200 * (1 - k200);
    const lookback = candles.slice(Math.max(0, index - 13), index + 1);
    const highestHigh = Math.max(...lookback.map((i) => i.high));
    const lowestLow = Math.min(...lookback.map((i) => i.low));
    const williamsR = highestHigh === lowestLow ? -50 : ((highestHigh - candle.close) / (highestHigh - lowestLow)) * -100;
    const directionalVolume = candle.close >= candle.open ? candle.volume : candle.volume * -1;
    return {
      ...candle,
      vwap: round(cumulativeVolume ? cumulativePriceVolume / cumulativeVolume : candle.close, 2),
      ema200: round(ema200, 2),
      macd: round(macd, 3),
      signal: round(macdSignal, 3),
      histogram: round(macd - macdSignal, 3),
      williamsR: round(williamsR, 1),
      liquidityIn: Math.max(0, directionalVolume),
      liquidityOut: Math.abs(Math.min(0, directionalVolume)),
    };
  });
}

function aggregateByMinutes(candles: Candle[], minutes: number): Candle[] {
  if (!candles.length) return [];
  const bucketSizeMs = minutes * 60_000;
  const buckets = new Map<number, Candle[]>();
  for (const c of candles) {
    const b = Math.floor(new Date(c.time).getTime() / bucketSizeMs);
    const list = buckets.get(b);
    if (list) list.push(c); else buckets.set(b, [c]);
  }
  const out: Candle[] = [];
  for (const b of Array.from(buckets.keys()).sort((a, z) => a - z)) {
    const items = buckets.get(b)!.sort((a, z) => new Date(a.time).getTime() - new Date(z.time).getTime());
    const open = items[0].open;
    const close = items[items.length - 1].close;
    const bodyHigh = Math.max(open, close), bodyLow = Math.min(open, close);
    const aggMaxWick = Math.min(bodyHigh * maxWickPct(), maxWickAbs());
    const highs = items.map((i) => i.high).filter((v) => Number.isFinite(v) && v >= bodyHigh && v <= bodyHigh + aggMaxWick);
    const lows = items.map((i) => i.low).filter((v) => Number.isFinite(v) && v <= bodyLow && v >= bodyLow - aggMaxWick);
    const high = highs.length ? Math.max(...highs, open, close) : Math.max(open, close) + 0.05;
    const low = lows.length ? Math.min(...lows, open, close) : Math.min(open, close) - 0.05;
    const volume = items.reduce((s, i) => s + i.volume, 0);
    const time = new Date(b * bucketSizeMs);
    out.push({ time: time.toISOString(), label: marketLabel(time), open: round(open), high: round(high), low: round(low), close: round(close), volume });
  }
  return addIndicators(out.map(sanitizeCandle));
}

function inferSentiment(candles: Candle[], dailyOpen: number): SetupSentiment {
  const last = candles[candles.length - 1];
  const previous = candles[candles.length - 8] ?? candles[0];
  let score = 0;
  const pos: string[] = [], neg: string[] = [];
  if (last.close > (last.vwap ?? last.close)) { score += 22; pos.push("SPY above VWAP"); } else { score -= 22; neg.push("SPY below VWAP"); }
  if (last.close > dailyOpen) { score += 16; pos.push("Above daily open"); } else { score -= 16; neg.push("Below daily open"); }
  if ((last.histogram ?? 0) > 0) { score += 18; pos.push("MACD positive"); } else { score -= 18; neg.push("MACD negative"); }
  if ((last.williamsR ?? -50) > -35) { score += 9; pos.push("Williams%R upside"); } else if ((last.williamsR ?? -50) < -65) { score -= 9; neg.push("Williams%R downside"); }
  if (last.close > previous.close) { score += 10; pos.push("Slope rising"); } else { score -= 10; neg.push("Slope falling"); }
  const bounded = clamp(score, -100, 100);
  const label = bounded > 18 ? "Bullish" : bounded < -18 ? "Bearish" : "Neutral";
  const drivers = label === "Bullish" ? pos.slice(0, 4) : label === "Bearish" ? neg.slice(0, 4) : [...pos.slice(0, 2), ...neg.slice(0, 2)];
  return { label, score: Math.round(bounded), drivers: drivers.length ? drivers : ["Mixed"] };
}

function inferLiquidity(candles: Candle[]): SetupLiquidity {
  const recent = candles.slice(-18);
  const netFlow = recent.reduce((s, c) => s + (c.liquidityIn ?? 0) - (c.liquidityOut ?? 0), 0);
  const lastPrice = candles[candles.length - 1].close;
  const roundedStrike = Math.round(lastPrice);
  const highVolume = [...candles].sort((a, b) => b.volume - a.volume).slice(0, 8).map((c) => Math.round(c.close * 2) / 2);
  const supports = Array.from(new Set(highVolume.filter((p) => p <= lastPrice).concat([roundedStrike - 1, roundedStrike - 2]))).sort((a, b) => b - a).slice(0, 3);
  const resistances = Array.from(new Set(highVolume.filter((p) => p >= lastPrice).concat([roundedStrike + 1, roundedStrike + 2]))).sort((a, b) => a - b).slice(0, 3);
  return {
    netFlow: Math.round(netFlow),
    callWall: round(resistances[0] ?? roundedStrike + 1, 1),
    putWall: round(supports[0] ?? roundedStrike - 1, 1),
    supportZones: supports.map((p) => round(p, 1)),
    resistanceZones: resistances.map((p) => round(p, 1)),
  };
}

// ── MODELED 0DTE premium (same coarse model as the prior harness) ──────────────
function optionPremium(spot: number, strike: number, side: "Call" | "Put", minutesToClose: number): number {
  const intrinsic = side === "Call" ? Math.max(0, spot - strike) : Math.max(0, strike - spot);
  const tFrac = Math.max(0, minutesToClose) / SESSION_BARS;
  const extrinsic = 0.9 * Math.sqrt(tFrac) * (0.6 + 0.4 * Math.exp(-Math.abs(spot - strike) / 1.5));
  return round(intrinsic + extrinsic);
}
const occStrike = (s: number) => String(Math.round(s * 1000)).padStart(8, "0");
const occSymbol = (sessionDate: string, side: "Call" | "Put", strike: number) =>
  `SPY${sessionDate.slice(2).replace(/-/g, "")}${side === "Call" ? "C" : "P"}${occStrike(strike)}`;
function buildChain(sessionDate: string, spot: number, side: "Call" | "Put", minutesToClose: number): UnusualOption[] {
  const atm = Math.round(spot);
  return [atm - 2, atm - 1, atm, atm + 1, atm + 2].map((strike) => {
    const prem = optionPremium(spot, strike, side, minutesToClose);
    return {
      symbol: occSymbol(sessionDate, side, strike), expiry: sessionDate, strike, side,
      last: prem, bid: round(Math.max(0.01, prem - 0.03)), ask: round(prem + 0.03),
      volume: 18_000 + (Math.abs(strike - atm) === 1 ? 6000 : 0), openInterest: 3000,
      volumeOiRatio: 6, premium: prem * 100 * 20000, unusualScore: 78, flag: "modeled",
    } as UnusualOption;
  });
}

// ── load real CSV, single session (UTC date part) ──────────────────────────────
function loadSession(): { date: string; bars: Candle[] } {
  const raw = fs.readFileSync(CSV, "utf8").trim().split("\n");
  const rows = raw.slice(1);
  const bars: Candle[] = [];
  let date = "";
  for (const line of rows) {
    const [ts, open, high, low, close, volume] = line.split(",");
    const t = new Date(`${ts}Z`);
    if (!date) date = ts.slice(0, 10);
    bars.push({
      time: t.toISOString(), label: marketLabel(t),
      open: Number(open), high: Number(high), low: Number(low), close: Number(close), volume: Number(volume),
    });
  }
  bars.sort((a, z) => new Date(a.time).getTime() - new Date(z.time).getTime());
  return { date, bars };
}

function classifyExit(reason: string): string {
  const r = reason.toLowerCase();
  if (r.includes("profit-lock")) return "profit-lock";
  if (r.includes("breakeven")) return "breakeven";
  if (r.includes("trailing")) return "trail";
  if (r.includes("stop loss")) return "hard-stop";
  if (r.includes("flatten")) return "time-flatten";
  return "other";
}
function classifySource(sig: BotSignal): string {
  if (sig.exceptionSource) return sig.exceptionSource;
  if (sig.mtf?.pullbackSource) return sig.mtf.pullbackSource;
  const tt = (sig.triggerText || "");
  if (tt.includes("[vwap-reclaim]")) return "VWAP_RECLAIM";
  if (tt.includes("[vwap-fade]")) return "VWAP_FADE";
  const gate = (sig.mtf?.gateReason || "");
  if (gate.includes("(vwap-reclaim)")) return "GENERIC_VWAP_RECLAIM_5m";
  if (gate.includes("(vwap-loss)")) return "GENERIC_VWAP_LOSS_5m";
  if (gate.includes("(continuation)")) return "GENERIC_CONTINUATION_5m";
  if (gate.includes("(rejection)")) return "GENERIC_REJECTION_5m";
  return "OTHER";
}

interface TradeRecord {
  symbol: string; side: "Call" | "Put"; strike: number; contracts: number;
  entryAt: string; entryPremium: number; exitAt: string; exitPremium: number;
  reason: string; exitClass: string; source: string; pnl: number; balanceAfter: number;
  fillSource: FillSource; actualEntryFill: number | null; actualExitFill: number | null;
}

// ── resolve a real-quote file for the session, if replay is enabled ────────────
function resolveQuoteIndex(cfg: BotConfig, sessionDate: string): QuoteIndex | null {
  if (!cfg.optionsReplayEnabled) return null;
  const base = `${cfg.optionsReplayPath}/SPY_${sessionDate}`;
  for (const ext of [".csv", ".jsonl"]) {
    const file = `${base}${ext}`;
    if (fs.existsSync(file)) {
      const quotes = loadOptionQuotes(file);
      return buildQuoteIndex(quotes);
    }
  }
  return null;
}

function run() {
  const cfg: BotConfig = { ...getBotConfig(), accountStartBalance: START_BALANCE };
  const session = loadSession();
  const SESSION_DATE = session.date;
  const allBars = session.bars;
  const trades: TradeRecord[] = [];
  let balance = START_BALANCE;

  const fillModel: FillModel = { mode: cfg.optionsFillMode, spreadFactor: cfg.optionsFillSpreadFactor };
  const quoteIndex = resolveQuoteIndex(cfg, SESSION_DATE);
  const replayActive = quoteIndex !== null;
  let staleQuoteCount = 0;
  const comparisons: FillComparisonInput[] = [];

  resetPaperState();
  let netRealizedToday = 0;
  let tradesOpenedToday = 0;
  const dailyLossUsed = () => Math.max(0, -netRealizedToday);

  let openPos: PaperPosition | null = null;
  let openContract:
    | { symbol: string; strike: number; side: "Call" | "Put"; source: string; entryBarTime: string;
        actualEntryFill: number | null; entryFillSource: FillSource }
    | null = null;

  for (let i = 30; i < allBars.length; i += 1) {
    const now = new Date(allBars[i].time);
    const minutesToClose = allBars.length - i;
    const window1m = addIndicators(allBars.slice(0, i + 1));
    const spot = window1m[window1m.length - 1].close;

    // ── manage open position first ──
    if (openPos && openContract) {
      const mark = optionPremium(spot, openContract.strike, openContract.side, minutesToClose);
      updateTrail(openPos.id, mark);
      // Phase 4: regime for the adaptive trail (only computed when enabled, so the
      // modeled baseline with adaptive trailing OFF is byte-identical).
      let exitRegime = null as ReturnType<typeof detectMarketRegime>["regime"] | null;
      if (cfg.adaptiveTrailEnabled) {
        const c5 = aggregateByMinutes(window1m, 5) as unknown as MtfCandle[];
        const c15 = aggregateByMinutes(window1m, 15) as unknown as MtfCandle[];
        const c30 = aggregateByMinutes(window1m, 30) as unknown as MtfCandle[];
        exitRegime = detectMarketRegime(
          { candles5m: c5, candles15m: c15, candles30m: c30 },
          { chopTrendScoreMax: cfg.chopTrendScoreMax },
        ).regime;
      }
      const action = evaluatePosition(openPos, mark, cfg, now, { regime: exitRegime });
      if (action.kind === "stop" || action.kind === "flatten") {
        const closePrem = action.closePremium;
        // Optional real exit fill (report-only).
        let actualExitFill: number | null = null;
        let exitFillSource: FillSource = "modeled";
        if (quoteIndex) {
          const aligned = alignQuote(quoteIndex, openContract.symbol, now.getTime(), cfg.optionsReplayMaxStaleSec);
          if (aligned.status === "real" && aligned.quote) {
            actualExitFill = fillPremium(aligned.quote, "exit", fillModel);
            exitFillSource = "real_bid_ask";
          } else {
            if (aligned.status === "stale") staleQuoteCount += 1;
            exitFillSource = aligned.status === "unavailable" ? "unavailable" : "modeled";
          }
        }
        const closed = closePaperPosition(openPos.id, closePrem, action.reason, actualExitFill);
        if (closed) {
          const pnl = closed.pnl ?? 0;
          balance += pnl;
          netRealizedToday += pnl;
          if (classifyExitReason(action.reason) === "hardStop") recordHardStop(closed.side, now);

          // Both legs real → a real round-trip P&L is computable for comparison.
          const bothReal = openContract.entryFillSource === "real_bid_ask" && exitFillSource === "real_bid_ask";
          const realPnl = bothReal && openContract.actualEntryFill != null && actualExitFill != null
            ? round((actualExitFill - openContract.actualEntryFill) * closed.contracts * 100)
            : null;
          const fillSource: FillSource = bothReal
            ? "real_bid_ask"
            : (openContract.entryFillSource === "unavailable" || exitFillSource === "unavailable" ? "unavailable" : "modeled");
          comparisons.push({
            modeledPnl: pnl,
            realPnl,
            entrySlippage: closed.entrySlippage ?? null,
            exitSlippage: closed.exitSlippage ?? null,
            source: openContract.source,
            contractSymbol: closed.symbol,
            fillSource,
          });

          trades.push({
            symbol: closed.symbol, side: closed.side, strike: closed.strike, contracts: closed.contracts,
            entryAt: openContract.entryBarTime, entryPremium: closed.entryPremium,
            exitAt: now.toISOString(), exitPremium: closePrem, reason: action.reason,
            exitClass: classifyExit(action.reason), source: openContract.source,
            pnl, balanceAfter: round(balance),
            fillSource, actualEntryFill: openContract.actualEntryFill, actualExitFill,
          });
        }
        openPos = null; openContract = null;
      }
      continue; // one position at a time
    }

    // ── build a faithful live-style snapshot from the REAL window ──
    const window2m = aggregateByMinutes(window1m, 2);
    const window5m = aggregateByMinutes(window1m, 5);
    const window15m = aggregateByMinutes(window1m, 15);
    const window30m = aggregateByMinutes(window1m, 30);
    const dailyOpen = allBars[0].open;
    const sentiment = inferSentiment(window2m.length ? window2m : window1m, dailyOpen);
    const liquidity = inferLiquidity(window1m);
    const setups = inferSetups(window2m.length ? window2m : window1m, sentiment, liquidity);

    const chain = [...buildChain(SESSION_DATE, spot, "Call", minutesToClose), ...buildChain(SESSION_DATE, spot, "Put", minutesToClose)];

    const snapshot: SnapshotForSignal = {
      spy: {
        price: spot, dailyOpen,
        candles: window1m as unknown as MtfCandle[],
        candles5m: window5m as unknown as MtfCandle[],
        candles15m: window15m as unknown as MtfCandle[],
        candles30m: window30m as unknown as MtfCandle[],
      },
      setups,
      unusualOptions: chain,
      economicCalendar: [],
    };

    const signals = generateSignals(snapshot, cfg, now, { requireFreshData: false });

    const actionable = signals.find(
      (s) => s.status === "ACTIONABLE" && s.contract && s.isZeroDte && s.confidence >= cfg.autoMinConfidence,
    );
    if (!actionable || !actionable.contract) continue;

    const side = actionable.contract.side;
    const gate = canOpenPosition(
      { tradesOpened: tradesOpenedToday, dailyLossUsed: dailyLossUsed(), netRealizedPnlToday: netRealizedToday },
      0,
      cfg,
      now,
      side,
      actionable.mtf?.regime?.regime ?? null,
    );
    if (!gate.allowed) continue;

    const entryPremium = actionable.suggestedEntryPremium ?? actionable.contract.ask;

    // Optional real entry fill (report-only). On missing/stale and on_missing=skip,
    // SKIP the entry; otherwise fall back to modeled (entryPremium unchanged).
    let actualEntryFill: number | null = null;
    let entryFillSource: FillSource = "modeled";
    if (quoteIndex) {
      const aligned = alignQuote(quoteIndex, actionable.contract.symbol, now.getTime(), cfg.optionsReplayMaxStaleSec);
      if (aligned.status === "real" && aligned.quote) {
        actualEntryFill = fillPremium(aligned.quote, "entry", fillModel);
        entryFillSource = "real_bid_ask";
      } else {
        if (aligned.status === "stale") staleQuoteCount += 1;
        if (cfg.optionsReplayOnMissing === "skip") continue;
        entryFillSource = aligned.status === "unavailable" ? "unavailable" : "modeled";
      }
    }

    const sizing = sizePosition(entryPremium, cfg, balance, actionable.sizeHintMaxContracts ?? undefined);
    if (!sizing.allowed || sizing.contracts < 1) continue;
    const cost = entryPremium * 100 * sizing.contracts;
    if (cost > balance) continue;

    openPos = openPaperPosition({
      symbol: actionable.contract.symbol, side: actionable.contract.side, strike: actionable.contract.strike,
      expiry: actionable.contract.expiry, contracts: sizing.contracts, entryPremium,
      actualFillPremium: actualEntryFill,
      stopFraction: cfg.stopLossFraction, takeProfitFraction: cfg.takeProfitFraction,
      trailStartFraction: cfg.trailStartFraction, trailGivebackFraction: cfg.trailGivebackFraction,
      breakevenArmFraction: cfg.breakevenArmFraction,
    });
    tradesOpenedToday += 1;
    openContract = {
      symbol: actionable.contract.symbol, strike: actionable.contract.strike, side: actionable.contract.side,
      source: classifySource(actionable), entryBarTime: now.toISOString(),
      actualEntryFill, entryFillSource,
    };
  }

  // End-of-session flatten (0DTE expiry).
  if (openPos && openContract) {
    const lastSpot = allBars[allBars.length - 1].close;
    const mark = optionPremium(lastSpot, openContract.strike, openContract.side, 0);
    let actualExitFill: number | null = null;
    let exitFillSource: FillSource = "modeled";
    if (quoteIndex) {
      const t = new Date(allBars[allBars.length - 1].time).getTime();
      const aligned = alignQuote(quoteIndex, openContract.symbol, t, cfg.optionsReplayMaxStaleSec);
      if (aligned.status === "real" && aligned.quote) {
        actualExitFill = fillPremium(aligned.quote, "exit", fillModel);
        exitFillSource = "real_bid_ask";
      } else {
        if (aligned.status === "stale") staleQuoteCount += 1;
        exitFillSource = aligned.status === "unavailable" ? "unavailable" : "modeled";
      }
    }
    const closed = closePaperPosition(openPos.id, mark, "End-of-session flatten (replay)", actualExitFill);
    if (closed) {
      const pnl = closed.pnl ?? 0; balance += pnl; netRealizedToday += pnl;
      const bothReal = openContract.entryFillSource === "real_bid_ask" && exitFillSource === "real_bid_ask";
      const realPnl = bothReal && openContract.actualEntryFill != null && actualExitFill != null
        ? round((actualExitFill - openContract.actualEntryFill) * closed.contracts * 100)
        : null;
      const fillSource: FillSource = bothReal
        ? "real_bid_ask"
        : (openContract.entryFillSource === "unavailable" || exitFillSource === "unavailable" ? "unavailable" : "modeled");
      comparisons.push({
        modeledPnl: pnl, realPnl, entrySlippage: closed.entrySlippage ?? null, exitSlippage: closed.exitSlippage ?? null,
        source: openContract.source, contractSymbol: closed.symbol, fillSource,
      });
      trades.push({
        symbol: closed.symbol, side: closed.side, strike: closed.strike, contracts: closed.contracts,
        entryAt: openContract.entryBarTime, entryPremium: closed.entryPremium,
        exitAt: allBars[allBars.length - 1].time, exitPremium: mark, reason: "End-of-session flatten (replay)",
        exitClass: "time-flatten", source: openContract.source, pnl, balanceAfter: round(balance),
        fillSource, actualEntryFill: openContract.actualEntryFill, actualExitFill,
      });
    }
    openPos = null; openContract = null;
  }

  const comparison = aggregateFillComparison(comparisons, staleQuoteCount);
  return { cfg, sessionDate: SESSION_DATE, bars: allBars.length, trades, balance, replayActive, comparison };
}

// ── summarize ──────────────────────────────────────────────────────────────────
const res = run();
const trades = res.trades;
const balance = res.balance;
const wins = trades.filter((t) => t.pnl > 0);
const losses = trades.filter((t) => t.pnl < 0);
const scratch = trades.filter((t) => t.pnl === 0);

const summary = {
  generatedAt: new Date().toISOString(),
  session: res.sessionDate,
  bars: res.bars,
  startBalance: START_BALANCE,
  endBalance: round(balance),
  netPnl: round(balance - START_BALANCE),
  returnPct: round(((balance - START_BALANCE) / START_BALANCE) * 100),
  totalTrades: trades.length,
  wins: wins.length, losses: losses.length, scratch: scratch.length,
  winRate: trades.length ? round((wins.length / trades.length) * 100) : 0,
};

console.log("═══ MODELED SUMMARY (P&L is modeled, byte-faithful baseline) ═══");
console.log(JSON.stringify(summary, null, 2));

console.log("\n═══ PHASE 2 — MODEL vs REAL FILL COMPARISON ═══");
if (!res.replayActive) {
  const why = res.cfg.optionsReplayEnabled
    ? `no quote file found at ${res.cfg.optionsReplayPath}/SPY_${res.sessionDate}.csv|.jsonl`
    : "BOT_OPTIONS_REPLAY_ENABLED is false";
  console.log(`Options replay: disabled / no quote files — modeled fallback, coverage 0%. (${why})`);
} else {
  const c = res.comparison;
  console.log(JSON.stringify({
    fillMode: res.cfg.optionsFillMode,
    onMissing: res.cfg.optionsReplayOnMissing,
    trades: c.trades,
    modeledPnl: c.modeledPnl,
    realPnl: c.realPnl,
    delta: c.delta,
    avgEntrySlippage: c.avgEntrySlippage,
    avgExitSlippage: c.avgExitSlippage,
    spreadCostEstimate: c.spreadCostEstimate,
    quoteCoveragePct: c.quoteCoveragePct,
    realFillCount: c.realFillCount,
    missingQuoteCount: c.missingQuoteCount,
    staleQuoteCount: c.staleQuoteCount,
  }, null, 2));
  console.log("\nBy source:");
  for (const r of c.bySource) console.log(`  ${r.key}: trades=${r.trades} modeled=$${r.modeledPnl} real=${r.realPnl === null ? "n/a" : "$" + r.realPnl} delta=${r.delta === null ? "n/a" : "$" + r.delta} [${r.verdict}]`);
  console.log("\nBy contract:");
  for (const r of c.byContract) console.log(`  ${r.key}: trades=${r.trades} modeled=$${r.modeledPnl} real=${r.realPnl === null ? "n/a" : "$" + r.realPnl} delta=${r.delta === null ? "n/a" : "$" + r.delta} [${r.verdict}]`);
  console.log("\nfillSource legend: real_bid_ask = both legs real | modeled = modeled fallback | unavailable = no quote");
}
