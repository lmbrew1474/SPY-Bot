/**
 * Signal engine — reads the current market snapshot and produces bot signals.
 *
 * Process:
 *  1. Filter 2m setup cards by bias (Call/Put only, not Wait) and confidence
 *  2. Corroborate with unusual options flow in the same direction
 *  3. Select the same-day 0DTE SPY contract that is BOT_OTM_STRIKES strikes
 *     out-of-the-money for the bias (default 1 OTM — slightly aggressive toward
 *     price targets) from unusualOptions; if none found, produce a
 *     REQUIRES_REVIEW signal rather than fabricating a contract
 *  4. Apply news-blackout and cutoff guards
 *
 * Outputs BotSignal objects — these are trade PLANS, not orders.
 * "signal" language is used throughout, not "trade recommendation."
 *
 * NOT FINANCIAL ADVICE. Paper mode by default. High-risk 0DTE options.
 */

import type { BotConfig } from "./config.js";
import {
  getBotConfig,
  isNearHighImpactEvent,
  isWithinOpenOverrideWindow,
  isWithinAplusOpeningWindow,
  inMorningMomentumWindow,
  inCallLtfPullbackWindow,
  chopDetectOptsFromConfig,
} from "./config.js";
import { isZeroDteSymbol, marketDateNY, parseOccSymbol } from "./occSymbol.js";
import { recordMissedTrade, classifyMissedReason, classifySource } from "./botInsights.js";
import {
  selectSmartContract,
  defaultSmartParams,
  type SelectorOption,
  type SmartSelectorParams,
} from "./contractSelector.js";
import {
  aggregateCandles,
  analyzeMultiTimeframe,
  trigger1m,
  classifyVwapBandForRegime,
  classifyVwapBand,
  structureSupports,
  type MtfAnalysis,
  type MtfCandle,
  type OpenOverrideInput,
} from "./marketStructure.js";

// ─── Snapshot sub-types (mirrors server/routes.ts) ───────────────────────────

export interface Setup {
  title: string;
  bias: "Call" | "Put" | "Wait";
  confidence: number;
  trigger: string;
  invalidation: string;
  rationale: string;
}

export interface UnusualOption {
  symbol: string;
  expiry: string;
  strike: number;
  side: "Call" | "Put";
  last: number;
  bid: number;
  ask: number;
  volume: number;
  openInterest: number;
  volumeOiRatio: number;
  premium: number;
  unusualScore: number;
  flag: string;
  /** Epoch-ms timestamp of this quote, when a fresh-quote feed provides one. */
  quoteTime?: number;
  /**
   * True when this quote came from the CURRENT live quote request (a fresh
   * Tradier chain fetch) rather than a cached/synthetic/modeled source. Gates
   * the missing-timestamp WARN path in evaluateContractLiquidity. Absent for
   * modeled/backtest options.
   */
  quoteFromCurrentRequest?: boolean;
}

export interface CalendarEvent {
  time: string;
  event: string;
  impact: "High" | "Medium" | "Low";
  status: "Upcoming" | "Released" | "Watched";
}

export interface SnapshotForSignal {
  spy: {
    price: number;
    dailyOpen?: number;
    premarketHigh?: number;
    premarketLow?: number;
    /** 1-minute base series — source of truth for higher-timeframe derivation. */
    candles?: MtfCandle[];
    candles5m?: MtfCandle[];
    candles15m?: MtfCandle[];
    candles30m?: MtfCandle[];
  };
  setups: Setup[];
  unusualOptions: UnusualOption[];
  economicCalendar: CalendarEvent[];
}

// ─── Signal types ─────────────────────────────────────────────────────────────

export type SignalStatus =
  | "ACTIONABLE"      // All data present; can enter paper order
  | "REQUIRES_REVIEW" // Setup present but contract selection uncertain
  | "BLOCKED"         // Entry blocked by risk/time/news guardrail
  | "NO_SETUP";       // No qualifying setup at this time

export interface ContractCandidate {
  symbol: string;
  expiry: string;
  strike: number;
  side: "Call" | "Put";
  last: number;
  bid: number;
  ask: number;
  unusualScore: number;
  selectionReason: string;
  /** Moneyness of the selected strike vs. spot: "OTM", "ATM", or "ITM". */
  moneyness: "OTM" | "ATM" | "ITM";
  /**
   * Number of strikes out-of-the-money the chosen strike sits relative to spot
   * (0 = the strike straddling spot / ATM). Negative = in-the-money.
   */
  otmStrikes: number;
  /** Signed strike − spot distance in dollars (Call: strike−spot, Put: spot−strike). */
  strikeDistance: number;
  /** Human label for the selection rule, e.g. "1 OTM" or "ATM". */
  selectionRule: string;
}

export interface BotSignal {
  id: string;
  generatedAt: string;
  status: SignalStatus;
  bias: "Call" | "Put" | null;
  confidence: number;
  setup: Setup | null;
  contract: ContractCandidate | null;
  /** True only when an actionable same-day 0DTE contract was selected. */
  isZeroDte: boolean;
  /** Expiry of the selected contract (YYYY-MM-DD), or null when none selected. */
  contractExpiry: string | null;
  blockReason: string | null;
  reviewReason: string | null;
  triggerText: string;
  invalidationText: string;
  /** Suggested entry premium (mid of bid/ask) — indicative only */
  suggestedEntryPremium: number | null;
  /** Implied stop price at the hard-stop loss from suggested entry */
  impliedStopPremium: number | null;
  /** Implied premium at which the give-back trailing stop ARMS (+trailStart, e.g. +25%) */
  impliedTrailArmPremium: number | null;
  /** Corroborating unusual options in same direction */
  corroborating: UnusualOption[];
  /**
   * Multi-timeframe market-structure analysis (30m/15m/5m/1m). Present whenever
   * the snapshot carried a candle stream; null for legacy snapshots without one.
   */
  mtf: MtfAnalysis | null;
  /**
   * Fresh-data readiness for this evaluation. `ready` is false when the
   * fresh-data guard is active (live/runtime) and the newest 1m candle is older
   * than the staleness threshold — in that case the signal is forced to BLOCKED
   * and the dashboard/status should surface it as a readiness issue.
   */
  dataFreshness: DataFreshness;
  disclaimer: string;
  /**
   * Per-signal contract cap (EXPERIMENTAL morning-momentum exception). When set,
   * the live/backtest sizing path caps this trade at this many contracts. Undefined
   * for all normal signals (no sizing change). See morningMomentumExceptionEnabled.
   */
  sizeHintMaxContracts?: number | null;
  /**
   * Non-null when a special-case admit path produced this signal, e.g.
   * "MORNING_MOMENTUM_PULLBACK_EXCEPTION". Used for backtest source labeling and
   * audit logging. Undefined for all normal signals.
   */
  exceptionSource?: string | null;
  /**
   * Non-fatal liquidity-gate note surfaced to status/insights, e.g. when a
   * missing quote timestamp was WARNED (allowed) instead of blocked under
   * live_strict_missing_timestamp_warn. Null for all normal signals. Lets the
   * dashboard distinguish "missing timestamp warn" from "stale quote block".
   */
  liquidityNote?: string | null;
}

export interface DataFreshness {
  /** False = the newest live 1m candle is stale (guard active). */
  ready: boolean;
  /** Age of the newest 1m candle in seconds (null when no candles present). */
  ageSec: number | null;
  /** Staleness threshold (seconds) applied. */
  thresholdSec: number;
  /** Whether the fresh-data guard was enforced for this evaluation. */
  enforced: boolean;
  /** Human-readable explanation for status/UI. */
  detail: string;
}

/**
 * Evaluate the freshness of the newest live 1m candle relative to `now`. The
 * guard is only ENFORCED when requireFresh is true (live automation / RTH);
 * offline backtests pass requireFresh=false so historical tapes never trip it.
 */
export function evaluateDataFreshness(
  candles1m: MtfCandle[] | undefined,
  cfg: BotConfig,
  now: Date,
  requireFresh: boolean,
): DataFreshness {
  const thresholdSec = cfg.maxCandleStalenessSec;
  if (!candles1m || !candles1m.length) {
    return {
      ready: !requireFresh,
      ageSec: null,
      thresholdSec,
      enforced: requireFresh,
      detail: requireFresh
        ? "No live 1m candles available — data NOT ready for live automation."
        : "No 1m candles (freshness guard not enforced for offline/backtest).",
    };
  }
  const newest = candles1m[candles1m.length - 1];
  const newestMs = new Date(newest.time).getTime();
  const ageSec = Number.isFinite(newestMs)
    ? Math.max(0, Math.round((now.getTime() - newestMs) / 1000))
    : null;

  if (!requireFresh) {
    return {
      ready: true,
      ageSec,
      thresholdSec,
      enforced: false,
      detail: `Freshness guard not enforced (offline/backtest). Newest 1m candle ${ageSec ?? "?"}s old.`,
    };
  }

  const stale = ageSec == null || ageSec > thresholdSec;
  return {
    ready: !stale,
    ageSec,
    thresholdSec,
    enforced: true,
    detail: stale
      ? `STALE DATA: newest live 1m candle is ${ageSec ?? "?"}s old (> ${thresholdSec}s). ` +
        `Automation is NOT working off fresh candles — entries blocked until data refreshes.`
      : `Fresh: newest live 1m candle is ${ageSec}s old (≤ ${thresholdSec}s).`,
  };
}

