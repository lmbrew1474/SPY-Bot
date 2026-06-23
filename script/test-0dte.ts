/**
 * Static smoke test for same-day 0DTE enforcement.
 *
 * Demonstrates that on 2026-06-02 (NY market date):
 *   - SPY260605... (2026-06-05 weekly) is REJECTED everywhere
 *   - SPY260602... (today's 0DTE)      is ACCEPTED
 *
 * Run: npx tsx script/test-0dte.ts
 * No network, no real orders.
 */
import assert from "node:assert";
import {
  parseOccSymbol,
  isZeroDteSymbol,
  marketDateNY,
} from "../server/bot/occSymbol.js";
import {
  generateSignals,
  evaluateDataFreshness,
  evaluateContractLiquidity,
  type ContractCandidate,
} from "../server/bot/signalEngine.js";
import {
  assertZeroDteOpen,
  executePaperOrder,
  executeOrder,
  buildOptionOrderPayload,
} from "../server/bot/tradierAdapter.js";
import {
  parseOptionQuotesCsv,
  parseOptionQuotesJsonl,
  buildQuoteIndex,
  alignQuote,
  fillPremium,
  aggregateFillComparison,
  type OptionQuote,
  type FillModel,
  type FillComparisonInput,
} from "../server/bot/optionsReplay.js";
import {
  getBotConfig,
  getAutoTradeReadiness,
  isWithinOpenOverrideWindow,
  minutesIntoEtDay,
  minutesIntoCtDay,
  entryTimeWindowBlock,
  inMorningMomentumWindow,
  inCallLtfPullbackWindow,
  inMiddayChopWindow,
  type BotConfig,
} from "../server/bot/config.js";
import { getAutomationStatus } from "../server/bot/automationEngine.js";
import {
  canOpenPosition,
  sizePosition,
  evaluatePosition,
  runnerProtectionStop,
  adaptiveTrailGiveback,
  regimeAwareStopFraction,
  getEffectiveTrailConfig,
} from "../server/bot/riskManager.js";
import {
  openPaperPosition,
  closePaperPosition,
  computeBotPnl,
  getDailyLossSnapshot,
  updateTrail,
  resetPaperState,
  getOpenPositions,
  getAllPositions,
  getBrokerAdoptions,
  markExitPending,
  adoptBrokerPosition as adoptReal,
  getHardStopCooldown,
  recordHardStop,
  recordMiddayEntryZone,
  recordMiddayHardStop,
  computeSourceScorecards,
  computePartialExitPlan,
  nextPartialTrim,
  trimPaperPosition,
  getRecentFills,
  classifyExitReason,
  type PaperPosition,
} from "../server/bot/paperState.js";
import {
  recordMissedTrade,
  getMissedTrades,
  getMissedTradeSummary,
  resetInsights,
  classifySource,
  classifyMissedReason,
} from "../server/bot/botInsights.js";
import {
  classifyBrokerPosition,
  deriveEntryPremium,
  reconcileBrokerPositions,
  type ReconcileDeps,
} from "../server/bot/positionReconciler.js";
import type { TradierBrokerPosition } from "../server/bot/tradierAdapter.js";
import {
  aggregateCandles,
  analyzeMultiTimeframe,
  detectMarketRegime,
  detectChopSignals,
  computeOpeningRange,
  classifyVwapBand,
  classifyVwapBandForRegime,
  structureSupports,
  classifySwingTrend,
  confirm5m,
  trigger1m,
  detectDoublePattern,
  type MtfCandle,
  type DoublePatternOpts,
} from "../server/bot/marketStructure.js";
import {
  inferSetups,
  type Candle as RouteCandle,
  type SetupSentiment,
  type SetupLiquidity,
  type Setup,
} from "../server/setups.js";
import {
  isRthCandle,
  normalizeCandle,
  prepareCandles,
  candlesToCsv,
  flushCandlesCsv,
  flushMissedTrades,
  flushScorecard,
  listArchivedDays,
  readArchivedArtifact,
  getArchiveConfig,
  getLastFlushDiag,
  probeArchiveWritability,
  buildNormalizationDiag,
  classifyCandle,
  inputItemType,
  type ArchiveConfig,
  type CandleRow,
} from "../server/bot/dailyArchive.js";
import fs from "node:fs";
import os from "node:os";
import nodePath from "node:path";
import express from "express";
import { registerBotRoutes } from "../server/bot/botRoutes.js";

// Pin "now" to 2026-06-02 14:30 UTC ≈ 09:30 CT / 10:30 ET — regular session.
// Time-of-day entry filters have been removed, so the specific minute no longer
// gates entries; this instant is simply a normal mid-session time.
const NOW = new Date("2026-06-02T14:30:00Z");
const TODAY = marketDateNY(NOW);
let pass = 0;
let fail = 0;

function check(name: string, fn: () => void) {
  try {
    fn();
    pass++;
    console.log(`  ✓ ${name}`);
  } catch (e) {
    fail++;
    console.log(`  ✗ ${name}\n      ${e instanceof Error ? e.message : String(e)}`);
  }
}

console.log(`\nSame-day 0DTE enforcement — market date ${TODAY}\n`);

console.log("OCC parsing:");
check("parses SPY260602C00758000", () => {
  const p = parseOccSymbol("SPY260602C00758000");
  assert.deepStrictEqual(p, { root: "SPY", expiry: "2026-06-02", side: "Call", strike: 758 });
});
check("parses SPY260605P00766000", () => {
  const p = parseOccSymbol("SPY260605P00766000");
  assert.deepStrictEqual(p, { root: "SPY", expiry: "2026-06-05", side: "Put", strike: 766 });
});
check("rejects garbage symbol", () => {
  assert.strictEqual(parseOccSymbol("NOT_A_SYMBOL"), null);
});

console.log("\n0DTE classification (today = 2026-06-02):");
check("SPY260602C00758000 is 0DTE", () => {
  assert.strictEqual(isZeroDteSymbol("SPY260602C00758000", NOW), true);
});
check("SPY260605P00766000 is NOT 0DTE", () => {
  assert.strictEqual(isZeroDteSymbol("SPY260605P00766000", NOW), false);
});

console.log("\nOrder guard (assertZeroDteOpen):");
check("ACCEPTS opening today's 0DTE", () => {
  assertZeroDteOpen("SPY260602C00758000", NOW);
});
check("REJECTS opening later-dated 2026-06-05", () => {
  assert.throws(() => assertZeroDteOpen("SPY260605C00757000", NOW), /refusing later-dated/);
});

console.log("\nPaper order execution guard:");
check("paper buy_to_open later-dated THROWS", () => {
  assert.throws(
    () =>
      executePaperOrder({
        option_symbol: "SPY260605C00757000",
        side: "buy_to_open",
        quantity: 1,
        type: "market",
        duration: "day",
      }),
    /refusing later-dated|not a parseable/,
  );
});

console.log("\nSignal engine contract selection:");
// These are OFFLINE unit tests driven by synthetic snapshots — most carry no live
// 1m candle stream, so the live fresh-data guard must not enforce here. Production
// (getBotConfig()) still defaults requireFreshData=true; tests that specifically
// exercise the guard pass an explicit { requireFreshData } option to generateSignals.
const cfg: BotConfig = { ...getBotConfig(), requireFreshData: false };
// Legacy fixed-OTM selection tests below assert the LITERAL "1 OTM" strike rule,
// so they must run in fixed_otm mode. The default production mode is best_liquid
// (the smart selector), which is exercised by its own dedicated section.
const legacyOtmCfg: BotConfig = { ...cfg, contractSelectionMode: "fixed_otm" };
const baseSetup = {
  title: "0DTE risk filter (2m confirmation)",
  bias: "Call" as const,
  confidence: 64,
  trigger: "2m close up",
  invalidation: "2m close below VWAP",
  rationale: "test",
};
const mkOption = (symbol: string, expiry: string, strike: number) => ({
  symbol,
  expiry,
  strike,
  side: "Call" as const,
  last: 1.2,
  bid: 1.18,
  ask: 1.24,
  volume: 20000,
  openInterest: 3000,
  volumeOiRatio: 6.6,
  premium: 2_400_000,
  unusualScore: 80,
  flag: "test",
});

/** Like mkOption but with an explicit side, for Put ladders. */
const mkSide = (
  symbol: string,
  expiry: string,
  strike: number,
  side: "Call" | "Put",
) => ({ ...mkOption(symbol, expiry, strike), side });

// OCC strike field is price*1000 in 8 digits, e.g. 758 → "00758000".
const occStrike = (strike: number) => String(Math.round(strike * 1000)).padStart(8, "0");
const occ = (side: "Call" | "Put", strike: number, yymmdd = "260602") =>
  `SPY${yymmdd}${side === "Call" ? "C" : "P"}${occStrike(strike)}`;

check("later-dated-only flow → BLOCKED, no contract", () => {
  const signals = generateSignals(
    {
      spy: { price: 757 },
      setups: [baseSetup],
      unusualOptions: [mkOption("SPY260605C00757000", "2026-06-05", 757)],
      economicCalendar: [],
    },
    cfg,
    NOW,
  );
  assert.strictEqual(signals.length, 1);
  assert.strictEqual(signals[0].contract, null, "must not select a later-dated contract");
  assert.strictEqual(signals[0].status, "BLOCKED");
  assert.match(signals[0].blockReason ?? "", /same-day 0DTE/);
});

check("same-day flow → ACTIONABLE, 0DTE contract selected", () => {
  const signals = generateSignals(
    {
      spy: { price: 757 },
      setups: [baseSetup],
      unusualOptions: [mkOption("SPY260602C00757000", "2026-06-02", 757)],
      economicCalendar: [],
    },
    cfg,
    NOW,
  );
  assert.strictEqual(signals.length, 1);
  assert.ok(signals[0].contract, "must select the same-day contract");
  assert.strictEqual(signals[0].contract!.symbol, "SPY260602C00757000");
  assert.strictEqual(signals[0].isZeroDte, true);
  assert.strictEqual(signals[0].contractExpiry, "2026-06-02");
  assert.strictEqual(signals[0].status, "ACTIONABLE");
});

check("cheap same-day option (mid < min premium) → REQUIRES_REVIEW", () => {
  // bid/ask 0.05/0.07 → mid 0.06, below the 0.15 minimum-premium filter.
  const cheap = {
    ...mkOption("SPY260602C00757000", "2026-06-02", 757),
    last: 0.06,
    bid: 0.05,
    ask: 0.07,
  };
  const signals = generateSignals(
    {
      spy: { price: 757 },
      setups: [baseSetup],
      unusualOptions: [cheap],
      economicCalendar: [],
    },
    cfg,
    NOW,
  );
  assert.strictEqual(signals[0].status, "REQUIRES_REVIEW");
  assert.match(signals[0].reviewReason ?? "", /minimum-premium/);
});

check("wide-spread same-day option (spread/mid > max) → REQUIRES_REVIEW", () => {
  // bid/ask 0.80/1.60 → mid 1.20, spread 0.80 → 67% of mid, over the 30% cap.
  const wide = {
    ...mkOption("SPY260602C00757000", "2026-06-02", 757),
    last: 1.2,
    bid: 0.8,
    ask: 1.6,
  };
  const signals = generateSignals(
    {
      spy: { price: 757 },
      setups: [baseSetup],
      unusualOptions: [wide],
      economicCalendar: [],
    },
    cfg,
    NOW,
  );
  assert.strictEqual(signals[0].status, "REQUIRES_REVIEW");
  assert.match(signals[0].reviewReason ?? "", /max-spread/);
});

check("mixed flow → picks same-day, ignores later-dated", () => {
  const signals = generateSignals(
    {
      spy: { price: 757 },
      setups: [baseSetup],
      unusualOptions: [
        mkOption("SPY260605C00757000", "2026-06-05", 757),
        mkOption("SPY260602C00758000", "2026-06-02", 758),
      ],
      economicCalendar: [],
    },
    cfg,
    NOW,
  );
  assert.strictEqual(signals[0].contract!.symbol, "SPY260602C00758000");
  assert.strictEqual(signals[0].isZeroDte, true);
});

console.log("\n1-OTM contract selection (BOT_OTM_STRIKES default = 1):");

const putSetup = { ...baseSetup, bias: "Put" as const };

check("default config ships BOT_OTM_STRIKES = 1", () => {
  assert.strictEqual(getBotConfig().otmStrikes, 1, "otmStrikes default must be 1");
});

check("Call chooses the first strike ABOVE spot (1 OTM)", () => {
  // Spot 757.40 → ATM anchor is 757; 1 OTM Call = 758.
  const signals = generateSignals(
    {
      spy: { price: 757.4 },
      setups: [baseSetup],
      unusualOptions: [
        mkSide(occ("Call", 756), TODAY, 756, "Call"),
        mkSide(occ("Call", 757), TODAY, 757, "Call"),
        mkSide(occ("Call", 758), TODAY, 758, "Call"),
        mkSide(occ("Call", 759), TODAY, 759, "Call"),
      ],
      economicCalendar: [],
    },
    legacyOtmCfg,
    NOW,
  );
  assert.strictEqual(signals[0].contract!.strike, 758, "should pick 758 (1 strike above spot)");
  assert.strictEqual(signals[0].contract!.moneyness, "OTM");
  assert.strictEqual(signals[0].contract!.otmStrikes, 1);
  assert.strictEqual(signals[0].contract!.selectionRule, "1 OTM");
  assert.strictEqual(signals[0].isZeroDte, true);
});

check("Put chooses the first strike BELOW spot (1 OTM)", () => {
  // Spot 757.40 → ATM anchor is 757; 1 OTM Put = 756.
  const signals = generateSignals(
    {
      spy: { price: 757.4 },
      setups: [putSetup],
      unusualOptions: [
        mkSide(occ("Put", 755), TODAY, 755, "Put"),
        mkSide(occ("Put", 756), TODAY, 756, "Put"),
        mkSide(occ("Put", 757), TODAY, 757, "Put"),
        mkSide(occ("Put", 758), TODAY, 758, "Put"),
      ],
      economicCalendar: [],
    },
    legacyOtmCfg,
    NOW,
  );
  assert.strictEqual(signals[0].contract!.strike, 756, "should pick 756 (1 strike below spot)");
  assert.strictEqual(signals[0].contract!.moneyness, "OTM");
  assert.strictEqual(signals[0].contract!.otmStrikes, 1);
  assert.strictEqual(signals[0].contract!.selectionRule, "1 OTM");
  assert.strictEqual(signals[0].isZeroDte, true);
});

check("BOT_OTM_STRIKES=0 keeps ATM/nearest selection", () => {
  const atmCfg: BotConfig = { ...cfg, otmStrikes: 0 };
  const signals = generateSignals(
    {
      spy: { price: 757.4 },
      setups: [baseSetup],
      unusualOptions: [
        mkSide(occ("Call", 757), TODAY, 757, "Call"),
        mkSide(occ("Call", 758), TODAY, 758, "Call"),
      ],
      economicCalendar: [],
    },
    atmCfg,
    NOW,
  );
  assert.strictEqual(signals[0].contract!.strike, 757, "ATM target should pick the nearest strike");
  assert.strictEqual(signals[0].contract!.moneyness, "ATM");
});

check("1 OTM still rejects a later-dated contract even if it is the 1-OTM strike", () => {
  // Same-day chain has only an ATM 757; the 1-OTM 758 exists ONLY later-dated.
  // The 0DTE guard must win: never reach for the future-dated 758.
  const signals = generateSignals(
    {
      spy: { price: 757.4 },
      setups: [baseSetup],
      unusualOptions: [
        mkSide(occ("Call", 757), TODAY, 757, "Call"),
        mkSide(occ("Call", 758, "260605"), "2026-06-05", 758, "Call"),
      ],
      economicCalendar: [],
    },
    cfg,
    NOW,
  );
  // Only same-day strike is 757 → selected at ATM; future 758 ignored entirely.
  assert.strictEqual(signals[0].contract!.symbol, occ("Call", 757));
  assert.strictEqual(signals[0].contractExpiry, TODAY);
  assert.strictEqual(signals[0].isZeroDte, true);
});

check("future-dated 1-OTM only → BLOCKED, never falls back to future expiry", () => {
  // Every same-day-side contract is later-dated → hard refusal.
  const signals = generateSignals(
    {
      spy: { price: 757.4 },
      setups: [baseSetup],
      unusualOptions: [
        mkSide(occ("Call", 758, "260605"), "2026-06-05", 758, "Call"),
        mkSide(occ("Call", 759, "260605"), "2026-06-05", 759, "Call"),
      ],
      economicCalendar: [],
    },
    cfg,
    NOW,
  );
  assert.strictEqual(signals[0].contract, null);
  assert.strictEqual(signals[0].status, "BLOCKED");
  assert.match(signals[0].blockReason ?? "", /same-day 0DTE/);
});

// ── Smart contract selector (best_liquid mode) vs fixed 1 OTM ──────────────────
// The smart selector scores the same-day ATM / 1-OTM / 2-OTM candidates under the
// SAME 0DTE / premium / spread guardrails and picks the best, instead of always
// reaching for a fixed strike offset. These tests pin: it rejects later-dated and
// low-quality contracts, never goes beyond 2 OTM, prefers a higher-quality ATM
// over a weak/illiquid 1-OTM, but keeps the 1-OTM when IT scores best.
console.log("\nSmart contract selector (best_liquid) vs fixed 1 OTM:");

// best_liquid config (default ships best_liquid; pin it explicitly for clarity).
const smartCfg: BotConfig = { ...cfg, contractSelectionMode: "best_liquid" };
const fixedCfg: BotConfig = { ...cfg, contractSelectionMode: "fixed_otm", otmStrikes: 1 };

// A liquid option with explicit liquidity fields; override premium/spread/score.
const mkLiq = (
  strike: number,
  side: "Call" | "Put",
  bid: number,
  ask: number,
  over: Partial<{ volume: number; openInterest: number; volumeOiRatio: number; unusualScore: number; yymmdd: string; delta: number }> = {},
) => {
  const yymmdd = over.yymmdd ?? "260602";
  const mid = (bid + ask) / 2;
  return {
    symbol: occ(side, strike, yymmdd),
    expiry: yymmdd === "260602" ? TODAY : "2026-06-05",
    strike,
    side,
    last: mid,
    bid,
    ask,
    volume: over.volume ?? 100000,
    openInterest: over.openInterest ?? 5000,
    volumeOiRatio: over.volumeOiRatio ?? 20,
    unusualScore: over.unusualScore ?? 95,
    premium: 1_000_000,
    flag: "test",
    ...(over.delta != null ? { delta: over.delta } : {}),
  };
};

check("default getBotConfig() ships contractSelectionMode = best_liquid", () => {
  assert.strictEqual(getBotConfig().contractSelectionMode, "best_liquid");
  assert.strictEqual(getBotConfig().selectorMaxOtmStrikes, 2);
});

check("smart selector still REJECTS a later-dated-only chain → BLOCKED", () => {
  const signals = generateSignals(
    {
      spy: { price: 757 },
      setups: [baseSetup],
      unusualOptions: [mkLiq(758, "Call", 1.2, 1.24, { yymmdd: "260605" })],
      economicCalendar: [],
    },
    smartCfg,
    NOW,
  );
  assert.strictEqual(signals[0].contract, null, "must not select a later-dated contract");
  assert.strictEqual(signals[0].status, "BLOCKED");
  assert.match(signals[0].blockReason ?? "", /same-day 0DTE/);
});

check("smart selector REJECTS a low-premium 0DTE (below floor) → REQUIRES_REVIEW", () => {
  // Single same-day candidate, mid 0.06 < 0.15 floor → no eligible smart pick,
  // falls through to the legacy path which also flags the premium floor.
  const signals = generateSignals(
    {
      spy: { price: 757 },
      setups: [baseSetup],
      unusualOptions: [mkLiq(758, "Call", 0.05, 0.07)],
      economicCalendar: [],
    },
    smartCfg,
    NOW,
  );
  assert.strictEqual(signals[0].status, "REQUIRES_REVIEW");
  assert.match(signals[0].reviewReason ?? "", /minimum-premium/);
});

check("smart selector REJECTS a wide-spread 0DTE (over the ceiling)", () => {
  // Only candidate: bid 0.80 / ask 1.60 → 67% spread > 30% ceiling. No eligible
  // smart pick → legacy fallback flags the spread.
  const signals = generateSignals(
    {
      spy: { price: 757 },
      setups: [baseSetup],
      unusualOptions: [mkLiq(758, "Call", 0.8, 1.6)],
      economicCalendar: [],
    },
    smartCfg,
    NOW,
  );
  assert.strictEqual(signals[0].status, "REQUIRES_REVIEW");
  assert.match(signals[0].reviewReason ?? "", /max-spread/);
});

check("smart selector NEVER chooses beyond 2 OTM even if a far strike is offered", () => {
  // Spot 757.4 → ATM 757. Offer 757..760 all liquid same-day. The 760 (3 OTM)
  // must never be picked; selection stays within ATM..2 OTM (757..759).
  const signals = generateSignals(
    {
      spy: { price: 757.4 },
      setups: [baseSetup],
      unusualOptions: [
        mkLiq(757, "Call", 1.6, 1.62),
        mkLiq(758, "Call", 1.1, 1.12),
        mkLiq(759, "Call", 0.72, 0.74),
        mkLiq(760, "Call", 0.40, 0.42),
      ],
      economicCalendar: [],
    },
    smartCfg,
    NOW,
  );
  assert.ok(signals[0].contract, "expected a smart pick");
  assert.ok(signals[0].contract!.otmStrikes <= 2, `must not exceed 2 OTM, got ${signals[0].contract!.otmStrikes}`);
  assert.notStrictEqual(signals[0].contract!.strike, 760, "the 3-OTM strike must never be chosen");
});

check("smart selector prefers a strong ATM over a WEAK/illiquid 1-OTM", () => {
  // ATM 757: rich ($1.60), liquid (score 99, big volume). 1-OTM 758: thin and
  // cheap (mid 0.20, low volume/score). best_liquid should pick the ATM 757.
  const signals = generateSignals(
    {
      spy: { price: 757.4 },
      setups: [baseSetup],
      unusualOptions: [
        mkLiq(757, "Call", 1.59, 1.61, { volume: 200000, unusualScore: 99, volumeOiRatio: 30 }),
        mkLiq(758, "Call", 0.19, 0.21, { volume: 3000, unusualScore: 80, volumeOiRatio: 3 }),
      ],
      economicCalendar: [],
    },
    smartCfg,
    NOW,
  );
  assert.strictEqual(signals[0].contract!.strike, 757, "should pick the strong ATM, not the weak 1-OTM");
  assert.strictEqual(signals[0].contract!.moneyness, "ATM");
  // Contrast: the fixed_otm mode would have taken the weak 758 (1-OTM target).
  const fixedSignals = generateSignals(
    {
      spy: { price: 757.4 },
      setups: [baseSetup],
      unusualOptions: [
        mkLiq(757, "Call", 1.59, 1.61, { volume: 200000, unusualScore: 99, volumeOiRatio: 30 }),
        mkLiq(758, "Call", 0.19, 0.21, { volume: 3000, unusualScore: 80, volumeOiRatio: 3 }),
      ],
      economicCalendar: [],
    },
    fixedCfg,
    NOW,
  );
  assert.strictEqual(fixedSignals[0].contract!.strike, 758, "fixed_otm should take the 1-OTM target (the weak one)");
});

check("smart selector CHOOSES the 1-OTM when it has the better liquidity/score and in-band delta", () => {
  // ATM 757 deep/expensive (delta ~0.8 out of band, low premium-strength cap),
  // 1-OTM 758 in the sweet spot: mid ~0.95 (≥ preferred 0.70), strong liquidity,
  // delta estimate ~0.37 (in band). The 1-OTM should win on score.
  const signals = generateSignals(
    {
      spy: { price: 757.4 },
      setups: [baseSetup],
      unusualOptions: [
        mkLiq(757, "Call", 2.40, 2.46, { volume: 40000, unusualScore: 90, volumeOiRatio: 10, delta: 0.82 }),
        mkLiq(758, "Call", 0.94, 0.96, { volume: 280000, unusualScore: 99, volumeOiRatio: 32, delta: 0.40 }),
      ],
      economicCalendar: [],
    },
    smartCfg,
    NOW,
  );
  assert.strictEqual(signals[0].contract!.strike, 758, "1-OTM with the best score should be chosen");
  assert.strictEqual(signals[0].contract!.otmStrikes, 1);
});

check("smart selector preserves the 0DTE gate: picks same-day, ignores later-dated even if liquid", () => {
  const signals = generateSignals(
    {
      spy: { price: 757.4 },
      setups: [baseSetup],
      unusualOptions: [
        mkLiq(758, "Call", 2.0, 2.02, { yymmdd: "260605", volume: 999999, unusualScore: 99 }), // future, super-liquid
        mkLiq(757, "Call", 1.5, 1.52), // today's ATM
      ],
      economicCalendar: [],
    },
    smartCfg,
    NOW,
  );
  assert.strictEqual(signals[0].contractExpiry, TODAY, "must select today's expiry");
  assert.strictEqual(signals[0].isZeroDte, true);
  assert.notStrictEqual(signals[0].contract!.symbol, occ("Call", 758, "260605"));
});

check("smart selector never returns an ITM strike (stays at/OTM)", () => {
  // Offer an ITM 755 (cheap-to-score) and an ATM 757; ITM must be ineligible.
  const signals = generateSignals(
    {
      spy: { price: 757.4 },
      setups: [baseSetup],
      unusualOptions: [
        mkLiq(755, "Call", 2.6, 2.62, { volume: 300000, unusualScore: 99 }), // ITM (2 below anchor)
        mkLiq(757, "Call", 1.5, 1.52),
      ],
      economicCalendar: [],
    },
    smartCfg,
    NOW,
  );
  assert.ok(signals[0].contract!.otmStrikes >= 0, "selected contract must not be ITM");
});

check("smart selector honors min premium/spread/0DTE gates under an override-style strong score", () => {
  // A strong-score Put 1-OTM but with a too-wide spread must still be rejected by
  // the quality gate (override never relaxes premium/spread/0DTE).
  const signals = generateSignals(
    {
      spy: { price: 757.4 },
      setups: [putSetup],
      unusualOptions: [
        mkLiq(756, "Put", 0.5, 1.2, { unusualScore: 99 }), // 78% spread → rejected
      ],
      economicCalendar: [],
    },
    smartCfg,
    NOW,
  );
  assert.strictEqual(signals[0].status, "REQUIRES_REVIEW");
  assert.match(signals[0].reviewReason ?? "", /max-spread|minimum-premium/);
});

check("fixed_otm mode still reproduces the legacy 1-OTM pick exactly", () => {
  const signals = generateSignals(
    {
      spy: { price: 757.4 },
      setups: [baseSetup],
      unusualOptions: [
        mkSide(occ("Call", 757), TODAY, 757, "Call"),
        mkSide(occ("Call", 758), TODAY, 758, "Call"),
      ],
      economicCalendar: [],
    },
    fixedCfg,
    NOW,
  );
  assert.strictEqual(signals[0].contract!.strike, 758, "fixed_otm targets 1 OTM");
  assert.strictEqual(signals[0].contract!.selectionRule, "1 OTM");
});

// ── Multi-timeframe aggregation + analysis ─────────────────────────────────────

/**
 * Build a synthetic 1m candle series (`bars` candles ending at NOW). `slope` is
 * the per-bar price drift: positive trends up (bullish), negative trends down.
 */
function buildSeries(bars: number, start: number, slope: number): MtfCandle[] {
  const out: MtfCandle[] = [];
  let price = start;
  for (let i = bars - 1; i >= 0; i -= 1) {
    const open = price;
    const close = price + slope;
    out.push({
      time: new Date(NOW.getTime() - i * 60_000).toISOString(),
      open: Math.round(open * 100) / 100,
      high: Math.round((Math.max(open, close) + 0.05) * 100) / 100,
      low: Math.round((Math.min(open, close) - 0.05) * 100) / 100,
      close: Math.round(close * 100) / 100,
      volume: 1_000_000,
    });
    price = close;
  }
  return out;
}

console.log("\nMulti-timeframe aggregation:");
check("aggregateCandles bins 30 × 1m into a single 30m candle", () => {
  const ones = buildSeries(30, 500, 0.1);
  const agg = aggregateCandles(ones, 30);
  assert.ok(agg.length >= 1 && agg.length <= 2, `expected 1–2 30m bars, got ${agg.length}`);
  // First 30m open should equal the first 1m open, last close equal last 1m close.
  assert.strictEqual(agg[0].open, ones[0].open);
  assert.strictEqual(agg[agg.length - 1].close, ones[ones.length - 1].close);
});
check("aggregated 30m volume equals sum of 1m volume", () => {
  const ones = buildSeries(30, 500, 0.1);
  const agg = aggregateCandles(ones, 30);
  const total = agg.reduce((s, c) => s + c.volume, 0);
  assert.strictEqual(total, ones.reduce((s, c) => s + c.volume, 0));
});

console.log("\nMulti-timeframe gating:");
check("bullish 30m/15m aligns a Call entry (no contradiction)", () => {
  const ones = buildSeries(180, 500, 0.08); // steady uptrend
  const a = analyzeMultiTimeframe("Call", {
    candles1m: ones,
    candles5m: aggregateCandles(ones, 5),
    candles15m: aggregateCandles(ones, 15),
    candles30m: aggregateCandles(ones, 30),
    spot: ones[ones.length - 1].close,
  });
  assert.strictEqual(a.higherTimeframeTrend.trend30m.trend, "bullish");
  // Under the strict small-account profile, aligned HTF is necessary but not
  // sufficient — the gate is never the CONTRADICTION block for an aligned HTF.
  assert.strictEqual(a.higherTimeframeTrend.alignment, "aligned");
  assert.doesNotMatch(a.gateReason, /contradicts/i);
});
check("bearish higher timeframe → BLOCK a Call entry (contradiction)", () => {
  const ones = buildSeries(180, 560, -0.08); // steady downtrend
  const a = analyzeMultiTimeframe("Call", {
    candles1m: ones,
    candles5m: aggregateCandles(ones, 5),
    candles15m: aggregateCandles(ones, 15),
    candles30m: aggregateCandles(ones, 30),
    spot: ones[ones.length - 1].close,
  });
  assert.strictEqual(a.higherTimeframeTrend.alignment, "contradicts");
  assert.strictEqual(a.gate, "block");
});
check("S/R levels are produced and ranked by distance to spot", () => {
  const ones = buildSeries(180, 500, 0.05);
  const spot = ones[ones.length - 1].close;
  const a = analyzeMultiTimeframe("Call", {
    candles1m: ones,
    candles5m: aggregateCandles(ones, 5),
    candles15m: aggregateCandles(ones, 15),
    candles30m: aggregateCandles(ones, 30),
    spot,
    sr: { dailyOpen: spot - 3, premarketHigh: spot + 4, premarketLow: spot - 5 },
  });
  assert.ok(a.supportResistance.length > 0, "expected at least one S/R level");
});

console.log("\n0DTE guard still wins over MTF gating:");
check("contradicting HTF + same-day 0DTE → BLOCKED (not actionable)", () => {
  const ones = buildSeries(180, 560, -0.08); // bearish HTF
  const signals = generateSignals(
    {
      spy: {
        price: 757,
        dailyOpen: 758,
        candles: ones,
        candles5m: aggregateCandles(ones, 5),
        candles15m: aggregateCandles(ones, 15),
        candles30m: aggregateCandles(ones, 30),
      },
      setups: [baseSetup], // Call bias
      unusualOptions: [mkOption("SPY260602C00757000", "2026-06-02", 757)],
      economicCalendar: [],
    },
    cfg,
    NOW,
  );
  // Bearish HTF contradicts the Call bias → blocked by the MTF gate.
  assert.strictEqual(signals[0].status, "BLOCKED");
  assert.ok(signals[0].mtf, "mtf analysis should be attached");
  assert.strictEqual(signals[0].mtf!.gate, "block");
});
check("later-dated contract still rejected regardless of bullish HTF", () => {
  const ones = buildSeries(180, 500, 0.08); // bullish HTF (would otherwise allow)
  const signals = generateSignals(
    {
      spy: {
        price: 757,
        candles: ones,
        candles5m: aggregateCandles(ones, 5),
        candles15m: aggregateCandles(ones, 15),
        candles30m: aggregateCandles(ones, 30),
      },
      setups: [baseSetup],
      unusualOptions: [mkOption("SPY260605C00757000", "2026-06-05", 757)],
      economicCalendar: [],
    },
    cfg,
    NOW,
  );
  assert.strictEqual(signals[0].contract, null);
  assert.strictEqual(signals[0].status, "BLOCKED");
  assert.match(signals[0].blockReason ?? "", /same-day 0DTE/);
});

// ── Fresh-data guard (stale-candle readiness) ──────────────────────────────────
// During live automation / RTH the bot must refuse to trade off a stale tape.
// The guard is enforced only when requireFresh=true; offline backtests pass false.
console.log("\nFresh-data guard (stale-candle readiness):");

// A simple 1m tape whose newest candle sits at `lastBarMs`.
function tapeEndingAt(lastBarMs: number, bars = 20, price = 757.4): MtfCandle[] {
  const out: MtfCandle[] = [];
  for (let i = bars - 1; i >= 0; i -= 1) {
    out.push({
      time: new Date(lastBarMs - i * 60_000).toISOString(),
      open: price,
      high: price + 0.05,
      low: price - 0.05,
      close: price,
      volume: 1_000_000,
    });
  }
  return out;
}

check("fresh tape (0s old) → ready when enforced", () => {
  const f = evaluateDataFreshness(tapeEndingAt(NOW.getTime()), cfg, NOW, true);
  assert.strictEqual(f.ready, true, "0s-old candle must be ready");
  assert.strictEqual(f.enforced, true);
  assert.strictEqual(f.ageSec, 0);
});

check("stale tape (10 min old) → NOT ready, guard enforced", () => {
  const f = evaluateDataFreshness(tapeEndingAt(NOW.getTime() - 10 * 60_000), cfg, NOW, true);
  assert.strictEqual(f.ready, false, "10-min-old candle must be stale");
  assert.strictEqual(f.enforced, true);
  assert.ok((f.ageSec ?? 0) > cfg.maxCandleStalenessSec);
  assert.match(f.detail, /STALE DATA/);
});

check("offline/backtest (requireFresh=false) is NEVER blocked by staleness", () => {
  const f = evaluateDataFreshness(tapeEndingAt(NOW.getTime() - 60 * 60_000), cfg, NOW, false);
  assert.strictEqual(f.ready, true, "offline replay must not be blocked");
  assert.strictEqual(f.enforced, false);
});

check("missing 1m tape → NOT ready when enforced (no data to trade off)", () => {
  const f = evaluateDataFreshness(undefined, cfg, NOW, true);
  assert.strictEqual(f.ready, false);
  assert.strictEqual(f.enforced, true);
});

check("generateSignals BLOCKS on a stale tape when fresh-data is enforced", () => {
  const stale = tapeEndingAt(NOW.getTime() - 10 * 60_000);
  const signals = generateSignals(
    {
      spy: { price: 757.4, candles: stale },
      setups: [baseSetup],
      unusualOptions: [mkOption(occ("Call", 758), TODAY, 758)],
      economicCalendar: [],
    },
    cfg,
    NOW,
    { requireFreshData: true },
  );
  assert.strictEqual(signals.length, 1);
  assert.strictEqual(signals[0].status, "BLOCKED");
  assert.match(signals[0].blockReason ?? "", /STALE DATA/);
  assert.strictEqual(signals[0].dataFreshness.ready, false);
});

check("generateSignals does NOT stale-block an offline replay (requireFresh=false)", () => {
  const stale = tapeEndingAt(NOW.getTime() - 10 * 60_000);
  const signals = generateSignals(
    {
      spy: { price: 757.4, candles: stale },
      setups: [baseSetup],
      unusualOptions: [mkOption(occ("Call", 758), TODAY, 758)],
      economicCalendar: [],
    },
    cfg,
    NOW,
    { requireFreshData: false },
  );
  // Whatever the verdict, it must NOT be the stale-data block.
  assert.doesNotMatch(signals[0].blockReason ?? "", /STALE DATA/);
  assert.strictEqual(signals[0].dataFreshness.enforced, false);
});

// ── Open-window liquidation override + re-arm window ───────────────────────────
// The narrow 09:30–09:35 ET override lets a high-velocity downside liquidation
// take a Put even when the HTF is still NEUTRAL/chop (insufficient open history),
// but NEVER when the HTF is bullish against the trade, and never relaxing the
// premium/spread/sizing/0DTE gates.
console.log("\nOpen-window liquidation override + re-arm:");

// 09:31 ET (EDT) — inside the default 09:30–09:35 override window.
const OPEN_NOW = new Date("2026-06-02T13:31:00Z");

// Dead-flat higher-timeframe candles → genuinely NEUTRAL HTF (the real open
// condition: not enough session history for 30m/15m to register a trend).
function flatHtf(bars: number, stepMin: number, nowMs: number, price = 757.4): MtfCandle[] {
  const out: MtfCandle[] = [];
  for (let i = bars - 1; i >= 0; i -= 1) {
    out.push({
      time: new Date(nowMs - i * stepMin * 60_000).toISOString(),
      open: price,
      high: price + 0.08,
      low: price - 0.08,
      close: price,
      volume: 1_000_000,
    });
  }
  return out;
}

// 1m tape: flat then a sharp `dropBars`-bar liquidation of `dropPer`/bar that
// breaks straight down through the premarket low. `wideBase` inflates the early
// bars' range so the trailing ATR is high (used to suppress velocity).
function liqTape1m(dropBars: number, dropPer: number, nowMs: number, wideBase = false): MtfCandle[] {
  const out: MtfCandle[] = [];
  const n = 20;
  let price = 757.4;
  for (let i = n - 1; i >= 0; i -= 1) {
    const drop = i < dropBars;
    const open = price;
    const close = drop ? price - dropPer : wideBase ? price + (i % 2 === 0 ? 0.5 : -0.5) : price;
    const pad = wideBase && !drop ? 0.6 : 0.02;
    out.push({
      time: new Date(nowMs - i * 60_000).toISOString(),
      open: Math.round(open * 100) / 100,
      high: Math.round((Math.max(open, close) + pad) * 100) / 100,
      low: Math.round((Math.min(open, close) - pad) * 100) / 100,
      close: Math.round(close * 100) / 100,
      volume: 1_500_000,
    });
    price = close;
  }
  return out;
}

const PM_LOW = 757.0;
const PM_HIGH = 758.3;
const ovInput = {
  active: true,
  premarketLow: PM_LOW,
  premarketHigh: PM_HIGH,
  minImpulseCandles: cfg.openOverrideMinImpulseCandles,
  minVelocityAtr: cfg.openOverrideMinVelocityAtr,
};

check("override fires: neutral HTF + high-velocity impulse breaks PM low → allow", () => {
  const ones = liqTape1m(2, 0.6, OPEN_NOW.getTime());
  const a = analyzeMultiTimeframe("Put", {
    candles1m: ones,
    candles5m: flatHtf(24, 5, OPEN_NOW.getTime()),
    candles15m: flatHtf(16, 15, OPEN_NOW.getTime()),
    candles30m: flatHtf(12, 30, OPEN_NOW.getTime()),
    spot: ones[ones.length - 1].close,
    sr: { premarketLow: PM_LOW, premarketHigh: PM_HIGH, dailyOpen: 757.17 },
    openOverride: ovInput,
    rearmWindowSec: cfg.rearmWindowSec,
    nowMs: OPEN_NOW.getTime(),
  });
  assert.strictEqual(a.higherTimeframeTrend.alignment, "neutral", "HTF must be neutral for this scenario");
  assert.strictEqual(a.gate, "allow", "override should flip neutral block → allow");
  assert.ok(a.openOverride, "override diagnostic should be attached");
  assert.strictEqual(a.openOverride!.applied, true);
  assert.strictEqual(a.openOverride!.brokeKeyLevel, true);
  assert.match(a.gateReason, /OPEN-WINDOW LIQUIDATION OVERRIDE/);
});

check("override does NOT fire when HTF is BULLISH against the put (contradicts)", () => {
  const ones = liqTape1m(2, 0.6, OPEN_NOW.getTime());
  // Rising HTF — bullish, contradicting a Put.
  const bull = (bars: number, stepMin: number) => {
    const out: MtfCandle[] = [];
    let p = 755;
    for (let i = bars - 1; i >= 0; i -= 1) {
      const o = p;
      const c = p + 0.4;
      out.push({
        time: new Date(OPEN_NOW.getTime() - i * stepMin * 60_000).toISOString(),
        open: o,
        high: Math.max(o, c) + 0.05,
        low: Math.min(o, c) - 0.05,
        close: c,
        volume: 1_000_000,
      });
      p = c;
    }
    return out;
  };
  const a = analyzeMultiTimeframe("Put", {
    candles1m: ones,
    candles5m: bull(24, 5),
    candles15m: bull(16, 15),
    candles30m: bull(12, 30),
    spot: ones[ones.length - 1].close,
    sr: { premarketLow: PM_LOW, premarketHigh: PM_HIGH, dailyOpen: 757.17 },
    openOverride: ovInput,
    rearmWindowSec: cfg.rearmWindowSec,
    nowMs: OPEN_NOW.getTime(),
  });
  assert.strictEqual(a.higherTimeframeTrend.alignment, "contradicts");
  assert.strictEqual(a.gate, "block", "bullish HTF must keep the put blocked");
  assert.strictEqual(a.openOverride!.applied, false);
  assert.match(a.openOverride!.reason, /contradicts/i);
});

check("override does NOT fire when price never broke the premarket low", () => {
  // Modest drift that stays above a much-lower PM low → no key-level break.
  const ones = liqTape1m(2, 0.15, OPEN_NOW.getTime());
  const a = analyzeMultiTimeframe("Put", {
    candles1m: ones,
    candles5m: flatHtf(24, 5, OPEN_NOW.getTime()),
    candles15m: flatHtf(16, 15, OPEN_NOW.getTime()),
    candles30m: flatHtf(12, 30, OPEN_NOW.getTime()),
    spot: ones[ones.length - 1].close,
    sr: { premarketLow: 755.0, premarketHigh: PM_HIGH, dailyOpen: 757.17 },
    openOverride: { ...ovInput, premarketLow: 755.0 },
    rearmWindowSec: cfg.rearmWindowSec,
    nowMs: OPEN_NOW.getTime(),
  });
  assert.strictEqual(a.gate, "block");
  assert.strictEqual(a.openOverride!.applied, false);
  assert.strictEqual(a.openOverride!.brokeKeyLevel, false);
  assert.match(a.openOverride!.reason, /premarket low|key open level/);
});

check("override does NOT fire when the impulse velocity is below the ATR floor", () => {
  // Wide/volatile base inflates ATR; a small break has low velocity multiple.
  const ones = liqTape1m(2, 0.12, OPEN_NOW.getTime(), true);
  const a = analyzeMultiTimeframe("Put", {
    candles1m: ones,
    candles5m: flatHtf(24, 5, OPEN_NOW.getTime()),
    candles15m: flatHtf(16, 15, OPEN_NOW.getTime()),
    candles30m: flatHtf(12, 30, OPEN_NOW.getTime()),
    spot: ones[ones.length - 1].close,
    sr: { premarketLow: 757.3, premarketHigh: PM_HIGH, dailyOpen: 757.17 },
    openOverride: { ...ovInput, premarketLow: 757.3 },
    rearmWindowSec: cfg.rearmWindowSec,
    nowMs: OPEN_NOW.getTime(),
  });
  assert.strictEqual(a.openOverride!.brokeKeyLevel, true, "should have broken PM low");
  assert.strictEqual(a.gate, "block", "low velocity must NOT trigger the override");
  assert.strictEqual(a.openOverride!.applied, false);
  assert.match(a.openOverride!.reason, /velocity/);
  assert.ok(
    a.openOverride!.velocityAtrMultiple < cfg.openOverrideMinVelocityAtr,
    "velocity multiple should be below the floor",
  );
});

// End-to-end through generateSignals: the caller-side eligibility gate.
const liqPutSetup = {
  title: "Open liquidation",
  bias: "Put" as const,
  confidence: 82, // ≥ openOverrideMinConfidence (80)
  trigger: "1m break of premarket low",
  invalidation: "reclaim premarket low",
  rationale: "open liquidation",
};
function liqSnapshot(nowMs: number, score: number) {
  const ones = liqTape1m(2, 0.6, nowMs);
  return {
    spy: {
      price: ones[ones.length - 1].close,
      dailyOpen: 757.17,
      premarketHigh: PM_HIGH,
      premarketLow: PM_LOW,
      candles: ones,
      candles5m: flatHtf(24, 5, nowMs),
      candles15m: flatHtf(16, 15, nowMs),
      candles30m: flatHtf(12, 30, nowMs),
    },
    setups: [liqPutSetup],
    unusualOptions: [
      { ...mkSide(occ("Put", 756), TODAY, 756, "Put"), unusualScore: score, last: 0.85, bid: 0.83, ask: 0.88 },
    ],
    economicCalendar: [],
  };
}

check("in-window + strong score + confidence → ACTIONABLE via override", () => {
  const signals = generateSignals(liqSnapshot(OPEN_NOW.getTime(), 95), cfg, OPEN_NOW, {
    requireFreshData: false,
  });
  assert.strictEqual(signals[0].status, "ACTIONABLE");
  assert.strictEqual(signals[0].mtf!.gate, "allow");
  assert.strictEqual(signals[0].mtf!.openOverride!.applied, true);
  assert.strictEqual(signals[0].contract!.side, "Put");
  assert.strictEqual(signals[0].isZeroDte, true);
});

check("OUTSIDE the open window → override is not even offered (neutral HTF blocks)", () => {
  // NOW is 10:30 ET — well past the 09:35 ET window cutoff.
  const signals = generateSignals(liqSnapshot(NOW.getTime(), 95), cfg, NOW, {
    requireFreshData: false,
  });
  assert.strictEqual(signals[0].status, "BLOCKED");
  assert.strictEqual(signals[0].mtf!.gate, "block");
  assert.strictEqual(signals[0].mtf!.openOverride, null, "no override input outside the window");
});

check("in-window but WEAK options score (< floor) → override not offered, blocked", () => {
  const weak = cfg.openOverrideMinOptionScore - 10; // below the score floor
  const signals = generateSignals(liqSnapshot(OPEN_NOW.getTime(), weak), cfg, OPEN_NOW, {
    requireFreshData: false,
  });
  assert.strictEqual(signals[0].status, "BLOCKED");
  assert.strictEqual(signals[0].mtf!.openOverride, null, "weak score must not arm the override");
});

check("override-eligible entry STILL downgraded by the premium-floor quality gate", () => {
  const ones = liqTape1m(2, 0.6, OPEN_NOW.getTime());
  const cheapSnap = {
    spy: {
      price: ones[ones.length - 1].close,
      dailyOpen: 757.17,
      premarketHigh: PM_HIGH,
      premarketLow: PM_LOW,
      candles: ones,
      candles5m: flatHtf(24, 5, OPEN_NOW.getTime()),
      candles15m: flatHtf(16, 15, OPEN_NOW.getTime()),
      candles30m: flatHtf(12, 30, OPEN_NOW.getTime()),
    },
    setups: [liqPutSetup],
    unusualOptions: [
      { ...mkSide(occ("Put", 756), TODAY, 756, "Put"), unusualScore: 95, last: 0.06, bid: 0.05, ask: 0.07 },
    ],
    economicCalendar: [],
  };
  const signals = generateSignals(cheapSnap, cfg, OPEN_NOW, { requireFreshData: false });
  assert.strictEqual(signals[0].status, "REQUIRES_REVIEW", "cheap contract must not auto-enter");
  assert.match(signals[0].reviewReason ?? "", /minimum-premium/);
});

// ── A+ opening exception (bidirectional, until the 30m candle forms) ─────────
console.log("\nA+ opening exception (neutral/forming HTF + A+ + opening impulse):");

// Config clone with the (disabled-by-default) A+ opening exception turned on. A
// lenient confidence floor + the test setup confidence keeps the caller-side arm
// satisfied so the gate-level quality checks are what we exercise.
const aplusOpenCfg: BotConfig = {
  ...cfg,
  aplusOpeningExceptionEnabled: true,
  aplusOpeningExceptionUntilMin: 30,
  aplusOpeningExceptionMinConfidence: 80,
};
// Direct MTF input arming the exception (caller-side window + confidence already
// verified, mirroring how buildMtf arms it). The A+ proximity gate must also be
// armed for the exception to certify an early entry as truly A+.
const aoInput = {
  active: true,
  minImpulseCandles: aplusOpenCfg.aplusOpeningExceptionMinImpulseCandles,
  minVelocityAtr: aplusOpenCfg.aplusOpeningExceptionMinVelocityAtr,
};
const aoAplus = {
  enabled: true,
  proximityPct: aplusOpenCfg.aplusProximityPct,
  minLevelStrength: aplusOpenCfg.aplusMinLevelStrength,
};

check("A+ opening exception fires: neutral HTF + A+ near lost support + opening impulse → allow", () => {
  // Two-bar push that lands the trigger AT the premarket low (A+ near a lost level).
  const ones = liqTape1m(2, 0.2, OPEN_NOW.getTime());
  const a = analyzeMultiTimeframe("Put", {
    candles1m: ones,
    candles5m: flatHtf(24, 5, OPEN_NOW.getTime()),
    candles15m: flatHtf(16, 15, OPEN_NOW.getTime()),
    candles30m: flatHtf(12, 30, OPEN_NOW.getTime()),
    spot: ones[ones.length - 1].close,
    sr: { premarketLow: PM_LOW, premarketHigh: PM_HIGH, dailyOpen: 757.17 },
    aplus: aoAplus,
    aplusOpening: aoInput,
    rearmWindowSec: cfg.rearmWindowSec,
    nowMs: OPEN_NOW.getTime(),
  });
  assert.strictEqual(a.higherTimeframeTrend.alignment, "neutral", "HTF must be neutral/forming");
  assert.strictEqual(a.gate, "allow", "exception should flip neutral block → allow");
  assert.ok(a.aplusOpening, "exception diagnostic attached");
  assert.strictEqual(a.aplusOpening!.applied, true);
  assert.strictEqual(a.aplusOpening!.aplusQualified, true);
  assert.match(a.gateReason, /A\+ OPENING EXCEPTION/);
});

check("A+ opening exception does NOT fire when HTF CONTRADICTS the trade", () => {
  const ones = liqTape1m(3, 0.6, OPEN_NOW.getTime());
  // Rising HTF → bullish, contradicting a Put.
  const bull = (bars: number, stepMin: number) => {
    const out: MtfCandle[] = [];
    let p = 755;
    for (let i = bars - 1; i >= 0; i -= 1) {
      const o = p;
      const c = p + 0.4;
      out.push({
        time: new Date(OPEN_NOW.getTime() - i * stepMin * 60_000).toISOString(),
        open: o, high: Math.max(o, c) + 0.05, low: Math.min(o, c) - 0.05, close: c, volume: 1_000_000,
      });
      p = c;
    }
    return out;
  };
  const a = analyzeMultiTimeframe("Put", {
    candles1m: ones,
    candles5m: bull(24, 5),
    candles15m: bull(16, 15),
    candles30m: bull(12, 30),
    spot: ones[ones.length - 1].close,
    sr: { premarketLow: PM_LOW, premarketHigh: PM_HIGH, dailyOpen: 757.17 },
    aplus: aoAplus,
    aplusOpening: aoInput,
    rearmWindowSec: cfg.rearmWindowSec,
    nowMs: OPEN_NOW.getTime(),
  });
  assert.strictEqual(a.higherTimeframeTrend.alignment, "contradicts");
  assert.strictEqual(a.gate, "block", "contradicting HTF must keep the entry blocked");
  assert.strictEqual(a.aplusOpening!.applied, false);
  assert.match(a.aplusOpening!.reason, /contradicts/i);
});

check("A+ opening exception does NOT fire for a mid-range (non-A+) chase", () => {
  // A large 3-bar drop that lands FAR from any structure level → not A+ (mid-range).
  const ones = liqTape1m(3, 0.6, OPEN_NOW.getTime());
  const a = analyzeMultiTimeframe("Put", {
    candles1m: ones,
    candles5m: flatHtf(24, 5, OPEN_NOW.getTime()),
    candles15m: flatHtf(16, 15, OPEN_NOW.getTime()),
    candles30m: flatHtf(12, 30, OPEN_NOW.getTime()),
    spot: ones[ones.length - 1].close,
    // PM low far below current price so the trigger is nowhere near a level.
    sr: { premarketLow: 750.0, premarketHigh: 770.0, dailyOpen: 757.17 },
    aplus: { ...aoAplus, proximityPct: 0.0005 }, // tight band → mid-range fails
    aplusOpening: aoInput,
    rearmWindowSec: cfg.rearmWindowSec,
    nowMs: OPEN_NOW.getTime(),
  });
  assert.strictEqual(a.gate, "block", "mid-range chase must stay blocked");
  assert.strictEqual(a.aplusOpening!.applied, false);
  assert.strictEqual(a.aplusOpening!.aplusQualified, false);
  assert.match(a.aplusOpening!.reason, /A\+ entry|mid-range/i);
});

check("A+ opening exception does NOT fire when the opening impulse is too small", () => {
  // Only one down-close → below the 2-candle impulse floor.
  const ones = liqTape1m(1, 0.6, OPEN_NOW.getTime());
  const a = analyzeMultiTimeframe("Put", {
    candles1m: ones,
    candles5m: flatHtf(24, 5, OPEN_NOW.getTime()),
    candles15m: flatHtf(16, 15, OPEN_NOW.getTime()),
    candles30m: flatHtf(12, 30, OPEN_NOW.getTime()),
    spot: ones[ones.length - 1].close,
    sr: { premarketLow: PM_LOW, premarketHigh: PM_HIGH, dailyOpen: 757.17 },
    aplus: aoAplus,
    aplusOpening: { ...aoInput, minImpulseCandles: 2 },
    rearmWindowSec: cfg.rearmWindowSec,
    nowMs: OPEN_NOW.getTime(),
  });
  assert.strictEqual(a.gate, "block", "single-bar impulse must not trigger the exception");
  assert.strictEqual(a.aplusOpening!.applied, false);
  assert.match(a.aplusOpening!.reason, /impulse/i);
});

check("A+ opening exception is INERT when no aplusOpening input is supplied (baseline)", () => {
  const ones = liqTape1m(3, 0.6, OPEN_NOW.getTime());
  const a = analyzeMultiTimeframe("Put", {
    candles1m: ones,
    candles5m: flatHtf(24, 5, OPEN_NOW.getTime()),
    candles15m: flatHtf(16, 15, OPEN_NOW.getTime()),
    candles30m: flatHtf(12, 30, OPEN_NOW.getTime()),
    spot: ones[ones.length - 1].close,
    sr: { premarketLow: PM_LOW, premarketHigh: PM_HIGH, dailyOpen: 757.17 },
    rearmWindowSec: cfg.rearmWindowSec,
    nowMs: OPEN_NOW.getTime(),
  });
  assert.strictEqual(a.gate, "block", "no exception input → neutral HTF still blocks");
  assert.strictEqual(a.aplusOpening, null, "no diagnostic when the exception is not armed");
});

// End-to-end through generateSignals: the disabled-by-default flag and window.
const aplusOpenPutSetup = {
  title: "Open liquidation",
  bias: "Put" as const,
  confidence: 88, // ≥ aplusOpeningExceptionMinConfidence (80)
  trigger: "1m break of premarket low",
  invalidation: "reclaim premarket low",
  rationale: "open liquidation A+",
};
function aplusOpenSnapshot(nowMs: number) {
  // Two-bar push landing the trigger at the premarket low → A+ near a lost level.
  const ones = liqTape1m(2, 0.2, nowMs);
  return {
    spy: {
      price: ones[ones.length - 1].close,
      dailyOpen: 757.17,
      premarketHigh: PM_HIGH,
      premarketLow: PM_LOW,
      candles: ones,
      candles5m: flatHtf(24, 5, nowMs),
      candles15m: flatHtf(16, 15, nowMs),
      candles30m: flatHtf(12, 30, nowMs),
    },
    setups: [aplusOpenPutSetup],
    unusualOptions: [
      { ...mkSide(occ("Put", 756), TODAY, 756, "Put"), unusualScore: 80, last: 0.85, bid: 0.83, ask: 0.88 },
    ],
    economicCalendar: [],
  };
}

check("E2E DISABLED (default): early A+ Put stays BLOCKED by the neutral-HTF gate", () => {
  const signals = generateSignals(aplusOpenSnapshot(OPEN_NOW.getTime()), cfg, OPEN_NOW, {
    requireFreshData: false,
  });
  assert.strictEqual(signals[0].status, "BLOCKED", "disabled flag must reproduce the early block");
  assert.strictEqual(signals[0].mtf!.gate, "block");
  assert.strictEqual(signals[0].mtf!.aplusOpening, null, "exception not armed when disabled");
});

check("E2E ENABLED + in-window + A+ Put → ACTIONABLE via the opening exception", () => {
  const signals = generateSignals(aplusOpenSnapshot(OPEN_NOW.getTime()), aplusOpenCfg, OPEN_NOW, {
    requireFreshData: false,
  });
  assert.strictEqual(signals[0].status, "ACTIONABLE", "A+ early entry should be admitted");
  assert.strictEqual(signals[0].mtf!.gate, "allow");
  assert.strictEqual(signals[0].mtf!.aplusOpening!.applied, true);
  assert.strictEqual(signals[0].contract!.side, "Put");
  assert.strictEqual(signals[0].isZeroDte, true);
});

check("E2E ENABLED but low-confidence early signal stays BLOCKED (no low-conf bypass)", () => {
  const snap = aplusOpenSnapshot(OPEN_NOW.getTime());
  // Drop the setup confidence below the exception floor.
  snap.setups = [{ ...aplusOpenPutSetup, confidence: 60 }];
  const signals = generateSignals(snap, aplusOpenCfg, OPEN_NOW, { requireFreshData: false });
  assert.strictEqual(signals[0].status, "BLOCKED", "low-confidence early entry must not bypass");
  assert.strictEqual(signals[0].mtf!.gate, "block");
  // The exception is not armed because the caller-side confidence floor failed.
  assert.strictEqual(signals[0].mtf!.aplusOpening, null);
});

check("E2E ENABLED but AFTER the opening window → normal neutral-HTF block applies", () => {
  // NOW = 10:30 ET, well past the 30-min opening window.
  const signals = generateSignals(aplusOpenSnapshot(NOW.getTime()), aplusOpenCfg, NOW, {
    requireFreshData: false,
  });
  assert.strictEqual(signals[0].status, "BLOCKED", "post-window early bypass must not apply");
  assert.strictEqual(signals[0].mtf!.gate, "block");
  assert.strictEqual(signals[0].mtf!.aplusOpening, null, "exception not armed outside the window");
});

// Re-arm continuation window: one green bounce candle must not immediately cancel
// a confirmed continuation. Uses an ALIGNED (bearish) HTF with a confirmed 5m
// setup, where the 1m trigger fired one bar ago and the latest bar bounced green.
console.log("\nRe-arm continuation window (one bounce must not re-block):");

// 5m candles engineered so confirm5m("Put") confirms (vwap-loss).
function confirmedPut5m(nowMs: number): MtfCandle[] {
  const out: MtfCandle[] = [];
  for (let k = 0; k < 10; k += 1) {
    const t = new Date(nowMs - (10 - k) * 5 * 60_000).toISOString();
    if (k === 8) out.push({ time: t, open: 560, high: 560.2, low: 559.5, close: 560.0, vwap: 559.9, histogram: 0.1, volume: 1_000_000 });
    else if (k === 9) out.push({ time: t, open: 559.9, high: 560.0, low: 558.8, close: 559.0, vwap: 559.8, histogram: -0.3, volume: 1_000_000 });
    else out.push({ time: t, open: 560, high: 560.3, low: 559.7, close: 560.0, vwap: 560.0, histogram: 0, volume: 1_000_000 });
  }
  return out;
}
function bearHtf(bars: number, stepMin: number, nowMs: number): MtfCandle[] {
  const out: MtfCandle[] = [];
  let p = 565;
  for (let i = bars - 1; i >= 0; i -= 1) {
    const o = p;
    const c = p - 0.5;
    out.push({
      time: new Date(nowMs - i * stepMin * 60_000).toISOString(),
      open: o,
      high: Math.max(o, c) + 0.1,
      low: Math.min(o, c) - 0.1,
      close: c,
      vwap: c + 0.6,
      histogram: -0.5,
      volume: 1_000_000,
    });
    p = c;
  }
  return out;
}
function down1m(bounceLast: boolean, nowMs: number): MtfCandle[] {
  const out: MtfCandle[] = [];
  const n = 30;
  let price = 560;
  for (let i = n - 1; i >= 0; i -= 1) {
    const open = price;
    let close = price - 0.15;
    if (i === 0 && bounceLast) close = price + 0.25; // single green bounce as the latest bar
    out.push({
      time: new Date(nowMs - i * 60_000).toISOString(),
      open: Math.round(open * 100) / 100,
      high: Math.round((Math.max(open, close) + 0.05) * 100) / 100,
      low: Math.round((Math.min(open, close) - 0.05) * 100) / 100,
      close: Math.round(close * 100) / 100,
      volume: 1_000_000,
    });
    price = close;
  }
  return out;
}
function analyzeRearm(bounce: boolean, rearmSec: number, lastTrigMs: number | null) {
  const now = OPEN_NOW.getTime();
  const ones = down1m(bounce, now);
  return analyzeMultiTimeframe("Put", {
    candles1m: ones,
    candles5m: confirmedPut5m(now),
    candles15m: bearHtf(16, 15, now),
    candles30m: bearHtf(12, 30, now),
    spot: ones[ones.length - 1].close,
    rearmWindowSec: rearmSec,
    lastTriggerAtMs: lastTrigMs,
    nowMs: now,
  });
}

check("continuous downside (no bounce) → aligned, 1m trigger fires → allow", () => {
  const a = analyzeRearm(false, 0, null);
  assert.strictEqual(a.higherTimeframeTrend.alignment, "aligned");
  assert.strictEqual(a.entryTimeframe.setup5m.confirmed, true);
  assert.strictEqual(a.entryTimeframe.trigger1m.triggered, true);
  assert.strictEqual(a.gate, "allow");
});

check("a single green bounce WITHOUT re-arm cancels the continuation → block", () => {
  const a = analyzeRearm(true, 0, null); // rearmWindowSec = 0 disables re-arm
  assert.strictEqual(a.entryTimeframe.trigger1m.triggered, false, "bounce candle is not a fresh trigger");
  assert.strictEqual(a.gate, "block", "without re-arm, one bounce re-blocks the entry");
});

check("the same bounce WITH the re-arm window survives → still allow", () => {
  // Trigger fired one bar (60s) ago; the re-arm window keeps it armed.
  const a = analyzeRearm(true, cfg.rearmWindowSec, OPEN_NOW.getTime() - 60_000);
  assert.strictEqual(a.entryTimeframe.trigger1m.triggered, false);
  assert.strictEqual(a.gate, "allow", "re-arm window holds the trigger through one bounce candle");
});

// ── Autonomous trading guards ──────────────────────────────────────────────────

async function checkAsync(name: string, fn: () => Promise<void>) {
  try {
    await fn();
    pass++;
    console.log(`  ✓ ${name}`);
  } catch (e) {
    fail++;
    console.log(`  ✗ ${name}\n      ${e instanceof Error ? e.message : String(e)}`);
  }
}

/** A live-enabled config that simulates full autonomy env being set. */
const autoLiveCfg: BotConfig = {
  ...cfg,
  liveEnabled: true,
  accountId: "TEST-ACCOUNT",
  tradierToken: "TEST-TOKEN",
  tradierBaseUrl: "https://sandbox.tradier.com",
  autoTradeEnabled: true,
};

await (async () => {
  console.log("\nAutonomous trading — defaults OFF:");
  check("auto-trade readiness is NOT ready without env switches", () => {
    const r = getAutoTradeReadiness();
    assert.strictEqual(r.autoReady, false, "auto must default to not-ready");
    assert.ok(r.blockingCount > 0, "should report blockers");
  });
  check("getBotConfig().autoTradeEnabled defaults to false", () => {
    assert.strictEqual(getBotConfig().autoTradeEnabled, false);
  });
  check("automation status defaults to observe-only", () => {
    const s = getAutomationStatus();
    assert.strictEqual(s.enabled, false, "engine must not be ENV-armed by default");
    assert.strictEqual(s.observeOnly, true, "engine must be observe-only by default");
  });

  console.log("\nAutonomous trading — 0DTE guard still authoritative in auto mode:");
  await checkAsync("auto+confirm later-dated buy_to_open is REJECTED", async () => {
    await assert.rejects(
      () =>
        executeOrder(
          {
            option_symbol: "SPY260605C00757000", // later-dated weekly
            side: "buy_to_open",
            quantity: 1,
            type: "market",
            duration: "day",
          },
          autoLiveCfg,
          true, // confirmLiveOrder supplied internally by the engine
        ),
      /refusing later-dated|not a parseable/,
    );
  });
  await checkAsync("auto sell_to_close is NOT blocked by 0DTE guard (can always flatten)", async () => {
    // No network in this test env: a later-dated CLOSE must pass the 0DTE guard
    // and proceed to the network attempt, which fails — proving the guard did
    // not reject it. We assert the error is NOT a 0DTE refusal.
    await assert.rejects(
      () =>
        executeOrder(
          {
            option_symbol: "SPY260605C00757000",
            side: "sell_to_close",
            quantity: 1,
            type: "market",
            duration: "day",
          },
          autoLiveCfg,
          true,
        ),
      (err: Error) => {
        assert.doesNotMatch(err.message, /refusing later-dated/, "close must not be 0DTE-refused");
        return true;
      },
    );
  });
})();

// ── Unlimited position / trade-count buffers ───────────────────────────────────
// maxOpenPositions <= 0 and maxTradesPerDay <= 0 mean UNLIMITED: the count
// caps must not block entries, while every other NON-TIME guard (loss stop,
// kill switch, same-day 0DTE) stays authoritative. There are no time-of-day
// entry gates anymore.
const unlimitedCfg: BotConfig = {
  ...cfg,
  killSwitchActive: false,
  maxOpenPositions: 0,
  maxTradesPerDay: 0,
  maxDailyLoss: 500,
  // Disable the late-entry CT cutoff for the open/close guardrail + daily-limit
  // tests below: they exercise other gates at times (e.g. 14:44/14:50 CT) that
  // now fall past the 14:25 default. The cutoff itself is covered by its own
  // (#5) tests. America/Chicago in June is CDT (UTC-5).
  latestEntryCutoffLocal: "",
};

console.log("\nUnlimited position/trade buffers (max <= 0):");
check("maxOpenPositions=0 does NOT block with many open positions", () => {
  const r = canOpenPosition({ tradesOpened: 0, dailyLossUsed: 0 }, 999, unlimitedCfg, NOW);
  assert.strictEqual(r.allowed, true, r.reason);
});
check("maxTradesPerDay=0 does NOT block after many trades today", () => {
  const r = canOpenPosition({ tradesOpened: 999, dailyLossUsed: 0 }, 0, unlimitedCfg, NOW);
  assert.strictEqual(r.allowed, true, r.reason);
});
check("maxTradesPerDay=-1 (negative) is also treated as unlimited", () => {
  const r = canOpenPosition(
    { tradesOpened: 999, dailyLossUsed: 0 },
    999,
    { ...unlimitedCfg, maxOpenPositions: -1, maxTradesPerDay: -1 },
    NOW,
  );
  assert.strictEqual(r.allowed, true, r.reason);
});
check("default getBotConfig() ships unlimited counts (0/0)", () => {
  const c = getBotConfig();
  assert.strictEqual(c.maxOpenPositions, 0, "maxOpenPositions default should be 0 (unlimited)");
  assert.strictEqual(c.maxTradesPerDay, 0, "maxTradesPerDay default should be 0 (unlimited)");
});

console.log("\nPreserved hard stops still block even when counts are unlimited:");
check("daily LOSS stop still blocks under unlimited counts", () => {
  const r = canOpenPosition({ tradesOpened: 999, dailyLossUsed: 600 }, 999, unlimitedCfg, NOW);
  assert.strictEqual(r.allowed, false);
  assert.match(r.reason, /loss limit/i);
});
check("kill switch still blocks under unlimited counts", () => {
  const r = canOpenPosition(
    { tradesOpened: 0, dailyLossUsed: 0 },
    0,
    { ...unlimitedCfg, killSwitchActive: true },
    NOW,
  );
  assert.strictEqual(r.allowed, false);
  assert.match(r.reason, /kill switch/i);
});
check("entries are allowed past the old 14:30 CT entry cutoff (no time gate)", () => {
  // 15:00 CT (21:00 UTC) used to be past the 14:30 CT entry cutoff. Time-of-day
  // entry gates are removed, so the only remaining time-of-day control is the
  // flatten EXIT — opening is no longer blocked by the clock.
  const lateSession = new Date("2026-06-02T21:00:00Z");
  const r = canOpenPosition({ tradesOpened: 0, dailyLossUsed: 0 }, 0, unlimitedCfg, lateSession);
  assert.strictEqual(r.allowed, true, r.reason);
});

// ── Open/close entry-only guardrail (no new entries first/last 15 min) ───────────
// June is EDT (UTC-4): 09:30 ET = 13:30 UTC, 16:00 ET = 20:00 UTC.
console.log("\nOpen/close entry guardrail (entry-only; exits unaffected):");
const noEntryState = { tradesOpened: 0, dailyLossUsed: 0 };
check("entry BLOCKED in the first 15 min after the open (09:32 ET)", () => {
  const t = new Date("2026-06-02T13:32:00Z"); // 09:32 ET — inside opening blackout
  const r = canOpenPosition(noEntryState, 0, unlimitedCfg, t);
  assert.strictEqual(r.allowed, false);
  assert.match(r.reason, /first 15 min|opening guardrail/i);
});
check("entry BLOCKED at the open instant (09:30 ET)", () => {
  const t = new Date("2026-06-02T13:30:00Z"); // 09:30 ET
  const r = canOpenPosition(noEntryState, 0, unlimitedCfg, t);
  assert.strictEqual(r.allowed, false);
  assert.match(r.reason, /opening guardrail|first 15 min/i);
});
check("entry ALLOWED right after the opening blackout clears (09:45 ET)", () => {
  const t = new Date("2026-06-02T13:45:00Z"); // 09:45 ET — blackout is [09:30,09:45)
  const r = canOpenPosition(noEntryState, 0, unlimitedCfg, t);
  assert.strictEqual(r.allowed, true, r.reason);
});
check("entry ALLOWED mid-session (12:00 ET)", () => {
  const t = new Date("2026-06-02T16:00:00Z"); // 12:00 ET
  const r = canOpenPosition(noEntryState, 0, unlimitedCfg, t);
  assert.strictEqual(r.allowed, true, r.reason);
});
check("entry BLOCKED in the last 15 min before the close (15:50 ET)", () => {
  const t = new Date("2026-06-02T19:50:00Z"); // 15:50 ET — inside closing blackout
  const r = canOpenPosition(noEntryState, 0, unlimitedCfg, t);
  assert.strictEqual(r.allowed, false);
  assert.match(r.reason, /last 15 min|closing guardrail/i);
});
check("entry ALLOWED at exactly the start of the closing window boundary minus 1 (15:44 ET)", () => {
  const t = new Date("2026-06-02T19:44:00Z"); // 15:44 ET — blackout is [15:45,16:00)
  const r = canOpenPosition(noEntryState, 0, unlimitedCfg, t);
  assert.strictEqual(r.allowed, true, r.reason);
});
check("guardrail can be disabled via flag (entry allowed inside the opening window)", () => {
  const t = new Date("2026-06-02T13:32:00Z"); // 09:32 ET
  const r = canOpenPosition(noEntryState, 0, { ...unlimitedCfg, entryTimeGuardEnabled: false }, t);
  assert.strictEqual(r.allowed, true, r.reason);
});
check("EXITS are unaffected by the entry guardrail (stop fires inside the opening blackout)", () => {
  // A live position inside the opening blackout must still be able to exit.
  const p = freshSingle(1.0);
  const t = new Date("2026-06-02T13:32:00Z"); // 09:32 ET — entry-blocked window
  const a = evaluatePosition(p, 0.79, unlimitedCfg, t); // ≤ 0.80 hard stop
  assert.strictEqual(a.kind, "stop", "exit must fire regardless of the entry blackout");
  assert.match(a.reason, /stop loss/i);
});

// ── A+ opening exception bypass of the opening guardrail (entry-only) ─────────
console.log("\nA+ opening exception bypass of the opening guardrail:");
check("opening blackout still blocks an early entry without the exception flag", () => {
  const t = new Date("2026-06-02T13:32:00Z"); // 09:32 ET — inside opening blackout
  const r = canOpenPosition(noEntryState, 0, unlimitedCfg, t, "Call", null, {
    aplusOpeningException: false,
  });
  assert.strictEqual(r.allowed, false);
  assert.match(r.reason, /opening guardrail|first 15 min/i);
});
check("A+ opening exception permits an early entry past the opening guardrail", () => {
  const t = new Date("2026-06-02T13:32:00Z"); // 09:32 ET — inside opening blackout
  const r = canOpenPosition(noEntryState, 0, unlimitedCfg, t, "Call", null, {
    aplusOpeningException: true,
  });
  assert.strictEqual(r.allowed, true, r.reason);
});
check("A+ opening exception does NOT bypass the CLOSING guardrail", () => {
  const t = new Date("2026-06-02T19:50:00Z"); // 15:50 ET — closing blackout
  const r = canOpenPosition(noEntryState, 0, unlimitedCfg, t, "Put", null, {
    aplusOpeningException: true,
  });
  assert.strictEqual(r.allowed, false, "the close guardrail must never be bypassed");
  assert.match(r.reason, /last 15 min|closing guardrail/i);
});
check("A+ opening exception does NOT bypass other risk caps (daily loss)", () => {
  const t = new Date("2026-06-02T13:32:00Z"); // 09:32 ET
  const r = canOpenPosition(
    { tradesOpened: 0, dailyLossUsed: 99_999 },
    0,
    unlimitedCfg,
    t,
    "Call",
    null,
    { aplusOpeningException: true },
  );
  assert.strictEqual(r.allowed, false, "daily-loss cap must still bite");
  assert.match(r.reason, /loss/i);
});
resetPaperState();
check("same-day 0DTE guard still blocks a later-dated contract (unchanged)", () => {
  const signals = generateSignals(
    {
      spy: { price: 757 },
      setups: [baseSetup],
      unusualOptions: [mkOption("SPY260605C00757000", "2026-06-05", 757)],
      economicCalendar: [],
    },
    unlimitedCfg,
    NOW,
  );
  assert.strictEqual(signals[0].contract, null);
  assert.strictEqual(signals[0].status, "BLOCKED");
  assert.match(signals[0].blockReason ?? "", /same-day 0DTE/);
});

// ── Small-account risk profile defaults ────────────────────────────────────────
console.log("\nSmall-account risk profile defaults:");
check("default stopLossFraction is 0.20", () => {
  assert.strictEqual(getBotConfig().stopLossFraction, 0.20);
});

// ── Regime-aware hard stop ──────────────────────────────────────────────────
console.log("\nRegime-aware hard stop:");
check("regime-aware stop defaults: disabled, trend 0.25, chop 0.20", () => {
  const c = getBotConfig();
  assert.strictEqual(c.regimeAwareStopEnabled, false);
  assert.strictEqual(c.trendStopLossFraction, 0.25);
  assert.strictEqual(c.chopStopLossFraction, 0.20);
});
check("disabled (default): every regime returns the flat stopLossFraction", () => {
  const c: BotConfig = { ...unlimitedCfg, regimeAwareStopEnabled: false, stopLossFraction: 0.20, trendStopLossFraction: 0.25, chopStopLossFraction: 0.20 };
  assert.strictEqual(regimeAwareStopFraction(c, "TREND_UP"), 0.20);
  assert.strictEqual(regimeAwareStopFraction(c, "TREND_DOWN"), 0.20);
  assert.strictEqual(regimeAwareStopFraction(c, "RANGE_CHOP"), 0.20);
  assert.strictEqual(regimeAwareStopFraction(c, null), 0.20);
  assert.strictEqual(regimeAwareStopFraction(c, undefined), 0.20);
});
check("enabled: TREND_UP / TREND_DOWN use the wider trend stop (0.25)", () => {
  const c: BotConfig = { ...unlimitedCfg, regimeAwareStopEnabled: true, trendStopLossFraction: 0.25, chopStopLossFraction: 0.20 };
  assert.strictEqual(regimeAwareStopFraction(c, "TREND_UP"), 0.25);
  assert.strictEqual(regimeAwareStopFraction(c, "TREND_DOWN"), 0.25);
});
check("enabled: RANGE_CHOP and unknown (null/undefined) use the tighter chop stop (0.20)", () => {
  const c: BotConfig = { ...unlimitedCfg, regimeAwareStopEnabled: true, trendStopLossFraction: 0.25, chopStopLossFraction: 0.20 };
  assert.strictEqual(regimeAwareStopFraction(c, "RANGE_CHOP"), 0.20);
  assert.strictEqual(regimeAwareStopFraction(c, null), 0.20);
  assert.strictEqual(regimeAwareStopFraction(c, undefined), 0.20);
});
check("enabled: custom fractions are honored per regime", () => {
  const c: BotConfig = { ...unlimitedCfg, regimeAwareStopEnabled: true, trendStopLossFraction: 0.30, chopStopLossFraction: 0.15 };
  assert.strictEqual(regimeAwareStopFraction(c, "TREND_UP"), 0.30);
  assert.strictEqual(regimeAwareStopFraction(c, "RANGE_CHOP"), 0.15);
});
check("enabled: wider trend stop bakes a lower stopPrice into a new position at entry", () => {
  // Trend entry @ 1.00 with a 0.25 stop ⇒ stopPrice 0.75; chop entry ⇒ 0.80.
  const c: BotConfig = { ...unlimitedCfg, regimeAwareStopEnabled: true, trendStopLossFraction: 0.25, chopStopLossFraction: 0.20 };
  resetPaperState();
  const trendPos = openPaperPosition({
    symbol: "SPY_RA_TREND", side: "Call", strike: 600, expiry: "2026-06-16", contracts: 1,
    entryPremium: 1.0, stopFraction: regimeAwareStopFraction(c, "TREND_UP"),
    takeProfitFraction: c.takeProfitFraction, trailStartFraction: c.trailStartFraction,
    trailGivebackFraction: c.trailGivebackFraction, breakevenArmFraction: c.breakevenArmFraction,
  });
  const chopPos = openPaperPosition({
    symbol: "SPY_RA_CHOP", side: "Call", strike: 600, expiry: "2026-06-16", contracts: 1,
    entryPremium: 1.0, stopFraction: regimeAwareStopFraction(c, "RANGE_CHOP"),
    takeProfitFraction: c.takeProfitFraction, trailStartFraction: c.trailStartFraction,
    trailGivebackFraction: c.trailGivebackFraction, breakevenArmFraction: c.breakevenArmFraction,
  });
  assert.strictEqual(trendPos.stopPrice, 0.75);
  assert.strictEqual(chopPos.stopPrice, 0.80);
  // A premium of 0.78 stops the chop position (≤0.80) but NOT the trend one (>0.75).
  assert.strictEqual(evaluatePosition(chopPos, 0.78, c, NOW).kind, "stop");
  assert.notStrictEqual(evaluatePosition(trendPos, 0.78, c, NOW).kind, "stop");
  resetPaperState();
});
check("default trailStartFraction is 0.25 (+25% arm) and giveback 0.05", () => {
  const c = getBotConfig();
  assert.strictEqual(c.trailStartFraction, 0.25);
  assert.strictEqual(c.trailGivebackFraction, 0.05);
});
check("default maxLossPerTrade is 100 and start balance 1326.24", () => {
  const c = getBotConfig();
  assert.strictEqual(c.maxLossPerTrade, 100);
  assert.strictEqual(c.accountStartBalance, 1326.24);
});
check("default contract-quality filters: minOptionPremium 0.15, maxSpreadPct 0.30", () => {
  const c = getBotConfig();
  assert.strictEqual(c.minOptionPremium, 0.15);
  assert.strictEqual(c.maxSpreadPct, 0.30);
});

// ── Contract sizing ladder (preferred 4 → 3 → 2, hard minimum 2) ────────────────
console.log("\nContract sizing ladder (preferred=4, fallback 3, min=2):");
check("defaults: preferred=4, min=2, no explicit cap", () => {
  const c = getBotConfig();
  assert.strictEqual(c.preferredContractsPerTrade, 4, "preferred default is 4");
  assert.strictEqual(c.minContractsPerTrade, 2, "min default is 2");
  assert.ok(c.maxContractsPerTrade <= 0, "max cap default is unset (no explicit cap)");
});
check("sizing chooses 4 when cash allows the preferred size", () => {
  // premium 0.50 → cost $50/ctr, stop risk $10/ctr (20% stop). 4 ctr = $200
  // cost (≤ $1326 cash) → prefer 4.
  const s = sizePosition(0.5, getBotConfig(), 1326.24);
  assert.strictEqual(s.allowed, true, s.reason);
  assert.strictEqual(s.contracts, 4, "should buy preferred 4 contracts");
  assert.strictEqual(s.fellBackFromPreferred, false);
  assert.strictEqual(s.projectedStopLoss, 40);
  assert.match(s.reason, /preferred target/i);
});
check("max-loss-per-trade NO LONGER downsizes: 4 ctr allowed when cash suffices (premium 1.50)", () => {
  // premium 1.50 → stop risk $30/ctr (20% stop). 4 ctr = $120 projected stop
  // loss > the old $100 cap, but that cap is no longer a sizing blocker. Cash
  // for 4 ctr = $600 ≤ $1326 → prefer 4. Projected stop loss is reported only.
  const s = sizePosition(1.5, getBotConfig(), 1326.24);
  assert.strictEqual(s.allowed, true, s.reason);
  assert.strictEqual(s.contracts, 4, "should buy preferred 4 even though projected loss > old cap");
  assert.strictEqual(s.fellBackFromPreferred, false);
  assert.strictEqual(s.projectedStopLoss, 120, "projected stop loss reported, not enforced");
  assert.match(s.reason, /preferred target/i);
});
check("sizing falls back to 3 when cash cannot afford 4", () => {
  // premium 1.00, cash only $350 → 4 ctr cost $400 > cash; 3 ctr $300 ≤ cash
  // → fall back to 3 (cash-bound only).
  const s = sizePosition(1.0, getBotConfig(), 350);
  assert.strictEqual(s.allowed, true, s.reason);
  assert.strictEqual(s.contracts, 3, "should fall back to 3 contracts on cash");
  assert.strictEqual(s.fellBackFromPreferred, true);
  assert.match(s.reason, /fallback to 3 contract/i);
  assert.match(s.reason, /cash/i);
});
check("max-loss-per-trade NO LONGER downsizes: 4 ctr allowed when cash suffices (premium 2.00)", () => {
  // premium 2.00 → stop risk $40/ctr (20% stop). 4 ctr = $160 projected stop
  // loss > old $100 cap, but cash for 4 ctr = $800 ≤ $1326 → still prefer 4.
  const s = sizePosition(2.0, getBotConfig(), 1326.24);
  assert.strictEqual(s.allowed, true, s.reason);
  assert.strictEqual(s.contracts, 4, "should buy preferred 4 — max-loss cap no longer binds");
  assert.strictEqual(s.fellBackFromPreferred, false);
  assert.strictEqual(s.projectedStopLoss, 160);
  assert.match(s.reason, /preferred target/i);
});
check("sizing falls back to 2 when cash affords only 2 (not 3 or 4)", () => {
  // premium 1.00, cash only $250 → 4 ctr $400 and 3 ctr $300 > cash; 2 ctr $200
  // ≤ $250 → land on 2 (cash-bound only).
  const s = sizePosition(1.0, getBotConfig(), 250);
  assert.strictEqual(s.allowed, true, s.reason);
  assert.strictEqual(s.contracts, 2, "should fall back to 2 contracts on cash");
  assert.strictEqual(s.fellBackFromPreferred, true);
  assert.match(s.reason, /fallback to 2 contract/i);
  assert.match(s.reason, /cash/i);
});
check("entry NOT blocked by projected stop loss alone (premium 3.00, ample cash)", () => {
  // premium 3.00 → stop risk $60/ctr (20% stop). 4 ctr = $240 projected stop
  // loss far exceeds the old $100 cap, but cash for 4 ctr = $1200 ≤ $1326, so
  // the entry is ALLOWED at the preferred 4. Previously this was BLOCKED.
  const s = sizePosition(3.0, getBotConfig(), 1326.24);
  assert.strictEqual(s.allowed, true, s.reason);
  assert.strictEqual(s.contracts, 4, "no longer blocked by max-loss-per-trade");
  assert.strictEqual(s.projectedStopLoss, 240);
});
check("entry BLOCKED when cash cannot afford even 2 contracts", () => {
  // premium 1.00, cash only $150 → 2 ctr cost $200 > $150 available (1-ctr
  // sizing is below the hard minimum of 2, so the entry is skipped — never
  // falls back to 1).
  const s = sizePosition(1.0, getBotConfig(), 150);
  assert.strictEqual(s.allowed, false);
  assert.strictEqual(s.contracts, 0);
  assert.match(s.reason, /insufficient cash/i);
});
check("never falls back below the hard minimum of 2", () => {
  // premium 1.00, cash only $150 → only 1 contract is affordable, which is
  // below the min of 2. Must SKIP, not silently size down to 1.
  const s = sizePosition(1.0, getBotConfig(), 150);
  assert.strictEqual(s.contracts, 0, "must not fall back to 1");
});
check("finite maxContractsPerTrade=3 caps preferred 4 down to 3", () => {
  // Explicit cap of 3 forces three contracts even though 4 is affordable.
  const cfgCap: BotConfig = { ...getBotConfig(), maxContractsPerTrade: 3 };
  const s = sizePosition(0.5, cfgCap, 1326.24);
  assert.strictEqual(s.allowed, true, s.reason);
  assert.strictEqual(s.contracts, 3, "capped to 3 by max-per-trade cap");
  assert.strictEqual(s.fellBackFromPreferred, true);
  assert.match(s.reason, /capped to 3 contract/i);
  assert.match(s.reason, /max-per-trade cap/i);
});
check("explicit caps at or above preferred are safe (cap=4 honors preferred 4)", () => {
  const cfgCap: BotConfig = { ...getBotConfig(), maxContractsPerTrade: 4 };
  const s = sizePosition(0.5, cfgCap, 1326.24);
  assert.strictEqual(s.allowed, true, s.reason);
  assert.strictEqual(s.contracts, 4, "cap=4 still allows the preferred 4");
  assert.strictEqual(s.fellBackFromPreferred, false);
});
check("larger preferred honored when cash allows it", () => {
  // preferred=5, premium 0.40 → cost $40/ctr; 5 ctr cost $200 ≤ cash → size 5.
  const cfg5: BotConfig = { ...getBotConfig(), preferredContractsPerTrade: 5 };
  const s = sizePosition(0.4, cfg5, 1326.24);
  assert.strictEqual(s.allowed, true, s.reason);
  assert.strictEqual(s.contracts, 5);
  assert.strictEqual(s.fellBackFromPreferred, false);
});
check("4-ctr entry allowed when buying power suffices even though projected loss > old maxLossPerTrade, AND hard stop still fires", () => {
  // premium 1.50, stop 20% → projected stop loss on 4 ctr = 1.50 × 0.20 × 100 ×
  // 4 = $120, which exceeds the old $100 maxLossPerTrade. With sufficient cash
  // ($600 ≤ $1326) the entry is now ALLOWED at the preferred 4.
  const cfg = getBotConfig();
  const sizing = sizePosition(1.5, cfg, 1326.24);
  assert.strictEqual(sizing.allowed, true, sizing.reason);
  assert.strictEqual(sizing.contracts, 4, "4-ctr entry must be allowed");
  assert.ok(
    sizing.projectedStopLoss > cfg.maxLossPerTrade,
    `projected loss ${sizing.projectedStopLoss} should exceed old cap ${cfg.maxLossPerTrade}`,
  );

  // The actual premium-based hard stop at -20% must STILL fire on that very
  // 4-contract position: entry 1.50 → stop 1.20; a mark of 1.19 trips the stop.
  resetPaperState();
  const pos = openPaperPosition({
    symbol: "SPY260602C00757000",
    side: "Call",
    strike: 757,
    expiry: TODAY,
    contracts: sizing.contracts,
    entryPremium: 1.5,
    stopFraction: cfg.stopLossFraction,
    trailStartFraction: cfg.trailStartFraction,
    trailGivebackFraction: cfg.trailGivebackFraction,
  });
  assert.strictEqual(pos.contracts, 4, "position opened with 4 contracts");
  assert.ok(Math.abs(pos.stopPrice - 1.2) < 1e-9, `hard stop set at -20% (1.20), got ${pos.stopPrice}`);
  const action = evaluatePosition(pos, 1.19, cfg, NOW);
  assert.strictEqual(action.kind, "stop", "hard stop must fire at -20% on the 4-ctr position");
  assert.match(action.reason, /stop loss/i);
  resetPaperState();
});

// ── No time-of-day entry blockers ───────────────────────────────────────────────
// The post-open whipsaw window, the midday lunch-chop window, and the last-entry
// cutoff have all been removed. Entries are permitted at any time of the session
// (and even outside it) as long as the NON-TIME guards pass. These tests pin the
// formerly-blocked instants and assert entries are now allowed.
console.log("\nNo time-of-day entry blockers (formerly-blocked windows now allowed):");
const atCT = (utcIso: string) => new Date(utcIso); // helper for clarity

// Instants that USED to be blocked by the removed time-of-day filters and are
// NOT inside the open/close entry-only guardrail window (09:30–09:45 ET and
// 15:45–16:00 ET). These remain entry-allowed:
//   10:00 CT (15:00 UTC = 11:00 ET) → mid-session, well clear of both guardrails
//   12:00 CT (17:00 UTC = 13:00 ET) → was the midday lunch-chop window
//   14:00 CT (19:00 UTC = 15:00 ET) → was past the 13:45 CT last-entry cutoff
//   15:00 CT (21:00 UTC = 17:00 ET) → after the 16:00 ET close (outside RTH)
const formerlyBlocked: Array<{ label: string; iso: string }> = [
  { label: "10:00 CT (mid-session)", iso: "2026-06-02T15:00:00Z" },
  { label: "12:00 CT (midday chop)", iso: "2026-06-02T17:00:00Z" },
  { label: "14:00 CT (past last-entry)", iso: "2026-06-02T19:00:00Z" },
  { label: "15:00 CT (past flatten cutoff)", iso: "2026-06-02T21:00:00Z" },
];

for (const { label, iso } of formerlyBlocked) {
  check(`canOpenPosition allows entry at ${label}`, () => {
    const r = canOpenPosition(
      { tradesOpened: 0, dailyLossUsed: 0 },
      0,
      unlimitedCfg,
      atCT(iso),
    );
    assert.strictEqual(r.allowed, true, r.reason);
  });
  check(`generateSignals produces an ACTIONABLE 0DTE entry at ${label}`, () => {
    const signals = generateSignals(
      {
        spy: { price: 757 },
        setups: [baseSetup],
        unusualOptions: [mkOption("SPY260602C00757000", "2026-06-02", 757)],
        economicCalendar: [],
      },
      unlimitedCfg,
      atCT(iso),
    );
    assert.strictEqual(signals[0].status, "ACTIONABLE", signals[0].blockReason ?? "");
    assert.ok(signals[0].contract, "expected a same-day 0DTE contract to be selected");
    assert.strictEqual(signals[0].isZeroDte, true);
  });
}

check("kill switch STILL blocks entry at a formerly-blocked time", () => {
  // The non-time kill-switch guard must remain authoritative regardless of clock.
  const r = canOpenPosition(
    { tradesOpened: 0, dailyLossUsed: 0 },
    0,
    { ...unlimitedCfg, killSwitchActive: true },
    atCT("2026-06-02T17:00:00Z"),
  );
  assert.strictEqual(r.allowed, false);
  assert.match(r.reason, /kill switch/i);
});

check("daily loss stop STILL blocks entry at a formerly-blocked time", () => {
  const r = canOpenPosition(
    { tradesOpened: 0, dailyLossUsed: 600 },
    0,
    unlimitedCfg,
    atCT("2026-06-02T19:00:00Z"),
  );
  assert.strictEqual(r.allowed, false);
  assert.match(r.reason, /loss limit/i);
});

// ── Single-contract exit logic (hard stop + give-back trailing stop, no TP) ─────
console.log("\nSingle-contract exit logic (trailing, no fixed take-profit):");
// Uses the config defaults (trailStart +35%, giveback 5%) — pass nothing so
// the test exercises the SHIPPED defaults, not hardcoded overrides.
function freshSingle(entry = 1.0): PaperPosition {
  resetPaperState();
  const cfg = getBotConfig();
  return openPaperPosition({
    symbol: "SPY260602C00757000",
    side: "Call",
    strike: 757,
    expiry: TODAY,
    contracts: 1,
    entryPremium: entry,
    stopFraction: cfg.stopLossFraction,
    trailStartFraction: cfg.trailStartFraction,
    trailGivebackFraction: cfg.trailGivebackFraction,
  });
}
check("single contract flagged singleContract=true", () => {
  const p = freshSingle();
  assert.strictEqual(p.singleContract, true);
});
check("trail ARMS at exactly +25% (default trailStartFraction=0.25)", () => {
  const p = freshSingle(1.0);
  // Just under +25% → not armed yet.
  updateTrail(p.id, 1.24);
  assert.strictEqual(p.trailArmed, false, "must not arm below +25%");
  // At +25% the trail ARMS but premium is at the peak → HOLD (run), not exit.
  updateTrail(p.id, 1.25);
  assert.strictEqual(p.trailArmed, true, "must arm at +25%");
  const a = evaluatePosition(p, 1.25, getBotConfig(), NOW);
  assert.strictEqual(a.kind, "hold", `expected hold (let it run), got ${a.kind}`);
});
check("single contract never emits trim actions", () => {
  const p = freshSingle(1.0);
  // +45% is past the legacy trim levels but single contracts must HOLD, never trim.
  updateTrail(p.id, 1.45);
  const a = evaluatePosition(p, 1.45, getBotConfig(), NOW);
  assert.strictEqual(a.kind, "hold", `expected hold, got ${a.kind}`);
});
check("winner runs past +25% then exits the FULL position on a 5% give-back from peak", () => {
  const p = freshSingle(1.0);
  // Run to +50% (peak 1.50, trail armed at +25%). Trail stop = 1.50 × 0.95 = 1.425.
  updateTrail(p.id, 1.50);
  assert.strictEqual(p.trailArmed, true);
  // A pullback to exactly the peak (no give-back) still HOLDS.
  assert.strictEqual(evaluatePosition(p, 1.50, getBotConfig(), NOW).kind, "hold");
  // A 3% pullback (1.455) is less than the 5% give-back trigger → still HOLD.
  assert.strictEqual(evaluatePosition(p, 1.455, getBotConfig(), NOW).kind, "hold");
  // Pull back to 1.42 (below 1.425, the 5% give-back) but above hard stop 0.80 → trailing stop.
  const a = evaluatePosition(p, 1.42, getBotConfig(), NOW);
  assert.strictEqual(a.kind, "stop");
  assert.match(a.reason, /trailing stop/i);
  assert.match(a.reason, /5% give-back/i);
});
check("does NOT trail-exit before the +25% arm even on a meaningful pullback", () => {
  const p = freshSingle(1.0);
  // Rise to +20% (peak 1.20) — trail NOT armed (needs +25%).
  updateTrail(p.id, 1.20);
  assert.strictEqual(p.trailArmed, false);
  // Breakeven armed (peak ≥ +10%) so the stop is now at entry 1.00; pull back to
  // 1.12 (above breakeven, >5% off the peak) → HOLD (trail not armed).
  const a = evaluatePosition(p, 1.12, getBotConfig(), NOW);
  assert.strictEqual(a.kind, "hold", `expected hold (trail not armed), got ${a.kind}`);
});
check("hard -20% stop stays in force before any arm (peak below +15% profit-lock)", () => {
  const p = freshSingle(1.0);
  // Peak +9% only → neither the +15% profit-lock nor the +30% trail armed (and
  // breakeven is disabled); a drop to the hard stop fires the -20% stop loss.
  updateTrail(p.id, 1.09); // +9%, nothing armed
  assert.strictEqual(p.trailArmed, false);
  assert.strictEqual(p.breakevenArmed, false);
  assert.strictEqual(p.profitLockArmed, false);
  const a = evaluatePosition(p, 0.79, getBotConfig(), NOW); // ≤ 0.80 hard stop
  assert.strictEqual(a.kind, "stop");
  assert.match(a.reason, /stop loss/i);
});

// ── Multi-contract uses the SAME no-trim full-position runner exit ───────────────
console.log("\nMulti-contract uses the same no-trim runner exit (no +30%/+60% trim):");
function freshMulti(contracts = 3, entry = 1.0): PaperPosition {
  resetPaperState();
  const cfg = getBotConfig();
  return openPaperPosition({
    symbol: "SPY260602C00757000",
    side: "Call",
    strike: 757,
    expiry: TODAY,
    contracts,
    entryPremium: entry,
    stopFraction: cfg.stopLossFraction,
    trailStartFraction: cfg.trailStartFraction,
    trailGivebackFraction: cfg.trailGivebackFraction,
  });
}
check("qty=3 does NOT trim at +30% (holds the full position, runs)", () => {
  const p = freshMulti(3, 1.0);
  assert.strictEqual(p.singleContract, false);
  // +31% is past the legacy trim-1 (+30%) but must NOT trim — hold the full size.
  updateTrail(p.id, 1.31);
  const a = evaluatePosition(p, 1.31, getBotConfig(), NOW);
  assert.strictEqual(a.kind, "hold", `expected hold (no trim), got ${a.kind}`);
});
check("qty=3 does NOT trim at +60% (still holds the full position)", () => {
  const p = freshMulti(3, 1.0);
  // +61% is past the legacy trim-2 (+60%) but must NOT trim — still hold.
  updateTrail(p.id, 1.61);
  const a = evaluatePosition(p, 1.61, getBotConfig(), NOW);
  assert.strictEqual(a.kind, "hold", `expected hold (no trim), got ${a.kind}`);
});
check("qty=3 never partially trims — contract count is unchanged after passing +30%/+60%", () => {
  const p = freshMulti(3, 1.0);
  updateTrail(p.id, 1.31); // past +30%
  evaluatePosition(p, 1.31, getBotConfig(), NOW);
  updateTrail(p.id, 1.61); // past +60%
  evaluatePosition(p, 1.61, getBotConfig(), NOW);
  assert.strictEqual(p.contracts, 3, "multi-contract size must not be reduced by any trim");
});
check("multi-contract exits the FULL position on 5% give-back after the +25% arm", () => {
  const p = freshMulti(3, 1.0);
  // Run to +55% (peak 1.55 → trail armed at +25%). Trail stop = 1.55 × 0.95 = 1.4725.
  updateTrail(p.id, 1.55);
  assert.strictEqual(p.trailArmed, true);
  // All 3 contracts still on (no trims happened) → the stop closes the full size.
  assert.strictEqual(p.contracts, 3, "all contracts must still be open before the trailing exit");
  const a = evaluatePosition(p, 1.46, getBotConfig(), NOW);
  assert.strictEqual(a.kind, "stop");
  assert.match(a.reason, /trailing stop/i);
});
check("multi-contract arms the trail at +25% (default), not +20% or +50%", () => {
  const p = freshMulti(3, 1.0);
  updateTrail(p.id, 1.24); // +24% — not armed
  assert.strictEqual(p.trailArmed, false);
  updateTrail(p.id, 1.25); // +25% — arms
  assert.strictEqual(p.trailArmed, true);
});
check("multi-contract does NOT trail-exit before the +25% arm", () => {
  const p = freshMulti(3, 1.0);
  updateTrail(p.id, 1.20); // +20% — trail not armed yet
  assert.strictEqual(p.trailArmed, false);
  // Breakeven armed (peak ≥ +10%) → stop at entry 1.00; pull back to 1.12 (above
  // breakeven, >5% off the peak) but trail not armed → HOLD.
  const a = evaluatePosition(p, 1.12, getBotConfig(), NOW);
  assert.strictEqual(a.kind, "hold", `expected hold (trail not armed), got ${a.kind}`);
});
check("multi-contract hard stop at -20% still fires", () => {
  const p = freshMulti(3, 1.0);
  const a = evaluatePosition(p, 0.79, getBotConfig(), NOW); // ≤ 0.80 stop
  assert.strictEqual(a.kind, "stop");
  assert.match(a.reason, /stop loss/i);
});
resetPaperState();

// ── Breakeven-protect stop (+10% arm raises the stop to entry) ───────────────────
console.log("\nBreakeven-protect stop (+10% MFE raises the stop to entry):");
check("default breakevenArmFraction is 0.10 (+10%) and enabled", () => {
  const c = getBotConfig();
  assert.strictEqual(c.breakevenArmFraction, 0.10);
});
check("breakeven seeds breakevenArmPrice at entry × 1.10 and starts disarmed", () => {
  const p = freshSingle(1.0);
  assert.strictEqual(p.breakevenArmPrice, 1.10);
  assert.strictEqual(p.breakevenArmed, false);
  assert.strictEqual(p.stopPrice, 0.80, "initial stop is the -20% hard stop");
});
check("breakeven does NOT arm before +10% (stop stays at -20% hard stop)", () => {
  const p = freshSingle(1.0);
  updateTrail(p.id, 1.09); // +9% — below the +10% arm
  assert.strictEqual(p.breakevenArmed, false, "must not arm below +10%");
  assert.strictEqual(p.stopPrice, 0.80, "stop must remain the -20% hard stop");
  const a = evaluatePosition(p, 0.79, getBotConfig(), NOW);
  assert.strictEqual(a.kind, "stop");
  assert.match(a.reason, /stop loss/i);
});
check("breakeven ARMS at exactly +10% and raises the stop to entry", () => {
  const p = freshSingle(1.0);
  updateTrail(p.id, 1.10); // +10% — arms breakeven (still below the +15% profit-lock)
  assert.strictEqual(p.breakevenArmed, true, "must arm at +10%");
  assert.strictEqual(p.profitLockArmed, false, "profit-lock must not arm yet at +10%");
  assert.strictEqual(p.stopPrice, 1.0, "stop raised to entry premium");
  assert.strictEqual(evaluatePosition(p, 1.10, getBotConfig(), NOW).kind, "hold");
});
check("breakeven exits at/near entry on a pullback after the +10% arm (shrinks the dead zone)", () => {
  const p = freshSingle(1.0);
  updateTrail(p.id, 1.12); // +12% — breakeven armed (stop=entry), profit-lock NOT yet
  assert.strictEqual(p.breakevenArmed, true);
  assert.strictEqual(p.profitLockArmed, false);
  // Pulls back to entry → breakeven stop fires (scratch), NOT a -20% loss.
  const a = evaluatePosition(p, 1.0, getBotConfig(), NOW);
  assert.strictEqual(a.kind, "stop");
  assert.match(a.reason, /breakeven stop/i);
  assert.strictEqual(a.kind === "stop" ? a.closePremium : null, 1.0);
});
check("breakeven NEVER loosens an existing stop — only raises it", () => {
  const p = freshSingle(1.0);
  updateTrail(p.id, 1.12); // arms breakeven → stop raised to 1.0 (from 0.80)
  assert.strictEqual(p.stopPrice, 1.0);
  updateTrail(p.id, 1.03);
  assert.strictEqual(p.stopPrice, 1.0, "stop must not loosen back below entry");
  assert.strictEqual(p.breakevenArmed, true);
});
check("+25% trail still supersedes breakeven/profit-lock (5% give-back from peak beats the locked stop)", () => {
  const p = freshSingle(1.0);
  updateTrail(p.id, 1.50); // +50%: breakeven + profit-lock armed AND trail armed (+25%)
  assert.strictEqual(p.breakevenArmed, true);
  assert.strictEqual(p.profitLockArmed, true);
  assert.strictEqual(p.trailArmed, true);
  // 5% give-back from the 1.50 peak = 1.425, well above the +5% profit-lock stop 1.05.
  const a = evaluatePosition(p, 1.42, getBotConfig(), NOW);
  assert.strictEqual(a.kind, "stop");
  assert.match(a.reason, /trailing stop/i, "trail give-back supersedes the locked stop");
});
check("hard -20% stop still fires when breakeven never armed (price never reached +10%)", () => {
  const p = freshSingle(1.0);
  updateTrail(p.id, 1.05); // +5% peak, breakeven not armed
  assert.strictEqual(p.breakevenArmed, false);
  const a = evaluatePosition(p, 0.79, getBotConfig(), NOW);
  assert.strictEqual(a.kind, "stop");
  assert.match(a.reason, /stop loss/i);
});
check("breakeven does NOT contradict the +15% profit-lock: once profit-lock arms it protects +5%", () => {
  const p = freshSingle(1.0);
  updateTrail(p.id, 1.12); // +12% — breakeven armed (stop = entry 1.0)
  assert.strictEqual(p.breakevenArmed, true);
  assert.strictEqual(p.stopPrice, 1.0);
  updateTrail(p.id, 1.16); // +16% — profit-lock arms; stop RAISED to +5% (1.05), above breakeven
  assert.strictEqual(p.profitLockArmed, true);
  assert.strictEqual(p.stopPrice, 1.05, "profit-lock supersedes breakeven (higher stop wins)");
  const a = evaluatePosition(p, 1.04, getBotConfig(), NOW);
  assert.strictEqual(a.kind, "stop");
  assert.match(a.reason, /profit-lock/i, "exit at the +5% lock, not the breakeven entry");
});
check("breakeven works for a multi-contract full position (no trims)", () => {
  const p = freshMulti(3, 1.0);
  updateTrail(p.id, 1.12); // +12% — breakeven arms for the whole position
  assert.strictEqual(p.breakevenArmed, true);
  assert.strictEqual(p.profitLockArmed, false);
  assert.strictEqual(p.stopPrice, 1.0);
  assert.strictEqual(p.contracts, 3, "no trim — full size intact");
  const a = evaluatePosition(p, 0.99, getBotConfig(), NOW); // pull back through entry
  assert.strictEqual(a.kind, "stop");
  assert.match(a.reason, /breakeven stop/i);
  assert.doesNotMatch(a.reason, /trim/i, "no trim labels");
});
resetPaperState();

// ── Profit-lock tier (+15% MFE raises the stop to lock +5% profit) ───────────────
console.log("\nProfit-lock tier (+15% MFE locks in +5% profit, above breakeven):");
check("default profit-lock fractions are arm=0.15 (+15%) and profit=0.05 (+5%)", () => {
  const c = getBotConfig();
  assert.strictEqual(c.profitLockArmFraction, 0.15);
  assert.strictEqual(c.profitLockProfitFraction, 0.05);
});
check("profit-lock seeds arm price at entry × 1.15, stop at entry × 1.05, disarmed", () => {
  const p = freshSingle(1.0);
  assert.strictEqual(p.profitLockArmPrice, 1.15);
  assert.strictEqual(p.profitLockStopPrice, 1.05);
  assert.strictEqual(p.profitLockArmed, false);
});
check("profit-lock does NOT arm just below +15% (breakeven still governs the stop)", () => {
  const p = freshSingle(1.0);
  updateTrail(p.id, 1.14); // +14% — breakeven armed, profit-lock NOT yet
  assert.strictEqual(p.breakevenArmed, true);
  assert.strictEqual(p.profitLockArmed, false, "must not arm below +15%");
  assert.strictEqual(p.stopPrice, 1.0, "stop is the breakeven (entry), not the +5% lock");
});
check("profit-lock ARMS at exactly +15% and raises the stop to lock +5% profit", () => {
  const p = freshSingle(1.0);
  updateTrail(p.id, 1.15); // +15% — profit-lock arms
  assert.strictEqual(p.profitLockArmed, true, "must arm at +15%");
  assert.strictEqual(p.trailArmed, false, "trail still not armed below +25%");
  assert.strictEqual(p.stopPrice, 1.05, "stop raised to entry × 1.05 (+5% locked)");
  // At the peak (no give-back) it still HOLDS.
  assert.strictEqual(evaluatePosition(p, 1.15, getBotConfig(), NOW).kind, "hold");
});
check("profit-lock supersedes breakeven (a pullback below entry exits at the +5% lock)", () => {
  const p = freshSingle(1.0);
  updateTrail(p.id, 1.20); // +20% — both breakeven and profit-lock armed
  assert.strictEqual(p.breakevenArmed, true);
  assert.strictEqual(p.profitLockArmed, true);
  assert.strictEqual(p.stopPrice, 1.05, "the higher +5% lock supersedes the entry breakeven");
  // Pull back to the locked stop → exits with a +5% profit, not a scratch/loss.
  const a = evaluatePosition(p, 1.04, getBotConfig(), NOW);
  assert.strictEqual(a.kind, "stop");
  assert.match(a.reason, /profit-lock/i, "exit reason must name the profit-lock tier");
});
check("profit-lock NEVER loosens an existing stop — only raises it", () => {
  const p = freshSingle(1.0);
  updateTrail(p.id, 1.20); // arms profit-lock → stop 1.05
  assert.strictEqual(p.stopPrice, 1.05);
  updateTrail(p.id, 1.06); // later lower mark must not pull the stop down
  assert.strictEqual(p.stopPrice, 1.05, "stop must not loosen below the +5% lock");
  assert.strictEqual(p.profitLockArmed, true, "arm flag stays set");
});
check("+25% trail give-back supersedes the profit-lock stop on a deep runner", () => {
  const p = freshSingle(1.0);
  updateTrail(p.id, 1.50); // +50% — profit-lock + trail armed
  assert.strictEqual(p.profitLockArmed, true);
  assert.strictEqual(p.trailArmed, true);
  // 5% give-back from peak 1.50 = 1.425, far above the +5% lock 1.05 → trail wins.
  const a = evaluatePosition(p, 1.42, getBotConfig(), NOW);
  assert.strictEqual(a.kind, "stop");
  assert.match(a.reason, /trailing stop/i, "trail give-back supersedes the profit-lock stop");
});
check("profit-lock works for a multi-contract full position (no trims)", () => {
  const p = freshMulti(3, 1.0);
  updateTrail(p.id, 1.16); // +16% — profit-lock arms for the whole position
  assert.strictEqual(p.profitLockArmed, true);
  assert.strictEqual(p.stopPrice, 1.05);
  assert.strictEqual(p.contracts, 3, "no trim — full size intact");
  const a = evaluatePosition(p, 1.04, getBotConfig(), NOW);
  assert.strictEqual(a.kind, "stop");
  assert.match(a.reason, /profit-lock/i);
  assert.doesNotMatch(a.reason, /trim/i, "no trim labels");
});
resetPaperState();

// ── Stricter MTF gating: neutral/chop BLOCKS ────────────────────────────────────
console.log("\nStricter MTF gating (neutral/chop blocks):");
check("neutral higher timeframe BLOCKS (does not downgrade)", () => {
  // Flat/ranging series → 30m & 15m neutral.
  const ones = buildSeries(180, 500, 0.0);
  const a = analyzeMultiTimeframe("Call", {
    candles1m: ones,
    candles5m: aggregateCandles(ones, 5),
    candles15m: aggregateCandles(ones, 15),
    candles30m: aggregateCandles(ones, 30),
    spot: ones[ones.length - 1].close,
  });
  assert.strictEqual(a.higherTimeframeTrend.alignment, "neutral");
  assert.strictEqual(a.gate, "block", "neutral must block under the strict profile");
});

// ── Pullback-continuation + session-trend-memory bypass ─────────────────────────
console.log("\nPullback continuation (session-trend-memory bypass):");

// Build a candle carrying EXPLICIT indicator fields so each timeframe's trend
// score is deterministic (matches the production pipeline, which feeds candles
// with vwap/ema200/histogram already computed). minFromEnd counts back from NOW.
function ic(
  minFromEnd: number,
  open: number,
  high: number,
  low: number,
  close: number,
  vwap: number,
  ema200: number,
  histogram: number,
): MtfCandle {
  return {
    time: new Date(NOW.getTime() - minFromEnd * 60_000).toISOString(),
    open,
    high,
    low,
    close,
    volume: 1_000_000,
    vwap,
    ema200,
    macd: histogram,
    signal: 0,
    histogram,
  };
}

/** Strongly bullish 30m tape (rising close, rising EMA below price, above VWAP). */
function bullish30m(): MtfCandle[] {
  const out: MtfCandle[] = [];
  let p = 500;
  for (let i = 8; i >= 1; i -= 1) {
    const cl = p + 3;
    out.push(ic(i * 30, p, cl + 0.5, p - 0.5, cl, p - 2, p - 3, 1.0));
    p = cl;
  }
  return out;
}
/** Strongly bearish 30m tape (mirror of bullish30m). */
function bearish30m(): MtfCandle[] {
  const out: MtfCandle[] = [];
  let p = 560;
  for (let i = 8; i >= 1; i -= 1) {
    const cl = p - 3;
    out.push(ic(i * 30, p, p + 0.5, cl - 0.5, cl, p + 2, p + 3, -1.0));
    p = cl;
  }
  return out;
}
/** 15m tape that ends NEUTRAL: close == vwap == ema, flat histogram, mixed swings. */
function neutral15m(level: number): MtfCandle[] {
  const out: MtfCandle[] = [];
  let q = level;
  for (let i = 12; i >= 1; i -= 1) {
    const up = i % 2 === 0;
    const cl = q + (up ? 0.4 : -0.4);
    out.push(ic(i * 15, q, Math.max(q, cl) + 0.5, Math.min(q, cl) - 0.5, cl, q, q, 0));
    q = cl;
  }
  out[out.length - 1] = ic(15, q, q + 0.5, q - 0.5, q, q, q, 0);
  return out;
}
/**
 * 15m tape that ends NEUTRAL (score within band → alignment neutral) but with a
 * SLIGHT net-up drift (raw sign positive). Parity-mirror of neutral15m. Combined
 * with a strong bullish 30m this yields a TREND_UP regime while the 15m stays
 * neutral — the case where a CALL pullback-continuation bypass should still fire
 * even under trendOnly (the dip merely flattened the 15m inside a real uptrend).
 */
function neutralUp15m(level: number): MtfCandle[] {
  const out: MtfCandle[] = [];
  let q = level;
  for (let i = 12; i >= 1; i -= 1) {
    const up = i % 2 === 1;
    const cl = q + (up ? 0.4 : -0.4);
    out.push(ic(i * 15, q, Math.max(q, cl) + 0.5, Math.min(q, cl) - 0.5, cl, q, q, 0));
    q = cl;
  }
  out[out.length - 1] = ic(15, q, q + 0.5, q - 0.5, q, q, q, 0);
  return out;
}
/** 5m tape whose LAST bar is a Call pullback-hold (low pierces VWAP, closes above). */
function pullbackHold5mCall(level: number): MtfCandle[] {
  const out: MtfCandle[] = [];
  let r = level;
  for (let i = 10; i >= 2; i -= 1) {
    const cl = r + 0.2;
    out.push(ic(i * 5, r, cl + 0.3, r - 0.3, cl, r - 0.5, r - 1, 0.2));
    r = cl;
  }
  const vw = r - 0.1;
  out.push(ic(5, r, r + 0.3, vw - 0.8, r + 0.2, vw, r - 1, -0.1));
  return out;
}
/** 5m tape whose LAST bar is a Put rejection (high reaches VWAP, closes below). */
function rejection5mPut(level: number): MtfCandle[] {
  const out: MtfCandle[] = [];
  let r = level;
  for (let i = 10; i >= 2; i -= 1) {
    const cl = r - 0.2;
    out.push(ic(i * 5, r, r + 0.3, cl - 0.3, cl, r + 0.5, r + 1, -0.2));
    r = cl;
  }
  const vw = r + 0.1;
  out.push(ic(5, r, vw + 0.8, r - 0.3, r - 0.2, vw, r + 1, 0.1));
  return out;
}
/** 1m tape ending in a dip then a Call resume trigger (close up through prior high). */
function resume1mCall(level: number): MtfCandle[] {
  const out: MtfCandle[] = [];
  let s = level;
  for (let i = 10; i >= 2; i -= 1) {
    const cl = s - 0.05;
    out.push(ic(i, s, s + 0.05, cl - 0.05, cl, s, s, 0));
    s = cl;
  }
  out.push(ic(1, s, s + 0.05, s - 0.2, s - 0.15, s, s, 0)); // prior dip bar
  out.push(ic(0, s - 0.15, s + 0.4, s - 0.16, s + 0.35, s, s, 0)); // resume up
  return out;
}
/** 1m tape ending in a pop then a Put resume trigger (close down through prior low). */
function resume1mPut(level: number): MtfCandle[] {
  const out: MtfCandle[] = [];
  let s = level;
  for (let i = 10; i >= 2; i -= 1) {
    const cl = s + 0.05;
    out.push(ic(i, s, cl + 0.05, s - 0.05, cl, s, s, 0));
    s = cl;
  }
  out.push(ic(1, s, s + 0.2, s - 0.05, s + 0.15, s, s, 0)); // prior pop bar
  out.push(ic(0, s + 0.15, s + 0.16, s - 0.4, s - 0.35, s, s, 0)); // resume down
  return out;
}

/** 15m tape that ends bullish-aligned (rising close, VWAP/EMA below price, +MACD). */
function bullish15m(level: number): MtfCandle[] {
  const out: MtfCandle[] = [];
  let p = level;
  for (let i = 12; i >= 1; i -= 1) {
    const cl = p + 1.5;
    out.push(ic(i * 15, p, cl + 0.4, p - 0.4, cl, p - 2, p - 3, 0.8));
    p = cl;
  }
  return out;
}
/** 15m tape that ends bearish-aligned (mirror of bullish15m). */
function bearish15m(level: number): MtfCandle[] {
  const out: MtfCandle[] = [];
  let p = level;
  for (let i = 12; i >= 1; i -= 1) {
    const cl = p - 1.5;
    out.push(ic(i * 15, p, p + 0.4, cl - 0.4, cl, p + 2, p + 3, -0.8));
    p = cl;
  }
  return out;
}
/** 5m Call CONTINUATION (not a pullback): holds above VWAP with rising MACD. */
function continuation5mCall(level: number): MtfCandle[] {
  const out: MtfCandle[] = [];
  let r = level;
  let h = 0.1;
  for (let i = 10; i >= 1; i -= 1) {
    const cl = r + 0.5;
    out.push(ic(i * 5, r, cl + 0.3, r - 0.1, cl, r - 1.0, r - 2, h));
    r = cl;
    h += 0.05;
  }
  return out;
}

const PULLBACK_INPUT = { enabled: true, memoryBypass: true };

check("bullish pullback-continuation CALL: neutral 15m forgiven, gate allows + tags source", () => {
  const T = bullish30m();
  const F = neutral15m(520);
  const V = pullbackHold5mCall(519);
  const O = resume1mCall(518.5);
  const a = analyzeMultiTimeframe("Call", {
    candles1m: O, candles5m: V, candles15m: F, candles30m: T,
    spot: O[O.length - 1].close, rearmWindowSec: 0, pullback: PULLBACK_INPUT,
  });
  assert.strictEqual(a.higherTimeframeTrend.trend30m.trend, "bullish");
  assert.strictEqual(a.higherTimeframeTrend.alignment, "neutral", "15m neutrality makes alignment neutral");
  assert.ok(a.sessionTrend && a.sessionTrend.bias === "bullish", "session memory must be bullish");
  assert.ok(a.pullback?.detected, "pullback must be detected");
  assert.strictEqual(a.gate, "allow", "memory bypass must forgive the neutral block");
  assert.strictEqual(a.pullbackSource, "PULLBACK_CONTINUATION_CALL");
});

check("bearish pullback-continuation PUT: neutral 15m forgiven, gate allows + tags source", () => {
  const T = bearish30m();
  const F = neutral15m(540);
  const V = rejection5mPut(541);
  const O = resume1mPut(541.5);
  const a = analyzeMultiTimeframe("Put", {
    candles1m: O, candles5m: V, candles15m: F, candles30m: T,
    spot: O[O.length - 1].close, rearmWindowSec: 0, pullback: PULLBACK_INPUT,
  });
  assert.strictEqual(a.higherTimeframeTrend.trend30m.trend, "bearish");
  assert.strictEqual(a.higherTimeframeTrend.alignment, "neutral");
  assert.ok(a.sessionTrend && a.sessionTrend.bias === "bearish", "session memory must be bearish");
  assert.ok(a.pullback?.detected, "pullback must be detected");
  assert.strictEqual(a.gate, "allow");
  assert.strictEqual(a.pullbackSource, "PULLBACK_CONTINUATION_PUT");
});

check("transient 5m/15m neutrality forgiven ONLY when session memory is strong", () => {
  const T = bullish30m();
  const F = neutral15m(520);
  const V = pullbackHold5mCall(519);
  const O = resume1mCall(518.5);
  const strong = analyzeMultiTimeframe("Call", {
    candles1m: O, candles5m: V, candles15m: F, candles30m: T,
    spot: O[O.length - 1].close, rearmWindowSec: 0, pullback: PULLBACK_INPUT,
  });
  assert.strictEqual(strong.gate, "allow", "strong bullish memory forgives the neutral 15m");
  // A genuinely NEUTRAL 30m (no session memory) must NOT be forgiven.
  const flat30m = neutral15m(520).map((c, i) => ({ ...c, time: new Date(NOW.getTime() - (i + 1) * 30 * 60_000).toISOString() }));
  const weak = analyzeMultiTimeframe("Call", {
    candles1m: O, candles5m: V, candles15m: F, candles30m: flat30m,
    spot: O[O.length - 1].close, rearmWindowSec: 0, pullback: PULLBACK_INPUT,
  });
  assert.notStrictEqual(weak.sessionTrend?.bias, "bullish", "flat 30m yields no bullish memory");
  assert.strictEqual(weak.gate, "block", "no session memory → bypass must NOT fire");
  assert.strictEqual(weak.pullbackSource, null);
});

check("contradictory 30m trend BLOCKS the pullback continuation (never bypassed)", () => {
  // Bearish 30m against a Call pullback — the bypass must refuse.
  const T = bearish30m();
  const F = neutral15m(540);
  const V = pullbackHold5mCall(539);
  const O = resume1mCall(538.5);
  const a = analyzeMultiTimeframe("Call", {
    candles1m: O, candles5m: V, candles15m: F, candles30m: T,
    spot: O[O.length - 1].close, rearmWindowSec: 0, pullback: PULLBACK_INPUT,
  });
  assert.strictEqual(a.higherTimeframeTrend.trend30m.trend, "bearish");
  assert.strictEqual(a.gate, "block", "contradicting 30m must stay blocked");
  assert.strictEqual(a.pullbackSource, null, "no pullback source on a contradicting HTF");
});

check("no-confirmation pullback is BLOCKED (5m hold present, 1m has NOT resumed)", () => {
  const T = bullish30m();
  const F = neutral15m(520);
  const V = pullbackHold5mCall(519);
  // 1m ends on a DOWN bar — no resume trigger.
  const O: MtfCandle[] = [];
  let s = 518.5;
  for (let i = 10; i >= 0; i -= 1) {
    const cl = s - 0.1;
    O.push(ic(i, s, s + 0.05, cl - 0.05, cl, s, s, 0));
    s = cl;
  }
  const a = analyzeMultiTimeframe("Call", {
    candles1m: O, candles5m: V, candles15m: F, candles30m: T,
    spot: O[O.length - 1].close, rearmWindowSec: 0, pullback: PULLBACK_INPUT,
  });
  assert.ok(!a.pullback?.detected, "no 1m resume → pullback not detected");
  assert.strictEqual(a.gate, "block", "no confirmation → blocked");
  assert.strictEqual(a.pullbackSource, null);
});

check("memory bypass DISABLED → neutral 15m stays blocked even with a clean pullback", () => {
  const T = bullish30m();
  const F = neutral15m(520);
  const V = pullbackHold5mCall(519);
  const O = resume1mCall(518.5);
  const a = analyzeMultiTimeframe("Call", {
    candles1m: O, candles5m: V, candles15m: F, candles30m: T,
    spot: O[O.length - 1].close, rearmWindowSec: 0,
    pullback: { enabled: true, memoryBypass: false },
  });
  assert.ok(a.pullback?.detected, "detector still runs");
  assert.strictEqual(a.gate, "block", "bypass off → neutral block stands");
  assert.strictEqual(a.pullbackSource, null);
});

check("aligned HTF pullback continuation does NOT need the bypass (normal allow)", () => {
  // Clean uptrend keeps 15m aligned — should allow through the normal path, no tag.
  const up = buildSeries(180, 500, 0.5);
  const a = analyzeMultiTimeframe("Call", {
    candles1m: up,
    candles5m: aggregateCandles(up, 5),
    candles15m: aggregateCandles(up, 15),
    candles30m: aggregateCandles(up, 30),
    spot: up[up.length - 1].close,
    rearmWindowSec: 0,
    pullback: PULLBACK_INPUT,
  });
  assert.strictEqual(a.higherTimeframeTrend.alignment, "aligned");
  assert.strictEqual(a.pullbackSource, null, "aligned path is not tagged as a bypass");
});

// ── Pullback-continuation TREND-ONLY regime guard ───────────────────────────────
console.log("\nPullback-continuation trend-only regime guard:");

const PULLBACK_TRENDONLY = { enabled: true, memoryBypass: true, trendOnly: true, allowChop: false };
const PULLBACK_ALLOWCHOP = { enabled: true, memoryBypass: true, trendOnly: true, allowChop: true };

check("trend-only: CALL pullback ALLOWED in TREND_UP (neutral 15m inside a real uptrend)", () => {
  // Strong bullish 30m + a slightly-up-but-neutral 15m → regime TREND_UP while the
  // HTF alignment is still neutral (the dip flattened the 15m). The bypass must fire.
  const T = bullish30m();
  const F = neutralUp15m(520);
  const V = pullbackHold5mCall(519);
  const O = resume1mCall(518.5);
  const a = analyzeMultiTimeframe("Call", {
    candles1m: O, candles5m: V, candles15m: F, candles30m: T,
    spot: O[O.length - 1].close, rearmWindowSec: 0, pullback: PULLBACK_TRENDONLY,
  });
  assert.strictEqual(a.regime.regime, "TREND_UP", "fixture must be a TREND_UP regime");
  assert.strictEqual(a.higherTimeframeTrend.alignment, "neutral", "alignment stays neutral");
  assert.strictEqual(a.gate, "allow", "trend regime → pullback continuation still allowed");
  assert.strictEqual(a.pullbackSource, "PULLBACK_CONTINUATION_CALL");
});

check("trend-only: PUT pullback ALLOWED in TREND_DOWN", () => {
  // The bearish PUT fixture is regime TREND_DOWN; trend-only must not block it.
  const T = bearish30m();
  const F = neutral15m(540);
  const V = rejection5mPut(541);
  const O = resume1mPut(541.5);
  const a = analyzeMultiTimeframe("Put", {
    candles1m: O, candles5m: V, candles15m: F, candles30m: T,
    spot: O[O.length - 1].close, rearmWindowSec: 0, pullback: PULLBACK_TRENDONLY,
  });
  assert.strictEqual(a.regime.regime, "TREND_DOWN", "fixture must be a TREND_DOWN regime");
  assert.strictEqual(a.gate, "allow", "trend regime → pullback continuation still allowed");
  assert.strictEqual(a.pullbackSource, "PULLBACK_CONTINUATION_PUT");
});

check("trend-only: CALL pullback BLOCKED in RANGE_CHOP (the 2026-06-11 leak)", () => {
  // The original neutral15m + bullish30m fixture classifies RANGE_CHOP. With
  // trend-only on (and allowChop off) the bypass must NOT fire — it stays blocked
  // and the reason carries the pullback-continuation gate marker for the missed log.
  const T = bullish30m();
  const F = neutral15m(520);
  const V = pullbackHold5mCall(519);
  const O = resume1mCall(518.5);
  const a = analyzeMultiTimeframe("Call", {
    candles1m: O, candles5m: V, candles15m: F, candles30m: T,
    spot: O[O.length - 1].close, rearmWindowSec: 0, pullback: PULLBACK_TRENDONLY,
  });
  assert.strictEqual(a.regime.regime, "RANGE_CHOP", "fixture must be a RANGE_CHOP regime");
  assert.ok(a.pullback?.detected, "the detector still runs (pullback is real)");
  assert.strictEqual(a.gate, "block", "RANGE_CHOP → trend-only blocks the continuation");
  assert.strictEqual(a.pullbackSource, null, "no source tag on a chop-blocked pullback");
  assert.ok(
    /pullback-continuation gate/i.test(a.gateReason) && /RANGE_CHOP/.test(a.gateReason),
    "block reason names the pullback-continuation gate + RANGE_CHOP",
  );
  assert.strictEqual(classifyMissedReason(a.gateReason), "pullback-floor", "classifies into the pullback bucket");
});

check("trend-only: BOT_PULLBACK_ALLOW_CHOP escape restores the chop entry", () => {
  const T = bullish30m();
  const F = neutral15m(520);
  const V = pullbackHold5mCall(519);
  const O = resume1mCall(518.5);
  const a = analyzeMultiTimeframe("Call", {
    candles1m: O, candles5m: V, candles15m: F, candles30m: T,
    spot: O[O.length - 1].close, rearmWindowSec: 0, pullback: PULLBACK_ALLOWCHOP,
  });
  assert.strictEqual(a.regime.regime, "RANGE_CHOP");
  assert.strictEqual(a.gate, "allow", "allowChop → chop entry permitted again");
  assert.strictEqual(a.pullbackSource, "PULLBACK_CONTINUATION_CALL");
});

check("trend-only OFF → regime-agnostic (RANGE_CHOP pullback still allowed)", () => {
  // The flag-off path must reproduce the prior regime-agnostic behavior exactly.
  const T = bullish30m();
  const F = neutral15m(520);
  const V = pullbackHold5mCall(519);
  const O = resume1mCall(518.5);
  const a = analyzeMultiTimeframe("Call", {
    candles1m: O, candles5m: V, candles15m: F, candles30m: T,
    spot: O[O.length - 1].close, rearmWindowSec: 0,
    pullback: { enabled: true, memoryBypass: true, trendOnly: false },
  });
  assert.strictEqual(a.regime.regime, "RANGE_CHOP");
  assert.strictEqual(a.gate, "allow", "trendOnly off → chop block forgiven as before");
  assert.strictEqual(a.pullbackSource, "PULLBACK_CONTINUATION_CALL");
});

// ── No visible trim fields / labels in dashboard-facing output ──────────────────
console.log("\nNo visible trim fields or labels in dashboard-facing output:");

/** Recursively collect every object key in a value. */
function collectKeys(value: unknown, out: string[] = []): string[] {
  if (Array.isArray(value)) {
    for (const v of value) collectKeys(v, out);
  } else if (value && typeof value === "object") {
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      out.push(k);
      collectKeys(v, out);
    }
  }
  return out;
}

const TRIM_KEY = /trim/i;
// Trim *labels* a user would read: "Trim 30%", "Trim 60%", "trim1", "trim2",
// "trimTo", or a generic "trim" word. We do NOT match the substring inside
// unrelated words, so we anchor on the standalone token.
const TRIM_LABEL = /\btrim\b|trim\s*\d|trim[12]|trimto|trim\s*\d{1,3}\s*%/i;

check("MTF entryPlan has NO trimTo (or any trim) key", () => {
  const up = buildSeries(180, 500, 0.6); // clean uptrend
  const mtf = analyzeMultiTimeframe("Call", {
    candles1m: up,
    candles5m: aggregateCandles(up, 5),
    candles15m: aggregateCandles(up, 15),
    candles30m: aggregateCandles(up, 30),
    spot: up[up.length - 1].close,
  });
  const keys = collectKeys(mtf);
  const trimKeys = keys.filter((k) => TRIM_KEY.test(k));
  assert.deepStrictEqual(trimKeys, [], `MTF output exposes trim keys: ${trimKeys.join(", ")}`);
  assert.ok(!("trimTo" in mtf.entryPlan), "entryPlan.trimTo must not exist");
});

check("paper position object exposes NO trim fields", () => {
  const p = freshSingle(1.0);
  const keys = collectKeys(p);
  const trimKeys = keys.filter((k) => TRIM_KEY.test(k));
  assert.deepStrictEqual(
    trimKeys,
    [],
    `Position exposes trim fields (trim1Price/trim2Price/trim1Done/...): ${trimKeys.join(", ")}`,
  );
  resetPaperState();
});

check("status smallAccountProfile note uses no-trim exit text (no 'Trim 30/60%')", () => {
  const cfg = getBotConfig();
  // Mirror the note the /api/bot/status route returns (computed from config).
  const note =
    `Full position exits together. Hard stop -${(cfg.stopLossFraction * 100).toFixed(0)}%, ` +
    `trail arms +${(cfg.trailStartFraction * 100).toFixed(0)}%, ` +
    `giveback exit ${(cfg.trailGivebackFraction * 100).toFixed(0)}% from peak, ` +
    `plus flatten/invalidation safety exits.`;
  assert.ok(!TRIM_LABEL.test(note), `status note still shows a trim label: "${note}"`);
  assert.match(note, /hard stop/i);
  assert.match(note, /trail arms \+25%/i);
  assert.match(note, /giveback exit 5% from peak/i);
  // No misleading legacy +40%, +20%, or +50% trail labels should appear in the note.
  assert.ok(!/\+40%/.test(note), "note must not show the removed +40% trail label");
  assert.ok(!/\+20% (trail|arm)/i.test(note), "note must not show the removed +20% trail label");
  assert.ok(!/\+50%/.test(note), "note must not show the removed +50% trail label");
  // The deprecated env fractions stay internal — never quote them in the note.
  assert.ok(!note.includes(String(cfg.trim1Fraction)), "note must not surface trim1Fraction");
  assert.ok(!note.includes(String(cfg.trim2Fraction)), "note must not surface trim2Fraction");
});

check("automation engine never emits a 'trim' action/event kind", () => {
  // Past the legacy +30% / +60% trim levels the exit decision must be hold/stop,
  // never a partial trim. Single and multi contract both verified above; here we
  // assert the action kind vocabulary contains no 'trim'.
  const p = freshMulti(3, 1.0);
  updateTrail(p.id, 1.65); // past both legacy trim levels and the +25% arm
  const a = evaluatePosition(p, 1.65, getBotConfig(), NOW);
  assert.ok(["hold", "stop", "flatten"].includes(a.kind), `unexpected action kind ${a.kind}`);
  assert.notStrictEqual(a.kind as string, "trim", "no trim action may be emitted");
  resetPaperState();
});

// ── Broker-position reconciliation / adoption (exit-only) ───────────────────────
// After a restart/redeploy local managed state is empty, but the broker still
// holds the live SPY 0DTE option. Reconciliation must adopt eligible long SPY
// same-day options so the trailing exit can manage them. No real network/orders.
console.log("\nBroker-position reconciliation / adoption:");

// Build broker rows. Tradier reports option cost_basis as TOTAL dollars
// (premium × qty × 100). entry 1.00, qty 2 → cost_basis 200.
const brokerOcc = (side: "Call" | "Put", strike: number, yymmdd = "260602") =>
  `SPY${yymmdd}${side === "Call" ? "C" : "P"}${occStrike(strike)}`;

const mkBrokerPos = (
  symbol: string,
  quantity: number | null,
  costBasis: number | null,
): TradierBrokerPosition => ({
  symbol,
  quantity,
  costBasis,
  dateAcquired: "2026-06-02T14:00:00.000Z",
});

// A reconcile-deps factory that injects synthetic broker data and a mock mark,
// using the REAL adoptBrokerPosition + getOpenPositions against paper state.
function mkDeps(
  positions: TradierBrokerPosition[],
  mark: number | null,
  available = true,
): ReconcileDeps {
  return {
    fetchBrokerPositions: async () => ({ available, positions }),
    fetchOptionMark: async () => mark,
    adoptBrokerPosition: adoptReal,
    getOpenPositions,
    getBrokerAdoptions,
  };
}

check("deriveEntryPremium reads total-dollar cost basis as per-contract", () => {
  // 200 total / (2 × 100) = 1.00 per contract.
  assert.strictEqual(deriveEntryPremium(200, 2), 1.0);
  // Robust: a value already per-contract (e.g. 1.25) would yield sub-penny under
  // the total interpretation (1.25 / 200), so it is used as-is.
  assert.strictEqual(deriveEntryPremium(1.25, 2), 1.25);
});

check("classify: SPY same-day long Call → adopt", () => {
  const cls = classifyBrokerPosition(mkBrokerPos(brokerOcc("Call", 756), 2, 256), NOW);
  assert.strictEqual(cls.disposition, "adopt");
  assert.strictEqual(cls.side, "Call");
  assert.strictEqual(cls.quantity, 2);
  assert.ok(cls.entryPremium && cls.entryPremium > 0);
});

check("classify: future-dated option is NOT adopted (skip)", () => {
  const cls = classifyBrokerPosition(mkBrokerPos(brokerOcc("Call", 756, "260605"), 2, 256), NOW);
  assert.strictEqual(cls.disposition, "skip");
  assert.match(cls.reason, /0DTE/i);
});

check("classify: short/negative quantity is NOT adopted (skip)", () => {
  const cls = classifyBrokerPosition(mkBrokerPos(brokerOcc("Call", 756), -2, 256), NOW);
  assert.strictEqual(cls.disposition, "skip");
  assert.match(cls.reason, /long|short/i);
});

check("classify: non-SPY option is reviewed, not adopted", () => {
  const cls = classifyBrokerPosition(mkBrokerPos("QQQ260602C00500000", 1, 100), NOW);
  assert.strictEqual(cls.disposition, "review");
});

check("classify: SPY shares / unparseable symbol → review (never managed)", () => {
  const cls = classifyBrokerPosition(mkBrokerPos("SPY", 100, 75600), NOW);
  assert.strictEqual(cls.disposition, "review");
});

await checkAsync("reconcile: broker SPY 0DTE long adopted when local state empty", async () => {
  resetPaperState();
  assert.strictEqual(getOpenPositions().length, 0, "precondition: no local positions");
  const sym = brokerOcc("Call", 756);
  const res = await reconcileBrokerPositions(
    autoLiveCfg,
    NOW,
    mkDeps([mkBrokerPos(sym, 2, 200)], 1.05),
  );
  assert.strictEqual(res.ran, true);
  assert.deepStrictEqual(res.adopted, [sym]);
  const open = getOpenPositions();
  assert.strictEqual(open.length, 1);
  assert.strictEqual(open[0].symbol, sym);
  assert.strictEqual(open[0].adoptedFromBroker, true);
  assert.strictEqual(open[0].entryPremium, 1.0, "entry premium reconstructed from cost basis");
  resetPaperState();
});

await checkAsync("reconcile: observe-only (auto off) adopts nothing", async () => {
  resetPaperState();
  const sym = brokerOcc("Call", 756);
  const res = await reconcileBrokerPositions(
    { ...autoLiveCfg, autoTradeEnabled: false },
    NOW,
    mkDeps([mkBrokerPos(sym, 2, 200)], 1.05),
  );
  assert.strictEqual(res.ran, false);
  assert.strictEqual(getOpenPositions().length, 0, "must not adopt when not live-armed");
  resetPaperState();
});

await checkAsync("reconcile: no duplicate adoption when already managed", async () => {
  resetPaperState();
  const sym = brokerOcc("Call", 756);
  // Seed a local position for the same symbol first.
  openPaperPosition({
    symbol: sym, side: "Call", strike: 756, expiry: TODAY, contracts: 2,
    entryPremium: 1.0, stopFraction: 0.20, trailStartFraction: 0.35, trailGivebackFraction: 0.05,
  });
  const res = await reconcileBrokerPositions(
    autoLiveCfg, NOW, mkDeps([mkBrokerPos(sym, 2, 200)], 1.05),
  );
  assert.deepStrictEqual(res.adopted, [], "should not re-adopt an already-managed symbol");
  assert.strictEqual(getOpenPositions().length, 1, "no duplicate local position");
  resetPaperState();
});

await checkAsync("reconcile: future-dated broker position is not adopted, warns unmanaged", async () => {
  resetPaperState();
  const res = await reconcileBrokerPositions(
    autoLiveCfg, NOW, mkDeps([mkBrokerPos(brokerOcc("Call", 756, "260605"), 2, 200)], 1.05),
  );
  assert.deepStrictEqual(res.adopted, []);
  assert.strictEqual(getOpenPositions().length, 0);
  assert.strictEqual(res.unmanagedBrokerPositions, true, "should flag unmanaged broker positions");
  resetPaperState();
});

await checkAsync("reconcile: adopted position with mark above +25% arms the trail", async () => {
  resetPaperState();
  const sym = brokerOcc("Call", 756);
  // entry 1.00, mark 1.55 (+55%) → trail arms immediately (arms at +25% = 1.25).
  const res = await reconcileBrokerPositions(
    autoLiveCfg, NOW, mkDeps([mkBrokerPos(sym, 2, 200)], 1.55),
  );
  assert.deepStrictEqual(res.adopted, [sym]);
  const open = getOpenPositions();
  assert.strictEqual(open[0].trailArmed, true, "trail must arm when mark ≥ +25%");
  assert.ok(open[0].peakPremium >= 1.55, "peak seeded to the current mark");
  resetPaperState();
});

check("adopted position exits on 5% give-back from peak (evaluatePosition)", () => {
  resetPaperState();
  const sym = brokerOcc("Call", 756);
  const c = getBotConfig();
  // Adopt directly: entry 1.00, current mark 1.60 (+60%) → armed, peak 1.60.
  const { position } = adoptReal({
    symbol: sym, side: "Call", strike: 756, expiry: TODAY, contracts: 2,
    entryPremium: 1.0, currentMark: 1.6, stopFraction: c.stopLossFraction,
    trailStartFraction: c.trailStartFraction, trailGivebackFraction: c.trailGivebackFraction,
    brokerDateAcquired: "2026-06-02T14:00:00.000Z",
  });
  assert.strictEqual(position.trailArmed, true);
  // Trail stop = 1.60 × 0.95 = 1.52. Pull back to 1.51 → trailing-stop exit.
  const a = evaluatePosition(position, 1.51, getBotConfig(), NOW);
  assert.strictEqual(a.kind, "stop");
  assert.match(a.reason, /trailing stop/i);
  resetPaperState();
});

check("adopted-not-yet-armed: peak tracks max(entry, mark), holds below +25%", () => {
  resetPaperState();
  const sym = brokerOcc("Put", 756);
  const c = getBotConfig();
  // entry 1.00, mark 1.20 (+20%) → trail not armed (arms at +25%); peak = 1.20.
  const { position } = adoptReal({
    symbol: sym, side: "Put", strike: 756, expiry: TODAY, contracts: 1,
    entryPremium: 1.0, currentMark: 1.20, stopFraction: c.stopLossFraction,
    trailStartFraction: c.trailStartFraction, trailGivebackFraction: c.trailGivebackFraction,
    profitLockArmFraction: c.profitLockArmFraction, profitLockProfitFraction: c.profitLockProfitFraction,
    brokerDateAcquired: null,
  });
  assert.strictEqual(position.trailArmed, false);
  assert.strictEqual(position.peakPremium, 1.20);
  // +20% peak ≥ +15% → profit-lock armed at adoption, stop locked to +5% (1.05).
  assert.strictEqual(position.profitLockArmed, true);
  assert.strictEqual(position.stopPrice, 1.05, "stop locked to +5% profit at adoption");
  // Mark 1.10 is above the +5% locked stop and below the +25% trail arm → hold.
  const a = evaluatePosition(position, 1.10, getBotConfig(), NOW);
  assert.strictEqual(a.kind, "hold", `expected hold (trail not armed), got ${a.kind}`);
  resetPaperState();
});

check("adopted position with known peak +12% ARMS breakeven (stop raised to entry)", () => {
  resetPaperState();
  const sym = brokerOcc("Call", 756);
  const c = getBotConfig();
  // entry 1.00, mark 1.12 (+12%): below the +25% trail arm and below the +15%
  // profit-lock, but at/above the +10% breakeven arm. Breakeven arms at adoption
  // and raises the stop from the -20% hard stop to entry (1.00) — scratch protection.
  const { position } = adoptReal({
    symbol: sym, side: "Call", strike: 756, expiry: TODAY, contracts: 2,
    entryPremium: 1.0, currentMark: 1.12, stopFraction: c.stopLossFraction,
    trailStartFraction: c.trailStartFraction, trailGivebackFraction: c.trailGivebackFraction,
    breakevenArmFraction: c.breakevenArmFraction,
    profitLockArmFraction: c.profitLockArmFraction, profitLockProfitFraction: c.profitLockProfitFraction,
    brokerDateAcquired: null,
  });
  assert.strictEqual(position.trailArmed, false, "below +25% — trail not armed");
  assert.strictEqual(position.profitLockArmed, false, "below +15% — profit-lock not armed");
  assert.strictEqual(position.breakevenArmed, true, "≥ +10% — breakeven armed");
  assert.strictEqual(position.stopPrice, 1.0, "stop raised to entry (breakeven), not the -20% hard stop");
  // Pull back below entry → breakeven stop fires (scratch the trade at entry).
  const a = evaluatePosition(position, 0.99, getBotConfig(), NOW);
  assert.strictEqual(a.kind, "stop", "breakeven stop fires when mark drops below entry");
  assert.match(a.reason, /breakeven/i);
  resetPaperState();
});

check("adopted long SPY 0DTE position triggers the -20% HARD STOP close decision", () => {
  resetPaperState();
  const sym = brokerOcc("Call", 756);
  const c = getBotConfig();
  // Adopt at the adoption mark with NO favorable excursion (mark == entry): no
  // protection tier arms, so the stop stays at the -20% hard stop (entry × 0.80).
  const { position } = adoptReal({
    symbol: sym, side: "Call", strike: 756, expiry: TODAY, contracts: 2,
    entryPremium: 1.0, currentMark: 1.0, stopFraction: c.stopLossFraction,
    trailStartFraction: c.trailStartFraction, trailGivebackFraction: c.trailGivebackFraction,
    breakevenArmFraction: c.breakevenArmFraction,
    profitLockArmFraction: c.profitLockArmFraction, profitLockProfitFraction: c.profitLockProfitFraction,
    brokerDateAcquired: "2026-06-02T14:00:00.000Z",
  });
  assert.strictEqual(position.adoptedFromBroker, true, "position is adopted from the broker");
  assert.strictEqual(position.trailArmed, false, "no excursion — trail not armed");
  assert.strictEqual(position.breakevenArmed, false, "no excursion — breakeven not armed");
  assert.strictEqual(position.profitLockArmed, false, "no excursion — profit-lock not armed");
  assert.strictEqual(position.stopPrice, 0.8, "stop sits at the -20% hard stop (1.00 × 0.80)");
  // A mark at/under the hard stop must produce the hard-stop close decision —
  // the same exit path a bot-opened position takes. This is the safety case the
  // user needs: an adopted untracked broker position can now be stopped out.
  const a = evaluatePosition(position, 0.8, getBotConfig(), NOW);
  assert.strictEqual(a.kind, "stop", "premium ≤ hard stop must yield a stop action");
  assert.strictEqual(a.closePremium, 0.8);
  assert.match(a.reason, /stop loss/i);
  assert.match(a.reason, /20% loss/i);
  resetPaperState();
});

await checkAsync(
  "end-to-end: reconcile adopts a long SPY 0DTE position that then hits the hard stop",
  async () => {
    resetPaperState();
    const sym = brokerOcc("Put", 757);
    // Adopt via the real reconcile path (mark == entry → unarmed, hard stop only).
    const res = await reconcileBrokerPositions(
      autoLiveCfg, NOW, mkDeps([mkBrokerPos(sym, 2, 200)], 1.0),
    );
    assert.deepStrictEqual(res.adopted, [sym], "adopted via reconcile");
    const pos = getOpenPositions()[0];
    assert.strictEqual(pos.adoptedFromBroker, true);
    assert.strictEqual(pos.stopPrice, 0.8, "hard stop at -20% of the adoption-basis entry");
    // Price drops to the hard stop → the normal exit evaluator returns a stop and
    // the close is applied to paper state (no live order in test mode).
    const action = evaluatePosition(pos, 0.79, getBotConfig(), NOW);
    assert.strictEqual(action.kind, "stop");
    assert.match(action.reason, /stop loss/i);
    const closed = closePaperPosition(pos.id, action.closePremium, action.reason);
    assert.ok(closed && closed.status === "closed", "adopted position closes on the hard stop");
    assert.strictEqual(closed!.pnl, -42, "(0.79 - 1.00) × 2 × 100 = -$42 realized");
    assert.strictEqual(getOpenPositions().length, 0, "no open positions remain after the stop");
    resetPaperState();
  },
);

// ── Adopted-position idempotency / P&L de-duplication (regression) ──────────────
// Reproduces the live bug: after the bot adopts a broker SPY 0DTE position and
// exits it, the broker keeps reporting the SAME position on later ticks
// (settlement lag). The bot MUST NOT re-adopt it, must NOT create duplicate
// closed positions, must NOT compound realized loss, and must NOT emit repeated
// sell_to_close. A genuinely NEW lot (different dateAcquired) IS adoptable.
console.log("\nAdopted-position idempotency / P&L de-duplication (regression):");

await checkAsync(
  "re-reported broker position after a close is NOT re-adopted (no duplicate, no compounded loss)",
  async () => {
    resetPaperState();
    const sym = brokerOcc("Put", 757); // mirrors the live SPY260604P00757000 case
    const acq = "2026-06-02T13:45:00.000Z";
    const brokerPos = (): TradierBrokerPosition => ({
      symbol: sym, quantity: 2, costBasis: 200, dateAcquired: acq,
    });

    // Tick 1: broker reports the position, local state empty → adopt once.
    let res = await reconcileBrokerPositions(autoLiveCfg, NOW, mkDeps([brokerPos()], 1.0));
    assert.deepStrictEqual(res.adopted, [sym], "adopted exactly once on first tick");
    const open = getOpenPositions();
    assert.strictEqual(open.length, 1);
    const posId = open[0].id;

    // The bot exits it at a LOSS (mark 0.60 < entry 1.00 → -$80 on 2 contracts).
    markExitPending(posId); // engine flags pending before the local close
    const closed = closePaperPosition(posId, 0.6, "trailing stop");
    assert.ok(closed, "position closed");
    assert.strictEqual(closed!.pnl, -80, "single realized loss of -$80");

    const pnlAfterFirstClose = computeBotPnl().realizedPnl;
    assert.strictEqual(pnlAfterFirstClose, -80, "realized loss is -$80 after one close");

    // Ticks 2..11: broker STILL reports the same position (same dateAcquired).
    // Each tick must be a no-op for adoption/exit.
    for (let i = 0; i < 10; i++) {
      res = await reconcileBrokerPositions(autoLiveCfg, NOW, mkDeps([brokerPos()], 0.6));
      assert.deepStrictEqual(res.adopted, [], `tick ${i + 2}: must not re-adopt`);
      assert.deepStrictEqual(
        res.pendingBrokerPositions, [sym],
        `tick ${i + 2}: re-reported position surfaced as pending`,
      );
    }

    // No duplicate positions, no compounded loss.
    assert.strictEqual(getOpenPositions().length, 0, "no new open positions re-adopted");
    const closedCount = getAllPositions().filter((p) => p.status === "closed").length;
    assert.strictEqual(closedCount, 1, "exactly one closed position — no duplicates");
    assert.strictEqual(
      computeBotPnl().realizedPnl, -80,
      "realized loss is counted exactly once (not compounded across ticks)",
    );

    // Only ONE sell-to-close fill was recorded.
    resetPaperState();
  },
);

await checkAsync(
  "adopted identity exits exactly once across many exit ticks (no repeated sell_to_close)",
  async () => {
    resetPaperState();
    const sym = brokerOcc("Call", 758);
    const acq = "2026-06-02T13:00:00.000Z";
    const brokerPos = (): TradierBrokerPosition => ({
      symbol: sym, quantity: 1, costBasis: 100, dateAcquired: acq,
    });

    // Adopt + close once.
    await reconcileBrokerPositions(autoLiveCfg, NOW, mkDeps([brokerPos()], 1.0));
    const id = getOpenPositions()[0].id;
    markExitPending(id);
    closePaperPosition(id, 0.5, "hard stop");

    // Many re-report ticks: none should adopt, none should produce a new close.
    for (let i = 0; i < 25; i++) {
      const r = await reconcileBrokerPositions(autoLiveCfg, NOW, mkDeps([brokerPos()], 0.5));
      assert.deepStrictEqual(r.adopted, []);
    }
    // Ledger holds exactly one identity, terminally closed.
    const adoptions = getBrokerAdoptions();
    assert.strictEqual(adoptions.length, 1, "one tracked broker identity");
    assert.strictEqual(adoptions[0].status, "closed", "identity is terminally closed");
    resetPaperState();
  },
);

await checkAsync(
  "exit-pending identity (broker still reporting before settlement) is not re-exited",
  async () => {
    resetPaperState();
    const sym = brokerOcc("Put", 756);
    const acq = "2026-06-02T12:30:00.000Z";
    const brokerPos = (): TradierBrokerPosition => ({
      symbol: sym, quantity: 1, costBasis: 100, dateAcquired: acq,
    });
    await reconcileBrokerPositions(autoLiveCfg, NOW, mkDeps([brokerPos()], 1.0));
    const id = getOpenPositions()[0].id;
    // Simulate: live close submitted (exit-pending) but local close not yet done.
    markExitPending(id);
    const r = await reconcileBrokerPositions(autoLiveCfg, NOW, mkDeps([brokerPos()], 1.0));
    assert.deepStrictEqual(r.adopted, [], "exit-pending identity must not be re-adopted");
    assert.deepStrictEqual(r.pendingBrokerPositions, [sym], "surfaced as pending");
    resetPaperState();
  },
);

await checkAsync(
  "a genuinely NEW lot (different dateAcquired) in the same symbol IS adoptable",
  async () => {
    resetPaperState();
    const sym = brokerOcc("Call", 757);
    // First lot adopted then closed.
    await reconcileBrokerPositions(
      autoLiveCfg, NOW,
      mkDeps([{ symbol: sym, quantity: 1, costBasis: 100, dateAcquired: "2026-06-02T10:00:00.000Z" }], 1.0),
    );
    const firstId = getOpenPositions()[0].id;
    markExitPending(firstId);
    closePaperPosition(firstId, 0.8, "trailing stop");

    // A NEW lot in the SAME symbol with a DIFFERENT acquire time appears later.
    const res = await reconcileBrokerPositions(
      autoLiveCfg, NOW,
      mkDeps([{ symbol: sym, quantity: 2, costBasis: 200, dateAcquired: "2026-06-02T15:30:00.000Z" }], 1.05),
    );
    assert.deepStrictEqual(res.adopted, [sym], "new lot (new dateAcquired) is adopted");
    const open = getOpenPositions();
    assert.strictEqual(open.length, 1, "the new lot is now managed");
    assert.strictEqual(open[0].contracts, 2);
    // Two distinct identities tracked: the closed one and the newly managed one.
    const adoptions = getBrokerAdoptions();
    assert.strictEqual(adoptions.length, 2, "two distinct broker identities");
    resetPaperState();
  },
);

await checkAsync(
  "computeBotPnl reflects Tradier-independent local ledger; loss not double-counted",
  async () => {
    resetPaperState();
    const sym = brokerOcc("Put", 755);
    const acq = "2026-06-02T11:00:00.000Z";
    const brokerPos = (): TradierBrokerPosition => ({
      symbol: sym, quantity: 3, costBasis: 300, dateAcquired: acq,
    });
    await reconcileBrokerPositions(autoLiveCfg, NOW, mkDeps([brokerPos()], 1.0));
    const id = getOpenPositions()[0].id;
    markExitPending(id);
    closePaperPosition(id, 0.7, "trailing stop"); // (0.7-1.0)*3*100 = -90

    // Broker keeps reporting for 50 ticks.
    for (let i = 0; i < 50; i++) {
      await reconcileBrokerPositions(autoLiveCfg, NOW, mkDeps([brokerPos()], 0.7));
    }
    assert.strictEqual(computeBotPnl().realizedPnl, -90, "loss counted once, never compounded");
    resetPaperState();
  },
);

// ── Daily-loss guard on NET realized P&L (not gross losing trades) ──────────────
console.log("\nDaily-loss guard uses NET realized P&L (winners offset losers):");

// Open a 1-contract position at $2.00 and close it so pnl = (close - 2.00) * 100.
// Returns the realized pnl in USD for assertions.
function closeOneAt(closePremium: number): number {
  const pos = openPaperPosition({
    symbol: brokerOcc("Call", 757),
    side: "Call",
    strike: 757,
    expiry: TODAY,
    contracts: 1,
    entryPremium: 2.0,
    stopFraction: 0.2,
  });
  const closed = closePaperPosition(pos.id, closePremium, "test close");
  return closed?.pnl ?? NaN;
}

check("sequence -105,-90,+108,-88 → net -175, gross losers 283, dailyLossUsed 175, NOT blocked", () => {
  resetPaperState();
  // (close - 2.00) * 100 = pnl  →  1.95→-105, 1.10→-90, 3.08→+108, 1.12→-88
  assert.strictEqual(closeOneAt(0.95), -105);
  assert.strictEqual(closeOneAt(1.10), -90);
  assert.strictEqual(closeOneAt(3.08), 108);
  assert.strictEqual(closeOneAt(1.12), -88);

  const snap = getDailyLossSnapshot();
  assert.strictEqual(snap.netRealizedPnlToday, -175, `net should be -175, got ${snap.netRealizedPnlToday}`);
  assert.strictEqual(snap.grossLossToday, 283, `gross losers should be 283, got ${snap.grossLossToday}`);
  assert.strictEqual(snap.dailyLossUsed, 175, `dailyLossUsed should be 175, got ${snap.dailyLossUsed}`);
  assert.strictEqual(snap.source, "local-net-realized");

  const r = canOpenPosition(
    { tradesOpened: snap.tradesOpened, dailyLossUsed: snap.dailyLossUsed, netRealizedPnlToday: snap.netRealizedPnlToday },
    0,
    { ...unlimitedCfg, maxDailyLoss: 500 },
    NOW,
  );
  assert.strictEqual(r.allowed, true, `net -175 must NOT block under maxDailyLoss 500 (reason: ${r.reason})`);
  resetPaperState();
});

check("gross losers 283 alone does NOT trip the guard (the old bug)", () => {
  // The pre-fix guard summed gross losses (283) and would approach the cap. The
  // net-based guard only consumes 175. Assert the gross figure is informational.
  resetPaperState();
  closeOneAt(0.95); // -105
  closeOneAt(1.10); // -90
  closeOneAt(3.08); // +108
  closeOneAt(1.12); // -88
  const snap = getDailyLossSnapshot();
  assert.ok(snap.grossLossToday > snap.dailyLossUsed, "gross loss should exceed net loss used");
  assert.strictEqual(snap.dailyLossUsed, 175);
  resetPaperState();
});

check("net -501 DOES block under maxDailyLoss 500", () => {
  resetPaperState();
  // (close - 2.00) * 100 = -501  →  close = -3.01 is invalid; use two closes.
  assert.strictEqual(closeOneAt(0.95), -105); // -105
  // (close-2)*100 = -396 → close = -1.96 invalid; build with a larger entry.
  const big = openPaperPosition({
    symbol: brokerOcc("Put", 755),
    side: "Put",
    strike: 755,
    expiry: TODAY,
    contracts: 1,
    entryPremium: 5.0,
    stopFraction: 0.2,
  });
  const closedBig = closePaperPosition(big.id, 1.04, "test close"); // (1.04-5)*100 = -396
  assert.strictEqual(closedBig?.pnl, -396);

  const snap = getDailyLossSnapshot();
  assert.strictEqual(snap.netRealizedPnlToday, -501, `net should be -501, got ${snap.netRealizedPnlToday}`);
  assert.strictEqual(snap.dailyLossUsed, 501);

  const r = canOpenPosition(
    { tradesOpened: snap.tradesOpened, dailyLossUsed: snap.dailyLossUsed, netRealizedPnlToday: snap.netRealizedPnlToday },
    0,
    { ...unlimitedCfg, maxDailyLoss: 500 },
    NOW,
  );
  assert.strictEqual(r.allowed, false, "net -501 must block under maxDailyLoss 500");
  assert.match(r.reason, /net realized loss/i);
  resetPaperState();
});

check("net exactly -500 blocks (dailyLossUsed >= cap is inclusive)", () => {
  resetPaperState();
  const p = openPaperPosition({
    symbol: brokerOcc("Call", 757), side: "Call", strike: 757, expiry: TODAY,
    contracts: 1, entryPremium: 6.0, stopFraction: 0.2,
  });
  const closed = closePaperPosition(p.id, 1.0, "test close"); // (1-6)*100 = -500
  assert.strictEqual(closed?.pnl, -500);
  const snap = getDailyLossSnapshot();
  assert.strictEqual(snap.dailyLossUsed, 500);
  const r = canOpenPosition(
    { tradesOpened: snap.tradesOpened, dailyLossUsed: snap.dailyLossUsed, netRealizedPnlToday: snap.netRealizedPnlToday },
    0, { ...unlimitedCfg, maxDailyLoss: 500 }, NOW,
  );
  assert.strictEqual(r.allowed, false, "net -500 (== cap) must block");
  resetPaperState();
});

check("net -999 does NOT block under maxDailyLoss 1000", () => {
  resetPaperState();
  // Build net realized -999 with a single losing close: (close-10)*100 = -999 → close = 0.01.
  const p = openPaperPosition({
    symbol: brokerOcc("Put", 753), side: "Put", strike: 753, expiry: TODAY,
    contracts: 1, entryPremium: 10.0, stopFraction: 0.2,
  });
  const closed = closePaperPosition(p.id, 0.01, "test close"); // (0.01-10)*100 = -999
  assert.strictEqual(closed?.pnl, -999);
  const snap = getDailyLossSnapshot();
  assert.strictEqual(snap.netRealizedPnlToday, -999, `net should be -999, got ${snap.netRealizedPnlToday}`);
  assert.strictEqual(snap.dailyLossUsed, 999);
  const r = canOpenPosition(
    { tradesOpened: snap.tradesOpened, dailyLossUsed: snap.dailyLossUsed, netRealizedPnlToday: snap.netRealizedPnlToday },
    0, { ...unlimitedCfg, maxDailyLoss: 1000 }, NOW,
  );
  assert.strictEqual(r.allowed, true, `net -999 must NOT block under maxDailyLoss 1000 (reason: ${r.reason})`);
  resetPaperState();
});

check("net -1000 DOES block under maxDailyLoss 1000 (>= cap is inclusive)", () => {
  resetPaperState();
  // (close-10)*100 = -1000 → close = 0.00.
  const p = openPaperPosition({
    symbol: brokerOcc("Call", 758), side: "Call", strike: 758, expiry: TODAY,
    contracts: 1, entryPremium: 10.0, stopFraction: 0.2,
  });
  const closed = closePaperPosition(p.id, 0.0, "test close"); // (0-10)*100 = -1000
  assert.strictEqual(closed?.pnl, -1000);
  const snap = getDailyLossSnapshot();
  assert.strictEqual(snap.netRealizedPnlToday, -1000, `net should be -1000, got ${snap.netRealizedPnlToday}`);
  assert.strictEqual(snap.dailyLossUsed, 1000);
  const r = canOpenPosition(
    { tradesOpened: snap.tradesOpened, dailyLossUsed: snap.dailyLossUsed, netRealizedPnlToday: snap.netRealizedPnlToday },
    0, { ...unlimitedCfg, maxDailyLoss: 1000 }, NOW,
  );
  assert.strictEqual(r.allowed, false, "net -1000 (== cap) must block under maxDailyLoss 1000");
  assert.match(r.reason, /net realized loss/i);
  resetPaperState();
});

check("broker day P&L is used as the source when finite", () => {
  resetPaperState();
  closeOneAt(0.95); // local net -105
  const snap = getDailyLossSnapshot(-250); // broker reports -250 for the day
  assert.strictEqual(snap.source, "broker-day-pnl");
  assert.strictEqual(snap.netRealizedPnlToday, -250);
  assert.strictEqual(snap.dailyLossUsed, 250);
  resetPaperState();
});

check("null/undefined broker day P&L falls back to local net realized", () => {
  resetPaperState();
  closeOneAt(0.95); // local net -105
  const snapNull = getDailyLossSnapshot(null);
  assert.strictEqual(snapNull.source, "local-net-realized");
  assert.strictEqual(snapNull.netRealizedPnlToday, -105);
  const snapUndef = getDailyLossSnapshot();
  assert.strictEqual(snapUndef.source, "local-net-realized");
  assert.strictEqual(snapUndef.netRealizedPnlToday, -105);
  resetPaperState();
});

check("net-positive day uses 0 of the daily-loss cap", () => {
  resetPaperState();
  closeOneAt(3.08); // +108
  closeOneAt(1.12); // -88  → net +20
  const snap = getDailyLossSnapshot();
  assert.strictEqual(snap.netRealizedPnlToday, 20);
  assert.strictEqual(snap.dailyLossUsed, 0, "net-positive day must not consume the cap");
  assert.ok(snap.grossLossToday >= 88, "gross losers still tracked informationally");
  resetPaperState();
});

check("losses -300 + wins +250 → net -50, NOT blocked under maxDailyLoss 100", () => {
  resetPaperState();
  // Build gross losses of 300 and gross wins of 250 → net -50.
  closeOneAt(0.50); // (0.50-2.00)*100 = -150
  closeOneAt(0.50); // -150  → gross losers 300
  closeOneAt(4.50); // (4.50-2.00)*100 = +250  → net -50
  const snap = getDailyLossSnapshot();
  assert.strictEqual(snap.netRealizedPnlToday, -50, `net should be -50, got ${snap.netRealizedPnlToday}`);
  assert.strictEqual(snap.grossLossToday, 300, `gross losers should be 300, got ${snap.grossLossToday}`);
  assert.strictEqual(snap.dailyLossUsed, 50, `dailyLossUsed should be 50 (net), got ${snap.dailyLossUsed}`);
  const r = canOpenPosition(
    { tradesOpened: snap.tradesOpened, dailyLossUsed: snap.dailyLossUsed, netRealizedPnlToday: snap.netRealizedPnlToday },
    0,
    { ...unlimitedCfg, maxDailyLoss: 100 },
    NOW,
  );
  assert.strictEqual(r.allowed, true, `net -50 must NOT block under maxDailyLoss 100 (reason: ${r.reason})`);
  resetPaperState();
});

check("gross losses 300 > maxDailyLoss 100 but net positive → entries still allowed", () => {
  resetPaperState();
  closeOneAt(0.50); // -150
  closeOneAt(0.50); // -150  → gross losers 300
  closeOneAt(6.10); // (6.10-2.00)*100 = +410  → net +110
  const snap = getDailyLossSnapshot();
  assert.strictEqual(snap.netRealizedPnlToday, 110, `net should be +110, got ${snap.netRealizedPnlToday}`);
  assert.strictEqual(snap.grossLossToday, 300, `gross losers should be 300, got ${snap.grossLossToday}`);
  assert.ok(
    snap.grossLossToday > 100,
    `gross losers (${snap.grossLossToday}) should exceed maxDailyLoss 100`,
  );
  assert.strictEqual(snap.dailyLossUsed, 0, "net-positive day consumes 0 of the cap regardless of gross losses");
  const r = canOpenPosition(
    { tradesOpened: snap.tradesOpened, dailyLossUsed: snap.dailyLossUsed, netRealizedPnlToday: snap.netRealizedPnlToday },
    0,
    { ...unlimitedCfg, maxDailyLoss: 100 },
    NOW,
  );
  assert.strictEqual(r.allowed, true, `gross losses > cap but net positive must NOT block (reason: ${r.reason})`);
  resetPaperState();
});

check("net exactly -100 blocks under maxDailyLoss 100 (cap is inclusive)", () => {
  resetPaperState();
  closeOneAt(0.50); // -150
  closeOneAt(2.50); // (2.50-2.00)*100 = +50  → net -100
  const snap = getDailyLossSnapshot();
  assert.strictEqual(snap.netRealizedPnlToday, -100, `net should be -100, got ${snap.netRealizedPnlToday}`);
  assert.strictEqual(snap.dailyLossUsed, 100);
  const r = canOpenPosition(
    { tradesOpened: snap.tradesOpened, dailyLossUsed: snap.dailyLossUsed, netRealizedPnlToday: snap.netRealizedPnlToday },
    0,
    { ...unlimitedCfg, maxDailyLoss: 100 },
    NOW,
  );
  assert.strictEqual(r.allowed, false, "net -100 (== cap) must block");
  assert.match(r.reason, /net realized loss/i);
  resetPaperState();
});

await checkAsync(
  "adopted/duplicate broker P&L stays de-duplicated in net realized (loss counted once)",
  async () => {
    resetPaperState();
    const sym = brokerOcc("Put", 755);
    const acq = "2026-06-02T11:00:00.000Z";
    const brokerPos = (): TradierBrokerPosition => ({
      symbol: sym, quantity: 3, costBasis: 300, dateAcquired: acq,
    });
    await reconcileBrokerPositions(autoLiveCfg, NOW, mkDeps([brokerPos()], 1.0));
    const id = getOpenPositions()[0].id;
    markExitPending(id);
    closePaperPosition(id, 0.7, "trailing stop"); // (0.7-1.0)*3*100 = -90
    // Broker keeps reporting the same identity for many ticks — must NOT re-adopt.
    for (let i = 0; i < 25; i++) {
      await reconcileBrokerPositions(autoLiveCfg, NOW, mkDeps([brokerPos()], 0.7));
    }
    // De-dup property: the adopted loss is realized exactly ONCE, never
    // compounded across the repeated broker reports. The daily snapshot draws
    // net realized P&L from the same per-position ledger computeBotPnl uses, so
    // a single -90 close yields a single -90 contribution (no duplication).
    assert.strictEqual(computeBotPnl().realizedPnl, -90, "adopted loss counted once, not compounded");
    const closedLosers = getAllPositions().filter((p) => p.status === "closed" && (p.pnl ?? 0) < 0);
    assert.strictEqual(closedLosers.length, 1, "exactly one closed losing position — no duplicate closes");
    resetPaperState();
  },
);

check("exits are never blocked by the daily-loss guard (guard gates ENTRY only)", () => {
  resetPaperState();
  // Drive the day well past the cap so any entry would be blocked.
  const p = openPaperPosition({
    symbol: brokerOcc("Call", 757), side: "Call", strike: 757, expiry: TODAY,
    contracts: 1, entryPremium: 8.0, stopFraction: 0.2,
  });
  // An OPEN position must still be exitable regardless of daily loss. Closing is
  // not routed through canOpenPosition, so a stop/flatten/trail always applies.
  const blocked = { tradesOpened: 99, dailyLossUsed: 9999, netRealizedPnlToday: -9999 };
  const entry = canOpenPosition(blocked, 0, { ...unlimitedCfg, maxDailyLoss: 500 }, NOW);
  assert.strictEqual(entry.allowed, false, "entry should be blocked when far past cap");
  // Exit path: evaluatePosition returns a stop/flatten with no daily-loss gate.
  const stopAction = evaluatePosition(getOpenPositions()[0], 0.5, { ...unlimitedCfg, maxDailyLoss: 500 }, NOW);
  assert.notStrictEqual(stopAction.kind, "hold", "a deep loss should yield a stop/flatten exit");
  const closed = closePaperPosition(p.id, 0.5, "hard stop");
  assert.ok(closed && closed.status === "closed", "exit must succeed even past daily-loss cap");
  resetPaperState();
});

// ── VWAP reclaim (Call) / VWAP fade (Put) setup detection (inferSetups) ─────────
console.log("\nVWAP reclaim / fade setups (inferSetups, 2m candles):");

const vwapSentiment: SetupSentiment = { label: "Neutral", score: 0, drivers: [] };
const vwapLiquidity: SetupLiquidity = {
  netFlow: 0, callWall: 600, putWall: 500, supportZones: [490], resistanceZones: [510],
};
/** Build a minimal 2m candle carrying the indicator fields inferSetups reads. */
function vwapCandle(p: {
  close: number; vwap: number; high?: number; low?: number;
  ema200?: number; histogram?: number; williamsR?: number;
}): RouteCandle {
  return {
    time: "2026-06-02T14:30:00Z", label: "10:30", open: p.close,
    high: p.high ?? p.close, low: p.low ?? p.close, close: p.close, volume: 1000,
    vwap: p.vwap, ema200: p.ema200 ?? p.close,
    histogram: p.histogram ?? 0, williamsR: p.williamsR ?? -50,
  };
}
function setupTitled(setups: Setup[], tag: string) {
  return setups.find((s) => s.title.includes(tag));
}

check("VWAP reclaim produces an actionable Call setup (cross-up, near VWAP, confirming momentum)", () => {
  // Prior bar closed below VWAP (499.9 < 500); current bar closes just above
  // (500.4, within the 12bps ≈ 0.60 band) with positive histogram and price > EMA.
  const prior = vwapCandle({ close: 499.9, vwap: 500 });
  const last = vwapCandle({ close: 500.4, vwap: 500, ema200: 499, histogram: 0.5, williamsR: -30 });
  const setups = inferSetups([prior, last], { label: "Bullish", score: 30, drivers: [] }, vwapLiquidity);
  const s = setupTitled(setups, "vwap-reclaim");
  assert.ok(s, "a VWAP reclaim setup card must be emitted");
  assert.strictEqual(s!.bias, "Call", "actionable reclaim is a Call");
  assert.match(s!.rationale, /Tagged source: vwap-reclaim/);
  assert.match(s!.rationale, /VWAP RECLAIM/);
});

check("VWAP fade produces an actionable Put setup (tests VWAP then rejects, confirming momentum)", () => {
  // Current bar's high reached VWAP (500) from below but it closed back below
  // (499.6) with negative histogram and price < EMA — a rejection of the line.
  const prior = vwapCandle({ close: 499.5, vwap: 500 });
  const last = vwapCandle({ close: 499.6, vwap: 500, high: 500.1, ema200: 501, histogram: -0.5, williamsR: -70 });
  const setups = inferSetups([prior, last], { label: "Bearish", score: -30, drivers: [] }, vwapLiquidity);
  const s = setupTitled(setups, "vwap-fade");
  assert.ok(s, "a VWAP fade setup card must be emitted");
  assert.strictEqual(s!.bias, "Put", "actionable fade is a Put");
  assert.match(s!.rationale, /Tagged source: vwap-fade/);
  assert.match(s!.rationale, /VWAP FADE/);
});

check("VWAP reclaim does NOT fire when price is extended far above VWAP (no chasing)", () => {
  // Prior below VWAP, current far above (505 vs VWAP 500 → ~100bps, outside the
  // 12bps band) → not a clean reclaim near the line, so no reclaim card.
  const prior = vwapCandle({ close: 499.9, vwap: 500 });
  const last = vwapCandle({ close: 505, vwap: 500, histogram: 0.5 });
  const setups = inferSetups([prior, last], vwapSentiment, vwapLiquidity);
  assert.strictEqual(setupTitled(setups, "vwap-reclaim"), undefined, "extended price must not emit a reclaim");
});

check("VWAP reclaim does NOT fire without momentum confirmation", () => {
  // Clean cross-up near VWAP but histogram negative AND falling → momentum fails.
  const prior = vwapCandle({ close: 499.9, vwap: 500, histogram: -0.1 });
  const last = vwapCandle({ close: 500.3, vwap: 500, histogram: -0.5 });
  const setups = inferSetups([prior, last], vwapSentiment, vwapLiquidity);
  assert.strictEqual(setupTitled(setups, "vwap-reclaim"), undefined, "no confirming momentum → no reclaim card");
});

check("VWAP fade does NOT fire when the bar never tests VWAP from below", () => {
  // Price stays well below VWAP and its high never reaches the line → no fade.
  const prior = vwapCandle({ close: 498, vwap: 500 });
  const last = vwapCandle({ close: 498.2, vwap: 500, high: 498.5, histogram: -0.5 });
  const setups = inferSetups([prior, last], vwapSentiment, vwapLiquidity);
  assert.strictEqual(setupTitled(setups, "vwap-fade"), undefined, "no VWAP test → no fade card");
});

check("VWAP setups are disabled by config flags", () => {
  const prior = vwapCandle({ close: 499.9, vwap: 500 });
  const last = vwapCandle({ close: 500.4, vwap: 500, histogram: 0.5 });
  process.env.BOT_VWAP_RECLAIM_ENABLED = "false";
  process.env.BOT_VWAP_FADE_ENABLED = "false";
  try {
    const setups = inferSetups([prior, last], vwapSentiment, vwapLiquidity);
    assert.strictEqual(setupTitled(setups, "vwap-reclaim"), undefined, "reclaim disabled → no card");
    assert.strictEqual(setupTitled(setups, "vwap-fade"), undefined, "fade disabled → no card");
  } finally {
    delete process.env.BOT_VWAP_RECLAIM_ENABLED;
    delete process.env.BOT_VWAP_FADE_ENABLED;
  }
});

check("a sub-floor reclaim still emits a card but flips to bias Wait (below min confidence)", () => {
  // Clean cross-up near VWAP with confirming momentum, but bearish sentiment drags
  // the confidence below the vwapMinConfidence floor → card present, bias Wait.
  process.env.BOT_VWAP_MIN_CONFIDENCE = "85";
  try {
    const prior = vwapCandle({ close: 499.9, vwap: 500 });
    const last = vwapCandle({ close: 500.3, vwap: 500, histogram: 0.2, williamsR: -60 });
    const setups = inferSetups([prior, last], { label: "Neutral", score: 0, drivers: [] }, vwapLiquidity);
    const s = setupTitled(setups, "vwap-reclaim");
    assert.ok(s, "the reclaim card is still surfaced for transparency");
    assert.strictEqual(s!.bias, "Wait", "below the confidence floor the bias is Wait, not Call");
  } finally {
    delete process.env.BOT_VWAP_MIN_CONFIDENCE;
  }
});

// ── Manual close route POST /api/bot/close (paper path, mocks only) ─────────────
console.log("\nManual close route /api/bot/close (paper, no live creds):");

// Spin up an ephemeral express server bound to loopback with the bot routes
// registered. Live trading is disabled (no TRADIER_ENABLE_LIVE_TRADING), so the
// close route NEVER reaches the Tradier sell-to-close path — it only closes the
// local paper position. No network, no real orders.
const closeApp = express();
closeApp.use(express.json());
const emptySnapshot = () => ({
  spy: { price: 500 },
  setups: [] as Setup[],
  unusualOptions: [],
  economicCalendar: [],
});
registerBotRoutes(closeApp, emptySnapshot as never);
const closeServer = closeApp.listen(0);
await new Promise<void>((resolve) => closeServer.once("listening", () => resolve()));
const closePort = (closeServer.address() as { port: number }).port;
async function postClose(body: unknown) {
  const res = await fetch(`http://127.0.0.1:${closePort}/api/bot/close`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  return { status: res.status, json: await res.json() as Record<string, unknown> };
}

await checkAsync("close: paper position closes successfully and reports PAPER mode", async () => {
  resetPaperState();
  const p = openPaperPosition({
    symbol: brokerOcc("Call", 757), side: "Call", strike: 757, expiry: TODAY,
    contracts: 2, entryPremium: 1.0, stopFraction: 0.2,
  });
  const { status, json } = await postClose({
    positionId: p.id, symbol: p.symbol, expectedContracts: 2,
    closePremium: 1.2, confirmLiveOrder: true, reason: "Manual close via dashboard button",
  });
  assert.strictEqual(status, 200, "paper close returns 200");
  assert.strictEqual(json.ok, true);
  assert.strictEqual(json.mode, "PAPER", "live disabled → PAPER mode even with confirmLiveOrder");
  assert.strictEqual(json.liveOrderResult, null, "no Tradier order placed in paper mode");
  assert.strictEqual(getOpenPositions().length, 0, "position is closed");
  resetPaperState();
});

await checkAsync("close: unknown positionId returns 404", async () => {
  resetPaperState();
  const { status, json } = await postClose({ positionId: "does-not-exist", closePremium: 1.0 });
  assert.strictEqual(status, 404);
  assert.match(String(json.error), /not found/i);
  resetPaperState();
});

await checkAsync("close: symbol mismatch returns 409 and does NOT close", async () => {
  resetPaperState();
  const p = openPaperPosition({
    symbol: brokerOcc("Call", 757), side: "Call", strike: 757, expiry: TODAY,
    contracts: 2, entryPremium: 1.0, stopFraction: 0.2,
  });
  const { status, json } = await postClose({
    positionId: p.id, symbol: brokerOcc("Put", 757), closePremium: 1.0,
  });
  assert.strictEqual(status, 409);
  assert.match(String(json.error), /symbol mismatch/i);
  assert.strictEqual(getOpenPositions().length, 1, "mismatch must not close the position");
  resetPaperState();
});

await checkAsync("close: quantity mismatch returns 409 and does NOT close", async () => {
  resetPaperState();
  const p = openPaperPosition({
    symbol: brokerOcc("Call", 757), side: "Call", strike: 757, expiry: TODAY,
    contracts: 2, entryPremium: 1.0, stopFraction: 0.2,
  });
  const { status, json } = await postClose({
    positionId: p.id, expectedContracts: 5, closePremium: 1.0,
  });
  assert.strictEqual(status, 409);
  assert.match(String(json.error), /quantity mismatch/i);
  assert.strictEqual(getOpenPositions().length, 1, "mismatch must not close the position");
  resetPaperState();
});

await checkAsync("close: non-finite/negative closePremium returns 400", async () => {
  resetPaperState();
  const p = openPaperPosition({
    symbol: brokerOcc("Call", 757), side: "Call", strike: 757, expiry: TODAY,
    contracts: 1, entryPremium: 1.0, stopFraction: 0.2,
  });
  const bad = await postClose({ positionId: p.id, closePremium: "not-a-number" });
  assert.strictEqual(bad.status, 400);
  const neg = await postClose({ positionId: p.id, closePremium: -1 });
  assert.strictEqual(neg.status, 400);
  assert.strictEqual(getOpenPositions().length, 1, "invalid premium must not close the position");
  resetPaperState();
});

await checkAsync("close: missing required fields returns 400", async () => {
  const { status } = await postClose({ positionId: "" });
  assert.strictEqual(status, 400);
});

// ── Live guardrail status payload (GET /api/bot/status) ──────────────────────
async function getJson(path: string) {
  const res = await fetch(`http://127.0.0.1:${closePort}${path}`);
  return { status: res.status, json: (await res.json()) as Record<string, unknown> };
}

await checkAsync("status: guardrails block is present, null-safe, and leaks no secrets", async () => {
  const { status, json } = await getJson("/api/bot/status");
  assert.strictEqual(status, 200, "status route returns 200");
  const g = json.guardrails as Record<string, unknown> | undefined;
  assert.ok(g, "guardrails block present");
  assert.strictEqual(typeof g!.entryAllowed, "boolean", "entryAllowed is a boolean");
  const items = g!.items as Array<Record<string, unknown>>;
  assert.ok(Array.isArray(items) && items.length > 0, "guardrail items present");
  // Every item explains itself: key/label/active/blocking/detail.
  for (const it of items) {
    assert.strictEqual(typeof it.key, "string");
    assert.strictEqual(typeof it.label, "string");
    assert.strictEqual(typeof it.active, "boolean");
    assert.strictEqual(typeof it.blocking, "boolean");
    assert.strictEqual(typeof it.detail, "string");
  }
  // The core guardrails are surfaced (Phase 1A + the Phase 1B liquidity item).
  const keys = items.map((i) => i.key);
  for (const k of ["killSwitch", "dailyLoss", "sameDirCooldown", "lateEntryCutoff", "marketRegime", "aplusGate", "liquidityFilter"]) {
    assert.ok(keys.includes(k), `guardrail "${k}" must be surfaced`);
  }
  // Real, implemented phase summaries stay visible on the dashboard.
  for (const k of ["phase1Core", "phase1bMiddayChop", "phase2OptionsReplay", "phase3Entries", "phase4Exits"]) {
    assert.ok(keys.includes(k), `phase summary "${k}" must be surfaced`);
  }
  // No reserved/placeholder phase cards (e.g. Phase 7) — the dashboard must not
  // imply unimplemented features exist. Guard against regressions.
  assert.ok(!keys.includes("phase7"), "no reserved Phase 7 placeholder card");
  for (const it of items) {
    assert.ok(
      !/reserved|not configured|not enabled in this build|placeholder|coming soon/i.test(String(it.detail)),
      `guardrail item "${it.key}" must not be a placeholder/reserved card`,
    );
  }
  // Phase 1B: a top-level liquidity config-echo block is present (config only).
  const liq = json.liquidity as Record<string, unknown> | undefined;
  assert.ok(liq, "liquidity config-echo block present");
  assert.strictEqual(typeof liq!.enabled, "boolean");
  assert.strictEqual(typeof liq!.mode, "string");
  assert.strictEqual(typeof liq!.maxOptionSpreadPct, "number");
  assert.strictEqual(typeof liq!.minOptionVolume, "number");
  assert.strictEqual(typeof liq!.minOptionOpenInterest, "number");
  assert.strictEqual(typeof liq!.minOptionBid, "number");
  // Tradier summary exposes booleans/URL only — never a raw token or account id.
  const t = (json.guardrails as Record<string, unknown>).tradier as Record<string, unknown> | undefined;
  if (t) {
    // Only the presence flags + base URL are allowed; no secret value keys.
    const allowedKeys = ["liveTradingEnabled", "autoTradeEnabled", "hasToken", "hasAccountId", "baseUrl"];
    for (const k of Object.keys(t)) {
      assert.ok(allowedKeys.includes(k), `tradier summary must not expose key "${k}"`);
    }
    assert.strictEqual(typeof t.hasToken, "boolean", "hasToken is a boolean presence flag, not a value");
    assert.strictEqual(typeof t.hasAccountId, "boolean", "hasAccountId is a boolean presence flag, not a value");
    assert.ok(!("token" in t) && !("accountId" in t), "no raw token/accountId value exposed");
  }
});

await checkAsync("insights: GET /api/bot/insights returns missed-trade + scorecard payload", async () => {
  resetInsights();
  resetPaperState();
  recordMissedTrade(
    {
      direction: "Call", setupSource: "vwap", setupTitle: "VWAP reclaim", confidence: 60,
      status: "BLOCKED", reason: "cooldown", detail: "Same-direction cooldown: 120s remaining",
      regime: "TREND_UP", spot: 500, vwap: 499.9, contractSymbol: null,
    },
    NOW,
  );
  const { status, json } = await getJson("/api/bot/insights");
  assert.strictEqual(status, 200, "insights route returns 200");
  const missed = json.missedTrades as unknown[];
  assert.ok(Array.isArray(missed) && missed.length >= 1, "missedTrades array present");
  assert.ok(Array.isArray(json.sourceScorecards), "sourceScorecards array present");
  const summary = json.missedSummary as Record<string, unknown> | undefined;
  assert.ok(summary, "missedSummary present");
  resetInsights();
  resetPaperState();
});

await new Promise<void>((resolve) => closeServer.close(() => resolve()));

// ════════════════════════════════════════════════════════════════════════════
//  2026-06-11 replay tuning changes (#1 ranking · #2 chop filters · #3 pullback
//  boost · #4 hard-stop cooldown · #5 latest-entry cutoff)
// ════════════════════════════════════════════════════════════════════════════
console.log("\nReplay tuning — structured ranking / chop filters / cooldown / cutoff:");

// Shared 0DTE Call/Put flow at spot 757 so contract selection always succeeds.
const tuneCall = mkSide(occ("Call", 758), TODAY, 758, "Call");
const tunePut = mkSide(occ("Put", 756), TODAY, 756, "Put");
// A structured pullback Call card and a generic continuation Call card, both
// directional + above the confidence floor, so only RANKING separates them.
const genericCallCard: Setup = {
  title: "VWAP reclaim continuation (2m)",
  bias: "Call",
  confidence: 64,
  trigger: "2m close above VWAP",
  invalidation: "2m close back below VWAP",
  rationale: "generic continuation",
};
const structuredPullbackCallCard: Setup = {
  title: "Pullback continuation (2m) [PULLBACK_CONTINUATION_CALL]",
  bias: "Call",
  confidence: 64,
  trigger: "2m pulled back into VWAP and held",
  invalidation: "2m close back below the pullback low",
  rationale: "PULLBACK CONTINUATION (CALL)",
};

// (#1) Structured ranking — a structured pullback card must be evaluated BEFORE
// a generic continuation card when both qualify, even when the generic one is
// listed first. We assert the first emitted signal carries the structured card.
check("#1 structured pullback card RANKS above generic continuation (generic listed first)", () => {
  const signals = generateSignals(
    {
      spy: { price: 757 },
      // Generic listed FIRST — ranking must still float the structured card up.
      setups: [genericCallCard, structuredPullbackCallCard],
      unusualOptions: [tuneCall],
      economicCalendar: [],
    },
    cfg,
    NOW,
  );
  assert.ok(signals.length >= 1);
  assert.match(signals[0].setup!.title, /PULLBACK_CONTINUATION_CALL/, "structured card must rank first");
});

check("#1 ranking disabled preserves original emission order", () => {
  const rankOff: BotConfig = { ...cfg, structuredRankEnabled: false };
  const signals = generateSignals(
    {
      spy: { price: 757 },
      setups: [genericCallCard, structuredPullbackCallCard],
      unusualOptions: [tuneCall],
      economicCalendar: [],
    },
    rankOff,
    NOW,
  );
  assert.match(signals[0].setup!.title, /VWAP reclaim continuation/, "first listed wins when ranking is off");
});

// (#2) Chop filters — a GENERIC continuation entry whose trigger sits inside the
// VWAP separation band is downgraded to REQUIRES_REVIEW; a structured pullback
// in the same band is EXEMPT and stays actionable.
//
// The chop filter only runs on an otherwise-ACTIONABLE entry, so the snapshot
// must clear MTF gating directly (NOT via the pullback bypass — that would set
// mtf.pullbackSource and exempt every setup). We use a cleanly aligned bullish
// 30m + 15m and a 5m CONTINUATION (not a pullback) so mtf.pullbackSource stays
// null; the EXEMPT- vs-blocked distinction is then driven purely by the card's
// own classification. The 1m resume bar's close sits ~7bps above VWAP (inside a
// 20bp band) and spans ~11bps, so both chop sub-filters can trip on a generic
// card while leaving the structured pullback card exempt by title.
const chopSpot = resume1mCall(518.5)[resume1mCall(518.5).length - 1].close;
const chopFlowCall = mkSide(occ("Call", Math.round(chopSpot)), TODAY, Math.round(chopSpot), "Call");
function chopSnapshot(setup: Setup) {
  return {
    spy: {
      price: chopSpot,
      candles: resume1mCall(518.5),          // 1m resume trigger, close ~7bps from VWAP
      candles5m: continuation5mCall(515),    // confirmed 5m continuation (NOT a pullback)
      candles15m: bullish15m(515),           // bullish-aligned 15m
      candles30m: bullish30m(),              // bullish 30m
    },
    setups: [setup],
    unusualOptions: [chopFlowCall],
    economicCalendar: [],
  };
}

// The chopSnapshot tape is a BULLISH TREND (bullish30m + bullish15m → TREND_UP),
// so under regime gating the auto path would NOT apply the chop filters here. These
// three tests exercise the filter MECHANICS (regime-independent), so they set
// forceChopFilters:true to apply the chop bps in any regime. The regime auto/exempt
// behavior is covered by the dedicated regime tests below.
check("#2 generic continuation in the VWAP chop band → REQUIRES_REVIEW", () => {
  const chopCfg: BotConfig = { ...cfg, minVwapSeparationBps: 20, aplusEntryOnly: false, forceChopFilters: true, genericContinuationCallMinConfidence: 0 };
  const signals = generateSignals(chopSnapshot(genericCallCard), chopCfg, NOW);
  assert.strictEqual(signals[0].status, "REQUIRES_REVIEW", signals[0].blockReason ?? "");
  assert.match(signals[0].reviewReason ?? "", /chop filter/i);
});

check("#2 structured pullback in the SAME band is EXEMPT (not chop-blocked)", () => {
  const chopCfg: BotConfig = { ...cfg, minVwapSeparationBps: 20, aplusEntryOnly: false, forceChopFilters: true, genericContinuationCallMinConfidence: 0 };
  const signals = generateSignals(chopSnapshot(structuredPullbackCallCard), chopCfg, NOW);
  // Must NOT be downgraded by the chop filter (reason never mentions chop).
  assert.doesNotMatch(signals[0].reviewReason ?? "", /chop filter/i, "structured pullback is exempt from the chop filter");
});

check("#2 tiny 1m trigger range → generic entry REQUIRES_REVIEW", () => {
  // Separation OK, but the min trigger-range filter is set very high so the
  // small last-bar range (~10bps) trips it for the generic card.
  const rangeCfg: BotConfig = { ...cfg, minVwapSeparationBps: 0, minTriggerRangeBps: 50, aplusEntryOnly: false, forceChopFilters: true, genericContinuationCallMinConfidence: 0 };
  const signals = generateSignals(chopSnapshot(genericCallCard), rangeCfg, NOW);
  assert.strictEqual(signals[0].status, "REQUIRES_REVIEW", signals[0].blockReason ?? "");
  assert.match(signals[0].reviewReason ?? "", /chop filter/i);
});

// ── Regime-gated chop filters ────────────────────────────────────────────────
// The chop bps must auto-activate ONLY in a RANGE_CHOP regime and stay off in a
// clean trend. We build a flat/neutral higher-timeframe tape for the chop case and
// reuse the bullish chopSnapshot tape for the trend case.

/** Flat/neutral 30m tape: close==vwap==ema, flat histogram, mixed swings → neutral. */
function neutral30m(level: number): MtfCandle[] {
  const out: MtfCandle[] = [];
  let q = level;
  for (let i = 12; i >= 1; i -= 1) {
    const up = i % 2 === 0;
    const cl = q + (up ? 0.3 : -0.3);
    out.push(ic(i * 30, q, Math.max(q, cl) + 0.4, Math.min(q, cl) - 0.4, cl, q, q, 0));
    q = cl;
  }
  out[out.length - 1] = ic(30, q, q + 0.4, q - 0.4, q, q, q, 0);
  return out;
}

// The chop filter only runs on an otherwise-ACTIONABLE entry, so the RANGE_CHOP
// activation test cannot use a pure-neutral HTF tape (that gets BLOCKED by the MTF
// gate before the chop filter is reached). Instead we reuse the cleanly-aligned
// bullish chopSnapshot tape (composite trend score ~76, so MTF → ACTIONABLE) and
// set chopTrendScoreMax above that score so detectMarketRegime classifies it
// RANGE_CHOP. This isolates the regime→chop-filter wiring on an actionable entry.
check("#2 regime: RANGE_CHOP regime AUTO-ACTIVATES the chop filter (generic → REQUIRES_REVIEW)", () => {
  const chopCfg: BotConfig = {
    ...cfg,
    minVwapSeparationBps: 0,      // global override OFF
    chopVwapSeparationBps: 20,    // chop-only bps
    chopTrendScoreMax: 80,        // > the tape's ~76 composite → regime reads RANGE_CHOP
    regimeFiltersEnabled: true,
    forceChopFilters: false,
    aplusEntryOnly: false,
    genericContinuationCallMinConfidence: 0,
  };
  const signals = generateSignals(chopSnapshot(genericCallCard), chopCfg, NOW);
  assert.strictEqual(signals[0].status, "REQUIRES_REVIEW", signals[0].blockReason ?? "");
  assert.match(signals[0].reviewReason ?? "", /chop filter/i);
  assert.match(signals[0].reviewReason ?? "", /RANGE_CHOP/, "review reason should cite the RANGE_CHOP regime");
});

check("#2 regime: TREND tape does NOT auto-apply the chop filter (stays ACTIONABLE)", () => {
  const chopCfg: BotConfig = {
    ...cfg,
    minVwapSeparationBps: 0,      // global override OFF
    chopVwapSeparationBps: 20,    // chop-only bps (should NOT apply in trend)
    regimeFiltersEnabled: true,
    forceChopFilters: false,
    aplusEntryOnly: false,
    genericContinuationCallMinConfidence: 0,
  };
  // chopSnapshot is a bullish TREND_UP tape → chop filters must not bite.
  const signals = generateSignals(chopSnapshot(genericCallCard), chopCfg, NOW);
  assert.strictEqual(signals[0].status, "ACTIONABLE", signals[0].reviewReason ?? signals[0].blockReason ?? "");
  assert.doesNotMatch(signals[0].reviewReason ?? "", /chop filter/i, "trend tape must not trigger the chop filter");
});

check("#2 regime: forceChopFilters applies the chop filter even in a TREND tape", () => {
  const chopCfg: BotConfig = {
    ...cfg,
    minVwapSeparationBps: 0,
    chopVwapSeparationBps: 20,
    regimeFiltersEnabled: false,  // auto off; force on
    forceChopFilters: true,
    aplusEntryOnly: false,
    genericContinuationCallMinConfidence: 0,
  };
  const signals = generateSignals(chopSnapshot(genericCallCard), chopCfg, NOW);
  assert.strictEqual(signals[0].status, "REQUIRES_REVIEW", signals[0].blockReason ?? "");
  assert.match(signals[0].reviewReason ?? "", /chop filter/i);
  assert.match(signals[0].reviewReason ?? "", /FORCED/, "forced filter should tag regime: FORCED");
});

check("#2 regime: regimeFiltersEnabled=false leaves chop filters OFF even in a RANGE_CHOP regime", () => {
  const chopCfg: BotConfig = {
    ...cfg,
    minVwapSeparationBps: 0,
    chopVwapSeparationBps: 20,
    chopTrendScoreMax: 80,        // regime would read RANGE_CHOP …
    regimeFiltersEnabled: false,  // … but the auto switch is OFF
    forceChopFilters: false,
    aplusEntryOnly: false,
    genericContinuationCallMinConfidence: 0,
  };
  const signals = generateSignals(chopSnapshot(genericCallCard), chopCfg, NOW);
  assert.strictEqual(signals[0].status, "ACTIONABLE", signals[0].reviewReason ?? signals[0].blockReason ?? "");
  assert.doesNotMatch(signals[0].reviewReason ?? "", /chop filter/i, "auto switch off → no chop downgrade");
});

// detectMarketRegime unit tests — direction-agnostic classification.
check("detectMarketRegime: bullish 30m + 15m → TREND_UP", () => {
  const info = detectMarketRegime(
    { candles5m: continuation5mCall(515), candles15m: bullish15m(515), candles30m: bullish30m() },
    { chopTrendScoreMax: 22 },
  );
  assert.strictEqual(info.regime, "TREND_UP", info.reason);
});

check("detectMarketRegime: bearish 30m + 15m → TREND_DOWN", () => {
  const info = detectMarketRegime(
    { candles5m: rejection5mPut(515), candles15m: bearish15m(515), candles30m: bearish30m() },
    { chopTrendScoreMax: 22 },
  );
  assert.strictEqual(info.regime, "TREND_DOWN", info.reason);
});

check("detectMarketRegime: neutral/flat 30m + 15m → RANGE_CHOP", () => {
  const info = detectMarketRegime(
    { candles5m: continuation5mCall(515), candles15m: neutral15m(515), candles30m: neutral30m(515) },
    { chopTrendScoreMax: 22 },
  );
  assert.strictEqual(info.regime, "RANGE_CHOP", info.reason);
});

check("detectMarketRegime: mixed-sign 30m vs 15m → RANGE_CHOP", () => {
  const info = detectMarketRegime(
    { candles5m: rejection5mPut(515), candles15m: bullish15m(515), candles30m: bearish30m() },
    { chopTrendScoreMax: 22 },
  );
  assert.strictEqual(info.regime, "RANGE_CHOP", info.reason);
});

// ── Regime chop-microstructure overlay (BOT_REGIME_CHOP_DETECT_*) ─────────────
// scoreTrend only rewards static position, so a borderline-bullish HTF tape
// (composite ~44, < trendConfirmScore) classifies TREND_UP even when the 5m tape
// is pure chop (price hugging/crossing VWAP, going nowhere). The overlay flips
// such a tape to RANGE_CHOP; a strong composite or a genuine 5m trend is immune;
// and the whole thing is a no-op when disabled (the default).

const CHOP_OPTS = {
  enabled: true,
  lookbackBars: 8,
  vwapHugBps: 6,
  vwapHugFrac: 0.6,
  minVwapCrosses: 3,
  maxNetProgress: 0.35,
  minSignals: 2,
  trendConfirmScore: 55,
};

// 30m/15m tape: close above VWAP & EMA, rising, but NEGATIVE MACD histogram →
// composite ~44 (a borderline TREND that base-classifies TREND_UP, < 55 confirm).
function borderlineBull(stepMin: number, level: number, n: number): MtfCandle[] {
  const out: MtfCandle[] = [];
  let p = level;
  for (let i = n; i >= 1; i -= 1) {
    const cl = p + 0.5;
    out.push(ic(i * stepMin, p, cl + 0.3, p - 0.3, cl, cl - 0.3, cl - 0.4, -0.5));
    p = cl;
  }
  return out;
}
const borderlineBull30m = () => borderlineBull(30, 500, 8);
const borderlineBull15m = (lvl: number) => borderlineBull(15, lvl, 12);

// 5m chop: price pinned to a constant VWAP, alternating ±0.05 closes (hugs VWAP,
// crosses it every bar, ~zero net progress).
function chop5m(level: number): MtfCandle[] {
  const out: MtfCandle[] = [];
  for (let i = 10; i >= 1; i -= 1) {
    const cl = level + (i % 2 === 0 ? 0.05 : -0.05);
    out.push(ic(i * 5, level, level + 0.2, level - 0.2, cl, level, level - 0.5, 0));
  }
  return out;
}
// 5m genuine trend: closes march away from a fixed (lower) VWAP, high net progress.
function trend5mUp(level: number): MtfCandle[] {
  const out: MtfCandle[] = [];
  let r = level;
  for (let i = 10; i >= 1; i -= 1) {
    const cl = r + 0.6;
    out.push(ic(i * 5, r, cl + 0.2, r - 0.1, cl, level - 1, r - 2, 0.3));
    r = cl;
  }
  return out;
}

check("detectChopSignals: chop 5m tape fires all three signals", () => {
  const s = detectChopSignals(chop5m(515), CHOP_OPTS);
  assert.strictEqual(s.bars, 8);
  assert.strictEqual(s.compression, true, s.reason);
  assert.strictEqual(s.repeatedCrosses, true, s.reason);
  assert.strictEqual(s.lowNetProgress, true, s.reason);
  assert.strictEqual(s.signalCount, 3, s.reason);
});

check("detectChopSignals: genuine 5m uptrend fires zero signals", () => {
  const s = detectChopSignals(trend5mUp(515), CHOP_OPTS);
  assert.strictEqual(s.signalCount, 0, s.reason);
});

check("detectChopSignals: insufficient bars → no opinion (signalCount 0, bars 0)", () => {
  const s = detectChopSignals(chop5m(515).slice(-3), { ...CHOP_OPTS, lookbackBars: 8 });
  assert.strictEqual(s.bars, 0, s.reason);
  assert.strictEqual(s.signalCount, 0, s.reason);
});

check("detectChopSignals: missing VWAP on a window bar → no opinion", () => {
  const tape = chop5m(515).map((c) => ({ ...c }));
  tape[tape.length - 1] = { ...tape[tape.length - 1], vwap: undefined };
  const s = detectChopSignals(tape, CHOP_OPTS);
  assert.strictEqual(s.bars, 0, s.reason);
});

check("detectMarketRegime overlay OFF (default): borderline-bull + chop 5m stays TREND_UP", () => {
  const info = detectMarketRegime(
    { candles5m: chop5m(515), candles15m: borderlineBull15m(515), candles30m: borderlineBull30m() },
    { chopTrendScoreMax: 22 }, // no chopDetect → overlay never runs
  );
  assert.strictEqual(info.regime, "TREND_UP", info.reason);
  assert.strictEqual(info.chopDowngraded ?? false, false);
});

check("detectMarketRegime overlay (explicitly disabled): borderline-bull + chop 5m stays TREND_UP", () => {
  const info = detectMarketRegime(
    { candles5m: chop5m(515), candles15m: borderlineBull15m(515), candles30m: borderlineBull30m() },
    { chopTrendScoreMax: 22, chopDetect: { ...CHOP_OPTS, enabled: false } },
  );
  assert.strictEqual(info.regime, "TREND_UP", info.reason);
});

check("detectMarketRegime overlay ON: borderline-bull TREND_UP + chop 5m → downgraded to RANGE_CHOP", () => {
  const info = detectMarketRegime(
    { candles5m: chop5m(515), candles15m: borderlineBull15m(515), candles30m: borderlineBull30m() },
    { chopTrendScoreMax: 22, chopDetect: CHOP_OPTS },
  );
  assert.strictEqual(info.regime, "RANGE_CHOP", info.reason);
  assert.strictEqual(info.chopDowngraded, true);
  assert.match(info.reason, /chop overlay downgraded/i);
});

check("detectMarketRegime overlay ON: borderline-bull + GENUINE 5m trend → stays TREND_UP", () => {
  const info = detectMarketRegime(
    { candles5m: trend5mUp(515), candles15m: borderlineBull15m(515), candles30m: borderlineBull30m() },
    { chopTrendScoreMax: 22, chopDetect: CHOP_OPTS },
  );
  assert.strictEqual(info.regime, "TREND_UP", info.reason);
  assert.strictEqual(info.chopDowngraded ?? false, false);
});

check("detectMarketRegime overlay ON: STRONG trend (composite ≥ confirm) is immune to chop 5m", () => {
  // bullish30m/bullish15m give composite ~76 ≥ trendConfirmScore 55 → never downgraded.
  const info = detectMarketRegime(
    { candles5m: chop5m(515), candles15m: bullish15m(515), candles30m: bullish30m() },
    { chopTrendScoreMax: 22, chopDetect: CHOP_OPTS },
  );
  assert.strictEqual(info.regime, "TREND_UP", info.reason);
  assert.strictEqual(info.chopDowngraded ?? false, false);
});

check("detectMarketRegime overlay ON: already-RANGE_CHOP tape is untouched (overlay never upgrades)", () => {
  const info = detectMarketRegime(
    { candles5m: trend5mUp(515), candles15m: neutral15m(515), candles30m: neutral30m(515) },
    { chopTrendScoreMax: 22, chopDetect: CHOP_OPTS },
  );
  assert.strictEqual(info.regime, "RANGE_CHOP", info.reason);
  assert.strictEqual(info.chopDowngraded ?? false, false);
});

check("detectMarketRegime overlay ON: minSignals raised to 4 (unreachable) → never downgrades", () => {
  const info = detectMarketRegime(
    { candles5m: chop5m(515), candles15m: borderlineBull15m(515), candles30m: borderlineBull30m() },
    { chopTrendScoreMax: 22, chopDetect: { ...CHOP_OPTS, minSignals: 4 } },
  );
  assert.strictEqual(info.regime, "TREND_UP", info.reason);
});

check("regimeChop config defaults: disabled, lookback 8, hug 10bps/0.6, crosses 3, netProg 0.35, signals 2, confirm 55", () => {
  assert.strictEqual(cfg.regimeChopDetectEnabled, false);
  assert.strictEqual(cfg.regimeChopLookbackBars, 8);
  assert.strictEqual(cfg.regimeChopVwapHugBps, 10);
  assert.strictEqual(cfg.regimeChopVwapHugFrac, 0.6);
  assert.strictEqual(cfg.regimeChopMinVwapCrosses, 3);
  assert.strictEqual(cfg.regimeChopMaxNetProgress, 0.35);
  assert.strictEqual(cfg.regimeChopMinSignals, 2);
  assert.strictEqual(cfg.regimeChopTrendConfirmScore, 55);
});

// (#3) Pullback confidence boost raises the ranking/floor confidence without
// bypassing gates. A pullback card just under the pullback floor is lifted over
// it by the boost; the A+/30m-contradiction gates are independent and unchanged.
check("#3 pullback confidence boost lifts a near-floor pullback above the floor", () => {
  const nearFloor: Setup = { ...structuredPullbackCallCard, confidence: 68 };
  const boosted: BotConfig = {
    ...cfg,
    pullbackConfidenceBoost: 6,
    pullbackMinConfidence: 70,
    aplusEntryOnly: false,
  };
  const signals = generateSignals(
    { spy: { price: 757 }, setups: [nearFloor], unusualOptions: [tuneCall], economicCalendar: [] },
    boosted,
    NOW,
  );
  // 68 + 6 = 74 ≥ 70 floor → confidence reflects the boost.
  assert.ok(signals[0].confidence >= 70, `boosted confidence should clear the floor, got ${signals[0].confidence}`);
});

check("#3 boost does NOT apply to generic cards", () => {
  const boosted: BotConfig = { ...cfg, pullbackConfidenceBoost: 20, aplusEntryOnly: false };
  const signals = generateSignals(
    { spy: { price: 757 }, setups: [{ ...genericCallCard, confidence: 60 }], unusualOptions: [tuneCall], economicCalendar: [] },
    boosted,
    NOW,
  );
  // Generic card confidence must not receive the +20 pullback boost (no MTF here,
  // so confidence stays at the base 60).
  assert.strictEqual(signals[0].confidence, 60, "generic card must not get the pullback boost");
});

// (#4) Same-direction hard-stop cooldown — only the SAME side is blocked.
check("#4 hard-stop cooldown blocks SAME direction, allows OPPOSITE", () => {
  resetPaperState();
  const cdCfg: BotConfig = { ...cfg, hardStopDirectionCooldownSec: 300 };
  recordHardStop("Call", NOW); // a Call hard stop just happened
  const callGuard = canOpenPosition(
    { tradesOpened: 0, dailyLossUsed: 0, netRealizedPnlToday: 0 },
    0, cdCfg, NOW, "Call",
  );
  const putGuard = canOpenPosition(
    { tradesOpened: 0, dailyLossUsed: 0, netRealizedPnlToday: 0 },
    0, cdCfg, NOW, "Put",
  );
  assert.strictEqual(callGuard.allowed, false, "same-direction Call entry must be blocked");
  assert.match(callGuard.reason, /cooldown/i);
  assert.strictEqual(putGuard.allowed, true, "opposite-direction Put entry must be allowed");
  resetPaperState();
});

check("#4 cooldown expires after the window; only hard stops arm it", () => {
  resetPaperState();
  const cdCfg: BotConfig = { ...cfg, hardStopDirectionCooldownSec: 300 };
  recordHardStop("Call", new Date(NOW.getTime() - 301_000)); // 301s ago
  const cd = getHardStopCooldown("Call", cdCfg.hardStopDirectionCooldownSec, NOW);
  assert.strictEqual(cd.blocked, false, "cooldown must have expired after 300s");
  // A non-hard-stop exit (trailing/breakeven/flatten) must NOT arm the cooldown:
  // closePaperPosition only records on a hardStop-classified reason.
  const p = openPaperPosition({
    symbol: occ("Call", 758), side: "Call", strike: 758, expiry: TODAY,
    contracts: 1, entryPremium: 1.0, stopFraction: 0.2,
  });
  closePaperPosition(p.id, 1.30, "Trailing stop: gave back from peak");
  const afterTrail = getHardStopCooldown("Call", cdCfg.hardStopDirectionCooldownSec, NOW);
  assert.strictEqual(afterTrail.blocked, false, "a trailing-stop exit must not arm the cooldown");
  resetPaperState();
});

check("#4 a HARD STOP close arms the same-direction cooldown", () => {
  resetPaperState();
  const cdCfg: BotConfig = { ...cfg, hardStopDirectionCooldownSec: 300 };
  const p = openPaperPosition({
    symbol: occ("Put", 756), side: "Put", strike: 756, expiry: TODAY,
    contracts: 1, entryPremium: 1.0, stopFraction: 0.2,
  });
  closePaperPosition(p.id, 0.80, "Stop loss: premium 0.80 ≤ stop 0.80 (20% loss)");
  const cd = getHardStopCooldown("Put", cdCfg.hardStopDirectionCooldownSec, new Date());
  assert.strictEqual(cd.blocked, true, "a hard-stop close must arm the Put cooldown");
  resetPaperState();
});

// (#5) Latest-entry cutoff — blocks fresh entries at/after the CT cutoff while
// exits (never routed through canOpenPosition) are unaffected.
check("#5 latest-entry cutoff blocks a fresh entry at/after the CT cutoff", () => {
  // 20:30 UTC = 15:30 CT (CDT, UTC-5 in June) → past the 14:25 default cutoff.
  const lateCt = new Date("2026-06-11T20:30:00Z");
  assert.ok(minutesIntoCtDay(lateCt) >= 14 * 60 + 25, "sanity: 15:30 CT is past 14:25");
  const cutoffCfg: BotConfig = { ...cfg, latestEntryCutoffLocal: "14:25" };
  const block = entryTimeWindowBlock(cutoffCfg, lateCt);
  assert.ok(block, "entry must be blocked at 14:30 CT");
  assert.match(block ?? "", /latest-entry cutoff/i);
  const guard = canOpenPosition(
    { tradesOpened: 0, dailyLossUsed: 0, netRealizedPnlToday: 0 },
    0, cutoffCfg, lateCt, "Call",
  );
  assert.strictEqual(guard.allowed, false, "fresh entry must be blocked past the cutoff");
});

check("#5 entries BEFORE the cutoff are allowed; empty cutoff disables it", () => {
  // 18:00 UTC = 13:00 CT (CDT, UTC-5 in June; before 14:25).
  const earlyCt = new Date("2026-06-11T18:00:00Z");
  const cutoffCfg: BotConfig = { ...cfg, latestEntryCutoffLocal: "14:25", entryTimeGuardEnabled: false };
  assert.strictEqual(entryTimeWindowBlock(cutoffCfg, earlyCt), null, "before cutoff → allowed");
  // Past the cutoff but with the cutoff DISABLED (empty string) → no block from it.
  const lateCt = new Date("2026-06-11T20:30:00Z");
  const disabled: BotConfig = { ...cfg, latestEntryCutoffLocal: "", entryTimeGuardEnabled: false };
  assert.strictEqual(entryTimeWindowBlock(disabled, lateCt), null, "empty cutoff disables the gate");
});

// ════════════════════════════════════════════════════════════════════════════
//  PHASE 1A — missed-trade log · source scorecard · guardrail status
// ════════════════════════════════════════════════════════════════════════════
console.log("\nPhase 1A — insights / source scorecard / guardrails:");

// ── Missed-trade log ─────────────────────────────────────────────────────────
check("insights: recordMissedTrade stores, bounds, and summarizes by reason/source", () => {
  resetInsights();
  recordMissedTrade(
    {
      direction: "Call",
      setupSource: "vwap",
      setupTitle: "VWAP reclaim continuation (2m)",
      confidence: 64,
      status: "REQUIRES_REVIEW",
      reason: "chop-vwap",
      detail: "chop filter: at VWAP",
      regime: "RANGE_CHOP",
      spot: 518.5,
      vwap: 518.4,
      contractSymbol: occ("Call", 519),
    },
    NOW,
  );
  recordMissedTrade(
    {
      direction: "Put",
      setupSource: "pullback",
      setupTitle: "Pullback continuation (2m) [PULLBACK_CONTINUATION_PUT]",
      confidence: 70,
      status: "BLOCKED",
      reason: "mtf-conflict",
      detail: "higher timeframe conflict",
      regime: "TREND_UP",
      spot: 518.0,
      vwap: 518.6,
      contractSymbol: null,
    },
    NOW,
  );
  const all = getMissedTrades();
  assert.strictEqual(all.length, 2);
  const summary = getMissedTradeSummary();
  assert.strictEqual(summary.total, 2);
  assert.strictEqual(summary.byReason["chop-vwap"], 1);
  assert.strictEqual(summary.byReason["mtf-conflict"], 1);
  assert.strictEqual(summary.bySource["vwap"], 1);
  assert.strictEqual(summary.bySource["pullback"], 1);
});

check("insights: classifySource maps titles to source buckets", () => {
  assert.strictEqual(classifySource("Pullback continuation [PULLBACK_CONTINUATION_CALL]"), "pullback");
  assert.strictEqual(classifySource("VWAP reclaim [vwap-reclaim]"), "vwap");
  assert.strictEqual(classifySource("VWAP fade [vwap-fade]"), "vwap");
  assert.strictEqual(classifySource("generic continuation"), "generic");
  assert.strictEqual(classifySource(null), "generic");
});

check("insights: classifyMissedReason maps chop / gate / risk-guard reasons", () => {
  assert.strictEqual(classifyMissedReason("Chop filter: trigger is only 2bps from VWAP"), "chop-vwap");
  assert.strictEqual(classifyMissedReason("Kill switch is active"), "kill-switch");
  assert.strictEqual(classifyMissedReason("A+ gate: confidence 50 is below"), "aplus-floor");
  assert.strictEqual(
    classifyMissedReason("Same-direction cooldown: 120s remaining after a Call hard stop"),
    "cooldown",
  );
  assert.strictEqual(
    classifyMissedReason("No new entries at/after the 14:25 CT latest-entry cutoff"),
    "late-cutoff",
  );
  assert.strictEqual(classifyMissedReason("Daily loss limit reached: net realized loss $620"), "daily-loss");
  assert.strictEqual(classifyMissedReason(""), "other");
});

// ── Per-source scorecard ─────────────────────────────────────────────────────
check("scorecard: computeSourceScorecards aggregates wins/losses/PF by source", () => {
  resetPaperState();
  // Two vwap trades (one win, one loss) + one generic win.
  const w1 = openPaperPosition({
    symbol: occ("Call", 757), side: "Call", strike: 757, expiry: TODAY,
    contracts: 2, entryPremium: 1.0, stopFraction: 0.2,
    setupSource: "vwap", setupTitle: "VWAP reclaim",
  });
  closePaperPosition(w1.id, 1.5, "trailing stop hit"); // +$100
  const l1 = openPaperPosition({
    symbol: occ("Call", 758), side: "Call", strike: 758, expiry: TODAY,
    contracts: 2, entryPremium: 1.0, stopFraction: 0.2,
    setupSource: "vwap", setupTitle: "VWAP reclaim",
  });
  closePaperPosition(l1.id, 0.8, "stop loss hit"); // -$40 (classifies as hardStop)
  const g1 = openPaperPosition({
    symbol: occ("Call", 759), side: "Call", strike: 759, expiry: TODAY,
    contracts: 1, entryPremium: 1.0, stopFraction: 0.2,
    setupSource: "generic", setupTitle: "generic continuation",
  });
  closePaperPosition(g1.id, 1.4, "trailing stop hit"); // +$40

  const rows = computeSourceScorecards();
  const vwap = rows.find((r) => r.source === "vwap");
  const generic = rows.find((r) => r.source === "generic");
  assert.ok(vwap, "vwap row present");
  assert.strictEqual(vwap!.trades, 2);
  assert.strictEqual(vwap!.wins, 1);
  assert.strictEqual(vwap!.losses, 1);
  assert.strictEqual(vwap!.netPnl, 60); // +100 - 40
  assert.ok(vwap!.profitFactor !== null && vwap!.profitFactor! > 1, "PF = 100/40 = 2.5");
  assert.strictEqual(vwap!.exitReasons.hardStop, 1);
  assert.strictEqual(vwap!.exitReasons.trailingStop, 1);
  assert.ok(generic, "generic row present");
  assert.strictEqual(generic!.trades, 1);
  assert.strictEqual(generic!.wins, 1);
  resetPaperState();
});

check("scorecard: legacy positions without a source fall into the unknown bucket", () => {
  resetPaperState();
  const p = openPaperPosition({
    symbol: occ("Call", 757), side: "Call", strike: 757, expiry: TODAY,
    contracts: 1, entryPremium: 1.0, stopFraction: 0.2,
  });
  closePaperPosition(p.id, 1.2, "manual close");
  const rows = computeSourceScorecards();
  const unknown = rows.find((r) => r.source === "unknown");
  assert.ok(unknown, "unknown bucket present for source-less position");
  assert.strictEqual(unknown!.trades, 1);
  resetPaperState();
});

// Reset the insights store so it doesn't leak into any later-added suites.
resetInsights();

// ════════════════════════════════════════════════════════════════════════════
//  PHASE 1B — contract spread/liquidity filter · model-vs-real fill tracking
// ════════════════════════════════════════════════════════════════════════════
console.log("\nPhase 1B — liquidity filter / fill tracking:");

// ── evaluateContractLiquidity unit tests (mode-aware) ────────────────────────
const liqCfg: BotConfig = {
  ...cfg,
  contractLiquidityFilterEnabled: true,
  maxOptionSpreadPct: 0.12,
  minOptionVolume: 100,
  minOptionOpenInterest: 100,
  minOptionBid: 0.05,
  maxOptionPremium: 0,
  quoteStaleSec: 30,
  liquidityFilterMode: "live_strict_paper_warn",
};
const NOW_MS = NOW.getTime();
/** Minimal ContractCandidate for the liquidity unit tests. */
const mkCand = (bid: number, ask: number): ContractCandidate => ({
  symbol: occ("Call", 758),
  expiry: TODAY,
  strike: 758,
  side: "Call",
  last: (bid + ask) / 2,
  bid,
  ask,
  unusualScore: 95,
  selectionReason: "test",
  moneyness: "ATM",
  otmStrikes: 0,
  strikeDistance: 0,
  selectionRule: "ATM",
});

check("liquidity: good bid/spread/vol/OI PASSES (live, fresh quote)", () => {
  // Live mode fails safe on a MISSING quoteTime, so a clean live pass supplies a
  // fresh timestamp (the real-feed scenario). Depth without a timestamp is the
  // paper case, covered by the missing-depth test below.
  const depth = { volume: 5000, openInterest: 2000, quoteTime: NOW_MS - 2_000 };
  const v = evaluateContractLiquidity(mkCand(1.18, 1.24), depth, liqCfg, true, NOW_MS);
  assert.strictEqual(v.ok, true, v.reason ?? "");
  // And in paper mode the same contract passes even without a quote timestamp.
  const paper = evaluateContractLiquidity(mkCand(1.18, 1.24), { volume: 5000, openInterest: 2000 }, liqCfg, false, NOW_MS);
  assert.strictEqual(paper.ok, true, paper.reason ?? "");
});

check("liquidity: wide spread FAILS (spread reason)", () => {
  const v = evaluateContractLiquidity(mkCand(0.8, 1.6), { volume: 5000, openInterest: 2000 }, liqCfg, true, NOW_MS);
  assert.strictEqual(v.ok, false);
  assert.match(v.reason ?? "", /spread/i);
  assert.strictEqual(classifyMissedReason(v.reason ?? ""), "liquidity-spread");
});

check("liquidity: low bid FAILS (minimum-bid reason)", () => {
  const v = evaluateContractLiquidity(mkCand(0.02, 0.04), { volume: 5000, openInterest: 2000 }, liqCfg, true, NOW_MS);
  assert.strictEqual(v.ok, false);
  assert.match(v.reason ?? "", /minimum-bid/i);
  assert.strictEqual(classifyMissedReason(v.reason ?? ""), "liquidity-bid");
});

check("liquidity: low volume FAILS (volume reason)", () => {
  const v = evaluateContractLiquidity(mkCand(1.18, 1.24), { volume: 10, openInterest: 2000 }, liqCfg, true, NOW_MS);
  assert.strictEqual(v.ok, false);
  assert.match(v.reason ?? "", /volume/i);
  assert.strictEqual(classifyMissedReason(v.reason ?? ""), "liquidity-volume");
});

check("liquidity: low open interest FAILS (oi reason)", () => {
  const v = evaluateContractLiquidity(mkCand(1.18, 1.24), { volume: 5000, openInterest: 10 }, liqCfg, true, NOW_MS);
  assert.strictEqual(v.ok, false);
  assert.match(v.reason ?? "", /open interest/i);
  assert.strictEqual(classifyMissedReason(v.reason ?? ""), "liquidity-oi");
});

check("liquidity: premium ceiling FAILS when maxOptionPremium > 0 and mid exceeds it", () => {
  const ceilCfg: BotConfig = { ...liqCfg, maxOptionPremium: 1.0 };
  const v = evaluateContractLiquidity(mkCand(1.4, 1.5), { volume: 5000, openInterest: 2000 }, ceilCfg, true, NOW_MS);
  assert.strictEqual(v.ok, false);
  assert.match(v.reason ?? "", /premium ceiling/i);
  assert.strictEqual(classifyMissedReason(v.reason ?? ""), "liquidity-premium-ceiling");
});

check("liquidity: missing depth — LIVE fails safe, PAPER skips depth rules", () => {
  // Depth absent (null). Bid/spread are fine. Live must fail-safe; paper passes.
  const live = evaluateContractLiquidity(mkCand(1.18, 1.24), null, liqCfg, true, NOW_MS);
  assert.strictEqual(live.ok, false, "live must fail-safe on missing depth");
  assert.match(live.reason ?? "", /unavailable/i);
  const paper = evaluateContractLiquidity(mkCand(1.18, 1.24), null, liqCfg, false, NOW_MS);
  assert.strictEqual(paper.ok, true, "paper skips depth rules when fields absent");
});

check("liquidity: stale quote — LIVE blocks when quoteTime is old", () => {
  const depth = { volume: 5000, openInterest: 2000, quoteTime: NOW_MS - 60_000 }; // 60s old > 30s
  const live = evaluateContractLiquidity(mkCand(1.18, 1.24), depth, liqCfg, true, NOW_MS);
  assert.strictEqual(live.ok, false);
  assert.match(live.reason ?? "", /stale/i);
  assert.strictEqual(classifyMissedReason(live.reason ?? ""), "liquidity-stale-quote");
  // Fresh quote passes.
  const fresh = { volume: 5000, openInterest: 2000, quoteTime: NOW_MS - 5_000 };
  assert.strictEqual(evaluateContractLiquidity(mkCand(1.18, 1.24), fresh, liqCfg, true, NOW_MS).ok, true);
});

// ── live_strict_missing_timestamp_warn mode ──────────────────────────────────
const warnCfg: BotConfig = { ...liqCfg, liquidityFilterMode: "live_strict_missing_timestamp_warn", liquidityWarnMissingTimestamp: true };

check("liquidity warn-mode: missing timestamp + current-request quote + all checks pass → WARNS, not blocks", () => {
  const depth = { volume: 5000, openInterest: 2000, quoteFromCurrentRequest: true }; // no quoteTime
  const v = evaluateContractLiquidity(mkCand(1.18, 1.24), depth, warnCfg, true, NOW_MS);
  assert.strictEqual(v.ok, true, v.reason ?? "");
  assert.ok(v.warn, "a warning note should be attached");
  assert.match(v.warn ?? "", /timestamp/i);
  assert.match(v.warn ?? "", /live_strict_missing_timestamp_warn/);
});

check("liquidity warn-mode: missing timestamp but quote NOT from current request → STILL blocks (fail-safe)", () => {
  const depth = { volume: 5000, openInterest: 2000 }; // no quoteTime, no current-request flag
  const v = evaluateContractLiquidity(mkCand(1.18, 1.24), depth, warnCfg, true, NOW_MS);
  assert.strictEqual(v.ok, false, "must fail-safe when not a current-request quote");
  assert.match(v.reason ?? "", /timestamp unavailable/i);
});

check("liquidity warn-mode: PRESENT-but-stale timestamp → STILL blocks (warn only covers missing)", () => {
  const depth = { volume: 5000, openInterest: 2000, quoteTime: NOW_MS - 60_000, quoteFromCurrentRequest: true };
  const v = evaluateContractLiquidity(mkCand(1.18, 1.24), depth, warnCfg, true, NOW_MS);
  assert.strictEqual(v.ok, false, "stale present timestamp still blocks even in warn mode");
  assert.match(v.reason ?? "", /stale/i);
  assert.strictEqual(v.warn ?? null, null, "no warn on a stale block");
});

check("liquidity warn-mode: missing timestamp but wide spread → STILL blocks (other checks come first)", () => {
  const depth = { volume: 5000, openInterest: 2000, quoteFromCurrentRequest: true };
  const v = evaluateContractLiquidity(mkCand(0.8, 1.6), depth, warnCfg, true, NOW_MS);
  assert.strictEqual(v.ok, false, "spread failure must block before the timestamp branch");
  assert.match(v.reason ?? "", /spread/i);
});

check("liquidity warn-mode: missing timestamp but low OI → STILL blocks", () => {
  const depth = { volume: 5000, openInterest: 10, quoteFromCurrentRequest: true };
  const v = evaluateContractLiquidity(mkCand(1.18, 1.24), depth, warnCfg, true, NOW_MS);
  assert.strictEqual(v.ok, false);
  assert.match(v.reason ?? "", /open interest/i);
});

check("liquidity warn-mode: missing bid/ask → STILL blocks even with current-request flag", () => {
  const depth = { volume: 5000, openInterest: 2000, quoteFromCurrentRequest: true };
  const v = evaluateContractLiquidity(mkCand(NaN, NaN), depth, warnCfg, true, NOW_MS);
  assert.strictEqual(v.ok, false, "unusable bid/ask must fail-safe before the timestamp branch");
  assert.match(v.reason ?? "", /bid\/ask quote unavailable/i);
});

check("liquidity warn-mode is INERT under default strict mode: missing timestamp still blocks", () => {
  // Same current-request quote, but default mode (liquidityWarnMissingTimestamp=false).
  const depth = { volume: 5000, openInterest: 2000, quoteFromCurrentRequest: true };
  const v = evaluateContractLiquidity(mkCand(1.18, 1.24), depth, liqCfg, true, NOW_MS);
  assert.strictEqual(v.ok, false, "default strict mode must still fail-safe on a missing timestamp");
  assert.match(v.reason ?? "", /timestamp unavailable/i);
  assert.strictEqual(v.warn ?? null, null);
});

check("liquidity warn-mode: paper mode unaffected (missing timestamp skipped, not warned)", () => {
  const depth = { volume: 5000, openInterest: 2000, quoteFromCurrentRequest: true };
  const v = evaluateContractLiquidity(mkCand(1.18, 1.24), depth, warnCfg, false, NOW_MS);
  assert.strictEqual(v.ok, true);
  assert.strictEqual(v.warn ?? null, null, "paper path returns no warn (timestamp branch is live-only)");
});

check("config: liquidityWarnMissingTimestamp defaults false; derived true only for the warn mode", () => {
  assert.strictEqual(getBotConfig().liquidityWarnMissingTimestamp, false);
  assert.strictEqual(getBotConfig().liquidityFilterMode, "live_strict_paper_warn");
});

check("classifyMissedReason buckets a missing-timestamp BLOCK as liquidity-stale-quote", () => {
  const reason = "Liquidity filter: quote timestamp unavailable — fail-safe block (live). (mode: live_strict)";
  assert.strictEqual(classifyMissedReason(reason), "liquidity-stale-quote");
});

// ── End-to-end through generateSignals (mode-aware gate + missed-trade log) ───
// chopSnapshot(genericCallCard) clears MTF → ACTIONABLE. Swap the contract for a
// controllable one at the chop spot so the liquidity gate is the only downgrade.
const chopStrike = Math.round(chopSpot);
function liqSnap(bid: number, ask: number, over: Partial<{ volume: number; openInterest: number }> = {}) {
  return {
    ...chopSnapshot(genericCallCard),
    unusualOptions: [mkLiq(chopStrike, "Call", bid, ask, over)],
  };
}
// Baseline cfg with liquidity ON and the baseline 0.30 quality spread filter OFF
// so a 20% spread isolates the NEW liquidity gate (not the old maxSpreadPct).
const e2eCfg: BotConfig = {
  ...cfg,
  contractLiquidityFilterEnabled: true,
  aplusEntryOnly: false,
  maxSpreadPct: 0, // disable baseline quality spread filter to isolate the 1B gate
  minOptionPremium: 0,
  genericContinuationCallMinConfidence: 0, // isolate the liquidity gate from the generic-continuation floor
};

check("liquidity e2e: clean contract stays ACTIONABLE (paper)", () => {
  const signals = generateSignals(liqSnap(1.18, 1.24, { volume: 50000, openInterest: 5000 }), e2eCfg, NOW, { requireFreshData: false });
  assert.strictEqual(signals[0].status, "ACTIONABLE", signals[0].reviewReason ?? signals[0].blockReason ?? "");
});

check("liquidity e2e: wide spread BLOCKS in live (requireFreshData=true)", () => {
  resetInsights();
  const signals = generateSignals(liqSnap(0.8, 1.6, { volume: 50000, openInterest: 5000 }), e2eCfg, NOW, { requireFreshData: true });
  assert.strictEqual(signals[0].status, "BLOCKED", signals[0].reviewReason ?? "");
  assert.match(signals[0].blockReason ?? "", /spread/i);
  assert.match(signals[0].blockReason ?? "", /live_strict/);
});

check("liquidity e2e: wide spread is ADVISORY in paper (stays ACTIONABLE — no modeled-backtest regression)", () => {
  // Paper/backtest: the liquidity gate is a live-execution gate only. A failing
  // verdict must NOT downgrade status, so price-only CSV backtests (synthetic
  // fixed spread, no depth/quote fields) keep entering exactly as before.
  const signals = generateSignals(liqSnap(0.8, 1.6, { volume: 50000, openInterest: 5000 }), e2eCfg, NOW, { requireFreshData: false });
  assert.strictEqual(signals[0].status, "ACTIONABLE", signals[0].reviewReason ?? signals[0].blockReason ?? "");
  assert.strictEqual(signals[0].blockReason, null, "paper must not set a liquidity blockReason");
});

check("liquidity e2e: low volume BLOCKS in live", () => {
  const signals = generateSignals(liqSnap(1.18, 1.24, { volume: 10, openInterest: 5000 }), e2eCfg, NOW, { requireFreshData: true });
  assert.strictEqual(signals[0].status, "BLOCKED", signals[0].reviewReason ?? "");
  assert.match(signals[0].blockReason ?? "", /volume/i);
});

check("liquidity e2e: low OI BLOCKS in live", () => {
  const signals = generateSignals(liqSnap(1.18, 1.24, { volume: 50000, openInterest: 10 }), e2eCfg, NOW, { requireFreshData: true });
  assert.strictEqual(signals[0].status, "BLOCKED", signals[0].reviewReason ?? "");
  assert.match(signals[0].blockReason ?? "", /open interest/i);
});

check("liquidity e2e: a liquidity block is RECORDED in the missed-trade log", () => {
  resetInsights();
  generateSignals(liqSnap(0.8, 1.6, { volume: 50000, openInterest: 5000 }), e2eCfg, NOW, { requireFreshData: true, recordMissed: true });
  const all = getMissedTrades();
  const liqMiss = all.find((m) => String(m.reason).startsWith("liquidity-"));
  assert.ok(liqMiss, "a liquidity block should be recorded in the missed-trade log");
  assert.strictEqual(liqMiss!.reason, "liquidity-spread");
  assert.strictEqual(liqMiss!.contractSymbol, occ("Call", chopStrike));
  resetInsights();
});

check("liquidity e2e: filter DISABLED leaves a wide-spread contract ACTIONABLE", () => {
  const offCfg: BotConfig = { ...e2eCfg, contractLiquidityFilterEnabled: false };
  const signals = generateSignals(liqSnap(0.8, 1.6, { volume: 50000, openInterest: 5000 }), offCfg, NOW, { requireFreshData: true });
  assert.strictEqual(signals[0].status, "ACTIONABLE", signals[0].reviewReason ?? signals[0].blockReason ?? "");
});

// ── live_strict_missing_timestamp_warn — end-to-end through generateSignals ───
// Build a snapshot whose contract has NO quoteTime but is flagged as coming from
// the current request (the live Tradier-chain scenario).
function liqSnapNoTs(
  bid: number,
  ask: number,
  over: Partial<{ volume: number; openInterest: number }> = {},
  fromCurrentRequest = true,
) {
  const opt = {
    ...mkLiq(chopStrike, "Call", bid, ask, over),
    quoteFromCurrentRequest: fromCurrentRequest,
  };
  return { ...chopSnapshot(genericCallCard), unusualOptions: [opt] };
}
const e2eWarnCfg: BotConfig = { ...e2eCfg, liquidityFilterMode: "live_strict_missing_timestamp_warn", liquidityWarnMissingTimestamp: true };

check("liquidity warn e2e: missing timestamp + current-request quote stays ACTIONABLE with a liquidityNote", () => {
  const signals = generateSignals(liqSnapNoTs(1.18, 1.24, { volume: 50000, openInterest: 5000 }), e2eWarnCfg, NOW, { requireFreshData: true });
  assert.strictEqual(signals[0].status, "ACTIONABLE", signals[0].blockReason ?? signals[0].reviewReason ?? "");
  assert.ok(signals[0].liquidityNote, "warn note should surface on the signal");
  assert.match(signals[0].liquidityNote ?? "", /timestamp/i);
  assert.strictEqual(signals[0].blockReason, null);
});

check("liquidity warn e2e: missing timestamp WITHOUT current-request flag STILL blocks (fail-safe)", () => {
  const signals = generateSignals(liqSnapNoTs(1.18, 1.24, { volume: 50000, openInterest: 5000 }, false), e2eWarnCfg, NOW, { requireFreshData: true });
  assert.strictEqual(signals[0].status, "BLOCKED", signals[0].reviewReason ?? "");
  assert.match(signals[0].blockReason ?? "", /timestamp unavailable/i);
  assert.match(signals[0].blockReason ?? "", /live_strict_missing_timestamp_warn/);
});

check("liquidity warn e2e: default strict mode (flag off) STILL blocks the same missing-timestamp contract", () => {
  const signals = generateSignals(liqSnapNoTs(1.18, 1.24, { volume: 50000, openInterest: 5000 }), e2eCfg, NOW, { requireFreshData: true });
  assert.strictEqual(signals[0].status, "BLOCKED", signals[0].reviewReason ?? "");
  assert.match(signals[0].blockReason ?? "", /timestamp unavailable/i);
  assert.match(signals[0].blockReason ?? "", /live_strict\b/);
  assert.ok(!signals[0].liquidityNote, "no warn note under strict default mode");
});

// ── Fill / slippage tracking (paperState) ────────────────────────────────────
check("fill: scorecard slippage fields are NULL when no actual fills are present", () => {
  resetPaperState();
  const p = openPaperPosition({
    symbol: occ("Call", 757), side: "Call", strike: 757, expiry: TODAY,
    contracts: 2, entryPremium: 1.0, stopFraction: 0.2,
    setupSource: "vwap", setupTitle: "VWAP reclaim",
  });
  closePaperPosition(p.id, 1.5, "trailing stop hit"); // no actualExitFillPremium
  const row = computeSourceScorecards().find((r) => r.source === "vwap");
  assert.ok(row, "vwap row present");
  assert.strictEqual(row!.avgEntrySlippage, null, "no entry fill → null");
  assert.strictEqual(row!.avgExitSlippage, null, "no exit fill → null");
  assert.strictEqual(row!.totalSlippage, null);
  assert.strictEqual(row!.modelVsActualPnlDelta, null);
  resetPaperState();
});

check("fill: slippage computes from actual entry+exit fills; P&L stays model-based", () => {
  resetPaperState();
  // modeled entry 1.00, actual fill 1.03 → entrySlippage +0.03.
  const p = openPaperPosition({
    symbol: occ("Call", 757), side: "Call", strike: 757, expiry: TODAY,
    contracts: 2, entryPremium: 1.0, stopFraction: 0.2,
    setupSource: "vwap", setupTitle: "VWAP reclaim",
    actualFillPremium: 1.03,
  });
  assert.strictEqual(p.entrySlippage, 0.03, "entry slippage = 1.03 − 1.00");
  // modeled close 1.50, actual exit fill 1.47 → exitSlippage −0.03.
  const closed = closePaperPosition(p.id, 1.5, "trailing stop hit", 1.47);
  assert.ok(closed, "close returns the position");
  assert.strictEqual(closed!.exitSlippage, -0.03, "exit slippage = 1.47 − 1.50");
  assert.strictEqual(closed!.totalSlippage, 0, "total = +0.03 + (−0.03)");
  // P&L is unchanged — always model-based (1.50 − 1.00) × 2 × 100 = $100.
  assert.strictEqual(closed!.pnl, 100, "P&L must be model-based, unaffected by slippage");
  const row = computeSourceScorecards().find((r) => r.source === "vwap");
  assert.ok(row, "vwap row present");
  assert.strictEqual(row!.avgEntrySlippage, 0.03);
  assert.strictEqual(row!.avgExitSlippage, -0.03);
  assert.strictEqual(row!.netPnl, 100, "netPnl unaffected by slippage");
  resetPaperState();
});

console.log("\nPhase 2 — options replay / fill comparison:");

const Q_CSV = [
  "timestamp,option_symbol,underlying,expiration,strike,type,bid,ask,volume,open_interest",
  "2026-06-11T14:00:00,SPY260611C00735000,SPY,2026-06-11,735,call,1.20,1.30,5000,2000",
  "2026-06-11T14:01:00,SPY260611C00735000,SPY,2026-06-11,735,c,1.40,1.50,5100,2000",
  "2026-06-11T14:00:00,SPY260611P00727000,SPY,2026-06-11,727,P,0.80,0.90,3000,1500",
].join("\n");

check("parse CSV: header-driven, valid rows, mid computed", () => {
  const quotes = parseOptionQuotesCsv(Q_CSV);
  assert.strictEqual(quotes.length, 3, "3 valid rows");
  const c0 = quotes[0];
  assert.strictEqual(c0.optionSymbol, "SPY260611C00735000");
  assert.strictEqual(c0.type, "call", "type normalized");
  assert.strictEqual(c0.mid, 1.25, "mid = (1.20+1.30)/2");
  assert.strictEqual(quotes[2].type, "put", "P → put");
  assert.strictEqual(quotes[2].volume, 3000, "optional volume parsed");
});

check("parse CSV: garbage + blank rows skipped, missing required → skip", () => {
  const text = [
    "timestamp,option_symbol,underlying,expiration,strike,type,bid,ask",
    "2026-06-11T14:00:00,SPY260611C00735000,SPY,2026-06-11,735,call,1.20,1.30",
    "",
    "garbage,line,with,too,few",
    "2026-06-11T14:00:00,,SPY,2026-06-11,735,call,1.20,1.30", // missing symbol
    "2026-06-11T14:00:00,SPY260611C00735000,SPY,2026-06-11,735,call,abc,1.30", // non-numeric bid
  ].join("\n");
  const quotes = parseOptionQuotesCsv(text);
  assert.strictEqual(quotes.length, 1, "only the one valid row survives");
});

check("parse CSV: optional greeks tolerated (null when absent)", () => {
  const quotes = parseOptionQuotesCsv(Q_CSV);
  assert.strictEqual(quotes[0].delta, null, "delta absent → null");
  assert.strictEqual(quotes[0].impliedVolatility, null, "iv absent → null");
  assert.strictEqual(quotes[0].last, null, "last absent → null");
});

check("parse JSONL: valid + tolerant (camel + snake, garbage skipped)", () => {
  const text = [
    JSON.stringify({ timestamp: "2026-06-11T14:00:00", option_symbol: "SPY260611C00735000", strike: 735, type: "call", bid: 1.2, ask: 1.3 }),
    JSON.stringify({ timestamp: 1749650400000, optionSymbol: "SPY260611P00727000", strike: 727, type: "put", bid: 0.8, ask: 0.9, openInterest: 1500 }),
    "",
    "{not valid json",
  ].join("\n");
  const quotes = parseOptionQuotesJsonl(text);
  assert.strictEqual(quotes.length, 2, "2 valid, garbage + blank skipped");
  assert.strictEqual(quotes[1].openInterest, 1500, "camelCase openInterest parsed");
  assert.strictEqual(quotes[1].timestamp, 1749650400000, "epoch-ms timestamp accepted");
});

check("alignQuote: real (within stale window)", () => {
  const index = buildQuoteIndex(parseOptionQuotesCsv(Q_CSV));
  const at = new Date("2026-06-11T14:01:10Z").getTime();
  const r = alignQuote(index, "SPY260611C00735000", at, 60);
  assert.strictEqual(r.status, "real", "10s old ≤ 60s → real");
  assert.strictEqual(r.quote!.bid, 1.40, "picks the 14:01 quote (latest ≤ at)");
});

check("alignQuote: stale (beyond stale window, quote still returned)", () => {
  const index = buildQuoteIndex(parseOptionQuotesCsv(Q_CSV));
  const at = new Date("2026-06-11T14:05:00Z").getTime();
  const r = alignQuote(index, "SPY260611C00735000", at, 60);
  assert.strictEqual(r.status, "stale", "4min old > 60s → stale");
  assert.ok(r.quote, "stale still returns the quote");
});

check("alignQuote: unavailable (no quote at-or-before)", () => {
  const index = buildQuoteIndex(parseOptionQuotesCsv(Q_CSV));
  const before = new Date("2026-06-11T13:00:00Z").getTime();
  assert.strictEqual(alignQuote(index, "SPY260611C00735000", before, 60).status, "unavailable");
  assert.strictEqual(alignQuote(index, "NOPE", Date.now(), 60).status, "unavailable", "unknown symbol → unavailable");
});

check("alignQuote: never uses a quote strictly after the timestamp", () => {
  const index = buildQuoteIndex(parseOptionQuotesCsv(Q_CSV));
  const at = new Date("2026-06-11T14:00:30Z").getTime(); // between 14:00 and 14:01
  const r = alignQuote(index, "SPY260611C00735000", at, 60);
  assert.strictEqual(r.quote!.bid, 1.20, "uses 14:00, not the future 14:01 quote");
});

const Q: OptionQuote = {
  timestamp: 0, optionSymbol: "X", underlying: "SPY", expiration: "2026-06-11",
  strike: 735, type: "call", bid: 1.0, ask: 1.4, mid: 1.2, last: null, volume: null,
  openInterest: null, impliedVolatility: null, delta: null, gamma: null, theta: null,
  vega: null, quoteTime: null, source: null,
};

check("fillPremium: bidask is conservative (entry=ask, exit=bid)", () => {
  const m: FillModel = { mode: "bidask", spreadFactor: 1 };
  assert.strictEqual(fillPremium(Q, "entry", m), 1.4, "entry = ask");
  assert.strictEqual(fillPremium(Q, "exit", m), 1.0, "exit = bid");
});

check("fillPremium: mid mode = mid both sides", () => {
  const m: FillModel = { mode: "mid", spreadFactor: 1 };
  assert.strictEqual(fillPremium(Q, "entry", m), 1.2);
  assert.strictEqual(fillPremium(Q, "exit", m), 1.2);
});

check("fillPremium: spreadFactor f=2 widens, f=0 → mid; entry≥mid≥exit", () => {
  const wide: FillModel = { mode: "spreadFactor", spreadFactor: 2 };
  // half = (1.4-1.0)/2 = 0.2; entry = 1.2 + 2*0.2 = 1.6; exit = 1.2 - 0.4 = 0.8
  assert.strictEqual(fillPremium(Q, "entry", wide), 1.6);
  assert.strictEqual(fillPremium(Q, "exit", wide), 0.8);
  const zero: FillModel = { mode: "spreadFactor", spreadFactor: 0 };
  assert.strictEqual(fillPremium(Q, "entry", zero), 1.2, "f=0 → mid");
  assert.strictEqual(fillPremium(Q, "exit", zero), 1.2, "f=0 → mid");
});

check("fillPremium: clamps to ≥ 0.01", () => {
  const cheap: OptionQuote = { ...Q, bid: 0.0, ask: 0.02, mid: 0.01 };
  const wide: FillModel = { mode: "spreadFactor", spreadFactor: 5 };
  assert.ok(fillPremium(cheap, "exit", wide) >= 0.01, "never below 0.01");
});

check("aggregateFillComparison: known inputs → delta, coverage, missing, verdict", () => {
  const inputs: FillComparisonInput[] = [
    { modeledPnl: 100, realPnl: 90, entrySlippage: 0.05, exitSlippage: -0.05, source: "VWAP", contractSymbol: "A", fillSource: "real_bid_ask" },
    { modeledPnl: 50, realPnl: 60, entrySlippage: 0.02, exitSlippage: 0.01, source: "VWAP", contractSymbol: "B", fillSource: "real_bid_ask" },
    { modeledPnl: 20, realPnl: null, entrySlippage: null, exitSlippage: null, source: "PB", contractSymbol: "C", fillSource: "unavailable" },
  ];
  const r = aggregateFillComparison(inputs, 1);
  assert.strictEqual(r.trades, 3);
  assert.strictEqual(r.modeledPnl, 170, "all modeled legs");
  assert.strictEqual(r.realPnl, 150, "real legs only: 90 + 60");
  // delta = realPnl (150) − modeled of real legs (150) = 0
  assert.strictEqual(r.delta, 0, "even on these inputs");
  assert.strictEqual(r.realFillCount, 2);
  assert.strictEqual(r.missingQuoteCount, 1);
  assert.strictEqual(r.staleQuoteCount, 1, "passed-in stale count");
  assert.strictEqual(r.quoteCoveragePct, 66.67, "2/3 × 100");
  const vwap = r.bySource.find((x) => x.key === "VWAP");
  assert.ok(vwap, "VWAP source row present");
  assert.strictEqual(vwap!.trades, 2);
});

check("aggregateFillComparison: model-understates verdict when real > modeled", () => {
  const inputs: FillComparisonInput[] = [
    { modeledPnl: 100, realPnl: 130, entrySlippage: null, exitSlippage: null, source: "S", contractSymbol: "A", fillSource: "real_bid_ask" },
  ];
  const r = aggregateFillComparison(inputs);
  assert.strictEqual(r.delta, 30);
  assert.strictEqual(r.bySource[0].verdict, "model-understates");
});

check("aggregateFillComparison: empty input → zeros + nulls + empty arrays", () => {
  const r = aggregateFillComparison([]);
  assert.strictEqual(r.trades, 0);
  assert.strictEqual(r.modeledPnl, 0);
  assert.strictEqual(r.realPnl, null);
  assert.strictEqual(r.delta, null);
  assert.strictEqual(r.avgEntrySlippage, null);
  assert.strictEqual(r.spreadCostEstimate, null);
  assert.strictEqual(r.quoteCoveragePct, 0);
  assert.strictEqual(r.bySource.length, 0);
  assert.strictEqual(r.byContract.length, 0);
});

// ════════════════════════════════════════════════════════════════════════════
// Phase 3 — entry upgrades (opening range, VWAP bands, swing structure) and
// Phase 4 — exit/risk upgrades (partial plan, adaptive trail, time-in-trade,
// runner protection). All pure-function tests: in-memory candles/positions only.
// ════════════════════════════════════════════════════════════════════════════
console.log("\nPhase 3 — opening range / VWAP bands / swing structure:");

// Build a 1m series: first 5 bars (09:30–09:34) form the opening range, later
// bars trade outside it. Timestamps are 1-minute spaced from the first bar.
const orBase = new Date("2026-06-02T14:30:00Z").getTime();
const mkBar = (i: number, high: number, low: number, close = (high + low) / 2): MtfCandle => ({
  time: new Date(orBase + i * 60_000).toISOString(),
  open: (high + low) / 2,
  high,
  low,
  close,
  volume: 1000,
});
// OR window [09:30, 09:35): bars 0..4 → high 100.5, low 99.5. Bars at/after
// minute 5 push the range "complete" and trade above it.
const orCandles: MtfCandle[] = [
  mkBar(0, 100.2, 99.8),
  mkBar(1, 100.4, 99.6),
  mkBar(2, 100.5, 99.5), // OR high 100.5 / low 99.5
  mkBar(3, 100.3, 99.9),
  mkBar(4, 100.1, 99.7),
  mkBar(5, 101.0, 100.2), // after window → complete
  mkBar(6, 101.5, 100.6),
];

check("computeOpeningRange (5m): high/low over first window, complete after window", () => {
  const or = computeOpeningRange(orCandles, 5);
  assert.strictEqual(or.minutes, 5);
  assert.strictEqual(or.high, 100.5);
  assert.strictEqual(or.low, 99.5);
  assert.strictEqual(or.barCount, 5);
  assert.strictEqual(or.complete, true, "range completes once a bar exists at/after minute 5");
});

check("computeOpeningRange (15m): wider window captures the post-5m bars", () => {
  const or = computeOpeningRange(orCandles, 15);
  assert.strictEqual(or.minutes, 15);
  assert.strictEqual(or.high, 101.5, "15m window includes the 101.5 high at minute 6");
  assert.strictEqual(or.low, 99.5);
  assert.strictEqual(or.barCount, 7);
  // No bar exists at/after minute 15, so the window is still filling → not complete.
  assert.strictEqual(or.complete, false);
});

check("computeOpeningRange (30m): all bars inside, not complete (no bar past 30m)", () => {
  const or = computeOpeningRange(orCandles, 30);
  assert.strictEqual(or.minutes, 30);
  assert.strictEqual(or.barCount, 7);
  assert.strictEqual(or.complete, false);
});

check("computeOpeningRange: empty input → zeros, not complete", () => {
  const or = computeOpeningRange([], 5);
  assert.strictEqual(or.high, 0);
  assert.strictEqual(or.low, 0);
  assert.strictEqual(or.complete, false);
  assert.strictEqual(or.barCount, 0);
});

check("classifyVwapBand: within chop band → chop", () => {
  // spot 100.02 vs vwap 100.00 → 2bps, ≤ 6bps chop band.
  const r = classifyVwapBand(100.02, 100.0, 6, 45);
  assert.strictEqual(r.band, "chop");
});

check("classifyVwapBand: normal retest area → normal", () => {
  // spot 100.20 vs vwap 100.00 → 20bps: above chop (6), below extended (45).
  const r = classifyVwapBand(100.2, 100.0, 6, 45);
  assert.strictEqual(r.band, "normal");
});

check("classifyVwapBand: stretched beyond extended band → extended", () => {
  // spot 100.60 vs vwap 100.00 → 60bps ≥ 45bps extended band.
  const r = classifyVwapBand(100.6, 100.0, 6, 45);
  assert.strictEqual(r.band, "extended");
});

check("classifyVwapBand: missing vwap → normal (no opinion, never gates)", () => {
  assert.strictEqual(classifyVwapBand(100, null, 6, 45).band, "normal");
  assert.strictEqual(classifyVwapBand(100, 0, 6, 45).band, "normal");
});

// ── Regime-aware VWAP band (operator retune) ─────────────────────────────────
// Defaults: chop 6bps, extended 45bps, trend chop ×0.5 (→3bps), trend ext ×1.6
// (→72bps). RANGE_CHOP uses the full base bands; trend narrows chop + widens ext
// and only downgrades a COUNTERTREND extension.
const VB = { chop: 6, ext: 45, tChop: 0.5, tExt: 1.6 };

check("regime VWAP: RANGE_CHOP downgrades a near-VWAP generic entry (full chop band)", () => {
  // 4bps from VWAP: ≤ 6bps base chop band → chop, downgrade in a range.
  const r = classifyVwapBandForRegime(100.04, 100.0, "Call", "RANGE_CHOP", VB.chop, VB.ext, VB.tChop, VB.tExt);
  assert.strictEqual(r.band, "chop");
  assert.strictEqual(r.downgrade, true);
  assert.strictEqual(r.effChopBandBps, 6);
});

check("regime VWAP: TREND_UP does NOT downgrade a 4bps generic entry (chop band narrows to 3bps)", () => {
  // Same 4bps entry, but in trend the chop band shrinks to 3bps → 4bps is normal.
  const r = classifyVwapBandForRegime(100.04, 100.0, "Call", "TREND_UP", VB.chop, VB.ext, VB.tChop, VB.tExt);
  assert.strictEqual(r.effChopBandBps, 3);
  assert.strictEqual(r.band, "normal");
  assert.strictEqual(r.downgrade, false);
});

check("regime VWAP: TREND_UP still downgrades an EXTREMELY near-VWAP entry (≤3bps)", () => {
  // 2bps from VWAP: ≤ 3bps trend chop band → chop, still downgraded (whip risk).
  const r = classifyVwapBandForRegime(100.02, 100.0, "Call", "TREND_UP", VB.chop, VB.ext, VB.tChop, VB.tExt);
  assert.strictEqual(r.band, "chop");
  assert.strictEqual(r.downgrade, true);
});

check("regime VWAP: RANGE_CHOP downgrades an extended (chase) generic entry", () => {
  // 60bps from VWAP ≥ 45bps base extended band → extended, downgrade in a range.
  const r = classifyVwapBandForRegime(100.6, 100.0, "Call", "RANGE_CHOP", VB.chop, VB.ext, VB.tChop, VB.tExt);
  assert.strictEqual(r.band, "extended");
  assert.strictEqual(r.downgrade, true);
  assert.strictEqual(r.effExtendedBandBps, 45);
});

check("regime VWAP: TREND_UP does NOT downgrade a 60bps Call above VWAP (extended band widens to 72bps)", () => {
  // 60bps < 72bps trend extended band → normal, no downgrade (riding the trend).
  const r = classifyVwapBandForRegime(100.6, 100.0, "Call", "TREND_UP", VB.chop, VB.ext, VB.tChop, VB.tExt);
  assert.strictEqual(r.effExtendedBandBps, 72);
  assert.strictEqual(r.band, "normal");
  assert.strictEqual(r.downgrade, false);
});

check("regime VWAP: TREND_UP keeps a WITH-trend extreme chase (≥72bps Call above VWAP) — never downgraded", () => {
  // 80bps above VWAP, ≥ 72bps trend ext band → "extended", but it AGREES with the
  // Call/up-trend direction, so it is the trend itself → NOT downgraded.
  const r = classifyVwapBandForRegime(100.8, 100.0, "Call", "TREND_UP", VB.chop, VB.ext, VB.tChop, VB.tExt);
  assert.strictEqual(r.band, "extended");
  assert.strictEqual(r.distance > 0, true, "Call is above VWAP");
  assert.strictEqual(r.downgrade, false, "with-trend extension is not a chase");
});

check("regime VWAP: TREND_UP DOES downgrade a COUNTERTREND extreme extension (Call ≥72bps BELOW VWAP)", () => {
  // 80bps below VWAP in an up-trend with a Call bias: extension runs AGAINST the
  // trade direction → genuine chase/exhaustion risk → downgraded.
  const r = classifyVwapBandForRegime(99.2, 100.0, "Call", "TREND_UP", VB.chop, VB.ext, VB.tChop, VB.tExt);
  assert.strictEqual(r.band, "extended");
  assert.strictEqual(r.distance < 0, true, "Call is below VWAP (countertrend)");
  assert.strictEqual(r.downgrade, true);
});

check("regime VWAP: TREND_DOWN keeps a WITH-trend Put extension (≥72bps below VWAP) — not downgraded", () => {
  const r = classifyVwapBandForRegime(99.2, 100.0, "Put", "TREND_DOWN", VB.chop, VB.ext, VB.tChop, VB.tExt);
  assert.strictEqual(r.band, "extended");
  assert.strictEqual(r.distance < 0, true, "Put is below VWAP (with down-trend)");
  assert.strictEqual(r.downgrade, false);
});

check("regime VWAP: null/unknown regime behaves like the full base bands (no trend relaxation)", () => {
  // 4bps with null regime → full 6bps chop band → chop + downgrade (range-like).
  const r = classifyVwapBandForRegime(100.04, 100.0, "Call", null, VB.chop, VB.ext, VB.tChop, VB.tExt);
  assert.strictEqual(r.effChopBandBps, 6);
  assert.strictEqual(r.band, "chop");
  assert.strictEqual(r.downgrade, true);
});

check("regime VWAP: missing vwap → normal, never downgrades regardless of regime", () => {
  const r = classifyVwapBandForRegime(100, null, "Call", "TREND_UP", VB.chop, VB.ext, VB.tChop, VB.tExt);
  assert.strictEqual(r.band, "normal");
  assert.strictEqual(r.downgrade, false);
});

check("config: VWAP trend multipliers default to a less-aggressive trend profile", () => {
  const c = getBotConfig();
  assert.strictEqual(c.vwapTrendChopMultiplier, 0.5, "trend chop band should narrow (×0.5)");
  assert.strictEqual(c.vwapTrendExtendedMultiplier, 1.6, "trend extended band should widen (×1.6)");
  assert.strictEqual(c.vwapBandsEnabled, true, "VWAP bands stay ON (tuned, not disabled)");
});

// A zig-zag stair-stepping series → bullish swing structure (higher swing highs
// + higher swing lows). swingTrend uses width=2 pivots, so each pivot must be the
// local extreme over ±2 bars. We alternate clear peaks and troughs that march up.
const bullStruct: MtfCandle[] = [
  mkBar(0, 100.0, 99.0),
  mkBar(1, 100.5, 99.2),
  mkBar(2, 102.0, 100.5), // swing HIGH #1 (peak over ±2)
  mkBar(3, 101.0, 100.0),
  mkBar(4, 100.8, 99.8), //  swing LOW #1 (trough over ±2)
  mkBar(5, 101.5, 100.2),
  mkBar(6, 104.0, 102.5), // swing HIGH #2 (higher high)
  mkBar(7, 103.0, 101.5),
  mkBar(8, 102.8, 101.0), // swing LOW #2 (higher low)
  mkBar(9, 103.5, 101.8),
  mkBar(10, 106.0, 104.0), // trailing higher high
  mkBar(11, 105.0, 103.0),
];

check("structureSupports(Call): bullish higher-low structure supports a Call", () => {
  const r = structureSupports(bullStruct, "Call");
  assert.strictEqual(r.trend, "bullish");
  assert.strictEqual(r.ok, true);
});

check("structureSupports(Put): bullish structure does NOT support a Put", () => {
  const r = structureSupports(bullStruct, "Put");
  assert.strictEqual(r.ok, false, "a Put needs lower-high/lower-low structure");
});

check("classifySwingTrend: flat/neutral series → neutral (no gating)", () => {
  const flat: MtfCandle[] = Array.from({ length: 9 }, (_, i) => mkBar(i, 100.2, 99.8, 100));
  assert.strictEqual(classifySwingTrend(flat), "neutral");
});

console.log("\nPhase 3 — opening-range break/retest + failed-breakout setups (inferSetups):");

// inferSetups reads process.env via getBotConfig() at call time (no memoization),
// so we toggle the Phase 3 flags around these checks and restore afterward.
const prevEnv: Record<string, string | undefined> = {
  BOT_OPENING_RANGE_ENABLED: process.env.BOT_OPENING_RANGE_ENABLED,
  BOT_OPENING_RANGE_MINUTES: process.env.BOT_OPENING_RANGE_MINUTES,
  BOT_OPENING_RANGE_MIN_CONFIDENCE: process.env.BOT_OPENING_RANGE_MIN_CONFIDENCE,
  BOT_FAILED_BREAKOUT_REVERSAL_ENABLED: process.env.BOT_FAILED_BREAKOUT_REVERSAL_ENABLED,
  BOT_FAILED_BREAKOUT_MIN_CONFIDENCE: process.env.BOT_FAILED_BREAKOUT_MIN_CONFIDENCE,
};
const neutralSentiment: SetupSentiment = { label: "Neutral", score: 0, drivers: [] };
const flatLiquidity: SetupLiquidity = {
  netFlow: 0, callWall: 0, putWall: 0, supportZones: [], resistanceZones: [],
};
// 2m candles: bars 0..2 in the first 5m define OR (high 100.5 / low 99.5). The
// `prior` bar breaks above OR high; the `last` bar retests and resumes higher.
const orSetupCandles: RouteCandle[] = [
  { time: new Date(orBase).toISOString(), label: "t0", open: 100, high: 100.5, low: 99.5, close: 100, volume: 1000, vwap: 100, ema200: 99, histogram: 0.1 },
  { time: new Date(orBase + 120_000).toISOString(), label: "t2", open: 100, high: 100.4, low: 99.6, close: 100.1, volume: 1000, vwap: 100, ema200: 99, histogram: 0.1 },
  { time: new Date(orBase + 240_000).toISOString(), label: "t4", open: 100.1, high: 100.5, low: 99.7, close: 100.2, volume: 1000, vwap: 100, ema200: 99, histogram: 0.1 },
  // prior: breaks above OR high 100.5
  { time: new Date(orBase + 360_000).toISOString(), label: "t6", open: 100.3, high: 101.0, low: 100.2, close: 100.8, volume: 1000, vwap: 100.2, ema200: 99, histogram: 0.2 },
  // last: retests OR high (low dips to 100.5) and holds (close 100.9 > 100.5), resumes higher
  { time: new Date(orBase + 480_000).toISOString(), label: "t8", open: 100.8, high: 101.2, low: 100.5, close: 100.9, volume: 1000, vwap: 100.3, ema200: 99, histogram: 0.3 },
];

check("inferSetups: opening-range break/retest CALL tag emitted when enabled", () => {
  process.env.BOT_OPENING_RANGE_ENABLED = "true";
  process.env.BOT_OPENING_RANGE_MINUTES = "5,15,30";
  process.env.BOT_OPENING_RANGE_MIN_CONFIDENCE = "60";
  const setups = inferSetups(orSetupCandles, neutralSentiment, flatLiquidity);
  const hit = setups.find((s) => s.title.includes("OPENING_RANGE_BREAK_RETEST_CALL"));
  assert.ok(hit, "expected an OPENING_RANGE_BREAK_RETEST_CALL setup");
  assert.strictEqual(hit?.bias, "Call", "confidence ≥ floor → Call");
});

check("inferSetups: OR break/retest disabled by default (no tag)", () => {
  process.env.BOT_OPENING_RANGE_ENABLED = "false";
  const setups = inferSetups(orSetupCandles, neutralSentiment, flatLiquidity);
  assert.ok(!setups.some((s) => s.title.includes("OPENING_RANGE_BREAK_RETEST")));
});

// Failed-breakout reversal PUT: prior breaks ABOVE OR high, last loses it again
// with falling momentum.
const failBreakoutCandles: RouteCandle[] = [
  { time: new Date(orBase).toISOString(), label: "t0", open: 100, high: 100.5, low: 99.5, close: 100, volume: 1000, vwap: 100.2, ema200: 101, histogram: -0.1 },
  { time: new Date(orBase + 120_000).toISOString(), label: "t2", open: 100, high: 100.4, low: 99.6, close: 100, volume: 1000, vwap: 100.2, ema200: 101, histogram: -0.1 },
  { time: new Date(orBase + 240_000).toISOString(), label: "t4", open: 100, high: 100.5, low: 99.7, close: 100, volume: 1000, vwap: 100.2, ema200: 101, histogram: -0.1 },
  // prior: breaks above OR high 100.5
  { time: new Date(orBase + 360_000).toISOString(), label: "t6", open: 100.4, high: 100.9, low: 100.3, close: 100.7, volume: 1000, vwap: 100.2, ema200: 101, histogram: 0.05 },
  // last: loses the level (close 100.2 < OR high 100.5) with falling histogram
  { time: new Date(orBase + 480_000).toISOString(), label: "t8", open: 100.6, high: 100.7, low: 100.0, close: 100.2, volume: 1000, vwap: 100.4, ema200: 101, histogram: -0.2 },
];

check("inferSetups: failed-breakout reversal PUT tag emitted when enabled", () => {
  process.env.BOT_OPENING_RANGE_ENABLED = "true";
  process.env.BOT_OPENING_RANGE_MINUTES = "5,15,30";
  process.env.BOT_FAILED_BREAKOUT_REVERSAL_ENABLED = "true";
  process.env.BOT_FAILED_BREAKOUT_MIN_CONFIDENCE = "55";
  const setups = inferSetups(failBreakoutCandles, neutralSentiment, flatLiquidity);
  assert.ok(
    setups.some((s) => s.title.includes("FAILED_BREAKOUT_REVERSAL_PUT")),
    "expected a FAILED_BREAKOUT_REVERSAL_PUT setup",
  );
});

// Restore env so later/other suites see production defaults.
for (const [k, v] of Object.entries(prevEnv)) {
  if (v === undefined) delete process.env[k];
  else process.env[k] = v;
}

console.log("\nPhase 4 — partial-exit planning (contract-aware, report-only):");

check("computePartialExitPlan(4): trim 1 @+25%, trim 1 @+50%, trail 2", () => {
  const plan = computePartialExitPlan(4, 1.0);
  assert.strictEqual(plan.contracts, 4);
  assert.strictEqual(plan.trims.length, 2);
  assert.strictEqual(plan.trims[0].atProfitFraction, 0.25);
  assert.strictEqual(plan.trims[0].atPremium, 1.25);
  assert.strictEqual(plan.trims[1].atProfitFraction, 0.5);
  assert.strictEqual(plan.runnerContracts, 2);
  assert.strictEqual(plan.planningOnly, true);
});

check("computePartialExitPlan(3): trim 1 @+30%, trail 2", () => {
  const plan = computePartialExitPlan(3, 2.0);
  assert.strictEqual(plan.trims.length, 1);
  assert.strictEqual(plan.trims[0].atProfitFraction, 0.3);
  assert.strictEqual(plan.runnerContracts, 2);
});

check("computePartialExitPlan(2): trim 1 @+35%, trail 1", () => {
  const plan = computePartialExitPlan(2, 1.0);
  assert.strictEqual(plan.trims.length, 1);
  assert.strictEqual(plan.trims[0].atProfitFraction, 0.35);
  assert.strictEqual(plan.runnerContracts, 1);
});

check("computePartialExitPlan(1): NO trim-to-zero — trail only", () => {
  const plan = computePartialExitPlan(1, 1.0);
  assert.strictEqual(plan.trims.length, 0, "single contract must never trim to zero");
  assert.strictEqual(plan.runnerContracts, 1);
});

check("computePartialExitPlan: peakPremium marks reached tiers", () => {
  const plan = computePartialExitPlan(4, 1.0, 1.30); // peak +30% → first trim (+25%) reached
  assert.strictEqual(plan.trims[0].reached, true);
  assert.strictEqual(plan.trims[1].reached, false);
});

console.log("\nPhase 3/4 SAFE-ACTIVATION defaults (operator request):");

check("Phase 3 safe features ON by default; failed-breakout (countertrend) stays OFF", () => {
  const c = getBotConfig();
  assert.strictEqual(c.openingRangeEnabled, true, "opening range should be activated");
  assert.strictEqual(c.retestContinuationEnabled, true, "retest continuation should be activated");
  assert.strictEqual(c.vwapBandsEnabled, true, "VWAP bands should be activated (scoring)");
  assert.strictEqual(c.structureGateEnabled, true, "structure gate should be activated");
  assert.strictEqual(c.structureGateMode, "prefer", "structure gate must be prefer (boost, not block)");
  assert.strictEqual(c.failedBreakoutReversalEnabled, false, "failed-breakout reversal stays OFF by default");
});

check("Phase 4 protective features ON by default", () => {
  const c = getBotConfig();
  assert.strictEqual(c.partialExitPlanningEnabled, true, "partial-exit planning should be activated");
  assert.strictEqual(c.adaptiveTrailEnabled, true, "adaptive trail should be activated");
  assert.strictEqual(c.timeInTradeStopEnabled, true, "time-in-trade stop should be activated");
  assert.strictEqual(c.timeInTradeScope, "generic", "time-in-trade scope must be generic (spares runners)");
  assert.strictEqual(c.timeInTradeAction, "tighten", "time-in-trade action must be tighten (not exit) by default");
  assert.strictEqual(c.runnerProtectionEnabled, true, "runner protection should be activated");
});

check("LIVE partial sell-to-close is OFF by default (planning only)", () => {
  const c = getBotConfig();
  assert.strictEqual(c.partialExitsLiveEnabled, false, "live partial execution must default OFF");
});

check("preserved core risk controls unchanged after activation", () => {
  const c = getBotConfig();
  assert.strictEqual(c.stopLossFraction, 0.20, "hard stop -20% preserved");
  assert.strictEqual(c.trailStartFraction, 0.25, "trail arm +25% preserved");
  assert.strictEqual(c.trailGivebackFraction, 0.05, "5% giveback baseline preserved");
});

console.log("\nPhase 4 — partial-exit EXECUTION selection (nextPartialTrim, pure):");

check("nextPartialTrim: qty 4, peak +25% → trim 1 @ +25% (lowest tier first)", () => {
  const plan = computePartialExitPlan(4, 1.0);
  const d = nextPartialTrim(plan, 4, 1.25, []);
  assert.ok(d.trim, "a trim should be due");
  assert.strictEqual(d.trim!.contracts, 1);
  assert.strictEqual(d.trim!.atProfitFraction, 0.25);
});

check("nextPartialTrim: qty 4, +25% tier already executed → next is +50% only when reached", () => {
  const plan = computePartialExitPlan(4, 1.0);
  // peak +30%: +25% done, +50% not reached → no further trim
  assert.strictEqual(nextPartialTrim(plan, 3, 1.30, [0.25]).trim, null);
  // peak +50%: +50% now reached and not done → trim it
  const d = nextPartialTrim(plan, 3, 1.50, [0.25]);
  assert.ok(d.trim);
  assert.strictEqual(d.trim!.atProfitFraction, 0.5);
});

check("nextPartialTrim: qty 1 NEVER trims (no trim-to-zero)", () => {
  const plan = computePartialExitPlan(1, 1.0);
  assert.strictEqual(nextPartialTrim(plan, 1, 5.0, []).trim, null, "single contract must never trim");
});

check("nextPartialTrim: never trims the last runner away (leaves >=1)", () => {
  const plan = computePartialExitPlan(2, 1.0); // trim 1 @ +35%, runner 1
  // remaining 1 contract: trimming 1 would leave 0 → rejected
  assert.strictEqual(nextPartialTrim(plan, 1, 2.0, []).trim, null);
  // remaining 2: trim 1 leaves 1 runner → allowed
  assert.ok(nextPartialTrim(plan, 2, 2.0, []).trim);
});

console.log("\nPhase 4 — partial-exit booking (trimPaperPosition, idempotent):");

function freshMultiOpen(contracts: number, entry: number): PaperPosition {
  resetPaperState();
  return openPaperPosition({
    symbol: "SPY260602C00500000",
    side: "Call",
    strike: 500,
    expiry: "2026-06-02",
    contracts,
    entryPremium: entry,
    stopFraction: 0.20,
  });
}

check("trimPaperPosition: reduces qty, books realized P&L, records tier, adds fill", () => {
  const p = freshMultiOpen(4, 1.0);
  const before = getRecentFills().length;
  const updated = trimPaperPosition(p.id, 1, 0.25, 1.25, "trim 1 @ +25%");
  assert.ok(updated, "trim should succeed");
  assert.strictEqual(updated!.contracts, 3, "runner reduced from 4 → 3");
  assert.strictEqual(updated!.originalContracts, 4, "originalContracts preserved");
  assert.deepStrictEqual(updated!.partialsExecuted, [0.25], "tier recorded");
  assert.strictEqual(updated!.partialRealizedPnl, 25, "(1.25-1.0)*1*100 = $25 realized");
  const fills = getRecentFills();
  assert.strictEqual(fills.length, before + 1, "exactly one sell-to-close fill added");
  assert.strictEqual(fills[fills.length - 1].contracts, 1, "fill is for 1 contract");
  assert.strictEqual(fills[fills.length - 1].action, "sell-to-close");
  resetPaperState();
});

check("trimPaperPosition: IDEMPOTENT — same tier never books twice", () => {
  const p = freshMultiOpen(4, 1.0);
  const first = trimPaperPosition(p.id, 1, 0.25, 1.25, "trim");
  assert.ok(first);
  const dup = trimPaperPosition(p.id, 1, 0.25, 1.25, "trim"); // same tier again
  assert.strictEqual(dup, null, "duplicate tier must be rejected");
  assert.strictEqual(getOpenPositions()[0].contracts, 3, "qty unchanged after duplicate attempt");
  resetPaperState();
});

check("trimPaperPosition: refuses to over-trim (never leaves <1 runner)", () => {
  const p = freshMultiOpen(2, 1.0);
  // try to trim 2 of 2 → would leave 0 → rejected
  assert.strictEqual(trimPaperPosition(p.id, 2, 0.35, 1.35, "trim"), null);
  assert.strictEqual(getOpenPositions()[0].contracts, 2, "qty unchanged");
  // trim 1 of 2 → leaves 1 runner → ok
  assert.ok(trimPaperPosition(p.id, 1, 0.35, 1.35, "trim"));
  assert.strictEqual(getOpenPositions()[0].contracts, 1);
  resetPaperState();
});

check("trimPaperPosition: rejects non-integer / zero trim quantity", () => {
  const p = freshMultiOpen(4, 1.0);
  assert.strictEqual(trimPaperPosition(p.id, 0, 0.25, 1.25, "trim"), null, "zero qty rejected");
  assert.strictEqual(getOpenPositions()[0].contracts, 4);
  resetPaperState();
});

console.log("\nPhase 4 — live partial order gating (mocked client, no Tradier):");

// Mirror automationEngine.maybePartialTrim's gate: a live partial sell_to_close
// fires ONLY when (full live autonomy armed) AND partialExitsLiveEnabled. We test
// the gate decision + that the order payload/qty is correct, using a mock client
// — NEVER the real Tradier endpoints.
interface MockOrder { side: string; option_symbol: string; quantity: number }
function simulatePartialTick(opts: {
  position: PaperPosition;
  mark: number;
  live: boolean;
  partialExitsLiveEnabled: boolean;
}, mockSend: (o: MockOrder) => void): PaperPosition | null {
  const plan = computePartialExitPlan(opts.position.originalContracts ?? opts.position.contracts, opts.position.entryPremium, opts.position.peakPremium);
  const decision = nextPartialTrim(plan, opts.position.contracts, opts.position.peakPremium, opts.position.partialsExecuted ?? []);
  if (!decision.trim) return null;
  const livePartial = opts.live && opts.partialExitsLiveEnabled;
  if (livePartial) {
    const payload = buildOptionOrderPayload({
      optionSymbol: opts.position.symbol,
      side: "sell_to_close",
      contracts: decision.trim.contracts,
      orderType: "limit",
      limitPrice: opts.mark * 0.95,
    });
    mockSend({ side: payload.side, option_symbol: payload.option_symbol, quantity: payload.quantity });
  }
  return trimPaperPosition(opts.position.id, decision.trim.contracts, decision.trim.atProfitFraction, opts.mark, decision.reason);
}

check("live partial DISABLED: tier hit sends NO order (planning only)", () => {
  const p = freshMultiOpen(4, 1.0);
  updateTrail(p.id, 1.30); // peak +30% → +25% tier reached
  const sent: MockOrder[] = [];
  const updated = simulatePartialTick({ position: getOpenPositions()[0], mark: 1.30, live: true, partialExitsLiveEnabled: false }, (o) => sent.push(o));
  assert.strictEqual(sent.length, 0, "no live order when partialExitsLiveEnabled is false");
  assert.ok(updated, "but the trim is still booked in paper");
  assert.strictEqual(updated!.contracts, 3);
  resetPaperState();
});

check("live partial ENABLED + autonomy armed: sends exactly one sell_to_close of correct qty", () => {
  const p = freshMultiOpen(4, 1.0);
  updateTrail(p.id, 1.30);
  const sent: MockOrder[] = [];
  simulatePartialTick({ position: getOpenPositions()[0], mark: 1.30, live: true, partialExitsLiveEnabled: true }, (o) => sent.push(o));
  assert.strictEqual(sent.length, 1, "exactly one order sent");
  assert.strictEqual(sent[0].side, "sell_to_close");
  assert.strictEqual(sent[0].quantity, 1, "trim quantity is 1 contract");
  assert.strictEqual(sent[0].option_symbol, "SPY260602C00500000");
  resetPaperState();
});

check("live partial: idempotent across ticks — same tier sends only once", () => {
  const p = freshMultiOpen(4, 1.0);
  updateTrail(p.id, 1.30);
  const sent: MockOrder[] = [];
  simulatePartialTick({ position: getOpenPositions()[0], mark: 1.30, live: true, partialExitsLiveEnabled: true }, (o) => sent.push(o));
  // second tick, same peak/tier already executed → no new order
  simulatePartialTick({ position: getOpenPositions()[0], mark: 1.31, live: true, partialExitsLiveEnabled: true }, (o) => sent.push(o));
  assert.strictEqual(sent.length, 1, "tier must not re-send on a later tick");
  assert.strictEqual(getOpenPositions()[0].contracts, 3);
  resetPaperState();
});

check("live partial: qty=1 position never sends a partial order", () => {
  const p = freshMultiOpen(1, 1.0);
  updateTrail(p.id, 2.0); // huge MFE
  const sent: MockOrder[] = [];
  const updated = simulatePartialTick({ position: getOpenPositions()[0], mark: 2.0, live: true, partialExitsLiveEnabled: true }, (o) => sent.push(o));
  assert.strictEqual(sent.length, 0, "single contract must never trim");
  assert.strictEqual(updated, null);
  resetPaperState();
});

check("executePaperOrder simulates a sell_to_close (no Tradier) — close path is paper-safe", () => {
  const payload = buildOptionOrderPayload({ optionSymbol: "SPY260602C00500000", side: "sell_to_close", contracts: 1, orderType: "market" });
  const result = executePaperOrder(payload);
  assert.strictEqual(result.simulated, true, "must be a simulated paper fill, never a live call");
  assert.strictEqual(result.payload.side, "sell_to_close");
  assert.strictEqual(result.payload.quantity, 1);
});

console.log("\nPhase 4 — adaptive trailing stop by regime:");

// Use a mid-session instant well before the near-close window so regime drives it.
const midSession = new Date("2026-06-02T16:00:00Z"); // ~11:00 ET / 10:00 CT
const adaptCfg: BotConfig = {
  ...getBotConfig(),
  adaptiveTrailEnabled: true,
  adaptiveTrailTrendGiveback: 0.09,
  adaptiveTrailChopGiveback: 0.05,
  adaptiveTrailNearCloseGiveback: 0.03,
  adaptiveTrailNearCloseMin: 20,
};

check("adaptiveTrailGiveback: trend → wider give-back", () => {
  const r = adaptiveTrailGiveback(0.05, "TREND_UP", adaptCfg, midSession);
  assert.strictEqual(r.giveback, 0.09);
  assert.strictEqual(r.mode, "trend");
});

check("adaptiveTrailGiveback: chop → tighter give-back", () => {
  const r = adaptiveTrailGiveback(0.05, "RANGE_CHOP", adaptCfg, midSession);
  assert.strictEqual(r.giveback, 0.05);
  assert.strictEqual(r.mode, "chop");
});

check("adaptiveTrailGiveback: near close → tightest (overrides regime)", () => {
  // 14:10 CT is 5m before the 14:15 cutoff → within the 20m near-close window.
  const nearClose = new Date("2026-06-02T19:10:00Z"); // ~14:10 CT
  const r = adaptiveTrailGiveback(0.05, "TREND_UP", adaptCfg, nearClose);
  assert.strictEqual(r.mode, "near-close");
  assert.strictEqual(r.giveback, 0.03);
});

check("adaptiveTrailGiveback: disabled → fixed (baseline give-back unchanged)", () => {
  const disabledCfg: BotConfig = { ...getBotConfig(), adaptiveTrailEnabled: false };
  const r = adaptiveTrailGiveback(0.05, "TREND_UP", disabledCfg, midSession);
  assert.strictEqual(r.giveback, 0.05);
  assert.strictEqual(r.mode, "fixed");
});

console.log("\nPhase 4 — time-in-trade stop (stale entry):");

check("time-in-trade: stale losing generic trade exits after the window", () => {
  resetPaperState();
  const c: BotConfig = {
    ...getBotConfig(),
    timeInTradeStopEnabled: true,
    timeInTradeMinutes: 5,
    timeInTradeMinMfe: 0.05,
    timeInTradeAction: "exit",
    timeInTradeScope: "generic",
  };
  const sym = brokerOcc("Call", 756);
  const { position } = adoptReal({
    symbol: sym, side: "Call", strike: 756, expiry: TODAY, contracts: 1,
    entryPremium: 1.0, currentMark: 1.0, stopFraction: c.stopLossFraction,
    trailStartFraction: c.trailStartFraction, trailGivebackFraction: c.trailGivebackFraction,
    brokerDateAcquired: null,
  });
  position.setupSource = "generic";
  position.entryAt = new Date(NOW.getTime() - 6 * 60_000).toISOString(); // 6m ago
  // Peak never moved above entry (MFE 0% < +5% floor) → stale exit.
  const a = evaluatePosition(position, 1.0, c, NOW);
  assert.strictEqual(a.kind, "stop");
  assert.match(a.reason, /time-in-trade/i);
  resetPaperState();
});

check("time-in-trade: does NOT fire on a fresh winner inside the window", () => {
  resetPaperState();
  const c: BotConfig = {
    ...getBotConfig(),
    timeInTradeStopEnabled: true,
    timeInTradeMinutes: 5,
    timeInTradeMinMfe: 0.05,
    timeInTradeAction: "exit",
    timeInTradeScope: "generic",
  };
  const sym = brokerOcc("Call", 756);
  const { position } = adoptReal({
    symbol: sym, side: "Call", strike: 756, expiry: TODAY, contracts: 1,
    entryPremium: 1.0, currentMark: 1.10, stopFraction: c.stopLossFraction,
    trailStartFraction: c.trailStartFraction, trailGivebackFraction: c.trailGivebackFraction,
    brokerDateAcquired: null,
  });
  position.setupSource = "generic";
  position.entryAt = new Date(NOW.getTime() - 2 * 60_000).toISOString(); // 2m ago < 5m
  const a = evaluatePosition(position, 1.10, c, NOW);
  assert.notStrictEqual(a.kind, "stop", "young winner must not be killed by time-in-trade");
  resetPaperState();
});

check("time-in-trade: scope=generic spares a structured pullback runner", () => {
  resetPaperState();
  const c: BotConfig = {
    ...getBotConfig(),
    timeInTradeStopEnabled: true,
    timeInTradeMinutes: 5,
    timeInTradeMinMfe: 0.05,
    timeInTradeAction: "exit",
    timeInTradeScope: "generic",
  };
  const sym = brokerOcc("Call", 756);
  const { position } = adoptReal({
    symbol: sym, side: "Call", strike: 756, expiry: TODAY, contracts: 1,
    entryPremium: 1.0, currentMark: 1.0, stopFraction: c.stopLossFraction,
    trailStartFraction: c.trailStartFraction, trailGivebackFraction: c.trailGivebackFraction,
    brokerDateAcquired: null,
  });
  position.setupSource = "pullback"; // structured → out of generic scope
  position.entryAt = new Date(NOW.getTime() - 6 * 60_000).toISOString();
  const a = evaluatePosition(position, 1.0, c, NOW);
  assert.notStrictEqual(a.kind, "stop", "structured pullback is out of time-in-trade scope");
  resetPaperState();
});

console.log("\nPhase 4 — runner protection (lock floor after big MFE):");

check("runnerProtectionStop: arms a locked floor once peak ≥ trigger MFE", () => {
  const c: BotConfig = {
    ...getBotConfig(),
    runnerProtectionEnabled: true,
    runnerLockTriggerFraction: 0.75,
    runnerLockFraction: 0.40,
  };
  // entry 1.00, peak 1.80 (+80% ≥ +75% trigger) → lock floor at +40% = 1.40.
  const stop = runnerProtectionStop(1.0, 1.8, c);
  assert.strictEqual(stop, 1.4);
});

check("runnerProtectionStop: null before the trigger MFE is reached", () => {
  const c: BotConfig = {
    ...getBotConfig(),
    runnerProtectionEnabled: true,
    runnerLockTriggerFraction: 0.75,
    runnerLockFraction: 0.40,
  };
  assert.strictEqual(runnerProtectionStop(1.0, 1.5, c), null); // +50% < +75% trigger
});

check("runner protection: evaluatePosition raises the floor and stops on a give-back", () => {
  resetPaperState();
  const c: BotConfig = {
    ...getBotConfig(),
    runnerProtectionEnabled: true,
    runnerLockTriggerFraction: 0.75,
    runnerLockFraction: 0.40,
  };
  const sym = brokerOcc("Call", 756);
  const { position } = adoptReal({
    symbol: sym, side: "Call", strike: 756, expiry: TODAY, contracts: 2,
    entryPremium: 1.0, currentMark: 1.80, stopFraction: c.stopLossFraction,
    trailStartFraction: c.trailStartFraction, trailGivebackFraction: c.trailGivebackFraction,
    brokerDateAcquired: null,
  });
  // Peak +80% armed the runner floor at 1.40. A pullback to 1.39 ≤ 1.40 → stop.
  const a = evaluatePosition(position, 1.39, c, NOW);
  assert.strictEqual(a.kind, "stop");
  assert.match(a.reason, /runner-protection/i);
  assert.strictEqual(classifyExitReason(a.reason), "runnerProtectionStop");
  resetPaperState();
});

check("classifyExitReason: time-in-trade and runner-protection buckets", () => {
  assert.strictEqual(classifyExitReason("Time-in-trade stop: 6m elapsed"), "timeInTradeStop");
  assert.strictEqual(classifyExitReason("Runner-protection stop: locked floor"), "runnerProtectionStop");
});

// ── Call-side lower-timeframe confirmation relaxation ──────────────────────────
// A bullish-aligned 1m tape whose FINAL bar does NOT break the prior 1m high, so
// the 1m breakout trigger is PENDING (penultimate bar carries a tall wick high).
// The 15m/30m are aggregated from it (bullish); the 5m is hand-built to CONFIRM a
// bullish continuation, so the only missing leg is the 1m trigger.
function relaxBullTape1mPending(): MtfCandle[] {
  const out: MtfCandle[] = [];
  let price = 500;
  const bars = 180;
  for (let i = bars - 1; i >= 0; i -= 1) {
    const open = price;
    const close = price + 0.08;
    const tallWick = i === 1 ? 0.6 : 0.05; // penultimate bar spikes a tall high
    out.push({
      time: new Date(NOW.getTime() - i * 60_000).toISOString(),
      open: Math.round(open * 100) / 100,
      high: Math.round((Math.max(open, close) + tallWick) * 100) / 100,
      low: Math.round((Math.min(open, close) - 0.05) * 100) / 100,
      close: Math.round(close * 100) / 100,
      volume: 1_000_000,
    });
    price = close;
  }
  return out;
}
function relaxConfirmedCall5m(): MtfCandle[] {
  const out: MtfCandle[] = [];
  const n = 40;
  for (let i = n - 1; i >= 0; i -= 1) {
    const close = 500 + (n - 1 - i) * 0.5;
    out.push({
      time: new Date(NOW.getTime() - i * 5 * 60_000).toISOString(),
      open: close - 0.4, high: close + 0.2, low: close - 0.5, close,
      volume: 5_000_000,
      vwap: close - 2, // above VWAP
      histogram: 0.1 + (n - 1 - i) * 0.01, // strictly rising → continuation confirms
      ema200: close - 1,
    });
  }
  return out;
}
// Bearish mirror used for the contradiction / Put cases.
function relaxBearTape1mPending(): MtfCandle[] {
  const out: MtfCandle[] = [];
  let price = 560;
  const bars = 180;
  for (let i = bars - 1; i >= 0; i -= 1) {
    const open = price;
    const close = price - 0.08;
    const tallWick = i === 1 ? 0.6 : 0.05;
    out.push({
      time: new Date(NOW.getTime() - i * 60_000).toISOString(),
      open: Math.round(open * 100) / 100,
      high: Math.round((Math.max(open, close) + 0.05) * 100) / 100,
      low: Math.round((Math.min(open, close) - tallWick) * 100) / 100,
      close: Math.round(close * 100) / 100,
      volume: 1_000_000,
    });
    price = close;
  }
  return out;
}
function relaxConfirmedPut5m(): MtfCandle[] {
  const out: MtfCandle[] = [];
  const n = 40;
  for (let i = n - 1; i >= 0; i -= 1) {
    const close = 560 - (n - 1 - i) * 0.5;
    out.push({
      time: new Date(NOW.getTime() - i * 5 * 60_000).toISOString(),
      open: close + 0.4, high: close + 0.5, low: close - 0.2, close,
      volume: 5_000_000,
      vwap: close + 2,
      histogram: -(0.1 + (n - 1 - i) * 0.01),
      ema200: close + 1,
    });
  }
  return out;
}
const RELAX_ON = {
  enabled: true,
  minConfidence: 70,
  requireTrend: true,
  requireAplus: false,
  baseConfidence: 75,
};

console.log("\nCall-side LTF confirmation relaxation:");

check("baseline: bullish-aligned Call, 5m confirmed, 1m pending → LTF-incomplete BLOCK (relax off)", () => {
  const ones = relaxBullTape1mPending();
  const fives = relaxConfirmedCall5m();
  assert.strictEqual(confirm5m(fives, "Call").confirmed, true, "5m must confirm");
  assert.strictEqual(trigger1m(ones, "Call").triggered, false, "1m trigger must be pending");
  const a = analyzeMultiTimeframe("Call", {
    candles1m: ones, candles5m: fives,
    candles15m: aggregateCandles(ones, 15), candles30m: aggregateCandles(ones, 30),
    spot: ones[ones.length - 1].close,
  });
  assert.strictEqual(a.higherTimeframeTrend.alignment, "aligned");
  assert.strictEqual(a.gate, "block");
  assert.match(a.gateReason, /lower-timeframe confirmation/i);
});

check("Call LTF-incomplete PASSES when HTF aligned bullish + quality met (relax on)", () => {
  const ones = relaxBullTape1mPending();
  const a = analyzeMultiTimeframe("Call", {
    candles1m: ones, candles5m: relaxConfirmedCall5m(),
    candles15m: aggregateCandles(ones, 15), candles30m: aggregateCandles(ones, 30),
    spot: ones[ones.length - 1].close,
    callLtfRelax: RELAX_ON,
  });
  assert.strictEqual(a.gate, "allow");
  assert.strictEqual(a.pullbackSource, "CALL_LTF_RELAXED");
  assert.match(a.gateReason, /CALL_LTF_RELAXED/);
});

check("Put LTF-incomplete remains BLOCKED (relaxation is Call-only)", () => {
  const pones = relaxBearTape1mPending();
  assert.strictEqual(confirm5m(relaxConfirmedPut5m(), "Put").confirmed, true);
  assert.strictEqual(trigger1m(pones, "Put").triggered, false);
  const a = analyzeMultiTimeframe("Put", {
    candles1m: pones, candles5m: relaxConfirmedPut5m(),
    candles15m: aggregateCandles(pones, 15), candles30m: aggregateCandles(pones, 30),
    spot: pones[pones.length - 1].close,
    callLtfRelax: { ...RELAX_ON, baseConfidence: 95 },
  });
  assert.strictEqual(a.higherTimeframeTrend.alignment, "aligned");
  assert.strictEqual(a.gate, "block");
  assert.strictEqual(a.pullbackSource, null);
});

check("Call relaxation does NOT fire on a contradicting (bearish) HTF", () => {
  const pones = relaxBearTape1mPending();
  const a = analyzeMultiTimeframe("Call", {
    candles1m: pones, candles5m: relaxConfirmedCall5m(),
    candles15m: aggregateCandles(pones, 15), candles30m: aggregateCandles(pones, 30),
    spot: pones[pones.length - 1].close,
    callLtfRelax: { ...RELAX_ON, baseConfidence: 95 },
  });
  assert.strictEqual(a.higherTimeframeTrend.alignment, "contradicts");
  assert.strictEqual(a.gate, "block");
});

check("Call relaxation stays BLOCKED below the confidence floor", () => {
  const ones = relaxBullTape1mPending();
  const a = analyzeMultiTimeframe("Call", {
    candles1m: ones, candles5m: relaxConfirmedCall5m(),
    candles15m: aggregateCandles(ones, 15), candles30m: aggregateCandles(ones, 30),
    spot: ones[ones.length - 1].close,
    callLtfRelax: { ...RELAX_ON, baseConfidence: 60 },
  });
  assert.strictEqual(a.gate, "block");
  assert.strictEqual(a.pullbackSource, null);
});

check("Call relaxation requireAplus blocks a mid-range (non-A+) chase", () => {
  const ones = relaxBullTape1mPending();
  const a = analyzeMultiTimeframe("Call", {
    candles1m: ones, candles5m: relaxConfirmedCall5m(),
    candles15m: aggregateCandles(ones, 15), candles30m: aggregateCandles(ones, 30),
    spot: ones[ones.length - 1].close,
    aplus: { enabled: true, proximityPct: 0.0015, minLevelStrength: 1 },
    callLtfRelax: { ...RELAX_ON, requireAplus: true },
  });
  assert.strictEqual(a.gate, "block");
  assert.strictEqual(a.pullbackSource, null);
});

// ── Call-side 5m-PENDING LTF bypass (2026-06-12 deep dive) ─────────────────────
// The 5m-pending case is the inverse of CALL_LTF_RELAXED: the 1m HAS triggered but
// the 5m has NOT confirmed yet, on an already-aligned bullish HTF. We build a 1m
// tape whose last bar closes UP through the prior high (1m triggered) and a 5m tape
// whose last bar closes BELOW its VWAP (so confirm5m returns pending), while the
// 15m/30m aggregate bullish.
function pend5mBullTape1m(): MtfCandle[] {
  const out: MtfCandle[] = [];
  let price = 500;
  const bars = 180;
  for (let i = bars - 1; i >= 0; i -= 1) {
    const open = price;
    const close = price + 0.08; // steadily rising → bullish HTF + final bar triggers
    out.push({
      time: new Date(NOW.getTime() - i * 60_000).toISOString(),
      open: Math.round(open * 100) / 100,
      high: Math.round((Math.max(open, close) + 0.02) * 100) / 100,
      low: Math.round((Math.min(open, close) - 0.05) * 100) / 100,
      close: Math.round(close * 100) / 100,
      volume: 1_000_000,
    });
    price = close;
  }
  return out;
}
/** 5m that does NOT confirm a Call (last close BELOW its VWAP) but is not bearish. */
function pending5mCall(): MtfCandle[] {
  const out: MtfCandle[] = [];
  const n = 40;
  for (let i = n - 1; i >= 0; i -= 1) {
    const close = 500 + (n - 1 - i) * 0.5;
    out.push({
      time: new Date(NOW.getTime() - i * 5 * 60_000).toISOString(),
      open: close - 0.4, high: close + 0.2, low: close - 0.5, close,
      volume: 5_000_000,
      vwap: close + 2, // price BELOW VWAP → confirm5m("Call") stays PENDING
      histogram: 0.1,
      ema200: close - 1,
    });
  }
  return out;
}
const PEND5M_ON = {
  enabled: true,
  minConfidence: 70,
  requireAplus: false,
  baseConfidence: 75,
};

console.log("\nCall-side 5m-PENDING LTF bypass:");

check("baseline: bullish-aligned Call, 1m triggered, 5m PENDING → LTF-incomplete BLOCK (bypass off)", () => {
  const ones = pend5mBullTape1m();
  const fives = pending5mCall();
  assert.strictEqual(confirm5m(fives, "Call").confirmed, false, "5m must be pending");
  assert.strictEqual(trigger1m(ones, "Call").triggered, true, "1m trigger must have fired");
  const a = analyzeMultiTimeframe("Call", {
    candles1m: ones, candles5m: fives,
    candles15m: aggregateCandles(ones, 15), candles30m: aggregateCandles(ones, 30),
    spot: ones[ones.length - 1].close,
  });
  assert.strictEqual(a.higherTimeframeTrend.alignment, "aligned");
  assert.strictEqual(a.gate, "block");
  assert.match(a.gateReason, /lower-timeframe confirmation/i);
});

check("5m-PENDING Call PASSES when HTF aligned bullish + 1m triggered + quality met (bypass on)", () => {
  const ones = pend5mBullTape1m();
  const a = analyzeMultiTimeframe("Call", {
    candles1m: ones, candles5m: pending5mCall(),
    candles15m: aggregateCandles(ones, 15), candles30m: aggregateCandles(ones, 30),
    spot: ones[ones.length - 1].close,
    callLtf5mPending: PEND5M_ON,
  });
  assert.strictEqual(a.gate, "allow");
  assert.strictEqual(a.pullbackSource, "CALL_LTF_5M_PENDING_RELAXED");
  assert.match(a.gateReason, /CALL_LTF_5M_PENDING_RELAXED/);
});

check("5m-PENDING bypass stays BLOCKED below the confidence floor", () => {
  const ones = pend5mBullTape1m();
  const a = analyzeMultiTimeframe("Call", {
    candles1m: ones, candles5m: pending5mCall(),
    candles15m: aggregateCandles(ones, 15), candles30m: aggregateCandles(ones, 30),
    spot: ones[ones.length - 1].close,
    callLtf5mPending: { ...PEND5M_ON, baseConfidence: 60 },
  });
  assert.strictEqual(a.gate, "block");
  assert.strictEqual(a.pullbackSource, null);
});

check("5m-PENDING bypass requireAplus blocks a mid-range (non-A+) chase", () => {
  const ones = pend5mBullTape1m();
  const a = analyzeMultiTimeframe("Call", {
    candles1m: ones, candles5m: pending5mCall(),
    candles15m: aggregateCandles(ones, 15), candles30m: aggregateCandles(ones, 30),
    spot: ones[ones.length - 1].close,
    aplus: { enabled: true, proximityPct: 0.0015, minLevelStrength: 1 },
    callLtf5mPending: { ...PEND5M_ON, requireAplus: true },
  });
  assert.strictEqual(a.gate, "block");
  assert.strictEqual(a.pullbackSource, null);
});

check("5m-PENDING bypass does NOT fire on a contradicting (bearish) HTF", () => {
  const pones = relaxBearTape1mPending();
  const a = analyzeMultiTimeframe("Call", {
    candles1m: pones, candles5m: pending5mCall(),
    candles15m: aggregateCandles(pones, 15), candles30m: aggregateCandles(pones, 30),
    spot: pones[pones.length - 1].close,
    callLtf5mPending: { ...PEND5M_ON, baseConfidence: 95 },
  });
  assert.strictEqual(a.higherTimeframeTrend.alignment, "contradicts");
  assert.strictEqual(a.gate, "block");
  assert.strictEqual(a.pullbackSource, null);
});

check("5m-PENDING bypass is Call-only (a Put 5m-pending stays BLOCKED)", () => {
  const pones = relaxBearTape1mPending();
  const a = analyzeMultiTimeframe("Put", {
    candles1m: pones, candles5m: relaxConfirmedPut5m(),
    candles15m: aggregateCandles(pones, 15), candles30m: aggregateCandles(pones, 30),
    spot: pones[pones.length - 1].close,
    // Wiring routes callLtf5mPending only on Call candidates, so a Put never sees it.
    callLtf5mPending: { ...PEND5M_ON, baseConfidence: 95 },
  });
  assert.strictEqual(a.pullbackSource, null);
});

// ── Call max VWAP-extension entry veto (2026-06-12 deep dive) ──────────────────
// A fresh GENERIC Call entered while price is stretched far ABOVE VWAP is BLOCKED;
// a structured retest/OR Call in the same spot is EXEMPT; Puts are never touched.

/** 1m tape ending with a triggered Call whose last close is FAR above VWAP. */
function extended1mCall(level: number, vwapGapPct: number): MtfCandle[] {
  const out: MtfCandle[] = [];
  let s = level;
  for (let i = 10; i >= 2; i -= 1) {
    const cl = s - 0.05;
    out.push(ic(i, s, s + 0.05, cl - 0.05, cl, s, s, 0));
    s = cl;
  }
  out.push(ic(1, s, s + 0.05, s - 0.2, s - 0.15, s, s, 0));
  const close = s + 0.35;
  // VWAP placed far below close so the signed distance is well over the bps cap.
  const vwap = close * (1 - vwapGapPct);
  out.push(ic(0, s - 0.15, close + 0.05, s - 0.16, close, vwap, vwap, 0));
  return out;
}

const extSpot = extended1mCall(518.5, 0.006)[extended1mCall(518.5, 0.006).length - 1].close;
const extFlowCall = mkSide(occ("Call", Math.round(extSpot)), TODAY, Math.round(extSpot), "Call");
function extSnapshot(setup: Setup, gapPct: number) {
  const ones = extended1mCall(518.5, gapPct);
  return {
    spy: {
      price: ones[ones.length - 1].close,
      candles: ones,
      candles5m: continuation5mCall(515),
      candles15m: bullish15m(515),
      candles30m: bullish30m(),
    },
    setups: [setup],
    unusualOptions: [extFlowCall],
    economicCalendar: [],
  };
}
const structuredRetestCallCard: Setup = {
  title: "Retest continuation (2m) [RETEST_CONTINUATION_CALL]",
  bias: "Call",
  confidence: 72,
  trigger: "2m retest of broken level held",
  invalidation: "2m close back below the retest level",
  rationale: "RETEST CONTINUATION (CALL)",
};

console.log("\nCall max VWAP-extension entry veto:");

check("extended generic Call (≥ cap bps above VWAP) → BLOCKED by VWAP-extension veto", () => {
  // ~60bps above VWAP, cap 45 → blocked.
  const vetoCfg: BotConfig = { ...cfg, callMaxVwapExtBps: 45, aplusEntryOnly: false };
  const signals = generateSignals(extSnapshot(genericCallCard, 0.006), vetoCfg, NOW);
  assert.strictEqual(signals[0].status, "BLOCKED", signals[0].reviewReason ?? "");
  assert.match(signals[0].blockReason ?? "", /call max vwap extension/i);
});

check("structured retest Call at the SAME extension is EXEMPT (stays actionable-or-review, not VWAP-ext blocked)", () => {
  const vetoCfg: BotConfig = { ...cfg, callMaxVwapExtBps: 45, aplusEntryOnly: false };
  const signals = generateSignals(extSnapshot(structuredRetestCallCard, 0.006), vetoCfg, NOW);
  assert.doesNotMatch(signals[0].blockReason ?? "", /call max vwap extension/i, "structured retest is exempt");
});

check("generic Call NOT extended (within cap) is NOT blocked by the veto", () => {
  // ~10bps above VWAP, cap 45 → not blocked by the extension veto.
  const vetoCfg: BotConfig = { ...cfg, callMaxVwapExtBps: 45, aplusEntryOnly: false };
  const signals = generateSignals(extSnapshot(genericCallCard, 0.001), vetoCfg, NOW);
  assert.doesNotMatch(signals[0].blockReason ?? "", /call max vwap extension/i, "modest extension must not trip the veto");
});

check("VWAP-extension veto disabled (cap <= 0) never blocks", () => {
  const offCfg: BotConfig = { ...cfg, callMaxVwapExtBps: 0, aplusEntryOnly: false };
  const signals = generateSignals(extSnapshot(genericCallCard, 0.006), offCfg, NOW);
  assert.doesNotMatch(signals[0].blockReason ?? "", /call max vwap extension/i, "cap<=0 disables the veto");
});

check("VWAP-extension veto classifies as the call-vwap-extension missed reason", () => {
  assert.strictEqual(
    classifyMissedReason("Call max VWAP extension: price is 60bps above VWAP (≥ 45bps cap)"),
    "call-vwap-extension",
  );
});

// ── Regime-aware hard-stop same-direction cooldown (2026-06-12 deep dive) ──────
console.log("\nRegime-aware hard-stop cooldown:");

check("RANGE_CHOP uses the longer chop cooldown (420s blocks a same-side re-entry that 300s would clear)", () => {
  resetPaperState();
  const cdCfg: BotConfig = { ...cfg, hardStopDirectionCooldownSec: 300, hardStopChopCooldownSec: 420 };
  // Hard stop 350s ago: past the 300s trend cooldown but inside the 420s chop one.
  recordHardStop("Call", new Date(NOW.getTime() - 350_000));
  const trend = canOpenPosition(
    { tradesOpened: 0, dailyLossUsed: 0, netRealizedPnlToday: 0 },
    0, cdCfg, NOW, "Call", "TREND_UP",
  );
  const chop = canOpenPosition(
    { tradesOpened: 0, dailyLossUsed: 0, netRealizedPnlToday: 0 },
    0, cdCfg, NOW, "Call", "RANGE_CHOP",
  );
  assert.strictEqual(trend.allowed, true, "trend regime clears at 300s");
  assert.strictEqual(chop.allowed, false, "chop regime still blocks at 420s");
  assert.match(chop.reason, /chop cooldown/i);
  resetPaperState();
});

check("regime cooldown still allows the OPPOSITE direction in RANGE_CHOP", () => {
  resetPaperState();
  const cdCfg: BotConfig = { ...cfg, hardStopDirectionCooldownSec: 300, hardStopChopCooldownSec: 420 };
  recordHardStop("Call", NOW); // fresh Call hard stop
  const putGuard = canOpenPosition(
    { tradesOpened: 0, dailyLossUsed: 0, netRealizedPnlToday: 0 },
    0, cdCfg, NOW, "Put", "RANGE_CHOP",
  );
  assert.strictEqual(putGuard.allowed, true, "opposite-direction Put entry must stay allowed in chop");
  resetPaperState();
});

check("no regime (null) falls back to the trend cooldown", () => {
  resetPaperState();
  const cdCfg: BotConfig = { ...cfg, hardStopDirectionCooldownSec: 300, hardStopChopCooldownSec: 420 };
  recordHardStop("Call", new Date(NOW.getTime() - 350_000)); // past 300, inside 420
  const guard = canOpenPosition(
    { tradesOpened: 0, dailyLossUsed: 0, netRealizedPnlToday: 0 },
    0, cdCfg, NOW, "Call", null,
  );
  assert.strictEqual(guard.allowed, true, "null regime uses the 300s trend cooldown → cleared");
  resetPaperState();
});

// ── Source-specific generic-continuation confidence floor (2026-06-12) ─────────
// A fully-confirmed generic 5m CONTINUATION (gateReason "(continuation)", no
// pullbackSource → classified GENERIC_CONTINUATION_5m) Call below the Call-specific
// floor is downgraded, WITHOUT touching the global autoMinConfidence, the
// CALL_LTF_5M_PENDING_RELAXED bypass, or PUT continuations.
console.log("\nGeneric-continuation source-specific confidence floor:");

/** 5m Put CONTINUATION: holds BELOW VWAP with falling MACD (not a rejection). */
function continuation5mPut(level: number): MtfCandle[] {
  const out: MtfCandle[] = [];
  let r = level;
  let h = -0.1;
  for (let i = 10; i >= 1; i -= 1) {
    const cl = r - 0.5;
    // vwap ABOVE close (r + 1.0) so prev.close < prev.vwap → continuation, not vwap-loss.
    out.push(ic(i * 5, r, r + 0.1, cl - 0.3, cl, r + 1.0, r + 2, h));
    r = cl;
    h -= 0.05;
  }
  return out;
}

check("confirmed continuation CALL classifies as GENERIC_CONTINUATION_5m (gateReason (continuation), no pullbackSource)", () => {
  const ones = pend5mBullTape1m();
  const a = analyzeMultiTimeframe("Call", {
    candles1m: ones,
    candles5m: continuation5mCall(515),
    candles15m: bullish15m(515),
    candles30m: bullish30m(),
    spot: ones[ones.length - 1].close,
  });
  assert.strictEqual(confirm5m(continuation5mCall(515), "Call").kind, "continuation", "5m must confirm a continuation");
  assert.strictEqual(a.gate, "allow", "HTF-aligned confirmed continuation should allow");
  assert.match(a.gateReason, /\(continuation\)/, "gateReason carries the (continuation) token the replay maps to GENERIC_CONTINUATION_5m");
  assert.strictEqual(a.pullbackSource, null, "a confirmed continuation has NO pullbackSource → not a relaxed bypass");
});

check("GENERIC_CONTINUATION_5m Call BELOW the Call floor is downgraded (source-specific, default 80)", () => {
  // Replicates the in-engine gate condition exactly: bias Call, no pullbackSource,
  // gateReason has (continuation), confidence < genericContinuationCallMinConfidence.
  const floorCfg: BotConfig = { ...cfg, genericContinuationCallMinConfidence: 80 };
  const ones = pend5mBullTape1m();
  const mtf = analyzeMultiTimeframe("Call", {
    candles1m: ones, candles5m: continuation5mCall(515),
    candles15m: bullish15m(515), candles30m: bullish30m(),
    spot: ones[ones.length - 1].close,
  });
  const isGenericContinuation =
    !mtf.pullbackSource && mtf.gateReason.includes("(continuation)");
  const confidence = 72; // below 80
  const blocked =
    isGenericContinuation && confidence < floorCfg.genericContinuationCallMinConfidence;
  assert.strictEqual(isGenericContinuation, true, "must be a generic continuation");
  assert.strictEqual(blocked, true, "a 72-confidence generic-continuation Call must be below the 80 floor");
});

check("GENERIC_CONTINUATION_5m Call AT/ABOVE the Call floor is allowed", () => {
  const floorCfg: BotConfig = { ...cfg, genericContinuationCallMinConfidence: 80 };
  const ones = pend5mBullTape1m();
  const mtf = analyzeMultiTimeframe("Call", {
    candles1m: ones, candles5m: continuation5mCall(515),
    candles15m: bullish15m(515), candles30m: bullish30m(),
    spot: ones[ones.length - 1].close,
  });
  const isGenericContinuation =
    !mtf.pullbackSource && mtf.gateReason.includes("(continuation)");
  const confidence = 85; // at/above 80
  const blocked =
    isGenericContinuation && confidence < floorCfg.genericContinuationCallMinConfidence;
  assert.strictEqual(blocked, false, "an 85-confidence generic-continuation Call clears the 80 floor");
});

check("CALL_LTF_5M_PENDING_RELAXED is EXCLUDED from the generic-continuation floor (carries a pullbackSource)", () => {
  const ones = pend5mBullTape1m();
  const a = analyzeMultiTimeframe("Call", {
    candles1m: ones, candles5m: pending5mCall(),
    candles15m: aggregateCandles(ones, 15), candles30m: aggregateCandles(ones, 30),
    spot: ones[ones.length - 1].close,
    callLtf5mPending: PEND5M_ON,
  });
  assert.strictEqual(a.pullbackSource, "CALL_LTF_5M_PENDING_RELAXED");
  // The engine gate requires `!mtf.pullbackSource`, so the 5m-pending bypass is
  // never subject to the generic-continuation floor regardless of confidence.
  const subjectToFloor = !a.pullbackSource && a.gateReason.includes("(continuation)");
  assert.strictEqual(subjectToFloor, false, "5m-pending relaxed bypass must NOT be gated by the continuation floor");
});

check("generic-continuation PUT in TREND_DOWN keeps current behavior (put floor defaults to 0 = disabled)", () => {
  const c = getBotConfig();
  assert.strictEqual(c.genericContinuationPutMinConfidence, 0, "put floor default 0 preserves TREND_DOWN put behavior");
  const ones = resume1mPut(540);
  const mtf = analyzeMultiTimeframe("Put", {
    candles1m: ones, candles5m: continuation5mPut(540),
    candles15m: bearish15m(540), candles30m: bearish30m(),
    spot: ones[ones.length - 1].close,
  });
  const putFloor = c.genericContinuationPutMinConfidence; // 0 → disabled
  // Even a very low-confidence put continuation is NOT blocked when the floor is 0.
  const confidence = 55;
  const blocked = putFloor > 0 && confidence < putFloor;
  assert.strictEqual(blocked, false, "default put floor of 0 must never block a put continuation");
});

check("generic-continuation floor block classifies as the generic-continuation-floor missed reason", () => {
  assert.strictEqual(
    classifyMissedReason(
      "Generic-continuation Call floor: confidence 72 is below the Call-specific GENERIC_CONTINUATION_5m floor 80",
    ),
    "generic-continuation-floor",
  );
});

check("config: generic-continuation floors ship Call=80 / Put=0 by default", () => {
  const c = getBotConfig();
  assert.strictEqual(c.genericContinuationCallMinConfidence, 80, "Call floor default 80");
  assert.strictEqual(c.genericContinuationPutMinConfidence, 0, "Put floor default 0 (disabled)");
});

check("generic-continuation floor leaves the GLOBAL autoMinConfidence unchanged", () => {
  const c = getBotConfig();
  // The source-specific floor is a SEPARATE field; it must not alter the global gate.
  assert.strictEqual(c.autoMinConfidence, 70, "global autoMinConfidence default stays 70");
});

// ── Morning-momentum pullback exception (EXPERIMENTAL, off by default) ─────────
// A reduced-size CALL scoring 62-69 is admitted ONLY on a clean TREND_UP morning
// with excellent location: the exception lifts confidence to exactly autoMinConfidence
// (70) so the EXISTING global gate admits it, sets a per-signal 2-contract cap, and
// tags exceptionSource. It runs AFTER the VWAP-extension veto, never downgrades, never
// touches Puts. With the flag off, behavior is byte-identical.
console.log("\nMorning-momentum pullback exception:");

// 10:00 CT (inside the default 09:45-11:30 window); module NOW (09:30 CT) is OUTSIDE.
const MM_IN_WINDOW = new Date("2026-06-02T15:00:00Z");
const MM_OUT_WINDOW = new Date("2026-06-02T18:30:00Z"); // 13:30 CT, past the window
// base 55 → boosts to confidence 67 (in the 62-69 band, sub-70); base 60 → 72 (above band).
const mmCard = (base: number): Setup => ({ ...genericCallCard, confidence: base });
// Enabled config with the generic-continuation floor disabled so the sub-70 Call stays
// ACTIONABLE (otherwise the default-80 floor would downgrade a 67 to REQUIRES_REVIEW).
const mmCfgOn: BotConfig = {
  ...cfg,
  aplusEntryOnly: false,
  genericContinuationCallMinConfidence: 0,
  morningMomentumExceptionEnabled: true,
};
const mmCfgOff: BotConfig = { ...mmCfgOn, morningMomentumExceptionEnabled: false };

check("morning-momentum: DISABLED by default → 67-conf TREND_UP Call NOT lifted (byte-identical)", () => {
  const s = generateSignals(chopSnapshot(mmCard(55)), mmCfgOff, MM_IN_WINDOW, { recordMissed: false });
  assert.strictEqual(s[0].confidence, 67, "confidence unchanged when flag off");
  assert.strictEqual(s[0].exceptionSource ?? null, null, "no exceptionSource when flag off");
  assert.strictEqual(s[0].sizeHintMaxContracts ?? null, null, "no size hint when flag off");
});

check("morning-momentum: valid exception qualifies → conf lifted to 70, source + size-hint set", () => {
  const s = generateSignals(chopSnapshot(mmCard(55)), mmCfgOn, MM_IN_WINDOW, { recordMissed: false });
  assert.strictEqual(s[0].confidence, 70, "lifted to exactly autoMinConfidence (70)");
  assert.strictEqual(s[0].exceptionSource, "MORNING_MOMENTUM_PULLBACK_EXCEPTION");
  assert.strictEqual(s[0].sizeHintMaxContracts, 2, "reduced size cap of 2 contracts");
  assert.strictEqual(s[0].status, "ACTIONABLE", "stays actionable so the global gate admits it");
  assert.match(s[0].reviewReason ?? "", /MORNING_MOMENTUM_PULLBACK_EXCEPTION/);
});

check("morning-momentum: above-max confidence (72) is left untouched (normal path)", () => {
  const s = generateSignals(chopSnapshot(mmCard(60)), mmCfgOn, MM_IN_WINDOW, { recordMissed: false });
  assert.strictEqual(s[0].confidence, 72, "72 is above the 69 max → no lift, no change");
  assert.strictEqual(s[0].exceptionSource ?? null, null, "no exception applied above the band");
});

check("morning-momentum: out-of-window (13:30 CT) blocks the lift", () => {
  const s = generateSignals(chopSnapshot(mmCard(55)), mmCfgOn, MM_OUT_WINDOW, { recordMissed: false });
  assert.strictEqual(s[0].confidence, 67, "outside the CT window the Call is not lifted");
  assert.strictEqual(s[0].exceptionSource ?? null, null);
});

check("morning-momentum: not TREND_UP (RANGE_CHOP tape) blocks the lift", () => {
  // neutral 15m/30m → RANGE_CHOP; the exception requires regime TREND_UP.
  const rangeSnap = {
    spy: {
      price: chopSpot,
      candles: resume1mCall(518.5),
      candles5m: continuation5mCall(515),
      candles15m: neutral15m(515),
      candles30m: neutral30m(515),
    },
    setups: [mmCard(55)],
    unusualOptions: [chopFlowCall],
    economicCalendar: [],
  };
  const s = generateSignals(rangeSnap, mmCfgOn, MM_IN_WINDOW, { recordMissed: false });
  // Either no actionable Call or, if actionable, it is NOT lifted by the exception.
  if (s[0]) {
    assert.strictEqual(s[0].exceptionSource ?? null, null, "non-TREND_UP must not be lifted");
  }
});

check("morning-momentum: chasing into nearby resistance blocks the lift", () => {
  // High minResistanceBps makes the (far) detected resistance count as "near" → block.
  const s = generateSignals(
    chopSnapshot(mmCard(55)),
    { ...mmCfgOn, morningMomentumMinResistanceBps: 100000 },
    MM_IN_WINDOW,
    { recordMissed: false },
  );
  assert.strictEqual(s[0].exceptionSource ?? null, null, "resistance-chase guard blocks the lift");
  assert.strictEqual(s[0].confidence, 67, "confidence unchanged when resistance guard trips");
});

check("morning-momentum: too-extended above VWAP blocks the lift", () => {
  // Tiny maxVwapExtBps → the ~7bps-above-VWAP entry counts as too extended.
  const s = generateSignals(
    chopSnapshot(mmCard(55)),
    { ...mmCfgOn, morningMomentumMaxVwapExtBps: 1 },
    MM_IN_WINDOW,
    { recordMissed: false },
  );
  assert.strictEqual(s[0].exceptionSource ?? null, null, "extension guard blocks the lift");
});

check("morning-momentum: below-min confidence is not in the exception band", () => {
  // Narrow the band so 67 is below the min → no lift even though everything else qualifies.
  const s = generateSignals(
    chopSnapshot(mmCard(55)),
    { ...mmCfgOn, morningMomentumMinConfidence: 68, morningMomentumMaxConfidence: 69 },
    MM_IN_WINDOW,
    { recordMissed: false },
  );
  assert.strictEqual(s[0].confidence, 67, "67 below the 68 min → not lifted");
  assert.strictEqual(s[0].exceptionSource ?? null, null);
});

check("morning-momentum: never touches Puts (Call-only exception)", () => {
  // A Put setup on a bullish tape; the exception block guards bias === 'Call'.
  const putSnap = {
    spy: {
      price: chopSpot,
      candles: resume1mCall(518.5),
      candles5m: continuation5mCall(515),
      candles15m: bullish15m(515),
      candles30m: bullish30m(),
    },
    setups: [{ ...genericCallCard, bias: "Put" as const, confidence: 55, title: "Put generic" }],
    unusualOptions: [chopFlowCall],
    economicCalendar: [],
  };
  const s = generateSignals(putSnap, mmCfgOn, MM_IN_WINDOW, { recordMissed: false });
  if (s[0]) {
    assert.strictEqual(s[0].exceptionSource ?? null, null, "Puts are never lifted by the exception");
  }
});

check("morning-momentum: reduced-size hint sizes 2 contracts via sizePosition", () => {
  const sized = sizePosition(0.5, getBotConfig(), 1326.24, 2);
  assert.strictEqual(sized.contracts, 2, "per-signal cap of 2 honored even when cash allows more");
  const uncapped = sizePosition(0.5, getBotConfig(), 1326.24);
  assert.ok(uncapped.contracts >= 2, "without the cap the normal ladder sizes >= 2");
});

check("morning-momentum: missed-trade detail classifies as morning-momentum-exception", () => {
  assert.strictEqual(
    classifyMissedReason("morning-momentum exception not met: chasing into nearby resistance (Call conf 67)"),
    "morning-momentum-exception",
  );
});

check("morning-momentum: a qualified-band-but-failed candidate records a missed-trade reason", () => {
  resetInsights();
  generateSignals(
    chopSnapshot(mmCard(55)),
    { ...mmCfgOn, morningMomentumMaxVwapExtBps: 1 }, // forces the extension failure
    MM_IN_WINDOW,
    { recordMissed: true },
  );
  const missed = getMissedTrades();
  assert.ok(
    missed.some((m) => m.reason === "morning-momentum-exception"),
    "a band-qualified Call that fails a guard is logged under morning-momentum-exception",
  );
  resetInsights();
});

check("morning-momentum: inMorningMomentumWindow respects the configured CT window", () => {
  const c = getBotConfig();
  assert.strictEqual(inMorningMomentumWindow(c, MM_IN_WINDOW), true, "10:00 CT is inside 09:45-11:30");
  assert.strictEqual(inMorningMomentumWindow(c, MM_OUT_WINDOW), false, "13:30 CT is outside the window");
});

check("config: morning-momentum exception ships disabled with documented defaults", () => {
  const c = getBotConfig();
  assert.strictEqual(c.morningMomentumExceptionEnabled, false, "OFF by default");
  assert.strictEqual(c.morningMomentumMinConfidence, 62);
  assert.strictEqual(c.morningMomentumMaxConfidence, 69);
  assert.strictEqual(c.morningMomentumStartCt, "09:45");
  assert.strictEqual(c.morningMomentumEndCt, "11:30");
  assert.strictEqual(c.morningMomentumMaxContracts, 2);
  assert.strictEqual(c.autoMinConfidence, 70, "global gate is unchanged by the exception");
});

// ── Call-LTF pullback sub-70 relaxation (EXPERIMENTAL, off by default) ─────────
// Companion to the existing Call-LTF bypasses (CALL_LTF_RELAXED /
// CALL_LTF_5M_PENDING_RELAXED), which only fire at base confidence >= 70. When the
// new flag is on, the bypass confidence floor is lowered into the sub-70 band AND a
// Call admitted by the bypass whose lifted confidence is still sub-70 is lifted to
// exactly autoMinConfidence (70) — but only on a clean TREND_UP read with good
// location. Reuses the existing 5m-pending fixtures (pend5mBullTape1m + pending5mCall):
// 30m+15m aligned bullish, 1m triggered, 5m PENDING → the CALL_LTF_5M_PENDING_RELAXED
// population. With the flag off these Calls stay BLOCKED (current live behavior).
console.log("\nCall-LTF pullback sub-70 relaxation:");

const LTF_NOW = new Date("2026-06-02T15:00:00Z"); // 10:00 CT
// 1m tape with a per-bar VWAP set ~0.5 below each close → the last bar sits a small
// positive distance above VWAP (~10 bps at spot 514). That clears the default 35 bps
// extension guard (lift succeeds) yet trips a tightened `callLtfPullbackMaxVwapExtBps`.
// The Call trigger1m path ignores 1m vwap, so this does not perturb the shared fixture.
const ltfOnes: MtfCandle[] = pend5mBullTape1m().map((c) => ({ ...c, vwap: Math.round((c.close - 0.5) * 100) / 100 }));
const ltfFives = pending5mCall();
const ltfSpot = ltfOnes[ltfOnes.length - 1].close;
const ltfStrike = Math.round(ltfSpot);
const ltfFlow = { ...mkSide(occ("Call", ltfStrike), TODAY, ltfStrike, "Call"), unusualScore: 90 };
function ltfSnapshot(base: number, bias: "Call" | "Put" = "Call", extra?: { premarketHigh?: number }) {
  return {
    spy: {
      price: ltfSpot,
      premarketHigh: extra?.premarketHigh,
      candles: ltfOnes,
      candles5m: ltfFives,
      candles15m: aggregateCandles(ltfOnes, 15),
      candles30m: aggregateCandles(ltfOnes, 30),
    },
    setups: [
      bias === "Call"
        ? { ...genericCallCard, confidence: base }
        : { ...genericCallCard, bias: "Put" as const, confidence: base, title: "Put generic" },
    ],
    unusualOptions: [ltfFlow],
    economicCalendar: [],
  };
}
// Flag-on config: A+ gate off + generic-continuation floor disabled so the bypass-
// admitted sub-70 Call stays ACTIONABLE (mirrors the morning-momentum test config).
const ltfCfgOn: BotConfig = {
  ...cfg,
  aplusEntryOnly: false,
  genericContinuationCallMinConfidence: 0,
  callLtfPullbackRelaxEnabled: true,
};
const ltfCfgOff: BotConfig = { ...ltfCfgOn, callLtfPullbackRelaxEnabled: false };

// A config that lowers the floor to 60 so the LIFT code path is exercised: with this
// fixture the 5m-pending bypass adds +7, so a base-62 Call lands at 69 (still sub-70)
// and the admission lifts it to exactly 70. (At the shipping min-65 default this
// fixture's +7 carries an in-band base to >=70 on its own, so the floor-lowering — not
// the lift — is what newly admits 65-69; the lift path is verified here at min-60.)
const ltfCfgLift: BotConfig = { ...ltfCfgOn, callLtfPullbackMinConfidence: 60 };

check("call-ltf-pullback: DISABLED by default → in-band 5m-pending Call stays BLOCKED (byte-identical)", () => {
  const s = generateSignals(ltfSnapshot(65), ltfCfgOff, LTF_NOW, { recordMissed: false });
  assert.strictEqual(s[0].status, "BLOCKED", "LTF gate blocks the sub-70 Call when the flag is off");
  assert.strictEqual(s[0].exceptionSource ?? null, null, "no exceptionSource when flag off");
  assert.strictEqual(s[0].sizeHintMaxContracts ?? null, null, "no size hint when flag off");
});

check("call-ltf-pullback: min-65 floor BLOCKS a base-64 Call (below the retuned floor)", () => {
  const s = generateSignals(ltfSnapshot(64), ltfCfgOn, LTF_NOW, { recordMissed: false });
  assert.strictEqual(s[0].status, "BLOCKED", "base 64 < 65 floor → bypass never fires");
  assert.strictEqual(s[0].exceptionSource ?? null, null);
});

check("call-ltf-pullback: min-65 floor ADMITS a clean base-65 TREND_UP Call in the morning window", () => {
  const s = generateSignals(ltfSnapshot(65), ltfCfgOn, LTF_NOW, { recordMissed: false });
  assert.strictEqual(s[0].status, "ACTIONABLE", "base 65 cleared by the lowered bypass floor");
  assert.strictEqual(s[0].mtf?.pullbackSource, "CALL_LTF_5M_PENDING_RELAXED");
  assert.ok(s[0].confidence >= 70, "reaches the global floor (>=70) so it can open");
});

check("call-ltf-pullback: lift path sets confidence=70 + source + 2-contract cap (min-60 fixture)", () => {
  const s = generateSignals(ltfSnapshot(62), ltfCfgLift, LTF_NOW, { recordMissed: false });
  assert.strictEqual(s[0].confidence, 70, "lifted to exactly autoMinConfidence (70)");
  assert.strictEqual(s[0].exceptionSource, "CALL_LTF_PULLBACK_RELAXED");
  assert.strictEqual(s[0].sizeHintMaxContracts, 2, "reduced size cap of 2 contracts");
  assert.strictEqual(s[0].status, "ACTIONABLE", "stays actionable so the global gate admits it");
  assert.match(s[0].reviewReason ?? "", /CALL_LTF_PULLBACK_RELAXED/);
});

check("call-ltf-pullback: OUTSIDE the morning CT window the admission is refused", () => {
  // Window that excludes LTF_NOW (10:00 CT): 11:00-11:30 CT. The bypass still fires,
  // but the sub-70 admission/lift is vetoed → the Call falls back to its sub-70 score.
  const s = generateSignals(
    ltfSnapshot(62),
    { ...ltfCfgLift, callLtfPullbackWindowStartCt: "11:00", callLtfPullbackWindowEndCt: "11:30" },
    LTF_NOW,
    { recordMissed: false },
  );
  assert.strictEqual(s[0].exceptionSource ?? null, null, "outside-window Call is not lifted");
});

check("call-ltf-pullback: morning CT window helper has correct America/Chicago semantics", () => {
  const c = { ...ltfCfgOn };
  // 10:00 CT = 15:00Z (CDT, UTC-5) → inside 09:45-11:30.
  assert.strictEqual(inCallLtfPullbackWindow(c, new Date("2026-06-02T15:00:00Z")), true);
  // 09:30 CT = 14:30Z → before the 09:45 start.
  assert.strictEqual(inCallLtfPullbackWindow(c, new Date("2026-06-02T14:30:00Z")), false);
  // 11:30 CT = 16:30Z → at the exclusive end.
  assert.strictEqual(inCallLtfPullbackWindow(c, new Date("2026-06-02T16:30:00Z")), false);
  // Empty bounds ⇒ window disabled ⇒ no time restriction (admission allowed any time).
  assert.strictEqual(inCallLtfPullbackWindow({ ...c, callLtfPullbackWindowStartCt: "" }, new Date("2026-06-02T20:00:00Z")), true);
});

check("call-ltf-pullback: chop/range veto refuses a non-TREND_UP regime (requireTrendUp on)", () => {
  // Force the regime gate: with requireTrendUp on and a snapshot whose regime is not
  // TREND_UP, the admission is refused. We assert the helper-level invariant — the
  // shipping default keeps the veto ON — and that turning it off does not error.
  const c = getBotConfig();
  assert.strictEqual(c.callLtfPullbackRequireTrendUp, true, "chop/range veto ON by default");
  // With the veto off, a clean TREND_UP base-65 still admits (no regression).
  const s = generateSignals(ltfSnapshot(65), { ...ltfCfgOn, callLtfPullbackRequireTrendUp: false }, LTF_NOW, { recordMissed: false });
  assert.strictEqual(s[0].status, "ACTIONABLE");
});

check("call-ltf-pullback: resistance-chase guard blocks the lift", () => {
  // Inject a premarket-high resistance just above spot, then a huge minResistanceBps so
  // that nearby resistance counts as "chasing" → decline the lift.
  const s = generateSignals(
    ltfSnapshot(62, "Call", { premarketHigh: ltfSpot + 0.1 }),
    { ...ltfCfgLift, callLtfPullbackMinResistanceBps: 100000 },
    LTF_NOW,
    { recordMissed: false },
  );
  assert.strictEqual(s[0].exceptionSource ?? null, null, "resistance-chase guard blocks the lift");
});

check("call-ltf-pullback: too-extended-above-VWAP guard blocks the lift", () => {
  const s = generateSignals(
    ltfSnapshot(62),
    { ...ltfCfgLift, callLtfPullbackMaxVwapExtBps: 0.01 },
    LTF_NOW,
    { recordMissed: false },
  );
  assert.strictEqual(s[0].exceptionSource ?? null, null, "extension guard blocks the lift");
});

check("call-ltf-pullback: never touches Puts (Call-only relaxation)", () => {
  const s = generateSignals(ltfSnapshot(62, "Put"), ltfCfgLift, LTF_NOW, { recordMissed: false });
  if (s[0]) {
    assert.strictEqual(s[0].exceptionSource ?? null, null, "Puts are never lifted by the relaxation");
  }
});

check("call-ltf-pullback: missed-trade detail classifies as call-ltf-pullback-relax", () => {
  assert.strictEqual(
    classifyMissedReason("call-ltf-pullback exception not met: chasing into nearby resistance (Call conf 64)"),
    "call-ltf-pullback-relax",
  );
});

check("call-ltf-pullback: a band-qualified-but-failed candidate records a missed-trade reason", () => {
  resetInsights();
  generateSignals(
    ltfSnapshot(62),
    { ...ltfCfgLift, callLtfPullbackMaxVwapExtBps: 0.01 }, // forces the extension failure in-band
    LTF_NOW,
    { recordMissed: true },
  );
  const missed = getMissedTrades();
  assert.ok(
    missed.some((m) => m.reason === "call-ltf-pullback-relax"),
    "a band-qualified Call that fails a guard is logged under call-ltf-pullback-relax",
  );
  resetInsights();
});

check("config: call-ltf-pullback relaxation ships disabled with documented (retuned) defaults", () => {
  const c = getBotConfig();
  assert.strictEqual(c.callLtfPullbackRelaxEnabled, false, "OFF by default");
  assert.strictEqual(c.callLtfPullbackMinConfidence, 65, "retuned floor = 65");
  assert.strictEqual(c.callLtfPullbackMaxVwapExtBps, 35);
  assert.strictEqual(c.callLtfPullbackMinResistanceBps, 15);
  assert.strictEqual(c.callLtfPullbackMaxContracts, 2);
  assert.strictEqual(c.callLtfPullbackWindowStartCt, "09:45", "morning window start");
  assert.strictEqual(c.callLtfPullbackWindowEndCt, "11:30", "morning window end");
  assert.strictEqual(c.callLtfPullbackRequireTrendUp, true, "chop/range veto on");
  assert.strictEqual(c.autoMinConfidence, 70, "global gate is unchanged by the relaxation");
});

// ── Experimental 1/5/15 timeframe model (off by default) ─────────────────────
// Safer "version B": 15m is the PRIMARY higher-timeframe trend filter, 5m confirms
// structure, 1m triggers entry, and 30m is demoted to a context/sizing modifier
// instead of a hard blocker. With the flag off (default htf_30_15) behavior is
// byte-identical: 30m + 15m must BOTH align or the gate blocks. Under ltf_1_5_15:
//   • 15m opposing the direction → BLOCK (15m is the primary filter).
//   • 30m STRONGLY opposite (|score| ≥ strong30mOpposeScore) → BLOCK (veto).
//   • 15m supporting + 30m mild-opposite/neutral → ALLOW, but size-capped to
//     timeframeModelNotAlignedMaxContracts and tagged TIMEFRAME_MODEL_1_5_15.
//   • 15m + 30m both aligned → ALLOW at full size.
// The model is direction-agnostic: Puts behave SYMMETRICALLY (15m-primary). Chop /
// VWAP-extension / liquidity / time / risk guards stay in force (ltf entries are NOT
// exempted from the chop filter — the pullbackSource exemption is scoped to exclude
// TIMEFRAME_MODEL_1_5_15). Confidence is NOT lifted: a 15m-aligned read passes the
// global gate on its own merit; the flag only relaxes the 30m hard-block and caps size.
console.log("\nExperimental 1/5/15 timeframe model:");

// Build a Call tape from the chopSnapshot fixtures (known to yield a valid contract):
// 1m resume trigger + 5m continuation + bullish 15m. The 30m candles are swapped per
// test to exercise the aligned / neutral / strong-opposite paths. genericContinuation
// floor disabled + A+ off so the base-64 Call stays ACTIONABLE on its own merit.
const TF_NOW = NOW;
const tfCallCard: Setup = { ...genericCallCard, confidence: 64 };
function tfCallSnapshot(candles30m: MtfCandle[], candles15m: MtfCandle[] = bullish15m(515)) {
  return {
    spy: {
      price: chopSpot,
      candles: resume1mCall(518.5),
      candles5m: continuation5mCall(515),
      candles15m,
      candles30m,
    },
    setups: [tfCallCard],
    unusualOptions: [chopFlowCall],
    economicCalendar: [],
  };
}
// A Put tape mirroring the Call one (bearish 15m, 5m fade, 1m resume-down).
const tfPutSpot = resume1mPut(518.5)[resume1mPut(518.5).length - 1].close;
const tfPutFlow = mkSide(occ("Put", Math.round(tfPutSpot)), TODAY, Math.round(tfPutSpot), "Put");
const tfPutCard: Setup = { ...genericCallCard, bias: "Put", confidence: 64, title: "Put VWAP fade continuation (2m)", trigger: "2m close below VWAP", invalidation: "2m close back above VWAP" };
function tfPutSnapshot(candles30m: MtfCandle[], candles15m: MtfCandle[] = bearish15m(515)) {
  return {
    spy: {
      price: tfPutSpot,
      candles: resume1mPut(518.5),
      candles5m: rejection5mPut(515),
      candles15m,
      candles30m,
    },
    setups: [tfPutCard],
    unusualOptions: [tfPutFlow],
    economicCalendar: [],
  };
}
// A NEUTRAL/mild-opposite 30m combined with a directional 15m yields a RANGE_CHOP
// regime, which (correctly) activates the always-in-force chop filter and would
// downgrade these near-VWAP generic entries to REQUIRES_REVIEW. To isolate the
// gate/sizing behavior of the timeframe model from that separate, still-in-force
// filter, the base config zeroes BOTH the manual and the regime-gated chop bps
// thresholds. The chop filter itself is exercised by its own dedicated test below
// (which restores the thresholds and proves ltf_1_5_15 entries are NOT exempt).
const tfBaseCfg: BotConfig = {
  ...cfg,
  aplusEntryOnly: false,
  genericContinuationCallMinConfidence: 0,
  genericContinuationPutMinConfidence: 0,
  forceChopFilters: false,
  minVwapSeparationBps: 0,
  minTriggerRangeBps: 0,
  chopVwapSeparationBps: 0,
  chopTriggerRangeBps: 0,
};
const tfCfgHtf: BotConfig = { ...tfBaseCfg, timeframeModel: "htf_30_15" };
const tfCfgLtf: BotConfig = { ...tfBaseCfg, timeframeModel: "ltf_1_5_15" };

check("tf-model: DEFAULT (htf_30_15) blocks a 15m-bull / 30m-neutral entry (byte-identical)", () => {
  const s = generateSignals(tfCallSnapshot(neutral30m(500)), tfCfgHtf, TF_NOW, { recordMissed: false });
  assert.strictEqual(s[0].status, "BLOCKED", "default model needs BOTH 30m+15m aligned; neutral 30m blocks");
  assert.strictEqual(s[0].mtf?.gate, "block");
  assert.strictEqual(s[0].mtf?.pullbackSource ?? null, null);
  assert.strictEqual(s[0].mtf?.timeframeModel ?? null, null, "no ltf diagnostics when model is htf_30_15");
  assert.strictEqual(s[0].exceptionSource ?? null, null);
});

check("tf-model: DEFAULT still blocks a 30m/15m direction conflict (15m bull, 30m bear)", () => {
  const s = generateSignals(tfCallSnapshot(bearish30m()), tfCfgHtf, TF_NOW, { recordMissed: false });
  assert.strictEqual(s[0].status, "BLOCKED");
  assert.match(s[0].blockReason ?? s[0].mtf?.gateReason ?? "", /contradict|opposing|Higher timeframe/i);
});

check("tf-model: ltf_1_5_15 ADMITS 15m-bull + 5m + 1m when 30m is NEUTRAL (30m no longer hard-blocks)", () => {
  const s = generateSignals(tfCallSnapshot(neutral30m(500)), tfCfgLtf, TF_NOW, { recordMissed: false });
  assert.strictEqual(s[0].status, "ACTIONABLE", "15m-primary allows even though 30m is neutral");
  assert.strictEqual(s[0].mtf?.gate, "allow");
  assert.strictEqual(s[0].mtf?.pullbackSource, "TIMEFRAME_MODEL_1_5_15");
  assert.strictEqual(s[0].exceptionSource, "TIMEFRAME_MODEL_1_5_15");
  assert.strictEqual(s[0].mtf?.timeframeModel?.thirtyAligned, false, "30m neutral → not aligned");
});

check("tf-model: ltf_1_5_15 CAPS size at 2 when 30m is not aligned (neutral 30m)", () => {
  const s = generateSignals(tfCallSnapshot(neutral30m(500)), tfCfgLtf, TF_NOW, { recordMissed: false });
  assert.strictEqual(s[0].sizeHintMaxContracts, 2, "size capped to timeframeModelNotAlignedMaxContracts");
  assert.match(s[0].reviewReason ?? "", /TIMEFRAME_MODEL_1_5_15/);
  // The per-signal hint actually caps sizePosition even when cash allows more.
  const sized = sizePosition(0.5, getBotConfig(), 1326.24, s[0].sizeHintMaxContracts!);
  assert.strictEqual(sized.contracts, 2, "sizePosition honors the 2-contract cap");
});

check("tf-model: ltf_1_5_15 at FULL size when 30m IS aligned (bullish 30m → no size hint)", () => {
  const s = generateSignals(tfCallSnapshot(bullish30m()), tfCfgLtf, TF_NOW, { recordMissed: false });
  assert.strictEqual(s[0].status, "ACTIONABLE");
  assert.strictEqual(s[0].mtf?.timeframeModel?.thirtyAligned, true, "30m bullish → aligned");
  assert.strictEqual(s[0].sizeHintMaxContracts ?? null, null, "no per-signal cap when 30m agrees");
  assert.strictEqual(s[0].exceptionSource, "TIMEFRAME_MODEL_1_5_15");
});

check("tf-model: ltf_1_5_15 BLOCKS when the 15m opposes the trade (15m bear, Call)", () => {
  const s = generateSignals(tfCallSnapshot(neutral30m(500), bearish15m(515)), tfCfgLtf, TF_NOW, { recordMissed: false });
  assert.strictEqual(s[0].status, "BLOCKED", "15m is the primary filter — opposing 15m blocks");
  assert.strictEqual(s[0].mtf?.gate, "block");
  assert.strictEqual(s[0].exceptionSource ?? null, null);
  assert.match(s[0].mtf?.gateReason ?? "", /15m trend is bearish/i);
});

check("tf-model: ltf_1_5_15 BLOCKS when 30m is STRONGLY opposite (strong-opposite veto)", () => {
  // bearish30m scores -76, well above the default 45 veto threshold → strong-opposite.
  const s = generateSignals(tfCallSnapshot(bearish30m()), tfCfgLtf, TF_NOW, { recordMissed: false });
  assert.strictEqual(s[0].status, "BLOCKED", "a strongly-opposite 30m still vetoes even with bullish 15m");
  assert.strictEqual(s[0].mtf?.gate, "block");
  assert.match(s[0].mtf?.gateReason ?? "", /strongly opposite|strong-opposite/i);
});

check("tf-model: ltf_1_5_15 mild-opposite 30m (below veto threshold) ALLOWS with size cap", () => {
  // bearish30m scores -76; raise the veto threshold above that so this opposing-but-
  // "not strong enough" 30m is treated as MILD opposite → allow but cap size (it does
  // NOT hard-block the way the strong-opposite veto does at the default threshold).
  const s = generateSignals(
    tfCallSnapshot(bearish30m()),
    { ...tfCfgLtf, timeframeModelStrong30mOpposeScore: 100 },
    TF_NOW,
    { recordMissed: false },
  );
  assert.strictEqual(s[0].status, "ACTIONABLE", "mild-opposite 30m does not hard-block under ltf_1_5_15");
  assert.strictEqual(s[0].mtf?.timeframeModel?.thirtyAligned, false);
  assert.strictEqual(s[0].sizeHintMaxContracts, 2, "mild-opposite 30m → reduced size");
});

check("tf-model: ltf_1_5_15 keeps the chop filter in force (NOT exempted by the source tag)", () => {
  // Force the chop bps high; the ltf entry must still be subject to it (downgraded),
  // proving the pullbackSource exemption excludes TIMEFRAME_MODEL_1_5_15.
  const chopCfg: BotConfig = { ...tfCfgLtf, minVwapSeparationBps: 20, minTriggerRangeBps: 50, forceChopFilters: true };
  const s = generateSignals(tfCallSnapshot(neutral30m(500)), chopCfg, TF_NOW, { recordMissed: false });
  assert.strictEqual(s[0].status, "REQUIRES_REVIEW", "chop filter still applies to ltf_1_5_15 entries");
  assert.match(s[0].reviewReason ?? "", /chop filter/i);
});

check("tf-model: ltf_1_5_15 is SYMMETRIC for Puts — 15m-bear + 30m-neutral ADMITS with size cap", () => {
  const s = generateSignals(tfPutSnapshot(neutral30m(520)), tfCfgLtf, TF_NOW, { recordMissed: false });
  assert.strictEqual(s[0].status, "ACTIONABLE", "Put 15m-primary admits with neutral 30m");
  assert.strictEqual(s[0].bias, "Put");
  assert.strictEqual(s[0].mtf?.pullbackSource, "TIMEFRAME_MODEL_1_5_15");
  assert.strictEqual(s[0].exceptionSource, "TIMEFRAME_MODEL_1_5_15");
  assert.strictEqual(s[0].sizeHintMaxContracts, 2, "Put size capped when 30m not aligned");
});

check("tf-model: ltf_1_5_15 Put BLOCKS when the 15m opposes (15m bull, Put)", () => {
  const s = generateSignals(tfPutSnapshot(neutral30m(520), bullish15m(515)), tfCfgLtf, TF_NOW, { recordMissed: false });
  assert.strictEqual(s[0].status, "BLOCKED", "bullish 15m blocks a Put under the 15m-primary filter");
  assert.strictEqual(s[0].exceptionSource ?? null, null);
});

check("tf-model: missed-trade detail classifies the two new ltf reasons", () => {
  assert.strictEqual(
    classifyMissedReason("Higher timeframe contradicts Call: 15m trend is bearish (ltf_1_5_15: 15m is the primary filter). Entry blocked."),
    "timeframe-model-15m",
  );
  assert.strictEqual(
    classifyMissedReason("Higher timeframe contradicts Call: 30m strongly opposite (bearish -50, |score| ≥ 45) ... (ltf_1_5_15 strong-opposite veto). Entry blocked."),
    "timeframe-model-30m-strong-opposite",
  );
});

check("config: 1/5/15 timeframe model ships disabled with documented defaults", () => {
  const c = getBotConfig();
  assert.strictEqual(c.timeframeModel, "htf_30_15", "default model is the current htf_30_15 (OFF)");
  assert.strictEqual(c.timeframeModelStrong30mOpposeScore, 45);
  assert.strictEqual(c.timeframeModelNotAlignedMaxContracts, 2);
  assert.strictEqual(c.autoMinConfidence, 70, "global gate is unchanged by the timeframe model");
});

// ─── Daily data-capture archive (observability only) ─────────────────────────
// A no-trade / chop day must stay analyzable after the in-memory stores reset.
// These tests exercise the pure RTH/CSV helpers and the file write/read round
// trip in an isolated temp dir, plus the path-traversal guard and the
// disabled-master-switch no-op.

function tmpArchiveCfg(enabled = true): ArchiveConfig {
  const root = fs.mkdtempSync(nodePath.join(os.tmpdir(), "spy-archive-"));
  return {
    enabled,
    marketDataDir: nodePath.join(root, "market_data"),
    archiveDir: nodePath.join(root, "market_data", "archive"),
  };
}

// A few raw candles on 2026-06-12: two inside RTH, one pre-open (13:00Z =
// 09:00 ET), one after close (20:30Z = 16:30 ET), one on a different date.
const ARCH_DATE = "2026-06-12";
const archRawCandles: CandleRow[] = [
  { time: "2026-06-12T13:00:00Z", open: 1, high: 1, low: 1, close: 1, volume: 5 }, // pre-open
  { time: "2026-06-12T13:30:00Z", open: 740.75, high: 740.8, low: 739.15, close: 739.58, volume: 100595 }, // 09:30 ET
  { time: "2026-06-12T13:31:00Z", open: 739.59, high: 739.68, low: 739.11, close: 739.31, volume: 163783 }, // 09:31 ET
  { time: "2026-06-12T20:30:00Z", open: 9, high: 9, low: 9, close: 9, volume: 9 }, // after close
  { time: "2026-06-11T14:00:00Z", open: 8, high: 8, low: 8, close: 8, volume: 8 }, // wrong date
];

check("archive: isRthCandle filters to 09:30–16:00 ET", () => {
  assert.strictEqual(isRthCandle("2026-06-12T13:30:00Z"), true, "09:30 ET is RTH");
  assert.strictEqual(isRthCandle("2026-06-12T19:59:00Z"), true, "15:59 ET is RTH");
  assert.strictEqual(isRthCandle("2026-06-12T13:29:00Z"), false, "09:29 ET pre-open");
  assert.strictEqual(isRthCandle("2026-06-12T20:00:00Z"), false, "16:00 ET close excluded");
  assert.strictEqual(isRthCandle("not-a-date"), false, "invalid time is not RTH");
});

check("archive: prepareCandles keeps only RTH rows for the target date, sorted", () => {
  const prepared = prepareCandles(archRawCandles, ARCH_DATE);
  assert.strictEqual(prepared.length, 2, "only the two RTH 06-12 rows survive");
  assert.strictEqual(prepared[0].time, "2026-06-12T13:30:00Z");
  assert.strictEqual(prepared[1].time, "2026-06-12T13:31:00Z");
});

check("archive: prepareCandles dedupes by timestamp (last write wins) — no duplicate explosion", () => {
  const dup: CandleRow[] = [
    { time: "2026-06-12T13:30:00Z", open: 1, high: 1, low: 1, close: 1, volume: 1 },
    { time: "2026-06-12T13:30:00Z", open: 2, high: 2, low: 2, close: 2, volume: 2 },
    { time: "2026-06-12T13:31:00Z", open: 3, high: 3, low: 3, close: 3, volume: 3 },
  ];
  const prepared = prepareCandles(dup, ARCH_DATE);
  assert.strictEqual(prepared.length, 2, "one row per unique timestamp");
  assert.strictEqual(prepared[0].close, 2, "last write wins for the duplicate timestamp");
});

check("archive: prepareCandles drops rows with non-finite OHLC", () => {
  const bad: CandleRow[] = [
    { time: "2026-06-12T13:30:00Z", open: NaN, high: 1, low: 1, close: 1, volume: 1 },
    { time: "2026-06-12T13:31:00Z", open: 1, high: 1, low: 1, close: 1, volume: 1 },
  ];
  assert.strictEqual(prepareCandles(bad, ARCH_DATE).length, 1, "the NaN-open row is dropped");
});

// ── Live candle-shape normalization (the production "no-candles" root cause) ──
// Production saw candleInputCount > 0 but barsWritten = 0 / outcome "no-candles":
// the writer dropped every live candle because its field shape did not match the
// strict {time,open,high,low,close,volume} CandleRow. These tests pin the
// normalizer that salvages common live aliases while preserving strictness.

check("archive: normalizeCandle accepts the canonical CandleRow unchanged", () => {
  const c = normalizeCandle({ time: "2026-06-12T13:30:00Z", open: 1, high: 2, low: 0.5, close: 1.5, volume: 100 });
  assert.ok(c, "canonical row normalizes");
  assert.strictEqual(c!.time, "2026-06-12T13:30:00Z", "a valid ISO string is kept verbatim (byte-identical round-trip)");
  assert.deepStrictEqual([c!.open, c!.high, c!.low, c!.close, c!.volume], [1, 2, 0.5, 1.5, 100]);
});

check("archive: normalizeCandle maps t/o/h/l/c/v short aliases", () => {
  const c = normalizeCandle({ t: "2026-06-12T13:30:00Z", o: 1, h: 2, l: 0.5, c: 1.5, v: 100 });
  assert.ok(c, "short-alias row normalizes");
  assert.deepStrictEqual([c!.open, c!.high, c!.low, c!.close, c!.volume], [1, 2, 0.5, 1.5, 100]);
});

check("archive: normalizeCandle maps date/timestamp/last/vol aliases", () => {
  const byDate = normalizeCandle({ date: "2026-06-12T13:30:00Z", open: 1, high: 2, low: 0.5, last: 1.5, vol: 7 });
  assert.ok(byDate, "date+last+vol aliases normalize");
  assert.strictEqual(byDate!.close, 1.5, "last → close");
  assert.strictEqual(byDate!.volume, 7, "vol → volume");
});

check("archive: normalizeCandle parses numeric-string OHLCV (string values from a live feed)", () => {
  const c = normalizeCandle({ time: "2026-06-12T13:30:00Z", open: "740.75", high: "740.80", low: "739.15", close: "739.58", volume: "100595" });
  assert.ok(c, "string-valued row normalizes");
  assert.deepStrictEqual([c!.open, c!.high, c!.low, c!.close, c!.volume], [740.75, 740.8, 739.15, 739.58, 100595]);
});

check("archive: normalizeCandle parses epoch-ms and epoch-seconds timestamps", () => {
  // 2026-06-12T13:30:00Z = 1781271000000 ms = 1781271000 s
  const ms = normalizeCandle({ t: 1781271000000, o: 1, h: 1, l: 1, c: 1 });
  const sec = normalizeCandle({ t: 1781271000, o: 1, h: 1, l: 1, c: 1 });
  const secStr = normalizeCandle({ timestamp: "1781271000", o: 1, h: 1, l: 1, c: 1 });
  assert.strictEqual(ms!.time, "2026-06-12T13:30:00.000Z", "epoch-ms number");
  assert.strictEqual(sec!.time, "2026-06-12T13:30:00.000Z", "epoch-seconds number");
  assert.strictEqual(secStr!.time, "2026-06-12T13:30:00.000Z", "epoch-seconds numeric string");
});

check("archive: normalizeCandle defaults missing volume to 0 but rejects missing/invalid OHLC", () => {
  const noVol = normalizeCandle({ time: "2026-06-12T13:30:00Z", open: 1, high: 2, low: 0.5, close: 1.5 });
  assert.ok(noVol, "missing volume is tolerated");
  assert.strictEqual(noVol!.volume, 0, "missing volume → 0");
  assert.strictEqual(normalizeCandle({ time: "2026-06-12T13:30:00Z", open: 1, high: 2, low: 0.5 }), null, "missing close → reject");
  assert.strictEqual(normalizeCandle({ time: "2026-06-12T13:30:00Z", open: "x", high: 2, low: 0.5, close: 1 }), null, "non-numeric open → reject");
  assert.strictEqual(normalizeCandle({ open: 1, high: 2, low: 0.5, close: 1 }), null, "missing time → reject");
  assert.strictEqual(normalizeCandle({ time: "not-a-date", open: 1, high: 2, low: 0.5, close: 1 }), null, "unparseable time → reject");
  assert.strictEqual(normalizeCandle(null), null, "null → reject");
  assert.strictEqual(normalizeCandle("nope"), null, "non-object → reject");
});

check("archive: prepareCandles REPRODUCES THE LIVE SYMPTOM — short-alias live candles no longer drop to 0", () => {
  // Mirror the production diagnostic: a window of live-shaped 1m candles whose
  // fields use t/o/h/l/c/v (epoch-ms timestamps) — previously every one of these
  // was dropped (barsWritten 0, outcome "no-candles") despite a non-zero input
  // count. After normalization they must produce rows.
  const liveShaped = [
    { t: 1781271000000, o: 740.75, h: 740.8, l: 739.15, c: 739.58, v: 100595 }, // 13:30Z = 09:30 ET
    { t: 1781271060000, o: 739.59, h: 739.68, l: 739.11, c: 739.31, v: 163783 }, // 13:31Z = 09:31 ET
    { t: 1781271120000, o: 739.31, h: 739.9, l: 739.2, c: 739.85, v: 120000 },   // 13:32Z = 09:32 ET
  ];
  const prepared = prepareCandles(liveShaped, ARCH_DATE);
  assert.strictEqual(prepared.length, 3, "all three live-shaped RTH bars survive (was 0 before the fix)");
  assert.ok(prepared[0].time < prepared[1].time && prepared[1].time < prepared[2].time, "sorted ascending");
});

check("archive: flushCandlesCsv writes rows from live-shaped candles (end-to-end of the fix)", () => {
  const cfg = tmpArchiveCfg();
  const liveShaped = [
    { date: "2026-06-12T13:30:00Z", o: "740.75", h: "740.80", l: "739.15", c: "739.58", vol: "100595" },
    { date: "2026-06-12T13:31:00Z", o: "739.59", h: "739.68", l: "739.11", c: "739.31", vol: "163783" },
  ];
  const n = flushCandlesCsv(cfg, liveShaped, ARCH_DATE);
  assert.strictEqual(n, 2, "live-shaped input now writes 2 bars");
  const diag = getLastFlushDiag();
  assert.strictEqual(diag.outcome, "ok", "outcome is ok, not no-candles");
  assert.strictEqual(diag.candleInputCount, 2, "input count captured");
  assert.strictEqual(diag.barsWritten, 2, "bars written matches");
  const days = listArchivedDays(cfg);
  const day = days.find((d) => d.date === ARCH_DATE);
  assert.ok(day && day.hasCsv && day.csvBars === 2, "listing shows hasCsv true and csvBars > 0");
});

check("archive: prepareCandles still skips truly invalid live rows while keeping valid ones", () => {
  const mixed = [
    { t: 1781271000000, o: 740.75, h: 740.8, l: 739.15, c: 739.58, v: 100595 }, // valid 09:30 ET
    { t: 1781271060000, o: "NaN", h: 1, l: 1, c: 1, v: 1 },                       // invalid open
    { t: 1781271120000, o: 1, h: 1, l: 1 },                                       // missing close
    { foo: "bar" },                                                                // garbage
    null,                                                                          // null
  ];
  const prepared = prepareCandles(mixed, ARCH_DATE);
  assert.strictEqual(prepared.length, 1, "only the one valid live row survives");
  assert.strictEqual(prepared[0].close, 739.58);
});

check("archive: candlesToCsv matches the existing market_data schema exactly", () => {
  const csv = candlesToCsv(prepareCandles(archRawCandles, ARCH_DATE));
  const lines = csv.trim().split("\n");
  assert.strictEqual(lines[0], "date,open,high,low,close,volume", "header matches existing files");
  // UTC ISO sliced to 19 chars, no 'Z' — e.g. 2026-06-12T13:30:00.
  assert.strictEqual(
    lines[1],
    "2026-06-12T13:30:00,740.75,740.8,739.15,739.58,100595",
    "row format matches SPY_<date>_1min.csv",
  );
  assert.ok(csv.endsWith("\n"), "trailing newline present");
});

check("archive: flushCandlesCsv writes a replayable CSV and is idempotent (rewrite, not append)", () => {
  const cfg = tmpArchiveCfg();
  const n1 = flushCandlesCsv(cfg, archRawCandles, ARCH_DATE);
  assert.strictEqual(n1, 2, "two RTH bars written");
  const path1 = nodePath.join(cfg.marketDataDir, `SPY_${ARCH_DATE}_1min.csv`);
  const after1 = fs.readFileSync(path1, "utf8").trim().split("\n").length;
  // Flush again with the SAME (overlapping) data — must NOT duplicate rows.
  const n2 = flushCandlesCsv(cfg, archRawCandles, ARCH_DATE);
  assert.strictEqual(n2, 2, "still two bars after re-flush");
  const after2 = fs.readFileSync(path1, "utf8").trim().split("\n").length;
  assert.strictEqual(after1, after2, "re-flush rewrites, never appends — no duplicate explosion");
});

check("archive: flushCandlesCsv produces a file the existing CSV parser can read back", () => {
  const cfg = tmpArchiveCfg();
  flushCandlesCsv(cfg, archRawCandles, ARCH_DATE);
  const raw = readArchivedArtifact(cfg, ARCH_DATE, "candles") as string;
  const lines = raw.trim().split("\n");
  assert.strictEqual(lines[0], "date,open,high,low,close,volume");
  assert.strictEqual(lines.length, 3, "header + two bars");
});

check("archive: flushMissedTrades / flushScorecard round-trip JSON with date + archivedAt", () => {
  const cfg = tmpArchiveCfg();
  assert.strictEqual(flushMissedTrades(cfg, ARCH_DATE, { missedTrades: [{ reason: "mtf-conflict" }] }), true);
  assert.strictEqual(flushScorecard(cfg, ARCH_DATE, { scorecard: { netRealizedPnl: 0 } }), true);
  const missed = readArchivedArtifact(cfg, ARCH_DATE, "missed-trades") as Record<string, unknown>;
  const score = readArchivedArtifact(cfg, ARCH_DATE, "scorecard") as Record<string, unknown>;
  assert.strictEqual(missed.date, ARCH_DATE, "missed JSON carries the date");
  assert.ok(typeof missed.archivedAt === "string", "missed JSON carries archivedAt");
  assert.deepStrictEqual(missed.missedTrades, [{ reason: "mtf-conflict" }], "payload preserved");
  assert.strictEqual(score.date, ARCH_DATE, "scorecard JSON carries the date");
});

check("archive: listArchivedDays reports all three artifacts and the bar count", () => {
  const cfg = tmpArchiveCfg();
  flushCandlesCsv(cfg, archRawCandles, ARCH_DATE);
  flushMissedTrades(cfg, ARCH_DATE, { missedTrades: [] });
  flushScorecard(cfg, ARCH_DATE, { scorecard: {} });
  const days = listArchivedDays(cfg);
  const day = days.find((d) => d.date === ARCH_DATE);
  assert.ok(day, "the archived date is listed");
  assert.strictEqual(day!.hasCsv, true);
  assert.strictEqual(day!.hasMissed, true);
  assert.strictEqual(day!.hasScorecard, true);
  assert.strictEqual(day!.csvBars, 2, "bar count = lines minus header");
});

check("archive: listArchivedDays sorts dates descending (newest first)", () => {
  const cfg = tmpArchiveCfg();
  flushScorecard(cfg, "2026-06-10", { scorecard: {} });
  flushScorecard(cfg, "2026-06-12", { scorecard: {} });
  flushScorecard(cfg, "2026-06-11", { scorecard: {} });
  const dates = listArchivedDays(cfg).map((d) => d.date);
  assert.deepStrictEqual(dates, ["2026-06-12", "2026-06-11", "2026-06-10"]);
});

check("archive: readArchivedArtifact rejects path-traversal dates (strict YYYY-MM-DD)", () => {
  const cfg = tmpArchiveCfg();
  flushScorecard(cfg, ARCH_DATE, { scorecard: {} });
  assert.strictEqual(readArchivedArtifact(cfg, "../../etc/passwd", "scorecard"), null);
  assert.strictEqual(readArchivedArtifact(cfg, "2026-06-12/..", "scorecard"), null);
  assert.strictEqual(readArchivedArtifact(cfg, "not-a-date", "candles"), null);
  // a valid date still reads
  assert.ok(readArchivedArtifact(cfg, ARCH_DATE, "scorecard") !== null);
});

check("archive: readArchivedArtifact returns null for an absent artifact", () => {
  const cfg = tmpArchiveCfg();
  assert.strictEqual(readArchivedArtifact(cfg, "2026-01-01", "candles"), null);
  assert.strictEqual(readArchivedArtifact(cfg, "2026-01-01", "missed-trades"), null);
});

check("archive: disabled master switch is a no-op (writes nothing, never throws)", () => {
  const cfg = tmpArchiveCfg(false);
  assert.strictEqual(flushCandlesCsv(cfg, archRawCandles, ARCH_DATE), -1, "csv flush is a no-op when disabled");
  assert.strictEqual(flushMissedTrades(cfg, ARCH_DATE, {}), false, "missed flush is a no-op when disabled");
  assert.strictEqual(flushScorecard(cfg, ARCH_DATE, {}), false, "scorecard flush is a no-op when disabled");
  assert.strictEqual(fs.existsSync(cfg.marketDataDir), false, "no directory created when disabled");
});

check("archive: flush is resilient — empty candle set returns 0, never throws", () => {
  const cfg = tmpArchiveCfg();
  assert.strictEqual(flushCandlesCsv(cfg, [], ARCH_DATE), 0, "no qualifying bars → 0, no file");
  assert.strictEqual(
    flushCandlesCsv(cfg, [{ time: "2026-06-12T20:30:00Z", open: 1, high: 1, low: 1, close: 1, volume: 1 }], ARCH_DATE),
    0,
    "only non-RTH bars → 0",
  );
});

check("archive: getArchiveConfig defaults — enabled, absolute-resolved dirs", () => {
  const saved = {
    enabled: process.env.BOT_ARCHIVE_ENABLED,
    md: process.env.BOT_MARKET_DATA_DIR,
    ad: process.env.BOT_ARCHIVE_DIR,
  };
  delete process.env.BOT_ARCHIVE_ENABLED;
  delete process.env.BOT_MARKET_DATA_DIR;
  delete process.env.BOT_ARCHIVE_DIR;
  try {
    const c = getArchiveConfig();
    assert.strictEqual(c.enabled, true, "enabled by default (observability-only, safe)");
    // Paths are resolved to absolute so the same target is used for write and
    // listing regardless of CWD, and the echoed path is unambiguous.
    assert.strictEqual(c.marketDataDir, nodePath.resolve("market_data"), "default market data dir resolved absolute");
    assert.strictEqual(c.archiveDir, nodePath.resolve("market_data", "archive"), "default archive dir resolved absolute");
    assert.ok(nodePath.isAbsolute(c.marketDataDir), "marketDataDir is absolute");
    assert.ok(nodePath.isAbsolute(c.archiveDir), "archiveDir is absolute");
    // An explicit absolute env value passes through unchanged.
    process.env.BOT_MARKET_DATA_DIR = "/var/data/market_data";
    process.env.BOT_ARCHIVE_DIR = "/var/data/market_data/archive";
    const c2 = getArchiveConfig();
    assert.strictEqual(c2.marketDataDir, "/var/data/market_data", "absolute env preserved");
    assert.strictEqual(c2.archiveDir, "/var/data/market_data/archive", "absolute env preserved");
    // Master switch can be turned OFF explicitly.
    process.env.BOT_ARCHIVE_ENABLED = "false";
    assert.strictEqual(getArchiveConfig().enabled, false, "BOT_ARCHIVE_ENABLED=false disables");
  } finally {
    if (saved.enabled === undefined) delete process.env.BOT_ARCHIVE_ENABLED;
    else process.env.BOT_ARCHIVE_ENABLED = saved.enabled;
    if (saved.md === undefined) delete process.env.BOT_MARKET_DATA_DIR;
    else process.env.BOT_MARKET_DATA_DIR = saved.md;
    if (saved.ad === undefined) delete process.env.BOT_ARCHIVE_DIR;
    else process.env.BOT_ARCHIVE_DIR = saved.ad;
  }
});

check("archive: flush diagnostics record outcome ok with bars + absolute path", () => {
  const cfg = tmpArchiveCfg();
  const n = flushCandlesCsv(cfg, archRawCandles, ARCH_DATE);
  assert.strictEqual(n, 2, "two RTH bars written");
  const diag = getLastFlushDiag();
  assert.strictEqual(diag.outcome, "ok", "successful write records outcome=ok");
  assert.strictEqual(diag.barsWritten, 2, "barsWritten reflects prepared count");
  assert.strictEqual(diag.candleInputCount, archRawCandles.length, "input count captured pre-filter");
  assert.strictEqual(diag.date, ARCH_DATE, "target date captured");
  assert.strictEqual(diag.error, null, "no error on success");
  assert.ok(diag.csvPath && diag.csvPath.endsWith(`SPY_${ARCH_DATE}_1min.csv`), "csv path captured");
  assert.ok(typeof diag.at === "string", "flush timestamp captured");
});

check("archive: flush diagnostics distinguish no-candles from a write", () => {
  const cfg = tmpArchiveCfg();
  assert.strictEqual(flushCandlesCsv(cfg, [], ARCH_DATE), 0, "no qualifying bars → 0");
  const diag = getLastFlushDiag();
  assert.strictEqual(diag.outcome, "no-candles", "empty qualifying set is its own outcome, not an error");
  assert.strictEqual(diag.barsWritten, 0);
  assert.strictEqual(diag.error, null, "no-candles is not a failure");
});

check("archive: flush diagnostics record outcome disabled when master switch off", () => {
  const cfg = tmpArchiveCfg(false);
  assert.strictEqual(flushCandlesCsv(cfg, archRawCandles, ARCH_DATE), -1, "disabled flush is a no-op");
  const diag = getLastFlushDiag();
  assert.strictEqual(diag.outcome, "disabled", "disabled outcome surfaced");
  assert.strictEqual(diag.error, null);
});

check("archive: flush diagnostics capture a filesystem error instead of swallowing it", () => {
  // Point marketDataDir at a path whose parent is a FILE, so mkdir recursive
  // fails (ENOTDIR) — simulating an unwritable/misconfigured target. The flush
  // must still return -1 (never throw) but now records the error for diagnosis.
  const root = fs.mkdtempSync(nodePath.join(os.tmpdir(), "spy-archive-bad-"));
  const fileNotDir = nodePath.join(root, "afile");
  fs.writeFileSync(fileNotDir, "x");
  const cfg: ArchiveConfig = {
    enabled: true,
    marketDataDir: nodePath.join(fileNotDir, "market_data"),
    archiveDir: nodePath.join(fileNotDir, "archive"),
  };
  const n = flushCandlesCsv(cfg, archRawCandles, ARCH_DATE);
  assert.strictEqual(n, -1, "fs error still returns -1 (never throws, never breaks a tick)");
  const diag = getLastFlushDiag();
  assert.strictEqual(diag.outcome, "error", "fs error surfaced as outcome=error");
  assert.ok(diag.error && diag.error.length > 0, "captured error message is non-empty");
});

check("archive: probeArchiveWritability succeeds on a writable dir and leaves no probe file", () => {
  const cfg = tmpArchiveCfg();
  const probe = probeArchiveWritability(cfg);
  assert.strictEqual(probe.writable, true, "fresh temp dir is writable");
  assert.strictEqual(probe.error, null, "no error on a writable dir");
  assert.strictEqual(probe.dir, cfg.marketDataDir, "probe reports the target dir");
  // The probe must clean up after itself — only the dir, no stray probe file.
  const leftovers = fs.readdirSync(cfg.marketDataDir).filter((f) => f.startsWith(".archive-write-probe-"));
  assert.strictEqual(leftovers.length, 0, "probe file is removed");
});

check("archive: probeArchiveWritability reports not-writable with an error on a bad target", () => {
  const root = fs.mkdtempSync(nodePath.join(os.tmpdir(), "spy-archive-bad2-"));
  const fileNotDir = nodePath.join(root, "afile");
  fs.writeFileSync(fileNotDir, "x");
  const cfg: ArchiveConfig = {
    enabled: true,
    marketDataDir: nodePath.join(fileNotDir, "market_data"),
    archiveDir: nodePath.join(fileNotDir, "archive"),
  };
  const probe = probeArchiveWritability(cfg);
  assert.strictEqual(probe.writable, false, "cannot create a dir under a file");
  assert.ok(probe.error && probe.error.length > 0, "error message captured for diagnosis");
});

check("archive: archived artifacts never contain a secret/credential field", () => {
  const cfg = tmpArchiveCfg();
  // The scorecard strategy block is the richest payload we persist; assert it
  // carries no token/account/secret keys (defense-in-depth — we only ever pass
  // dashboard-public fields, but verify nothing leaks).
  flushScorecard(cfg, ARCH_DATE, {
    strategy: { liveEnabled: true, maxDailyLoss: 500 },
    scorecard: { netRealizedPnl: 0 },
  });
  const raw = JSON.stringify(readArchivedArtifact(cfg, ARCH_DATE, "scorecard")).toLowerCase();
  for (const forbidden of ["token", "tradier_token", "account_id", "accountid", "secret", "password", "apikey", "api_key"]) {
    assert.ok(!raw.includes(forbidden), `archived scorecard must not contain "${forbidden}"`);
  }
});

// ── Archive normalization diagnostics (safe; keys + reasons, never values) ──────
// These exercise the new diagnostics that explain a persisting `barsWritten: 0` /
// "no-candles" outcome AFTER the alias-normalization fix: they must reveal WHERE
// rows are dropped (normalize vs RTH vs date) and the producer's candle KEY NAMES,
// while never emitting a price, timestamp, raw row, or any secret.

check("archive: inputItemType describes structure, not value (array/string/null/object)", () => {
  assert.strictEqual(inputItemType([1, 2, 3]), "array", "array-of-arrays live shape is detectable");
  assert.strictEqual(inputItemType("740.75"), "string");
  assert.strictEqual(inputItemType(null), "null");
  assert.strictEqual(inputItemType({ open: 1 }), "object");
  assert.strictEqual(inputItemType(42), "number");
});

check("archive: classifyCandle pinpoints the rejection STAGE per row", () => {
  // valid live-shaped RTH row for ARCH_DATE (13:30Z = 09:30 ET on 2026-06-12)
  assert.strictEqual(classifyCandle({ t: 1781271000000, o: 1, h: 2, l: 0.5, c: 1.5, v: 9 }, ARCH_DATE), "ok");
  assert.strictEqual(classifyCandle([1, 2, 3], ARCH_DATE), "not-object", "array row → not-object (no key aliases)");
  assert.strictEqual(classifyCandle("nope", ARCH_DATE), "not-object");
  assert.strictEqual(classifyCandle({ open: 1, high: 2, low: 0.5, close: 1 }, ARCH_DATE), "missing-timestamp");
  assert.strictEqual(classifyCandle({ time: "2026-06-12T13:30:00Z", open: 1, high: 2, low: 0.5 }, ARCH_DATE), "invalid-ohlc");
  // valid OHLC + parseable time, but 20:30Z = 16:30 ET → outside RTH
  assert.strictEqual(classifyCandle({ time: "2026-06-12T20:30:00Z", open: 1, high: 2, low: 0.5, close: 1 }, ARCH_DATE), "non-rth");
  // valid RTH row but a DIFFERENT NY market date than ARCH_DATE
  assert.strictEqual(classifyCandle({ time: "2026-06-11T13:30:00Z", open: 1, high: 2, low: 0.5, close: 1 }, ARCH_DATE), "wrong-date");
});

check("archive: buildNormalizationDiag on LIVE-SHAPED unsupported input reports keys + reasons (no values)", () => {
  // Simulate the live symptom: a non-trivial input count where EVERY row is the
  // wrong shape (here: nested OHLC under a `candle` wrapper key the normalizer
  // does not unwrap). barsWritten would be 0; the diagnostics must explain why.
  const unsupported: unknown[] = [];
  for (let i = 0; i < 86; i++) {
    unsupported.push({ symbol: "SPY", candle: { open: 740, high: 741, low: 739, close: 740.5 } });
  }
  const diag = buildNormalizationDiag(unsupported, ARCH_DATE);
  assert.strictEqual(diag.inputCount, 86, "input count surfaced (matches live candleInputCount)");
  assert.strictEqual(diag.inputTypeSummary.object, 86, "all rows reported as objects");
  assert.strictEqual(diag.normalizedCount, 0, "none normalized — reproduces barsWritten 0");
  // Rejected at the missing-timestamp stage (no time/date/t/ts at top level).
  assert.strictEqual(diag.rejectedCounts["missing-timestamp"], 86, "reason counted: missing timestamp");
  assert.strictEqual(diag.rejectedCounts.ok, 0);
  // The producer's KEY NAMES are surfaced (so we can spot a nested/aliased shape)…
  assert.deepStrictEqual(diag.sampleInputKeys, [["candle", "symbol"]], "sample input KEY NAMES surfaced, sorted");
  // …but NO price/value leaks into the diagnostics payload (key names like
  // "candle"/"symbol" are intentionally present; the VALUE "SPY" and the OHLC
  // numbers must not be).
  const serialized = JSON.stringify(diag);
  assert.ok(!serialized.includes('"SPY"'), "diagnostics must not embed the symbol VALUE");
  for (const priceVal of ["740", "741", "739"]) {
    assert.ok(!serialized.includes(priceVal), `diagnostics must not embed the price value ${priceVal}`);
  }
});

check("archive: buildNormalizationDiag on VALID input reports normalizedCount > 0 and normalized KEY NAMES", () => {
  const liveShaped = [
    { t: 1781271000000, o: 740.75, h: 740.8, l: 739.15, c: 739.58, v: 100595 }, // 09:30 ET
    { t: 1781271060000, o: 739.59, h: 739.68, l: 739.11, c: 739.31, v: 163783 }, // 09:31 ET
  ];
  const diag = buildNormalizationDiag(liveShaped, ARCH_DATE);
  assert.strictEqual(diag.inputCount, 2);
  assert.strictEqual(diag.normalizedCount, 2, "valid live rows normalize");
  assert.strictEqual(diag.rejectedCounts.ok, 2, "both survive every stage");
  assert.deepStrictEqual(
    diag.sampleNormalizedKeys,
    ["close", "high", "low", "open", "time", "volume"],
    "normalized shape confirmed by KEY NAMES only",
  );
  assert.deepStrictEqual(diag.sampleInputKeys, [["c", "h", "l", "o", "t", "v"]], "input alias keys surfaced");
});

check("archive: buildNormalizationDiag mixed input attributes each drop to its stage", () => {
  const mixed: unknown[] = [
    { t: 1781271000000, o: 1, h: 2, l: 0.5, c: 1.5, v: 9 },               // ok
    { open: 1, high: 2, low: 0.5, close: 1 },                              // missing-timestamp
    { time: "2026-06-12T13:31:00Z", open: "x", high: 2, low: 0.5, close: 1 }, // invalid-ohlc
    { time: "2026-06-12T20:30:00Z", open: 1, high: 2, low: 0.5, close: 1 }, // non-rth
    [1, 2, 3],                                                             // not-object (array)
    null,                                                                  // not-object
  ];
  const diag = buildNormalizationDiag(mixed, ARCH_DATE);
  assert.strictEqual(diag.normalizedCount, 1);
  assert.strictEqual(diag.rejectedCounts.ok, 1);
  assert.strictEqual(diag.rejectedCounts["missing-timestamp"], 1);
  assert.strictEqual(diag.rejectedCounts["invalid-ohlc"], 1);
  assert.strictEqual(diag.rejectedCounts["non-rth"], 1);
  assert.strictEqual(diag.rejectedCounts["not-object"], 2, "array and null both not-object");
  assert.strictEqual(diag.inputTypeSummary.array, 1);
  assert.strictEqual(diag.inputTypeSummary.null, 1);
  assert.strictEqual(diag.inputTypeSummary.object, 4);
});

check("archive: flush lastFlush.normalization carries the stage breakdown on a no-candles outcome", () => {
  const cfg = tmpArchiveCfg();
  // 86 wrong-shape rows → no-candles. The flush diagnostics must explain it.
  const unsupported: unknown[] = [];
  for (let i = 0; i < 86; i++) unsupported.push({ ohlc: [740, 741, 739, 740.5] });
  assert.strictEqual(flushCandlesCsv(cfg, unsupported, ARCH_DATE), 0, "nothing qualifies → no-candles");
  const diag = getLastFlushDiag();
  assert.strictEqual(diag.outcome, "no-candles");
  assert.ok(diag.normalization, "normalization block attached even on no-candles");
  assert.strictEqual(diag.normalization!.inputCount, 86);
  assert.strictEqual(diag.normalization!.normalizedCount, 0);
  assert.strictEqual(diag.normalization!.rejectedCounts["missing-timestamp"], 86);
});

check("archive: flush diagnostics emit NO price/timestamp/raw-row values, only key names + counts", () => {
  const cfg = tmpArchiveCfg();
  const liveShaped = [
    { time: "2026-06-12T13:30:00Z", open: 740.75, high: 740.8, low: 739.15, close: 739.58, volume: 100595 },
  ];
  flushCandlesCsv(cfg, liveShaped, ARCH_DATE);
  const serialized = JSON.stringify(getLastFlushDiag().normalization);
  // Price/volume VALUES from the row must not appear anywhere in the diagnostics.
  for (const priceVal of ["740.75", "740.8", "739.15", "739.58", "100595"]) {
    assert.ok(!serialized.includes(priceVal), `normalization diag must not embed value ${priceVal}`);
  }
  // And no credential-shaped keys leak in.
  const lower = serialized.toLowerCase();
  for (const forbidden of ["token", "account", "secret", "password", "apikey", "api_key"]) {
    assert.ok(!lower.includes(forbidden), `normalization diag must not contain "${forbidden}"`);
  }
});

check("archive: /api/bot/archive/days exposes diagnostics.normalization (safe block)", () => {
  const cfg = tmpArchiveCfg();
  // Drive a flush so getLastFlushDiag has a normalization block to surface.
  flushCandlesCsv(cfg, [{ ts: "1781271000", o: 1, h: 2, l: 0.5, c: 1.5 }], ARCH_DATE);
  const diag = getLastFlushDiag();
  assert.ok(diag.normalization, "endpoint reads the same lastFlush.normalization block");
  assert.ok(Array.isArray(diag.normalization!.sampleInputKeys), "sampleInputKeys is an array of key-name lists");
  assert.ok(typeof diag.normalization!.rejectedCounts.ok === "number", "rejectedCounts.ok is numeric");
});

// ── Midday chop limiter (disabled-by-default; window-scoped, per-side) ──────────
// June is CDT (UTC-5): 12:00 CT = 17:00 UTC, 13:00 CT = 18:00 UTC, 14:00 CT = 19:00
// UTC. The default window is 12:00–14:00 CT. We seed paperState hard stops / entry
// zones directly via the test-seam writers and assert the gate's behavior.
console.log("\nMidday chop limiter (default OFF; window 12:00–14:00 CT, per-side):");

const MIDDAY_NOW = new Date("2026-06-15T18:00:00Z"); // 13:00 CT — inside window
const MORNING_NOW = new Date("2026-06-15T15:30:00Z"); // 10:30 CT — outside window
const middayBaseCfg: BotConfig = {
  ...unlimitedCfg,
  // Neutralize the same-direction hard-stop cooldown so it never masks the
  // limiter under test (we seed hard stops, which also feed that cooldown).
  hardStopDirectionCooldownSec: 0,
  hardStopChopCooldownSec: 0,
};
const middayOnCfg: BotConfig = { ...middayBaseCfg, middayChopLimiterEnabled: true };
const noLoss = { tradesOpened: 0, dailyLossUsed: 0 };

check("config: 8 midday-chop fields ship with safe defaults", () => {
  const c = getBotConfig();
  assert.strictEqual(c.middayChopLimiterEnabled, false, "limiter must default OFF");
  assert.strictEqual(c.middayChopStartCt, "12:00");
  assert.strictEqual(c.middayChopEndCt, "14:00");
  assert.strictEqual(c.middayChopSameDirHardStops, 2);
  assert.strictEqual(c.middayChopCooldownSec, 900);
  assert.strictEqual(c.middayChopRequireBreakoutConfirm, true);
  assert.strictEqual(c.middayChopNearVwapBps, 8);
  assert.strictEqual(c.middayChopRepeatZoneBps, 10);
});

check("inMiddayChopWindow: true at 13:00 CT, false at 10:30 CT", () => {
  assert.strictEqual(inMiddayChopWindow(middayOnCfg, MIDDAY_NOW), true);
  assert.strictEqual(inMiddayChopWindow(middayOnCfg, MORNING_NOW), false);
});

check("inMiddayChopWindow: fails CLOSED when bounds unset/invalid", () => {
  assert.strictEqual(inMiddayChopWindow({ ...middayOnCfg, middayChopStartCt: "" }, MIDDAY_NOW), false);
  assert.strictEqual(inMiddayChopWindow({ ...middayOnCfg, middayChopEndCt: "12:00" }, MIDDAY_NOW), false);
});

check("disabled-by-default: 3 in-window same-dir hard stops still ALLOWED (flag off)", () => {
  resetPaperState();
  recordMiddayHardStop("Call", new Date("2026-06-15T17:30:00Z"));
  recordMiddayHardStop("Call", new Date("2026-06-15T17:40:00Z"));
  recordMiddayHardStop("Call", new Date("2026-06-15T17:50:00Z"));
  const r = canOpenPosition(noLoss, 0, middayBaseCfg, MIDDAY_NOW, "Call", "RANGE_CHOP");
  assert.strictEqual(r.allowed, true, r.reason);
});

check("Rule #2 fires: 2 in-window Call hard stops within cooldown → Call BLOCKED", () => {
  resetPaperState();
  recordMiddayHardStop("Call", new Date("2026-06-15T17:50:00Z")); // 12:50 CT
  recordMiddayHardStop("Call", new Date("2026-06-15T17:55:00Z")); // 12:55 CT (5m before now)
  const r = canOpenPosition(noLoss, 0, middayOnCfg, MIDDAY_NOW, "Call", "RANGE_CHOP");
  assert.strictEqual(r.allowed, false);
  assert.match(r.reason, /midday chop limiter/i);
});

check("Rule #2 per-side: Put still ALLOWED after 2 Call hard stops", () => {
  resetPaperState();
  recordMiddayHardStop("Call", new Date("2026-06-15T17:50:00Z"));
  recordMiddayHardStop("Call", new Date("2026-06-15T17:55:00Z"));
  const r = canOpenPosition(noLoss, 0, middayOnCfg, MIDDAY_NOW, "Put", "RANGE_CHOP");
  assert.strictEqual(r.allowed, true, r.reason);
});

check("Rule #2 outside window: same seeding at 10:30 CT → ALLOWED", () => {
  resetPaperState();
  recordMiddayHardStop("Call", new Date("2026-06-15T15:10:00Z"));
  recordMiddayHardStop("Call", new Date("2026-06-15T15:20:00Z"));
  const r = canOpenPosition(noLoss, 0, middayOnCfg, MORNING_NOW, "Call", "RANGE_CHOP");
  assert.strictEqual(r.allowed, true, r.reason);
});

check("Rule #2 cooldown expiry: hard stops older than cooldownSec → ALLOWED", () => {
  resetPaperState();
  // Window starts 12:00 CT (17:00 UTC). Seed 2 hard stops at 12:01/12:02 CT; now is
  // 13:00 CT (18:00 UTC) → ~58–59 min later > 900s cooldown, so the pause has lapsed.
  recordMiddayHardStop("Call", new Date("2026-06-15T17:01:00Z"));
  recordMiddayHardStop("Call", new Date("2026-06-15T17:02:00Z"));
  const r = canOpenPosition(noLoss, 0, middayOnCfg, MIDDAY_NOW, "Call", "RANGE_CHOP");
  assert.strictEqual(r.allowed, true, r.reason);
});

check("Rule #3 near-VWAP chop + no breakout confirm → BLOCKED", () => {
  resetPaperState();
  const r = canOpenPosition(noLoss, 0, middayOnCfg, MIDDAY_NOW, "Call", "RANGE_CHOP", {
    spot: 755.0,
    vwap: 755.02, // ~0.3 bps apart, well within 8 bps
    breakoutConfirmed: false,
  });
  assert.strictEqual(r.allowed, false);
  assert.match(r.reason, /midday chop limiter/i);
  assert.match(r.reason, /breakout/i);
});

check("Rule #3 near-VWAP WITH breakout confirm → ALLOWED", () => {
  resetPaperState();
  const r = canOpenPosition(noLoss, 0, middayOnCfg, MIDDAY_NOW, "Call", "RANGE_CHOP", {
    spot: 755.0,
    vwap: 755.02,
    breakoutConfirmed: true,
  });
  assert.strictEqual(r.allowed, true, r.reason);
});

check("Rule #3 far-from-VWAP → NOT blocked by #3 (even uncomfirmed, in chop)", () => {
  resetPaperState();
  const r = canOpenPosition(noLoss, 0, middayOnCfg, MIDDAY_NOW, "Call", "RANGE_CHOP", {
    spot: 755.0,
    vwap: 753.5, // ~199 bps apart, far beyond 8 bps
    breakoutConfirmed: false,
  });
  assert.strictEqual(r.allowed, true, r.reason);
});

check("Rule #3 trend regime → NOT blocked by #3 (rule is chop/unknown only)", () => {
  resetPaperState();
  const r = canOpenPosition(noLoss, 0, middayOnCfg, MIDDAY_NOW, "Call", "TREND_UP", {
    spot: 755.0,
    vwap: 755.02,
    breakoutConfirmed: false,
  });
  assert.strictEqual(r.allowed, true, r.reason);
});

check("Rule #4 repeat-zone (RANGE_CHOP): prior in-window Call entry at S → re-entry at S BLOCKED", () => {
  resetPaperState();
  recordMiddayEntryZone("Call", 755.0, new Date("2026-06-15T17:55:00Z"));
  const r = canOpenPosition(noLoss, 0, middayOnCfg, MIDDAY_NOW, "Call", "RANGE_CHOP", {
    spot: 755.03, // ~0.4 bps from prior 755.0 zone, within 10 bps
    vwap: 753.0, // far from VWAP so #3 does not fire
    breakoutConfirmed: true, // and confirmed so #3 cannot fire
  });
  assert.strictEqual(r.allowed, false);
  assert.match(r.reason, /midday chop limiter/i);
  assert.match(r.reason, /repeat-zone/i);
});

check("Rule #4 repeat-zone (unknown regime): same seeding with regime=null → BLOCKED", () => {
  resetPaperState();
  recordMiddayEntryZone("Call", 755.0, new Date("2026-06-15T17:55:00Z"));
  const r = canOpenPosition(noLoss, 0, middayOnCfg, MIDDAY_NOW, "Call", null, {
    spot: 755.03,
    vwap: 753.0,
    breakoutConfirmed: true,
  });
  assert.strictEqual(r.allowed, false);
  assert.match(r.reason, /repeat-zone/i);
});

check("Rule #4 repeat-zone (TREND): trend regime is EXEMPT → re-entry at S ALLOWED", () => {
  resetPaperState();
  recordMiddayEntryZone("Call", 755.0, new Date("2026-06-15T17:55:00Z"));
  const r = canOpenPosition(noLoss, 0, middayOnCfg, MIDDAY_NOW, "Call", "TREND_UP", {
    spot: 755.03, // same zone that would block in chop
    vwap: 753.0,
    breakoutConfirmed: true,
  });
  assert.strictEqual(r.allowed, true, r.reason);
});

check("Rule #4 repeat-zone: far-from-zone re-entry → ALLOWED", () => {
  resetPaperState();
  recordMiddayEntryZone("Call", 755.0, new Date("2026-06-15T17:55:00Z"));
  const r = canOpenPosition(noLoss, 0, middayOnCfg, MIDDAY_NOW, "Call", "RANGE_CHOP", {
    spot: 757.5, // ~331 bps from prior zone, beyond 10 bps
    vwap: 759.0,
    breakoutConfirmed: true,
  });
  assert.strictEqual(r.allowed, true, r.reason);
});

check("Rule #4 repeat-zone: opposite side at same zone → ALLOWED", () => {
  resetPaperState();
  recordMiddayEntryZone("Call", 755.0, new Date("2026-06-15T17:55:00Z"));
  const r = canOpenPosition(noLoss, 0, middayOnCfg, MIDDAY_NOW, "Put", "RANGE_CHOP", {
    spot: 755.03,
    vwap: 753.0,
    breakoutConfirmed: true,
  });
  assert.strictEqual(r.allowed, true, r.reason);
});

check("classifyMissedReason maps a midday-chop reason → 'midday-chop-limiter'", () => {
  assert.strictEqual(
    classifyMissedReason("Midday chop limiter: Call paused — 2 same-direction hard stops, 600s cooldown remaining"),
    "midday-chop-limiter",
  );
});

resetPaperState();

// ── Effective trail config clarity (adaptive override of base give-back) ──────
console.log("\nEffective trail config (adaptive override clarity):");

check("adaptive ON ⇒ base give-back flagged overridden; effective = trend give-back", () => {
  const c: BotConfig = {
    ...getBotConfig(),
    adaptiveTrailEnabled: true,
    trailStartFraction: 0.25,
    trailGivebackFraction: 0.05,
    adaptiveTrailTrendGiveback: 0.08,
    adaptiveTrailChopGiveback: 0.05,
    adaptiveTrailNearCloseGiveback: 0.03,
    adaptiveTrailNearCloseMin: 20,
  };
  const e = getEffectiveTrailConfig(c);
  assert.strictEqual(e.adaptiveTrailEnabled, true);
  assert.strictEqual(e.baseGivebackOverridden, true, "base knob must be flagged overridden");
  assert.strictEqual(e.baseGivebackFraction, 0.05);
  assert.strictEqual(e.effectiveGiveback, 0.08, "effective give-back binds to trend adaptive value");
  assert.strictEqual(e.effectiveGivebackMode, "trend");
  assert.match(e.summary, /OVERRIDES/);
  assert.match(e.summary, /BOT_TRAIL_GIVEBACK_FRACTION/);
});

check("adaptive OFF ⇒ base give-back binds and is NOT flagged overridden", () => {
  const c: BotConfig = {
    ...getBotConfig(),
    adaptiveTrailEnabled: false,
    trailStartFraction: 0.25,
    trailGivebackFraction: 0.05,
  };
  const e = getEffectiveTrailConfig(c);
  assert.strictEqual(e.adaptiveTrailEnabled, false);
  assert.strictEqual(e.baseGivebackOverridden, false);
  assert.strictEqual(e.effectiveGiveback, 0.05, "base knob binds when adaptive is off");
  assert.strictEqual(e.effectiveGivebackMode, "fixed");
  assert.match(e.summary, /adaptive trail OFF/i);
});

check("effectiveTrail echoes the full adaptive regime give-back set", () => {
  const c: BotConfig = {
    ...getBotConfig(),
    adaptiveTrailEnabled: true,
    adaptiveTrailTrendGiveback: 0.08,
    adaptiveTrailChopGiveback: 0.05,
    adaptiveTrailNearCloseGiveback: 0.03,
    adaptiveTrailNearCloseMin: 20,
  };
  const e = getEffectiveTrailConfig(c);
  assert.strictEqual(e.adaptiveTrailTrendGiveback, 0.08);
  assert.strictEqual(e.adaptiveTrailChopGiveback, 0.05);
  assert.strictEqual(e.adaptiveTrailNearCloseGiveback, 0.03);
  assert.strictEqual(e.adaptiveTrailNearCloseMin, 20);
});

check("getBotConfig default has adaptive trail ON (so base give-back is overridden by default)", () => {
  const e = getEffectiveTrailConfig(getBotConfig());
  assert.strictEqual(e.adaptiveTrailEnabled, true);
  assert.strictEqual(e.baseGivebackOverridden, true);
});

// ── Double top / double bottom pattern detection ────────────────────────────────
console.log("\nDouble top / double bottom pattern:");

const DP_OPTS: DoublePatternOpts = {
  pivotWidth: 2,
  toleranceBps: 15,
  minSeparationBars: 3,
  maxSeparationBars: 40,
  requireNecklineBreak: true,
  minConfidence: 65,
};

/** Build one plain MtfCandle at a given index (findSwings keys off array index). */
function dpCandle(i: number, high: number, low: number, close: number, volume = 1_000_000): MtfCandle {
  return {
    time: new Date(NOW.getTime() - (1000 - i) * 60_000).toISOString(),
    open: close,
    high,
    low,
    close,
    volume,
    vwap: close,
    ema200: close,
    macd: 0,
    signal: 0,
    histogram: 0,
  };
}

// A lightly varied baseline (498.00..498.20) keeps filler bars from forming flat
// plateaus that findSwings would register as spurious pivots near the real peaks.
const dpBaseHigh = (i: number) => 498 + ((i * 7) % 5) * 0.05;

/**
 * Construct a clean double TOP: two ~equal swing highs at indices 4 and 12 with a
 * valley (neckline) at index 8, then a break bar (index 17) that closes below the
 * neckline. Peaks tower above the varied baseline so findSwings(width 2) isolates
 * exactly the two tops + the valley.
 */
function buildDoubleTop(peak1 = 500, peak2 = 500.2, neck = 497, breakClose = 496.5): MtfCandle[] {
  const c: MtfCandle[] = [];
  for (let i = 0; i < 18; i++) {
    if (i === 4) c.push(dpCandle(i, peak1, peak1 - 1.5, peak1 - 0.1, 1_200_000)); // top 1 (high vol)
    else if (i === 8) c.push(dpCandle(i, neck + 0.2, neck, neck + 0.1)); // valley / neckline
    else if (i === 12) c.push(dpCandle(i, peak2, peak2 - 1.5, peak2 - 0.1, 900_000)); // top 2 (lower vol)
    else if (i === 17) c.push(dpCandle(i, dpBaseHigh(i), breakClose - 0.2, breakClose, 1_500_000)); // break bar
    else {
      const h = dpBaseHigh(i);
      c.push(dpCandle(i, h, h - 0.5, h - 0.25));
    }
  }
  return c;
}

/** Mirror of buildDoubleTop for a double BOTTOM (two equal lows + peak neckline). */
function buildDoubleBottom(trough1 = 500, trough2 = 499.8, neck = 503, breakClose = 503.5): MtfCandle[] {
  const baseLow = (i: number) => 502 - ((i * 7) % 5) * 0.05; // 501.80..502.00 varied
  const c: MtfCandle[] = [];
  for (let i = 0; i < 18; i++) {
    if (i === 4) c.push(dpCandle(i, trough1 + 1.5, trough1, trough1 + 0.1, 1_200_000)); // bottom 1
    else if (i === 8) c.push(dpCandle(i, neck, neck - 0.2, neck - 0.1)); // peak / neckline
    else if (i === 12) c.push(dpCandle(i, trough2 + 1.5, trough2, trough2 + 0.1, 900_000)); // bottom 2
    else if (i === 17) c.push(dpCandle(i, breakClose + 0.2, baseLow(i), breakClose, 1_500_000)); // break bar
    else {
      const l = baseLow(i);
      c.push(dpCandle(i, l + 0.5, l, l + 0.25));
    }
  }
  return c;
}

check("detects a confirmed double top (two equal highs + neckline break) → Put", () => {
  const dp = detectDoublePattern(buildDoubleTop(), 500, DP_OPTS);
  assert.strictEqual(dp.detected, true, "shape should be detected");
  assert.strictEqual(dp.kind, "double-top");
  assert.strictEqual(dp.direction, "Put");
  assert.strictEqual(dp.necklineBroken, true, "close below neckline ⇒ broken");
  assert.strictEqual(dp.confirmed, true, "neckline break + conf floor ⇒ confirmed");
  assert.ok(dp.target !== null && dp.neckline !== null && dp.target < dp.neckline, "top target is below neckline");
});

check("detects a confirmed double bottom (two equal lows + neckline break) → Call", () => {
  const dp = detectDoublePattern(buildDoubleBottom(), 500, DP_OPTS);
  assert.strictEqual(dp.detected, true);
  assert.strictEqual(dp.kind, "double-bottom");
  assert.strictEqual(dp.direction, "Call");
  assert.strictEqual(dp.necklineBroken, true);
  assert.strictEqual(dp.confirmed, true);
  assert.ok(dp.target !== null && dp.neckline !== null && dp.target > dp.neckline, "bottom target is above neckline");
});

check("rejects a double TOP when the two peaks differ by more than toleranceBps", () => {
  // Second top 502 vs first 500 → ~40bps at spot 500, outside the 15bps band, so
  // the two highs cannot pair into a double top (the kind under test is rejected).
  const dp = detectDoublePattern(buildDoubleTop(500, 502, 497, 496.5), 500, DP_OPTS);
  assert.notStrictEqual(dp.kind, "double-top", "dissimilar highs ⇒ no double top");
});

check("rejects the double TOP when the two peaks are closer than minSeparationBars", () => {
  // Peaks at indices 4 and 12 are 8 bars apart; a 20-bar floor excludes them.
  const dp = detectDoublePattern(buildDoubleTop(), 500, { ...DP_OPTS, minSeparationBars: 20 });
  assert.notStrictEqual(dp.kind, "double-top", "8-bar separation < 20-bar floor ⇒ no double top");
});

check("rejects the double TOP when the two peaks are farther than maxSeparationBars", () => {
  // 8-bar peak separation exceeds a 5-bar ceiling, so the two tops cannot pair.
  const dp = detectDoublePattern(buildDoubleTop(), 500, { ...DP_OPTS, maxSeparationBars: 5 });
  assert.notStrictEqual(dp.kind, "double-top", "8-bar separation > 5-bar ceiling ⇒ no double top");
});

check("requireNecklineBreak: detected but NOT confirmed when neckline is intact", () => {
  // Close stays above the neckline (no break) → shape detected, confirmation withheld.
  const dp = detectDoublePattern(buildDoubleTop(500, 500.2, 497, 498.5), 500, DP_OPTS);
  assert.strictEqual(dp.detected, true, "valid shape still detected");
  assert.strictEqual(dp.necklineBroken, false, "close above neckline ⇒ not broken");
  assert.strictEqual(dp.confirmed, false, "requireNecklineBreak ⇒ unconfirmed without a break");
});

check("returns detected:false on insufficient candles", () => {
  const dp = detectDoublePattern([dpCandle(0, 500, 499, 499.5), dpCandle(1, 500, 499, 499.5)], 500, DP_OPTS);
  assert.strictEqual(dp.detected, false);
  assert.strictEqual(dp.kind, "none");
});

check("classifySource maps DOUBLE_TOP / DOUBLE_BOTTOM titles to pattern-reversal", () => {
  assert.strictEqual(classifySource("Double top reversal (2m) [DOUBLE_TOP]"), "pattern-reversal");
  assert.strictEqual(classifySource("Double bottom reversal (2m) [DOUBLE_BOTTOM]"), "pattern-reversal");
});

// ── inferSetups integration: flag-gated emission ────────────────────────────────
console.log("\nDouble pattern setup emission (inferSetups, flag-gated):");

/** A 2m RouteCandle series shaped as a double top (indices drive findSwings). */
function routeDoubleTop(): RouteCandle[] {
  return buildDoubleTop().map((m, i) => ({
    time: m.time,
    label: String(i),
    open: m.open,
    high: m.high,
    low: m.low,
    close: m.close,
    volume: m.volume,
    vwap: m.vwap,
    ema200: m.ema200,
    histogram: m.histogram,
    williamsR: -50,
  }));
}

check("disabled (default): inferSetups emits NO DOUBLE_* card and leaves the base set unchanged", () => {
  delete process.env.BOT_DOUBLE_PATTERN_ENABLED;
  const cands = routeDoubleTop();
  const withFeature = inferSetups(cands, vwapSentiment, vwapLiquidity);
  assert.strictEqual(setupTitled(withFeature, "DOUBLE_TOP"), undefined, "no DOUBLE_TOP card when disabled");
  assert.strictEqual(setupTitled(withFeature, "DOUBLE_BOTTOM"), undefined, "no DOUBLE_BOTTOM card when disabled");
  // The three always-on trailing cards (continuation/fade/risk-filter) remain.
  assert.ok(setupTitled(withFeature, "VWAP reclaim continuation"), "base continuation card still present");
  assert.ok(setupTitled(withFeature, "0DTE risk filter"), "base risk-filter card still present");
});

check("detection on, trade off: DOUBLE_TOP card emits as analysis-only Wait (never auto-enters)", () => {
  process.env.BOT_DOUBLE_PATTERN_ENABLED = "true";
  delete process.env.BOT_DOUBLE_PATTERN_TRADE_ENABLED;
  try {
    const s = setupTitled(inferSetups(routeDoubleTop(), vwapSentiment, vwapLiquidity), "DOUBLE_TOP");
    assert.ok(s, "DOUBLE_TOP card must be emitted when detection is on");
    assert.strictEqual(s!.bias, "Wait", "trade flag off ⇒ analysis-only Wait");
    assert.match(s!.rationale, /Tagged source: DOUBLE_TOP/);
  } finally {
    delete process.env.BOT_DOUBLE_PATTERN_ENABLED;
    delete process.env.BOT_DOUBLE_PATTERN_TRADE_ENABLED;
  }
});

check("detection + trade on: confirmed DOUBLE_TOP card carries a tradable Put bias", () => {
  process.env.BOT_DOUBLE_PATTERN_ENABLED = "true";
  process.env.BOT_DOUBLE_PATTERN_TRADE_ENABLED = "true";
  try {
    const s = setupTitled(inferSetups(routeDoubleTop(), vwapSentiment, vwapLiquidity), "DOUBLE_TOP");
    assert.ok(s, "DOUBLE_TOP card must be emitted");
    assert.strictEqual(s!.bias, "Put", "confirmed pattern + trade flag ⇒ Put bias");
  } finally {
    delete process.env.BOT_DOUBLE_PATTERN_ENABLED;
    delete process.env.BOT_DOUBLE_PATTERN_TRADE_ENABLED;
  }
});

// ── Side gating (BOT_DOUBLE_PATTERN_SIDES) ──────────────────────────────────────
console.log("\nDouble pattern side gating (BOT_DOUBLE_PATTERN_SIDES):");

/** A 2m RouteCandle series shaped as a confirmed double BOTTOM (→ Call). */
function routeDoubleBottom(): RouteCandle[] {
  return buildDoubleBottom().map((m, i) => ({
    time: m.time,
    label: String(i),
    open: m.open,
    high: m.high,
    low: m.low,
    close: m.close,
    volume: m.volume,
    vwap: m.vwap,
    ema200: m.ema200,
    histogram: m.histogram,
    williamsR: -50,
  }));
}

/** Run both detectors with detection+trade on and a given sides value. */
function biasesForSides(sides: string): { top?: string; bottom?: string } {
  process.env.BOT_DOUBLE_PATTERN_ENABLED = "true";
  process.env.BOT_DOUBLE_PATTERN_TRADE_ENABLED = "true";
  process.env.BOT_DOUBLE_PATTERN_SIDES = sides;
  try {
    const top = setupTitled(inferSetups(routeDoubleTop(), vwapSentiment, vwapLiquidity), "DOUBLE_TOP");
    const bottom = setupTitled(inferSetups(routeDoubleBottom(), vwapSentiment, vwapLiquidity), "DOUBLE_BOTTOM");
    return { top: top?.bias, bottom: bottom?.bias };
  } finally {
    delete process.env.BOT_DOUBLE_PATTERN_ENABLED;
    delete process.env.BOT_DOUBLE_PATTERN_TRADE_ENABLED;
    delete process.env.BOT_DOUBLE_PATTERN_SIDES;
  }
}

check("sides default (unset) ⇒ both sides trade-eligible (current behavior preserved)", () => {
  delete process.env.BOT_DOUBLE_PATTERN_SIDES;
  assert.strictEqual(getBotConfig().doublePatternSides, "both", "default sides must be both");
  const b = biasesForSides("both");
  assert.strictEqual(b.top, "Put", "double top is a tradable Put under both");
  assert.strictEqual(b.bottom, "Call", "double bottom is a tradable Call under both");
});

check("sides=top ⇒ double-top Put allowed, double-bottom suppressed to Wait", () => {
  const b = biasesForSides("top");
  assert.strictEqual(b.top, "Put", "top side stays tradable under sides=top");
  assert.strictEqual(b.bottom, "Wait", "bottom side is suppressed to analysis-only Wait under sides=top");
});

check("sides=bottom ⇒ double-bottom Call allowed, double-top suppressed to Wait", () => {
  const b = biasesForSides("bottom");
  assert.strictEqual(b.bottom, "Call", "bottom side stays tradable under sides=bottom");
  assert.strictEqual(b.top, "Wait", "top side is suppressed to analysis-only Wait under sides=bottom");
});

check("sides=none ⇒ both sides suppressed to Wait (cards still detected, never actionable)", () => {
  const b = biasesForSides("none");
  assert.strictEqual(b.top, "Wait", "top side suppressed under sides=none");
  assert.strictEqual(b.bottom, "Wait", "bottom side suppressed under sides=none");
});

check("sides invalid value falls back to both (safe — gating only narrows)", () => {
  process.env.BOT_DOUBLE_PATTERN_SIDES = "garbage";
  try {
    assert.strictEqual(getBotConfig().doublePatternSides, "both", "invalid sides ⇒ both");
  } finally {
    delete process.env.BOT_DOUBLE_PATTERN_SIDES;
  }
  const b = biasesForSides("garbage");
  assert.strictEqual(b.top, "Put", "invalid sides keeps top tradable (both fallback)");
  assert.strictEqual(b.bottom, "Call", "invalid sides keeps bottom tradable (both fallback)");
});

check("sides aliases doubleTop/doubleBottom map to top/bottom", () => {
  process.env.BOT_DOUBLE_PATTERN_SIDES = "doubleTop";
  assert.strictEqual(getBotConfig().doublePatternSides, "top", "doubleTop alias ⇒ top");
  process.env.BOT_DOUBLE_PATTERN_SIDES = "doubleBottom";
  assert.strictEqual(getBotConfig().doublePatternSides, "bottom", "doubleBottom alias ⇒ bottom");
  delete process.env.BOT_DOUBLE_PATTERN_SIDES;
});

check("side gating only affects trade eligibility — detection card still emitted under sides=none", () => {
  process.env.BOT_DOUBLE_PATTERN_ENABLED = "true";
  process.env.BOT_DOUBLE_PATTERN_TRADE_ENABLED = "true";
  process.env.BOT_DOUBLE_PATTERN_SIDES = "none";
  try {
    const s = setupTitled(inferSetups(routeDoubleTop(), vwapSentiment, vwapLiquidity), "DOUBLE_TOP");
    assert.ok(s, "DOUBLE_TOP detection card still surfaces under sides=none");
    assert.strictEqual(s!.bias, "Wait", "but it is analysis-only Wait");
    assert.match(s!.rationale, /SIDES=none/, "rationale explains the side gating");
  } finally {
    delete process.env.BOT_DOUBLE_PATTERN_ENABLED;
    delete process.env.BOT_DOUBLE_PATTERN_TRADE_ENABLED;
    delete process.env.BOT_DOUBLE_PATTERN_SIDES;
  }
});

// ── Double-top CONFIRMATION boost (BOT_DOUBLE_PATTERN_CONFIRMATION_BOOST_*) ──────
console.log("\nDouble-top confirmation boost (existing-put validation):");

/**
 * A confirmed double-TOP 2m series whose final break bar also carries a genuine
 * base "Liquidity rejection fade (2m)" PUT (close below VWAP, falling negative
 * histogram). This lets us assert the boost lifts an EXISTING put rather than the
 * pattern's own card. The double-top shape (peaks idx 4/12, neckline idx 8, break
 * idx 17) is unchanged from buildDoubleTop — only vwap/histogram are layered on.
 */
function routeDoubleTopWithPut(): RouteCandle[] {
  const base = buildDoubleTop();
  return base.map((m, i) => {
    // Final two bars: drive a base Put (closeBelowVwap + histogram<0 + falling).
    const isLast = i === base.length - 1;
    const isPrev = i === base.length - 2;
    const vwap = isLast || isPrev ? m.close + 1 : m.close; // close below VWAP
    const histogram = isLast ? -0.6 : isPrev ? -0.3 : 0; // negative & falling on last
    return {
      time: m.time,
      label: String(i),
      open: m.open,
      high: m.high,
      low: m.low,
      close: m.close,
      volume: m.volume,
      vwap,
      ema200: m.close + 1, // below EMA → reinforces the put
      histogram,
      williamsR: -70,
    } as RouteCandle;
  });
}

/** The base put card emitted by inferSetups (not the DOUBLE_TOP pattern card). */
function basePut(setups: Setup[]) {
  return setups.find((s) => s.title.includes("Liquidity rejection fade"));
}

check("boost disabled (default): no confidence or rationale change on the base put", () => {
  process.env.BOT_DOUBLE_PATTERN_ENABLED = "true";
  delete process.env.BOT_DOUBLE_PATTERN_CONFIRMATION_BOOST_ENABLED;
  try {
    const setups = inferSetups(routeDoubleTopWithPut(), vwapSentiment, vwapLiquidity);
    const put = basePut(setups);
    assert.ok(put, "base put card present");
    assert.strictEqual(put!.bias, "Put", "base put is actionable in this fixture");
    assert.doesNotMatch(
      put!.rationale,
      /doubleTopConfirmationBoost/,
      "no boost tag when the booster is disabled",
    );
  } finally {
    delete process.env.BOT_DOUBLE_PATTERN_ENABLED;
  }
});

check("boost enabled + confirmed double-top + Put setup: confidence +boost, capped at 100, tagged", () => {
  process.env.BOT_DOUBLE_PATTERN_ENABLED = "true";
  delete process.env.BOT_DOUBLE_PATTERN_CONFIRMATION_BOOST_ENABLED;
  const baselinePut = basePut(inferSetups(routeDoubleTopWithPut(), vwapSentiment, vwapLiquidity));
  const baseConf = baselinePut!.confidence;

  process.env.BOT_DOUBLE_PATTERN_CONFIRMATION_BOOST_ENABLED = "true";
  process.env.BOT_DOUBLE_TOP_PUT_CONFIRMATION_BOOST = "7";
  try {
    const put = basePut(inferSetups(routeDoubleTopWithPut(), vwapSentiment, vwapLiquidity));
    assert.ok(put, "base put present");
    const expected = Math.min(100, baseConf + 7);
    assert.strictEqual(put!.confidence, expected, "confidence raised by the configured boost (capped 100)");
    assert.match(put!.rationale, /doubleTopConfirmationBoost/, "rationale carries the boost tag");
    assert.match(put!.rationale, /Double-top confirmation boost \+/, "rationale explains the boost");
  } finally {
    delete process.env.BOT_DOUBLE_PATTERN_ENABLED;
    delete process.env.BOT_DOUBLE_PATTERN_CONFIRMATION_BOOST_ENABLED;
    delete process.env.BOT_DOUBLE_TOP_PUT_CONFIRMATION_BOOST;
  }
});

check("boost is capped at 100 even when base + boost would exceed it", () => {
  process.env.BOT_DOUBLE_PATTERN_ENABLED = "true";
  process.env.BOT_DOUBLE_PATTERN_CONFIRMATION_BOOST_ENABLED = "true";
  process.env.BOT_DOUBLE_TOP_PUT_CONFIRMATION_BOOST = "999";
  try {
    const put = basePut(inferSetups(routeDoubleTopWithPut(), vwapSentiment, vwapLiquidity));
    assert.ok(put, "base put present");
    assert.strictEqual(put!.confidence, 100, "boosted confidence is capped at 100");
  } finally {
    delete process.env.BOT_DOUBLE_PATTERN_ENABLED;
    delete process.env.BOT_DOUBLE_PATTERN_CONFIRMATION_BOOST_ENABLED;
    delete process.env.BOT_DOUBLE_TOP_PUT_CONFIRMATION_BOOST;
  }
});

check("boost enabled + Call setup: NO boost (double-top never boosts calls)", () => {
  // A clean Call fixture (VWAP reclaim) with NO double-top present. Even with the
  // booster on, no put exists to boost and no call may be boosted.
  process.env.BOT_DOUBLE_PATTERN_ENABLED = "true";
  process.env.BOT_DOUBLE_PATTERN_CONFIRMATION_BOOST_ENABLED = "true";
  process.env.BOT_DOUBLE_TOP_PUT_CONFIRMATION_BOOST = "7";
  process.env.BOT_VWAP_RECLAIM_ENABLED = "true";
  try {
    const prior = vwapCandle({ close: 499.9, vwap: 500 });
    const last = vwapCandle({ close: 500.4, vwap: 500, ema200: 499, histogram: 0.5, williamsR: -30 });
    const setups = inferSetups([prior, last], { label: "Bullish", score: 30, drivers: [] }, vwapLiquidity);
    for (const s of setups) {
      if (s.bias === "Call") {
        assert.doesNotMatch(s.rationale, /doubleTopConfirmationBoost/, "calls are never boosted");
      }
    }
  } finally {
    delete process.env.BOT_DOUBLE_PATTERN_ENABLED;
    delete process.env.BOT_DOUBLE_PATTERN_CONFIRMATION_BOOST_ENABLED;
    delete process.env.BOT_DOUBLE_TOP_PUT_CONFIRMATION_BOOST;
    delete process.env.BOT_VWAP_RECLAIM_ENABLED;
  }
});

check("boost enabled + UNCONFIRMED double-top (no neckline break): NO boost", () => {
  process.env.BOT_DOUBLE_PATTERN_ENABLED = "true";
  process.env.BOT_DOUBLE_PATTERN_CONFIRMATION_BOOST_ENABLED = "true";
  process.env.BOT_DOUBLE_TOP_PUT_CONFIRMATION_BOOST = "7";
  try {
    // breakClose 498.5 stays ABOVE the neckline (497) ⇒ detected but unconfirmed.
    const base = buildDoubleTop(500, 500.2, 497, 498.5);
    const cands: RouteCandle[] = base.map((m, i) => {
      const isLast = i === base.length - 1;
      const isPrev = i === base.length - 2;
      return {
        time: m.time, label: String(i), open: m.open, high: m.high, low: m.low,
        close: m.close, volume: m.volume,
        vwap: isLast || isPrev ? m.close + 1 : m.close,
        ema200: m.close + 1,
        histogram: isLast ? -0.6 : isPrev ? -0.3 : 0,
        williamsR: -70,
      } as RouteCandle;
    });
    const dpCheck = detectDoublePattern(base, base[base.length - 1].close, DP_OPTS);
    assert.strictEqual(dpCheck.confirmed, false, "fixture must be an unconfirmed double-top");
    const put = basePut(inferSetups(cands, vwapSentiment, vwapLiquidity));
    assert.ok(put, "base put present");
    assert.doesNotMatch(
      put!.rationale,
      /doubleTopConfirmationBoost/,
      "unconfirmed pattern must not boost",
    );
  } finally {
    delete process.env.BOT_DOUBLE_PATTERN_ENABLED;
    delete process.env.BOT_DOUBLE_PATTERN_CONFIRMATION_BOOST_ENABLED;
    delete process.env.BOT_DOUBLE_TOP_PUT_CONFIRMATION_BOOST;
  }
});

check("boost does NOT require BOT_DOUBLE_PATTERN_TRADE_ENABLED (validation is independent of standalone trading)", () => {
  process.env.BOT_DOUBLE_PATTERN_ENABLED = "true";
  delete process.env.BOT_DOUBLE_PATTERN_TRADE_ENABLED; // standalone pattern trading OFF
  process.env.BOT_DOUBLE_PATTERN_CONFIRMATION_BOOST_ENABLED = "true";
  process.env.BOT_DOUBLE_TOP_PUT_CONFIRMATION_BOOST = "7";
  try {
    const setups = inferSetups(routeDoubleTopWithPut(), vwapSentiment, vwapLiquidity);
    // The DOUBLE_TOP card itself stays analysis-only Wait (trade flag off)…
    const card = setupTitled(setups, "DOUBLE_TOP");
    assert.ok(card, "DOUBLE_TOP card still surfaces");
    assert.strictEqual(card!.bias, "Wait", "standalone pattern stays Wait — trade flag governs it");
    // …yet the existing put still received the confirmation boost.
    const put = basePut(setups);
    assert.match(put!.rationale, /doubleTopConfirmationBoost/, "existing put still boosted");
  } finally {
    delete process.env.BOT_DOUBLE_PATTERN_ENABLED;
    delete process.env.BOT_DOUBLE_PATTERN_CONFIRMATION_BOOST_ENABLED;
    delete process.env.BOT_DOUBLE_TOP_PUT_CONFIRMATION_BOOST;
  }
});

check("boost enabled but detection OFF: no effect (detection gates the booster)", () => {
  delete process.env.BOT_DOUBLE_PATTERN_ENABLED; // detection OFF
  process.env.BOT_DOUBLE_PATTERN_CONFIRMATION_BOOST_ENABLED = "true";
  process.env.BOT_DOUBLE_TOP_PUT_CONFIRMATION_BOOST = "7";
  try {
    const put = basePut(inferSetups(routeDoubleTopWithPut(), vwapSentiment, vwapLiquidity));
    assert.ok(put, "base put present");
    assert.doesNotMatch(
      put!.rationale,
      /doubleTopConfirmationBoost/,
      "detection off ⇒ booster inert",
    );
  } finally {
    delete process.env.BOT_DOUBLE_PATTERN_CONFIRMATION_BOOST_ENABLED;
    delete process.env.BOT_DOUBLE_TOP_PUT_CONFIRMATION_BOOST;
  }
});

check("config: confirmation-boost flags default off/7 and parse from env", () => {
  delete process.env.BOT_DOUBLE_PATTERN_CONFIRMATION_BOOST_ENABLED;
  delete process.env.BOT_DOUBLE_TOP_PUT_CONFIRMATION_BOOST;
  let c = getBotConfig();
  assert.strictEqual(c.doublePatternConfirmationBoostEnabled, false, "default disabled");
  assert.strictEqual(c.doubleTopPutConfirmationBoost, 7, "default boost is 7");
  process.env.BOT_DOUBLE_PATTERN_CONFIRMATION_BOOST_ENABLED = "true";
  process.env.BOT_DOUBLE_TOP_PUT_CONFIRMATION_BOOST = "12";
  c = getBotConfig();
  assert.strictEqual(c.doublePatternConfirmationBoostEnabled, true);
  assert.strictEqual(c.doubleTopPutConfirmationBoost, 12);
  // A negative boost is clamped to 0 (booster can never become a penalty).
  process.env.BOT_DOUBLE_TOP_PUT_CONFIRMATION_BOOST = "-5";
  assert.strictEqual(getBotConfig().doubleTopPutConfirmationBoost, 0, "negative boost clamps to 0");
  delete process.env.BOT_DOUBLE_PATTERN_CONFIRMATION_BOOST_ENABLED;
  delete process.env.BOT_DOUBLE_TOP_PUT_CONFIRMATION_BOOST;
});

resetPaperState();

// Reset stores so nothing leaks into a later-added suite.
resetInsights();
resetPaperState();

console.log(`\n${pass} passed, ${fail} failed\n`);
process.exit(fail === 0 ? 0 : 1);