const DISCLAIMER =
  "⚠ SIGNAL ONLY — NOT A TRADE RECOMMENDATION. 0DTE options carry extreme risk of total loss. " +
  "Paper/simulation mode by default. Live trading requires explicit env var configuration and " +
  "confirmLiveOrder: true on every request. Not financial advice.";

function generateId() {
  return `sig-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
}

function round(v: number, dp = 2) {
  return Math.round(v * 10 ** dp) / 10 ** dp;
}

// ── Contract spread/liquidity filter (Phase 1B) ─────────────────────────────
/** Per-contract depth used by the liquidity gate. Sourced from the snapshot's
 * unusual-options flow, matched by symbol. `quoteTime` is an epoch-ms timestamp
 * when a fresh-quote feed is available (absent today → stale-check is a no-op in
 * paper and a fail-safe block in live). */
export interface ContractDepth {
  volume?: number;
  openInterest?: number;
  quoteTime?: number;
  /**
   * True when this quote was obtained from the CURRENT quote request (e.g. a
   * fresh live Tradier chain fetch) rather than a cached/synthetic/modeled
   * source. Required for the missing-timestamp WARN path: we only downgrade a
   * missing timestamp to a warning when we know the quote itself is current.
   * Absent/false everywhere except live snapshots.
   */
  quoteFromCurrentRequest?: boolean;
}

export interface LiquidityVerdict {
  ok: boolean;
  reason: string | null;
  /**
   * Non-null when the verdict passed (ok=true) but a non-fatal condition was
   * tolerated (e.g. a missing timestamp warned instead of blocked under
   * live_strict_missing_timestamp_warn). Surfaced to status/insights so the
   * dashboard can distinguish "missing timestamp warn" from "stale quote block".
   */
  warn?: string | null;
}

/**
 * Validate a selected contract's quote quality (bid floor, spread %, premium
 * ceiling, volume, open interest, stale quote). Mode-aware via `isLive`:
 *   - live (true):  missing/NaN depth or quote fields FAIL SAFE (block).
 *   - paper (false): missing depth/quote fields SKIP that rule (so price-only
 *                    backtests are not broken); present-but-bad fields still fail.
 * Returns the FIRST failing reason; reason strings are aligned to the
 * classifyMissedReason buckets so blocks classify correctly in the missed log.
 */
export function evaluateContractLiquidity(
  contract: ContractCandidate,
  depth: ContractDepth | null,
  cfg: BotConfig,
  isLive: boolean,
  now: number,
): LiquidityVerdict {
  const bid = contract.bid;
  const ask = contract.ask;
  const quoteUsable = Number.isFinite(bid) && Number.isFinite(ask) && ask > 0 && bid >= 0;

  // Bid/ask unusable → live fails safe, paper skips price-based checks.
  if (!quoteUsable) {
    if (isLive) {
      return { ok: false, reason: "Liquidity filter: bid/ask quote unavailable — fail-safe block (live)." };
    }
  } else {
    if (bid < cfg.minOptionBid) {
      return {
        ok: false,
        reason:
          `Liquidity filter: bid $${round(bid).toFixed(2)} is below the minimum-bid ` +
          `floor $${cfg.minOptionBid.toFixed(2)}.`,
      };
    }
    const mid = (bid + ask) / 2;
    const spreadPct = mid > 0 ? (ask - bid) / mid : Infinity;
    if (cfg.maxOptionSpreadPct > 0 && spreadPct > cfg.maxOptionSpreadPct) {
      return {
        ok: false,
        reason:
          `Liquidity filter: bid/ask spread ${(spreadPct * 100).toFixed(0)}% of mid exceeds the ` +
          `${(cfg.maxOptionSpreadPct * 100).toFixed(0)}% max-option-spread ceiling.`,
      };
    }
    if (cfg.maxOptionPremium > 0 && mid > cfg.maxOptionPremium) {
      return {
        ok: false,
        reason:
          `Liquidity filter: mid premium $${round(mid).toFixed(2)} exceeds the premium ceiling ` +
          `$${cfg.maxOptionPremium.toFixed(2)}.`,
      };
    }
  }

  // Depth-based checks: present → enforce; absent → live blocks, paper skips.
  const vol = depth?.volume;
  if (typeof vol === "number" && Number.isFinite(vol)) {
    if (vol < cfg.minOptionVolume) {
      return {
        ok: false,
        reason: `Liquidity filter: volume ${vol} is below the minimum volume ${cfg.minOptionVolume}.`,
      };
    }
  } else if (isLive) {
    return { ok: false, reason: "Liquidity filter: contract volume unavailable — fail-safe block (live)." };
  }

  const oi = depth?.openInterest;
  if (typeof oi === "number" && Number.isFinite(oi)) {
    if (oi < cfg.minOptionOpenInterest) {
      return {
        ok: false,
        reason: `Liquidity filter: open interest ${oi} is below the minimum open interest ${cfg.minOptionOpenInterest}.`,
      };
    }
  } else if (isLive) {
    return { ok: false, reason: "Liquidity filter: open interest unavailable — fail-safe block (live)." };
  }

  const qt = depth?.quoteTime;
  if (typeof qt === "number" && Number.isFinite(qt)) {
    // Present timestamp: a stale quote ALWAYS blocks, regardless of mode.
    const ageSec = (now - qt) / 1000;
    if (ageSec > cfg.quoteStaleSec) {
      return {
        ok: false,
        reason: `Liquidity filter: quote is stale (${ageSec.toFixed(0)}s old > ${cfg.quoteStaleSec}s).`,
      };
    }
  } else if (isLive) {
    // Missing timestamp in live-auto. Default: fail-safe block. Under the
    // live_strict_missing_timestamp_warn mode, downgrade to a WARN — but ONLY
    // when the quote came from the current request. (We have reached this point
    // only after every other check — bid/ask, bid floor, spread, premium,
    // volume, open interest — already passed.) A quote that is NOT from the
    // current request still fails safe.
    if (cfg.liquidityWarnMissingTimestamp && depth?.quoteFromCurrentRequest === true) {
      return {
        ok: true,
        reason: null,
        warn: "Liquidity filter: quote timestamp unavailable — allowed with WARNING (current-request quote, all other checks passed; mode: live_strict_missing_timestamp_warn).",
      };
    }
    return { ok: false, reason: "Liquidity filter: quote timestamp unavailable — fail-safe block (live)." };
  }

  return { ok: true, reason: null };
}

function clampConfidence(v: number) {
  return Math.max(0, Math.min(99, Math.round(v)));
}

/** Today's SPY market date (New York) in YYYY-MM-DD */
function todayStr(now: Date = new Date()) {
  return marketDateNY(now);
}

export interface ContractSelection {
  /** A same-day 0DTE contract, or null if none qualified. */
  contract: ContractCandidate | null;
  /**
   * Set when contracts matched the side/score filter but ALL of them were
   * later-dated (non-0DTE). Used to produce a clear refusal reason instead of a
   * generic "no contract" message, so the operator knows the bot saw flow but
   * deliberately refused the future expiry.
   */
  laterDatedRejected: boolean;
}

/**
 * Signed out-of-the-money distance in strikes for one contract, given the full
 * ordered ladder of same-day strikes for its side. Returns:
 *   0  → the strike that straddles spot (nearest, ATM-ish)
 *   +n → n strikes out-of-the-money (Call above spot / Put below spot)
 *   −n → n strikes in-the-money
 *
 * `ladder` must be the sorted unique strike list for this side (ascending).
 */
function otmDistanceInStrikes(
  strike: number,
  spot: number,
  side: "Call" | "Put",
  ladder: number[],
): number {
  // Index of the ATM anchor — the strike closest to spot on this ladder.
  let anchor = 0;
  let bestDist = Infinity;
  for (let i = 0; i < ladder.length; i += 1) {
    const d = Math.abs(ladder[i] - spot);
    if (d < bestDist) {
      bestDist = d;
      anchor = i;
    }
  }
  const idx = ladder.indexOf(strike);
  if (idx < 0) return 0;
  // Steps above the anchor are OTM for Calls; steps below are OTM for Puts.
  const stepsAbove = idx - anchor;
  return side === "Call" ? stepsAbove : -stepsAbove;
}

/**
 * Select the best SAME-DAY (0DTE) contract candidate for a given bias.
 *
 * Hard rule: only contracts whose expiration — parsed from the OCC symbol —
 * equals today's NY market date are eligible. There is NO fallback to weekly /
 * future expiries; a later-dated contract is never returned as a candidate.
 *
 *  1. Filter to matching side + minimum unusual score
 *  2. Keep only same-day 0DTE (expiry parsed from the symbol == today)
 *  3. Build the same-day strike ladder and target `otmTarget` strikes OTM
 *     (Call → above spot, Put → below spot). otmTarget <= 0 keeps ATM/nearest.
 *  4. Rank candidates by: proximity to the OTM target, then high-probability
 *     factors (unusualScore, volume-to-OI, tighter spread, raw volume).
 *
 * Returns { contract: null, laterDatedRejected: true } when flow existed but
 * was all later-dated, so the caller can surface a precise refusal reason.
 */
function selectContract(
  unusualOptions: UnusualOption[],
  bias: "Call" | "Put",
  spyPrice: number,
  minScore: number,
  otmTarget: number,
  now: Date = new Date(),
  smart?: { params: SmartSelectorParams } | null,
): ContractSelection {
  const today = todayStr(now);

  // ── Smart selector path (best_liquid mode) ─────────────────────────────────
  // Scores the same-day ATM / 1-OTM / 2-OTM candidates under the SAME 0DTE,
  // premium, and spread guardrails and picks the best. When it yields no
  // eligible candidate we fall through to the legacy fixed-OTM path so the
  // failure surfaces identically (REQUIRES_REVIEW / later-dated BLOCK).
  if (smart) {
    const selOpts: SelectorOption[] = unusualOptions.map((o) => ({
      symbol: o.symbol,
      expiry: o.expiry,
      strike: o.strike,
      side: o.side,
      last: o.last,
      bid: o.bid,
      ask: o.ask,
      volume: o.volume,
      openInterest: o.openInterest,
      volumeOiRatio: o.volumeOiRatio,
      unusualScore: o.unusualScore,
      delta: (o as { delta?: number | null }).delta ?? null,
    }));
    const res = selectSmartContract(selOpts, bias, spyPrice, smart.params, now);
    if (res.laterDatedRejected) {
      return { contract: null, laterDatedRejected: true };
    }
    if (res.best) {
      const c = res.best;
      const best = c.option;
      const parsed = parseOccSymbol(best.symbol);
      const strike = parsed?.strike ?? best.strike;
      const dist = c.otmStrikes;
      const moneyness: "OTM" | "ATM" | "ITM" =
        dist > 0 ? "OTM" : dist < 0 ? "ITM" : "ATM";
      const selectionRule =
        dist > 0 ? `${dist} OTM` : dist < 0 ? `${Math.abs(dist)} ITM` : "ATM";
      const strikeDistance = round(
        bias === "Call" ? strike - spyPrice : spyPrice - strike,
        2,
      );
      const deltaLabel = c.deltaEstimated
        ? `~${c.deltaUsed.toFixed(2)}Δ est`
        : `${c.deltaUsed.toFixed(2)}Δ`;
      return {
        contract: {
          symbol: best.symbol,
          expiry: parsed?.expiry ?? best.expiry,
          strike,
          side: best.side,
          last: best.last,
          bid: best.bid,
          ask: best.ask,
          unusualScore: best.unusualScore,
          moneyness,
          otmStrikes: dist,
          strikeDistance,
          selectionRule,
          selectionReason: `Smart-selected same-day 0DTE ${bias} — ${selectionRule} (best_liquid), strike ${strike} vs spot ${round(spyPrice, 2)}, mid $${c.mid.toFixed(2)}, ${deltaLabel}, spread ${(c.spreadPct * 100).toFixed(0)}%, score ${best.unusualScore}, selectorScore ${c.score.toFixed(3)}, expiry ${today} (verified from OCC symbol)`,
        },
        laterDatedRejected: false,
      };
    }
    // No eligible smart candidate → fall through to the legacy fixed path so the
    // caller still gets a precise REQUIRES_REVIEW / no-contract verdict.
  }

  // Filter to matching side and minimum unusual score
  const matching = unusualOptions.filter(
    (o) => o.side === bias && o.unusualScore >= minScore,
  );

  if (!matching.length) {
    return { contract: null, laterDatedRejected: false };
  }

  // Same-day 0DTE only — expiry derived from the OCC symbol (source of truth).
  const zeroDte = matching.filter((o) => isZeroDteSymbol(o.symbol, now));

  if (!zeroDte.length) {
    // Flow exists but every contract is later-dated → refuse, do not fall back.
    return { contract: null, laterDatedRejected: true };
  }

  // Build the ascending, de-duplicated strike ladder for this side so we can
  // measure each contract's distance OTM in whole strikes (not dollars).
  const ladder = Array.from(new Set(zeroDte.map((o) => o.strike))).sort(
    (a, b) => a - b,
  );

  // Desired moneyness: clamp to the available ladder so a sparse same-day chain
  // still yields the furthest-OTM contract it has rather than nothing.
  const target = Math.max(0, Math.floor(otmTarget));

  const scored = zeroDte.map((o) => {
    const dist = otmDistanceInStrikes(o.strike, spyPrice, bias, ladder);
    const spread = o.ask > 0 && o.bid > 0 ? o.ask - o.bid : Infinity;
    return { o, dist, spread };
  });

  // Primary key: closeness to the OTM target (prefer at-or-just-past target,
  // never an ITM strike when an OTM one is available for an aggressive entry).
  // Secondary keys rank high-probability factors among equally-positioned
  // strikes: unusualScore ↓, volume/OI ↓, tighter spread ↑, raw volume ↓.
  const sorted = scored.sort((a, b) => {
    const aGap = Math.abs(a.dist - target);
    const bGap = Math.abs(b.dist - target);
    if (aGap !== bGap) return aGap - bGap;
    // Tie on distance to target → prefer the OTM side over the ITM side.
    if (a.dist !== b.dist) return b.dist - a.dist;
    if (b.o.unusualScore !== a.o.unusualScore)
      return b.o.unusualScore - a.o.unusualScore;
    if (b.o.volumeOiRatio !== a.o.volumeOiRatio)
      return b.o.volumeOiRatio - a.o.volumeOiRatio;
    if (a.spread !== b.spread) return a.spread - b.spread;
    return b.o.volume - a.o.volume;
  });

  const pick = sorted[0];
  const best = pick.o;
  const parsed = parseOccSymbol(best.symbol);
  const strike = parsed?.strike ?? best.strike;
  const dist = pick.dist;

  const moneyness: "OTM" | "ATM" | "ITM" =
    dist > 0 ? "OTM" : dist < 0 ? "ITM" : "ATM";
  const selectionRule =
    dist > 0 ? `${dist} OTM` : dist < 0 ? `${Math.abs(dist)} ITM` : "ATM";
  const strikeDistance = round(bias === "Call" ? strike - spyPrice : spyPrice - strike, 2);

  const targetLabel = target > 0 ? `${target} strike(s) OTM target` : "ATM/nearest target";

  return {
    contract: {
      symbol: best.symbol,
      expiry: parsed?.expiry ?? best.expiry,
      strike,
      side: best.side,
      last: best.last,
      bid: best.bid,
      ask: best.ask,
      unusualScore: best.unusualScore,
      moneyness,
      otmStrikes: dist,
      strikeDistance,
      selectionRule,
      selectionReason: `Selected same-day 0DTE ${bias} — ${selectionRule} (${targetLabel}), strike ${strike} vs spot ${round(spyPrice, 2)}, score ${best.unusualScore}, expiry ${today} (verified from OCC symbol)`,
    },
    laterDatedRejected: false,
  };
}

/**
 * Build the multi-timeframe analysis for a direction from the snapshot's candle
 * stream. Derives 15m/30m from the 1m base when those series are absent, so the
 * analysis works even if only 1m candles are supplied. Returns null when no 1m
 * stream is present (legacy/unit-test snapshots).
 */
function buildMtf(
  snapshot: SnapshotForSignal,
  bias: "Call" | "Put",
  cfg: BotConfig,
  now: Date,
  openOverride?: OpenOverrideInput,
  baseConfidence?: number,
): MtfAnalysis | null {
  const ones = snapshot.spy.candles;
  if (!ones || !ones.length) return null;

  const fives = snapshot.spy.candles5m?.length ? snapshot.spy.candles5m : ones;
  const fifteens = snapshot.spy.candles15m;
  const thirties = snapshot.spy.candles30m;

  // Derive lastTriggerAtMs from the tape so the re-arm window survives across
  // stateless ticks: scan recent 1m bars for the most recent confirmed trigger.
  const lastTriggerAtMs = mostRecentTriggerMs(ones, bias);

  // EXPERIMENTAL Call-LTF pullback relaxation (off by default): when enabled, lower
  // the effective Call-LTF bypass confidence floors into the sub-70 band so an
  // aligned-bullish Call in conf [callLtfPullbackMinConfidence, 70) can be admitted by
  // the existing CALL_LTF_RELAXED / CALL_LTF_5M_PENDING_RELAXED bypasses. Only affects
  // Calls; the admitted sub-70 signal is later re-checked + lifted in generateSignals.
  //
  // The floor is ONLY lowered inside the configured morning CT window. Outside the
  // window the floor stays at its original (70) value, so afternoon/midday Calls in
  // the sub-70 band are NOT admitted — this is what gates the chop-day losers the
  // unwindowed min-60 variant let through. Flag off ⇒ floors unchanged ⇒ byte-identical.
  const ltfPullbackActive =
    cfg.callLtfPullbackRelaxEnabled && bias === "Call" && inCallLtfPullbackWindow(cfg, now);
  const ltfRelaxFloor = ltfPullbackActive
    ? Math.min(cfg.callLtfRelaxMinConfidence, cfg.callLtfPullbackMinConfidence)
    : cfg.callLtfRelaxMinConfidence;
  const ltf5mPendingFloor = ltfPullbackActive
    ? Math.min(cfg.callLtf5mPendingMinConfidence, cfg.callLtfPullbackMinConfidence)
    : cfg.callLtf5mPendingMinConfidence;

  // A+ opening exception is armed only when enabled AND `now` is inside the
  // opening window AND the pre-MTF setup confidence clears the floor. The MTF
  // stack still enforces neutral-HTF + A+ proximity + opening-range impulse, so
  // a low-confidence or mid-range early entry is never admitted. Off ⇒ inert.
  const aplusOpeningArmed =
    isWithinAplusOpeningWindow(cfg, now) &&
    (baseConfidence ?? 0) >= cfg.aplusOpeningExceptionMinConfidence;

  return analyzeMultiTimeframe(bias, {
    candles1m: ones,
    candles5m: fives,
    // analyzeMultiTimeframe needs 15m/30m; if the snapshot omitted them we
    // derive them here so callers can pass just the 1m stream.
    candles15m: fifteens?.length ? fifteens : aggregateCandles(ones, 15),
    candles30m: thirties?.length ? thirties : aggregateCandles(ones, 30),
    spot: snapshot.spy.price,
    sr: {
      dailyOpen: snapshot.spy.dailyOpen ?? null,
      premarketHigh: snapshot.spy.premarketHigh ?? null,
      premarketLow: snapshot.spy.premarketLow ?? null,
    },
    openOverride,
    rearmWindowSec: cfg.rearmWindowSec,
    lastTriggerAtMs,
    nowMs: now.getTime(),
    // The A+ proximity gate is armed when the global A+ entry filter is on OR the
    // A+ opening exception is active in this window — the exception requires an A+
    // proximity verdict to certify an early entry as truly A+. When only the
    // exception arms it, the proximity check still only TIGHTENS post-open (it
    // turns an otherwise-allow into a downgrade for a mid-range chase, exactly as
    // when aplusEntryOnly is set), so baseline behaviour outside the opening
    // window is unchanged whenever aplusEntryOnly is false.
    aplus:
      cfg.aplusEntryOnly || aplusOpeningArmed
        ? {
            enabled: true,
            proximityPct: cfg.aplusProximityPct,
            minLevelStrength: cfg.aplusMinLevelStrength,
          }
        : undefined,
    aplusOpening: aplusOpeningArmed
      ? {
          active: true,
          minImpulseCandles: cfg.aplusOpeningExceptionMinImpulseCandles,
          minVelocityAtr: cfg.aplusOpeningExceptionMinVelocityAtr,
        }
      : undefined,
    pullback: cfg.pullbackContinuationEnabled
      ? {
          enabled: true,
          memoryBypass: cfg.pullbackMtfMemoryBypassEnabled,
          trendOnly: cfg.pullbackTrendOnly,
          allowChop: cfg.pullbackAllowChop,
        }
      : undefined,
    callLtfRelax: cfg.relaxCallLtfConfirmation
      ? {
          enabled: true,
          minConfidence: ltfRelaxFloor,
          requireTrend: cfg.callLtfRelaxRequireTrend,
          requireAplus: cfg.callLtfRelaxRequireAplus,
          baseConfidence: baseConfidence ?? 0,
        }
      : undefined,
    callLtf5mPending: cfg.callLtfAllow5mPending
      ? {
          enabled: true,
          minConfidence: ltf5mPendingFloor,
          requireAplus: cfg.callLtf5mPendingRequireAplus,
          baseConfidence: baseConfidence ?? 0,
        }
      : undefined,
    chopTrendScoreMax: cfg.chopTrendScoreMax,
    chopDetect: chopDetectOptsFromConfig(cfg),
    timeframeModel:
      cfg.timeframeModel === "ltf_1_5_15"
        ? {
            model: "ltf_1_5_15",
            strong30mOpposeScore: cfg.timeframeModelStrong30mOpposeScore,
          }
        : undefined,
  });
}

/**
 * Epoch ms of the most recent 1m candle that confirmed an entry trigger for the
 * given direction, scanning the trailing few bars. Lets the re-arm window
 * survive across stateless evaluations (each tick is a fresh snapshot).
 */
function mostRecentTriggerMs(candles1m: MtfCandle[], bias: "Call" | "Put"): number | null {
  const scan = Math.min(candles1m.length, 6);
  for (let i = candles1m.length; i >= candles1m.length - scan + 1 && i >= 2; i -= 1) {
    const window = candles1m.slice(0, i);
    const t = trigger1m(window, bias);
    if (t.triggered) {
      const ms = new Date(window[window.length - 1].time).getTime();
      return Number.isFinite(ms) ? ms : null;
    }
  }
  return null;
}

/**
 * Classify a 2m setup card by its source tag (encoded in the title) so the
 * ranking and chop filters can treat STRUCTURED setups differently from generic
 * single-bar continuation/rejection cards.
 *
 *   "pullback" → PULLBACK_CONTINUATION_CALL / _PUT (highest priority; cleanest
 *                source in the 2026-06-11 replay; EXEMPT from the chop filters
 *                because it already requires a level hold + 1m trigger confirm).
 *   "vwap"     → tagged VWAP reclaim / VWAP fade (structured; ranked above
 *                generic but still subject to the chop filters).
 *   "generic"  → "VWAP reclaim continuation (2m)" long, "Liquidity rejection
 *                fade (2m)" put, "0DTE risk filter" — the weak one-shot cards.
 */
function classifySetupSource(setup: Setup): "pullback" | "vwap" | "generic" {
  const title = setup.title ?? "";
  if (title.includes("PULLBACK_CONTINUATION_")) return "pullback";
  // Phase 3 structured sources rank with the pullback tier — they are level-aware,
  // retest-confirmed entries (not raw single-bar cards) and are exempt from the
  // generic chop filters for the same reason pullback continuation is.
  if (
    title.includes("OPENING_RANGE_BREAK_RETEST_") ||
    title.includes("FAILED_BREAKOUT_REVERSAL_") ||
    title.includes("RETEST_CONTINUATION_")
  ) {
    return "pullback";
  }
  if (title.includes("[vwap-reclaim]") || title.includes("[vwap-fade]")) return "vwap";
  // Double top / double bottom reversal cards (DOUBLE_TOP / DOUBLE_BOTTOM) are a
  // new, unvalidated source: intentionally classified GENERIC (rank 0) so they
  // never out-rank validated continuation sources and stay subject to the generic
  // chop filters. The scorecard buckets them separately via botInsights.classifySource.
  return "generic";
}

/** True for a structured Phase-3 setup tag (OR break/retest, failed-breakout, retest continuation). */
function isStructuredPhase3(setup: Setup): boolean {
  const title = setup.title ?? "";
  return (
    title.includes("OPENING_RANGE_BREAK_RETEST_") ||
    title.includes("FAILED_BREAKOUT_REVERSAL_") ||
    title.includes("RETEST_CONTINUATION_")
  );
}

/** Numeric rank priority for a setup source — higher sorts first. */
function setupSourceRank(setup: Setup): number {
  switch (classifySetupSource(setup)) {
    case "pullback":
      return 2;
    case "vwap":
      return 1;
    default:
      return 0;
  }
}

/**
 * Confidence used for RANKING (and the pullback floor check) — the raw setup
 * confidence plus the pullback boost (#3) for PULLBACK_CONTINUATION_* sources,
 * clamped to ≤ 100. This influences ordering and the confidence floor only;
 * sizing is cash-bound and is never affected.
 */
function rankConfidence(setup: Setup, cfg: BotConfig): number {
  const boost =
    classifySetupSource(setup) === "pullback" ? Math.max(0, cfg.pullbackConfidenceBoost) : 0;
  return Math.min(100, setup.confidence + boost);
}

/** Generate bot signals from the current snapshot.
 *
 * Returns up to 2 signals (one per qualifying setup). Typically 0–2 signals
 * at any given time depending on market conditions.
 */
export interface GenerateSignalsOptions {
  /**
   * Whether the fresh-data guard is ENFORCED. Defaults to cfg.requireFreshData
   * (true for live/runtime). Offline backtests/replays pass false so historical
   * tapes are never blocked as "stale".
   */
  requireFreshData?: boolean;
  /**
   * Whether to record blocked/downgraded candidates into the missed-trade log.
   * Defaults to true. Backtests/tests that drive many bars can pass false to
   * avoid flooding the shared log.
   */
  recordMissed?: boolean;
}

export function generateSignals(
  snapshot: SnapshotForSignal,
  cfg: BotConfig = getBotConfig(),
  now = new Date(),
  options: GenerateSignalsOptions = {},
): BotSignal[] {
  const requireFresh = options.requireFreshData ?? cfg.requireFreshData;
  const recordMissed = options.recordMissed ?? true;
  const freshness = evaluateDataFreshness(snapshot.spy.candles, cfg, now, requireFresh);

  // ── Global guards ─────────────────────────────────────────────────────────
  if (cfg.killSwitchActive) {
    return [withFreshness(blockedSignal("Kill switch is active — all signals suppressed"), freshness)];
  }

  // Fresh-data guard: during live automation / RTH, refuse to trade off a stale
  // tape. Surfaced as a readiness issue (BLOCKED) so the operator sees that the
  // automation is not working off fresh candles.
  if (freshness.enforced && !freshness.ready) {
    return [withFreshness(blockedSignal(freshness.detail), freshness)];
  }

  const nearNews = isNearHighImpactEvent(snapshot.economicCalendar, cfg, now);
  if (nearNews) {
    return [withFreshness(blockedSignal(`Within ${cfg.newsBlackoutMinutes} min of high-impact calendar event — signals paused`), freshness)];
  }

  // ── Filter qualifying setups ───────────────────────────────────────────────
  const qualifying = snapshot.setups.filter((s) => {
    if (s.bias === "Wait") return false;
    if (cfg.allowMediumConfidence) {
      return s.confidence >= cfg.minConfidence;
    }
    // High confidence only
    return s.confidence >= 70;
  });

  if (!qualifying.length) {
    return [withFreshness(noSetupSignal(), freshness)];
  }

  // ── Structured-setup ranking (#1) ───────────────────────────────────────────
  // Rank STRUCTURED sources (PULLBACK_CONTINUATION_*, tagged VWAP reclaim/fade)
  // ABOVE generic single-bar continuation/rejection cards so a weak one-shot card
  // cannot win the slice(0, 2) cut over a stronger structured setup. The
  // pullback confidence boost (#3) is folded into the ranking key so a boosted
  // pullback also out-ranks a same-source rival. The A+ gate, contract
  // selection, and smart selector all run unchanged AFTER this re-ordering.
  // Stable within a rank tier (preserves original emission order on ties).
  const ranked = cfg.structuredRankEnabled
    ? qualifying
        .map((setup, idx) => ({ setup, idx }))
        .sort((a, b) => {
          const rankDiff = setupSourceRank(b.setup) - setupSourceRank(a.setup);
          if (rankDiff !== 0) return rankDiff;
          const confDiff = rankConfidence(b.setup, cfg) - rankConfidence(a.setup, cfg);
          if (confDiff !== 0) return confDiff;
          return a.idx - b.idx;
        })
        .map((e) => e.setup)
    : qualifying;

  const signals: BotSignal[] = [];

  for (const setup of ranked.slice(0, 2)) {
    const bias = setup.bias as "Call" | "Put";

    // Corroborating unusual options in the same direction
    const corroborating = snapshot.unusualOptions.filter(
      (o) => o.side === bias && o.unusualScore >= cfg.minUnusualScore,
    );

    // Contract selection — same-day 0DTE only. In best_liquid mode the smart
    // selector scores ATM / 1-OTM / 2-OTM candidates under the same guardrails;
    // in fixed_otm mode the legacy fixed-target path is used.
    const smart =
      cfg.contractSelectionMode === "best_liquid"
        ? {
            params: {
              ...defaultSmartParams(
                cfg.minUnusualScore,
                cfg.minOptionPremium,
                cfg.maxSpreadPct,
              ),
              maxOtmStrikes: cfg.selectorMaxOtmStrikes,
              preferredMinPremium: cfg.selectorPreferredMinPremium,
              deltaMin: cfg.selectorDeltaMin,
              deltaMax: cfg.selectorDeltaMax,
              preferredMaxSpreadPct: cfg.selectorPreferredMaxSpreadPct,
            },
          }
        : null;
    const selection = selectContract(
      snapshot.unusualOptions,
      bias,
      snapshot.spy.price,
      cfg.minUnusualScore,
      cfg.otmStrikes,
      now,
      smart,
    );
    const contract = selection.contract;

    const mid = contract ? round((contract.bid + contract.ask) / 2, 2) : null;
    const stopFrac = cfg.stopLossFraction;
    const trailArmFrac = cfg.trailStartFraction;

    // ── Open-window liquidation override eligibility (caller-side strict gate) ─
    // The override is offered to the MTF stack ONLY when ALL of the following
    // hold: it is enabled, `now` is inside the narrow 09:30–09:35 ET window, the
    // bias is Put (downside liquidation), the same-side options/liquidity score
    // is strong (≥ openOverrideMinOptionScore), and the setup confidence meets
    // the elevated floor. The MTF stack then additionally requires a genuine
    // high-velocity impulse + premarket-low break and never relaxes a bullish
    // (contradicting) HTF. This converts the un-tradable first bar of a real
    // open liquidation from BLOCK to ACTIONABLE without touching chop-day drift.
    const bestSameSideScore = snapshot.unusualOptions
      .filter((o) => o.side === bias)
      .reduce((m, o) => Math.max(m, o.unusualScore), 0);
    const overrideEligible =
      cfg.openOverrideEnabled &&
      bias === "Put" &&
      isWithinOpenOverrideWindow(cfg, now) &&
      bestSameSideScore >= cfg.openOverrideMinOptionScore &&
      setup.confidence >= cfg.openOverrideMinConfidence;
    const openOverride: OpenOverrideInput | undefined = overrideEligible
      ? {
          active: true,
          premarketLow: snapshot.spy.premarketLow ?? null,
          premarketHigh: snapshot.spy.premarketHigh ?? null,
          minImpulseCandles: cfg.openOverrideMinImpulseCandles,
          minVelocityAtr: cfg.openOverrideMinVelocityAtr,
        }
      : undefined;

    // Base (pre-MTF) setup confidence. Computed before the MTF analysis so the
    // Call-LTF relaxation can gate on it. The MTF confidenceDelta and clamp still
    // apply below; clamped ≤ 100 there.
    let confidence = rankConfidence(setup, cfg);

    // Multi-timeframe market-structure analysis for this direction.
    const mtf = buildMtf(snapshot, bias, cfg, now, openOverride, confidence);

    let status: SignalStatus;
    let blockReason: string | null = null;
    let reviewReason: string | null = null;
    let sizeHintMaxContracts: number | null = null;
    let exceptionSource: string | null = null;
    let liquidityNote: string | null = null;

    if (selection.laterDatedRejected) {
      // Flow existed but all later-dated → hard block, never offer future expiry.
      // (Same-day 0DTE guard is authoritative and runs before MTF gating.)
      status = "BLOCKED";
      blockReason =
        "No same-day 0DTE SPY contract found; refusing later-dated expiry. " +
        `Only ${todayStr(now)} expirations are eligible for 0DTE entry.`;
    } else if (!contract) {
      status = "REQUIRES_REVIEW";
      reviewReason =
        `No same-day 0DTE SPY options with score ≥ ${cfg.minUnusualScore} found for ${bias} side. ` +
        "Manual same-day contract selection required before entry.";
    } else if (!isZeroDteSymbol(contract.symbol, now)) {
      // Defensive: should be unreachable, selectContract only returns 0DTE.
      status = "BLOCKED";
      blockReason =
        `Selected contract ${contract.symbol} is not a same-day 0DTE; refusing later-dated expiry.`;
    } else {
      // Same-day 0DTE contract is valid. Now apply higher-timeframe gating:
      //   block      → higher timeframe contradicts → BLOCKED
      //   downgrade  → higher timeframe neutral/chop → REQUIRES_REVIEW or reduced confidence
      //   allow      → higher timeframe aligned → ACTIONABLE (confidence boosted)
      if (mtf) {
        confidence = clampConfidence(confidence + mtf.confidenceDelta);
        if (mtf.gate === "block") {
          status = "BLOCKED";
          blockReason = mtf.gateReason;
        } else if (mtf.gate === "downgrade") {
          status = "REQUIRES_REVIEW";
          reviewReason = mtf.gateReason;
        } else {
          status = "ACTIONABLE";
        }
      } else {
        // No candle stream available — preserve prior behavior.
        status = "ACTIONABLE";
      }

      // ── EXPERIMENTAL ltf_1_5_15 timeframe model: size cap + source tag ──────
      // When the 15m-primary model admitted this entry (gate=allow via the
      // TIMEFRAME_MODEL_1_5_15 source) and the 30m is NOT aligned with the trade
      // (neutral or mild-opposite — a strong-opposite 30m already hard-blocked
      // upstream), cap the size to the configured not-aligned ceiling and tag the
      // source. Confidence is NOT lifted (the 15m-aligned path passes the global
      // gate on its own merit). Inert under the default htf_30_15 model.
      if (
        cfg.timeframeModel === "ltf_1_5_15" &&
        status === "ACTIONABLE" &&
        mtf?.pullbackSource === "TIMEFRAME_MODEL_1_5_15"
      ) {
        exceptionSource = "TIMEFRAME_MODEL_1_5_15";
        if (mtf.timeframeModel && !mtf.timeframeModel.thirtyAligned) {
          sizeHintMaxContracts = cfg.timeframeModelNotAlignedMaxContracts;
          reviewReason =
            `[TIMEFRAME_MODEL_1_5_15] ${bias} admitted on 15m-primary trend with 30m not aligned ` +
            `(30m score ${mtf.timeframeModel.thirty30mScore}); size capped at ${sizeHintMaxContracts}. ` +
            `${mtf.gateReason}`;
        }
      }

      // ── Contract-quality filters (premium floor + spread ceiling) ───────────
      // Only gate an otherwise-actionable entry: a too-cheap or too-wide 0DTE
      // contract is a lottery fill whose spread cost dominates the edge, so we
      // downgrade it to REQUIRES_REVIEW rather than auto-entering. These run
      // AFTER MTF gating so a BLOCKED/REVIEW verdict is never relaxed.
      if (status === "ACTIONABLE" && contract && mid != null) {
        if (cfg.minOptionPremium > 0 && mid < cfg.minOptionPremium) {
          status = "REQUIRES_REVIEW";
          reviewReason =
            `Mid premium $${mid.toFixed(2)} is below the $${cfg.minOptionPremium.toFixed(2)} ` +
            `minimum-premium filter — too cheap/illiquid for an auto-entry.`;
        } else if (cfg.maxSpreadPct > 0 && contract.ask > 0 && contract.bid >= 0) {
          const spreadPct = mid > 0 ? (contract.ask - contract.bid) / mid : Infinity;
          if (spreadPct > cfg.maxSpreadPct) {
            status = "REQUIRES_REVIEW";
            reviewReason =
              `Bid/ask spread ${(spreadPct * 100).toFixed(0)}% of mid exceeds the ` +
              `${(cfg.maxSpreadPct * 100).toFixed(0)}% max-spread filter — execution cost too high.`;
          }
        }
      }

      // ── Chop filters: min VWAP separation + min 1m trigger range (#2) ────────
      // Targets the hard-stop losers entered in the VWAP chop band on a generic
      // single-bar continuation / rejection. Applied ONLY to generic-source
      // setups — structured pullback-continuation (which already requires a level
      // hold + 1m trigger confirmation) is EXEMPT. Runs after MTF/quality gating
      // so it only ever downgrades an otherwise-actionable generic chop entry.
      if (
        status === "ACTIONABLE" &&
        classifySetupSource(setup) !== "pullback" &&
        mtf?.aplusOpening?.applied !== true &&
        (!mtf?.pullbackSource || mtf.pullbackSource === "TIMEFRAME_MODEL_1_5_15")
      ) {
        // Regime gate: the global flags (minVwapSeparationBps / minTriggerRangeBps)
        // are an always-on manual override; the chop-specific bps auto-activate ONLY
        // in a RANGE_CHOP regime (or when force-enabled). In a trend tape with the
        // globals at 0, the effective thresholds collapse to 0 and the filters are
        // off — reproducing the winning trend-week defaults.
        const regime = mtf?.regime?.regime ?? null;
        const regimeActive =
          cfg.forceChopFilters || (cfg.regimeFiltersEnabled && regime === "RANGE_CHOP");
        const effVwapSep = Math.max(
          cfg.minVwapSeparationBps,
          regimeActive ? cfg.chopVwapSeparationBps : 0,
        );
        const effTrigRange = Math.max(
          cfg.minTriggerRangeBps,
          regimeActive ? cfg.chopTriggerRangeBps : 0,
        );
        const regimeTag = cfg.forceChopFilters
          ? "regime: FORCED"
          : `regime: ${regime ?? "unknown"}`;

        const spot = snapshot.spy.price;
        const ones = snapshot.spy.candles;
        const lastBar = ones && ones.length ? ones[ones.length - 1] : null;
        const vwap = lastBar?.vwap;
        const triggerPrice = lastBar ? lastBar.close : spot;

        if (effVwapSep > 0 && vwap != null && spot > 0) {
          const sepBps = (Math.abs(triggerPrice - vwap) / spot) * 10_000;
          if (sepBps < effVwapSep) {
            status = "REQUIRES_REVIEW";
            reviewReason =
              `Chop filter: trigger ${round(triggerPrice)} is only ${sepBps.toFixed(1)}bps from VWAP ` +
              `${round(vwap)} (< ${effVwapSep}bps minimum) — too close to the VWAP ` +
              `chop line for a generic continuation entry (${regimeTag}).`;
          }
        }

        if (status === "ACTIONABLE" && effTrigRange > 0 && lastBar && spot > 0) {
          const rangeBps = (Math.max(0, lastBar.high - lastBar.low) / spot) * 10_000;
          if (rangeBps < effTrigRange) {
            status = "REQUIRES_REVIEW";
            reviewReason =
              `Chop filter: 1m trigger-candle range ${rangeBps.toFixed(1)}bps ` +
              `(< ${effTrigRange}bps minimum) — indecision bar, no momentum for a ` +
              `generic continuation entry (${regimeTag}).`;
          }
        }
      }

      // ── Phase 3: VWAP distance bands (generic-only, regime-aware) ────────────
      // Classify how far the trigger sits from VWAP. The "extended" (chase) and
      // "chop" (too-close) bands downgrade a GENERIC entry to REQUIRES_REVIEW;
      // structured pullback / Phase-3 retest setups are EXEMPT (a strong retest in
      // trend must not be blocked).
      //
      // Regime-aware retune (operator request): the base bands are calibrated for
      // RANGE_CHOP. In a confirmed trend (TREND_UP/TREND_DOWN) the chop band is
      // NARROWED (× vwapTrendChopMultiplier) so only generic entries sitting
      // EXTREMELY close to VWAP are downgraded, and the extended band is WIDENED
      // (× vwapTrendExtendedMultiplier) so only an extreme chase is downgraded —
      // AND only when that extension runs AGAINST the trend (a Call stretched
      // below VWAP / a Put stretched above VWAP). An extension that AGREES with
      // the trend IS the trend and is never downgraded. This stops the band from
      // suppressing strong-trend generic continuations while preserving full chop
      // protection in a range. Disabled by default → zero baseline impact.
      if (
        cfg.vwapBandsEnabled &&
        status === "ACTIONABLE" &&
        classifySetupSource(setup) === "generic"
      ) {
        const ones = snapshot.spy.candles;
        const lastBar = ones && ones.length ? ones[ones.length - 1] : null;
        const vwap = lastBar?.vwap ?? null;
        const triggerPrice = lastBar ? lastBar.close : snapshot.spy.price;
        const bandRegime = mtf?.regime?.regime ?? null;

        const bandRes = classifyVwapBandForRegime(
          triggerPrice,
          vwap,
          bias,
          bandRegime,
          cfg.vwapChopBandBps,
          cfg.vwapExtendedBandBps,
          cfg.vwapTrendChopMultiplier,
          cfg.vwapTrendExtendedMultiplier,
        );

        if (bandRes.downgrade) {
          const isTrend = bandRegime === "TREND_UP" || bandRegime === "TREND_DOWN";
          const regimeNote = isTrend ? ` (${bandRegime}-adjusted band)` : "";
          status = "REQUIRES_REVIEW";
          reviewReason =
            `VWAP band: generic entry is in the ${bandRes.band} band — ${bandRes.reason}${regimeNote}.`;
        }
      }

      // ── Call max VWAP-extension entry veto (2026-06-12 deep dive) ────────────
      // Blocks chasing a Call too far ABOVE VWAP — the dominant hard-stop bleed
      // (conf-99 entries at local tops, −$996 gross in the replay). Applies to
      // GENERIC and Call-LTF-relaxed / 5m-pending entries; structured retest/OR
      // setups (fresh level holds, not chases) are EXEMPT. A Call is "extended"
      // when price is above VWAP (signed distance > 0) by ≥ callMaxVwapExtBps.
      // Set BOT_CALL_MAX_VWAP_EXT_BPS <= 0 to disable. Never touches Puts.
      if (
        cfg.callMaxVwapExtBps > 0 &&
        bias === "Call" &&
        status === "ACTIONABLE" &&
        !isStructuredPhase3(setup)
      ) {
        const ones = snapshot.spy.candles;
        const lastBar = ones && ones.length ? ones[ones.length - 1] : null;
        const vwap = lastBar?.vwap ?? null;
        const triggerPrice = lastBar ? lastBar.close : snapshot.spy.price;
        const band = classifyVwapBand(triggerPrice, vwap, 0, 0);
        if (band.distance > 0 && band.distanceBps >= cfg.callMaxVwapExtBps) {
          status = "BLOCKED";
          blockReason =
            `Call max VWAP extension: price is ${band.distanceBps}bps above VWAP ` +
            `(≥ ${cfg.callMaxVwapExtBps}bps cap) — too extended to chase a fresh Call into a local top.`;
        }
      }

      // ── Morning-momentum pullback exception (EXPERIMENTAL, off by default) ─────
      // Admits a reduced-size CALL scoring just below the global autoMinConfidence
      // (62-69) ONLY on a clean TREND_UP morning with excellent location. Runs AFTER
      // the VWAP-extension veto above, so a too-extended / already-BLOCKED Call can
      // never be lifted. It only ever LIFTS confidence to exactly autoMinConfidence so
      // the EXISTING downstream gates admit it with zero gate change; it never
      // downgrades, never relaxes a block/review, and never touches Puts. When the flag
      // is false this whole block is skipped → byte-identical to prior behavior.
      if (
        cfg.morningMomentumExceptionEnabled &&
        bias === "Call" &&
        status === "ACTIONABLE"
      ) {
        const conf0 = confidence;
        const inBand =
          conf0 >= cfg.morningMomentumMinConfidence &&
          conf0 <= cfg.morningMomentumMaxConfidence &&
          conf0 < cfg.autoMinConfidence; // only lift sub-global-floor scores

        const ones = snapshot.spy.candles;
        const lastBar = ones && ones.length ? ones[ones.length - 1] : null;
        const vwap = lastBar?.vwap ?? null;
        const triggerPrice = lastBar ? lastBar.close : snapshot.spy.price;
        const extBand = classifyVwapBand(triggerPrice, vwap, 0, 0);

        const dailyOpen = snapshot.spy.dailyOpen ?? null;
        const spotAboveDailyOpen = dailyOpen == null || snapshot.spy.price > dailyOpen;
        const isTrendUp = mtf?.regime?.regime === "TREND_UP";
        const aligned = mtf?.gate === "allow"; // not countertrend / not chop-downgraded
        // Location: a structured pullback/retest, OR price near (not extended above) VWAP.
        const nearVwap =
          vwap != null && !(extBand.distance > 0 && extBand.distanceBps >= cfg.morningMomentumMaxVwapExtBps);
        const hasLocationSupport =
          !!mtf?.pullbackSource || isStructuredPhase3(setup) || nearVwap;
        const tooExtendedAboveVwap =
          extBand.distance > 0 && extBand.distanceBps >= cfg.morningMomentumMaxVwapExtBps;
        // Resistance chase guard: nearest resistance above spot must be ≥ minResistanceBps away.
        const res = mtf?.nearestResistance ?? null;
        const resBps =
          res && res.price > snapshot.spy.price
            ? ((res.price - snapshot.spy.price) / snapshot.spy.price) * 10000
            : Infinity;
        const nearResistance = resBps < cfg.morningMomentumMinResistanceBps;

        const failed = !inBand
          ? "confidence outside exception band"
          : !inMorningMomentumWindow(cfg, now)
            ? "outside morning-momentum CT window"
            : !isTrendUp
              ? "regime not TREND_UP"
              : !spotAboveDailyOpen
                ? "price not above daily open"
                : !aligned
                  ? "MTF gate not aligned (countertrend/chop)"
                  : !hasLocationSupport
                    ? "no location support (not near VWAP/structure)"
                    : tooExtendedAboveVwap
                      ? "too extended above VWAP"
                      : nearResistance
                        ? "chasing into nearby resistance"
                        : null;

        if (failed === null) {
          confidence = cfg.autoMinConfidence; // lift to 70 → passes global gate
          sizeHintMaxContracts = cfg.morningMomentumMaxContracts;
          exceptionSource = "MORNING_MOMENTUM_PULLBACK_EXCEPTION";
          reviewReason =
            `[MORNING_MOMENTUM_PULLBACK_EXCEPTION] lifted Call from confidence ${conf0} to ` +
            `${confidence} (TREND_UP morning, good location, reduced size ${sizeHintMaxContracts}) — ` +
            `experimental, off by default.`;
        } else if (inBand) {
          // Qualified the confidence band but failed a structural/location condition.
          // Record as a missed-trade reason (does NOT change status/confidence — the
          // signal continues down the pipeline unchanged at its true sub-70 score).
          if (recordMissed) {
            const detail = `morning-momentum exception not met: ${failed} (Call conf ${conf0})`;
            recordMissedTrade(
              {
                direction: bias,
                setupSource: classifySource(setup.title),
                setupTitle: setup.title,
                confidence: conf0,
                status: "SKIPPED",
                reason: classifyMissedReason(detail),
                detail,
                regime: mtf?.regime?.regime ?? null,
                spot: Number.isFinite(snapshot.spy.price) ? snapshot.spy.price : null,
                vwap,
                contractSymbol: contract?.symbol ?? null,
              },
              now,
            );
          }
        }
      }

      // ── Call-LTF pullback sub-70 relaxation (EXPERIMENTAL, off by default) ─────
      // Companion to the lowered LTF bypass floor in buildMtf(): when an existing
      // Call-LTF bypass (CALL_LTF_RELAXED / CALL_LTF_5M_PENDING_RELAXED) admitted a
      // Call but its score is still sub-70, lift it to exactly autoMinConfidence so it
      // clears the GLOBAL gate — but ONLY on a clean TREND_UP read with good location.
      // Runs AFTER the VWAP-extension veto and the morning-momentum block. It only ever
      // LIFTS an already-ACTIONABLE bypass-tagged Call; never downgrades, never relaxes
      // a block/review, never touches Puts. Flag off ⇒ skipped ⇒ byte-identical.
      if (
        cfg.callLtfPullbackRelaxEnabled &&
        bias === "Call" &&
        status === "ACTIONABLE" &&
        (mtf?.pullbackSource === "CALL_LTF_RELAXED" ||
          mtf?.pullbackSource === "CALL_LTF_5M_PENDING_RELAXED")
      ) {
        const conf0 = confidence;
        const inBand =
          conf0 >= cfg.callLtfPullbackMinConfidence && conf0 < cfg.autoMinConfidence;

        const ones = snapshot.spy.candles;
        const lastBar = ones && ones.length ? ones[ones.length - 1] : null;
        const vwap = lastBar?.vwap ?? null;
        const triggerPrice = lastBar ? lastBar.close : snapshot.spy.price;
        const extBand = classifyVwapBand(triggerPrice, vwap, 0, 0);

        const dailyOpen = snapshot.spy.dailyOpen ?? null;
        const spotAboveDailyOpen = dailyOpen == null || snapshot.spy.price > dailyOpen;
        const regime = mtf?.regime?.regime ?? null;
        const isTrendUp = regime === "TREND_UP";
        // Explicit chop/range veto: a CHOP or RANGE regime is refused even when the LTF
        // bypass nominally admitted the Call. When requireTrendUp is on, only TREND_UP
        // qualifies; this is the separately-loggable reason that killed the midday losers.
        const chopVetoed = cfg.callLtfPullbackRequireTrendUp && !isTrendUp;
        const tooExtendedAboveVwap =
          extBand.distance > 0 && extBand.distanceBps >= cfg.callLtfPullbackMaxVwapExtBps;
        const res = mtf?.nearestResistance ?? null;
        const resBps =
          res && res.price > snapshot.spy.price
            ? ((res.price - snapshot.spy.price) / snapshot.spy.price) * 10000
            : Infinity;
        const nearResistance = resBps < cfg.callLtfPullbackMinResistanceBps;

        const failed = !inBand
          ? "confidence outside sub-70 band"
          : !inCallLtfPullbackWindow(cfg, now)
            ? "outside morning CT window"
            : chopVetoed
              ? "regime not TREND_UP (chop/range veto)"
              : !isTrendUp
                ? "regime not TREND_UP"
                : !spotAboveDailyOpen
                  ? "price not above daily open"
                  : tooExtendedAboveVwap
                    ? "too extended above VWAP"
                    : nearResistance
                      ? "chasing into nearby resistance"
                      : null;

        if (failed === null) {
          confidence = cfg.autoMinConfidence; // lift to 70 → passes global gate
          sizeHintMaxContracts = cfg.callLtfPullbackMaxContracts;
          exceptionSource = "CALL_LTF_PULLBACK_RELAXED";
          reviewReason =
            `[CALL_LTF_PULLBACK_RELAXED] lifted ${mtf.pullbackSource} Call from confidence ` +
            `${conf0} to ${confidence} (TREND_UP, good location, reduced size ${sizeHintMaxContracts}) — ` +
            `experimental, off by default.`;
        } else if (inBand) {
          // Qualified the sub-70 band but failed a location/structure condition. Record
          // a missed-trade reason (does NOT change status/confidence — the signal
          // continues at its true sub-70 score and is blocked by the global gate).
          if (recordMissed) {
            const detail = `call-ltf-pullback exception not met: ${failed} (Call conf ${conf0})`;
            recordMissedTrade(
              {
                direction: bias,
                setupSource: classifySource(setup.title),
                setupTitle: setup.title,
                confidence: conf0,
                status: "SKIPPED",
                reason: classifyMissedReason(detail),
                detail,
                regime,
                spot: Number.isFinite(snapshot.spy.price) ? snapshot.spy.price : null,
                vwap,
                contractSymbol: contract?.symbol ?? null,
              },
              now,
            );
          }
        }
      }

      // ── Source-specific generic-continuation confidence floor (2026-06-12) ────
      // Targets the GENERIC_CONTINUATION_5m source — a fully-confirmed generic 5m
      // continuation (gateReason "5m setup (continuation)") with NO pullbackSource.
      // This was the only net-negative CALL source in the 2026-06-12 deep dive
      // (−$304, 27.3% WR): choppy mid-tape continuations that hard-stop. A direction-
      // specific floor lets us cut weak Call continuations WITHOUT touching the global
      // autoMinConfidence, the CALL_LTF_5M_PENDING_RELAXED bypass (which carries a
      // pullbackSource and is excluded here), VWAP-reclaim/loss generics, or PUT
      // continuations (Put floor defaults to 0 to preserve TREND_DOWN put behavior).
      // Each floor is independent and set <= 0 to disable. Downgrades to
      // REQUIRES_REVIEW (never relaxes an existing block/review).
      if (
        status === "ACTIONABLE" &&
        !mtf?.pullbackSource &&
        (mtf?.gateReason ?? "").includes("(continuation)")
      ) {
        const floor =
          bias === "Call"
            ? cfg.genericContinuationCallMinConfidence
            : cfg.genericContinuationPutMinConfidence;
        if (floor > 0 && confidence < floor) {
          status = "REQUIRES_REVIEW";
          reviewReason =
            `Generic-continuation ${bias} floor: confidence ${confidence} is below the ` +
            `${bias}-specific GENERIC_CONTINUATION_5m floor ${floor} — weak generic ` +
            `continuation skipped (source-specific gate, global confidence unchanged).`;
        }
      }

      // ── Phase 3: higher-low / lower-high structure gate (generic-only) ───────
      // A Call prefers a higher low; a Put prefers a lower high. In "require" mode
      // a generic entry lacking the supportive swing structure is downgraded to
      // REQUIRES_REVIEW. Structured pullback/retest setups are exempt. "prefer"
      // mode never blocks (scoring nudge only). Disabled by default.
      if (
        cfg.structureGateEnabled &&
        cfg.structureGateMode === "require" &&
        status === "ACTIONABLE" &&
        classifySetupSource(setup) === "generic" &&
        !isStructuredPhase3(setup)
      ) {
        const ones = snapshot.spy.candles;
        if (ones && ones.length >= 7) {
          const sup = structureSupports(ones, bias);
          if (!sup.ok) {
            status = "REQUIRES_REVIEW";
            reviewReason = `Structure gate: ${sup.detail} (require mode) — generic ${bias} downgraded.`;
          }
        }
      }

      // ── A+ confidence floor ("only enter A+ setups") ────────────────────────
      // When the A+ gate is on, an actionable entry must also clear the elevated
      // A+ confidence floor (above the base minConfidence). Anything weaker is a
      // B/C setup and is downgraded to REQUIRES_REVIEW rather than auto-entered.
      // The proximity component of "A+" is enforced inside the MTF gate (it turns
      // a mid-range chase from allow→downgrade); this is the quality component.
      if (cfg.aplusEntryOnly && status === "ACTIONABLE" && confidence < cfg.aplusMinConfidence) {
        status = "REQUIRES_REVIEW";
        reviewReason =
          `A+ gate: confidence ${confidence} is below the A+ floor ${cfg.aplusMinConfidence} ` +
          `— only A+ (highest-quality) setups are auto-entered.`;
      }

      // ── Pullback-continuation confidence floor ──────────────────────────────
      // A pullback continuation that came through the session-trend-memory bypass
      // must clear its own (high) confidence floor; weaker ones are surfaced as
      // REQUIRES_REVIEW rather than auto-entered. Never relaxes a block/review.
      if (
        mtf?.pullbackSource &&
        status === "ACTIONABLE" &&
        confidence < cfg.pullbackMinConfidence
      ) {
        status = "REQUIRES_REVIEW";
        reviewReason =
          `Pullback-continuation gate: confidence ${confidence} is below the pullback floor ` +
          `${cfg.pullbackMinConfidence} — only high-quality pullback continuations are auto-entered.`;
      }

      // ── Contract spread/liquidity filter (Phase 1B) ─────────────────────────
      // Post-selection, pre-entry quote-quality gate (distinct from the 0.30
      // maxSpreadPct baseline above). Mode-aware (live_strict_paper_warn):
      //   • Live-auto (requireFresh): STRICT — a failing/unavailable/stale quote
      //     BLOCKS the entry (fail-safe). Recorded in the missed-trade log below.
      //   • Paper / model-only backtest: ADVISORY — the verdict is attached to
      //     liquidityNote but the status is NOT downgraded, so price-only CSV
      //     backtests (which have a synthetic fixed spread and no depth/quote
      //     fields) run exactly as before. This filter is a *live execution* gate;
      //     it must never alter modeled-backtest entry behavior.
      if (status === "ACTIONABLE" && contract && cfg.contractLiquidityFilterEnabled) {
        const depth =
          snapshot.unusualOptions.find((o) => o.symbol === contract.symbol) ?? null;
        const verdict = evaluateContractLiquidity(
          contract,
          depth,
          cfg,
          requireFresh,
          now.getTime(),
        );
        const modeLabel = cfg.liquidityWarnMissingTimestamp
          ? "live_strict_missing_timestamp_warn"
          : "live_strict";
        if (!verdict.ok && requireFresh) {
          // Live-auto only: a failing/unavailable/stale quote blocks the entry.
          // Paper/backtest is advisory — status stays ACTIONABLE so modeled
          // backtests (synthetic spread, no depth/quote fields) are unchanged.
          status = "BLOCKED";
          blockReason = `${verdict.reason} (mode: ${modeLabel})`;
        } else if (verdict.ok && verdict.warn) {
          // Non-fatal: a missing timestamp was tolerated as a WARNING (only
          // possible under live_strict_missing_timestamp_warn with a
          // current-request quote and all other checks passed). Surface it on
          // the signal so status/insights show "missing timestamp warn"
          // distinctly from a "stale quote block"; entry is NOT downgraded.
          liquidityNote = `${verdict.warn}`;
        }
      }
    }

    // ── Missed-trade / blocked-setup logging ────────────────────────────────
    // Record every candidate that was NOT actionable (blocked or downgraded to
    // review) with reason, regime, and price context so the dashboard can explain
    // what the bot skipped. Bounded + daily-reset inside botInsights.
    if (recordMissed && (status === "BLOCKED" || status === "REQUIRES_REVIEW")) {
      const detail = blockReason ?? reviewReason ?? `${status} (no detail)`;
      const ones = snapshot.spy.candles;
      const lastBar = ones && ones.length ? ones[ones.length - 1] : null;
      recordMissedTrade(
        {
          direction: bias,
          setupSource: classifySource(setup.title),
          setupTitle: setup.title,
          confidence,
          status,
          reason: classifyMissedReason(detail),
          detail,
          regime: mtf?.regime?.regime ?? null,
          spot: Number.isFinite(snapshot.spy.price) ? snapshot.spy.price : null,
          vwap: lastBar?.vwap ?? null,
          contractSymbol: contract?.symbol ?? null,
        },
        now,
      );
    }

    signals.push({
      id: generateId(),
      generatedAt: now.toISOString(),
      status,
      bias,
      confidence,
      setup,
      contract,
      isZeroDte: !!contract && isZeroDteSymbol(contract.symbol, now),
      contractExpiry: contract?.expiry ?? null,
      blockReason,
      reviewReason,
      triggerText: mtf
        ? `${mtf.pullbackSource ? `[${mtf.pullbackSource}] ` : ""}${setup.trigger} · 1m: ${mtf.entryPlan.trigger}`
        : setup.trigger,
      invalidationText: mtf ? `${setup.invalidation} · ${mtf.entryPlan.invalidation}` : setup.invalidation,
      suggestedEntryPremium: mid,
      impliedStopPremium: mid ? round(mid * (1 - stopFrac)) : null,
      impliedTrailArmPremium: mid ? round(mid * (1 + trailArmFrac)) : null,
      corroborating,
      mtf,
      dataFreshness: freshness,
      disclaimer: DISCLAIMER,
      sizeHintMaxContracts,
      exceptionSource,
      liquidityNote,
    });
  }

  return signals;
}

/** Attach a freshness verdict to a signal (for the global-guard early returns). */
function withFreshness(sig: BotSignal, freshness: DataFreshness): BotSignal {
  return { ...sig, dataFreshness: freshness };
}

const DEFAULT_FRESHNESS: DataFreshness = {
  ready: true,
  ageSec: null,
  thresholdSec: 120,
  enforced: false,
  detail: "Freshness not evaluated.",
};

function blockedSignal(reason: string): BotSignal {
  return {
    id: generateId(),
    generatedAt: new Date().toISOString(),
    status: "BLOCKED",
    bias: null,
    confidence: 0,
    setup: null,
    contract: null,
    isZeroDte: false,
    contractExpiry: null,
    blockReason: reason,
    reviewReason: null,
    triggerText: "n/a",
    invalidationText: "n/a",
    suggestedEntryPremium: null,
    impliedStopPremium: null,
    impliedTrailArmPremium: null,
    corroborating: [],
    mtf: null,
    dataFreshness: DEFAULT_FRESHNESS,
    disclaimer: DISCLAIMER,
  };
}

function noSetupSignal(): BotSignal {
  return {
    id: generateId(),
    generatedAt: new Date().toISOString(),
    status: "NO_SETUP",
    bias: null,
    confidence: 0,
    setup: null,
    contract: null,
    isZeroDte: false,
    contractExpiry: null,
    blockReason: "No qualifying Call or Put setups at current confidence threshold",
    reviewReason: null,
    triggerText: "Wait for a clear 2m directional close with momentum",
    invalidationText: "n/a",
    suggestedEntryPremium: null,
    impliedStopPremium: null,
    impliedTrailArmPremium: null,
    corroborating: [],
    mtf: null,
    dataFreshness: DEFAULT_FRESHNESS,
    disclaimer: DISCLAIMER,
  };
}
