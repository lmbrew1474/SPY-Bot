/**
 * Autonomous trading engine — hands-off SPY 0DTE entry and exit.
 *
 * ═══════════════════════════════════════════════════════════════════════════════
 *  AUTONOMOUS EXECUTION — DEFAULTS OFF, MULTIPLE INDEPENDENT GUARDS
 * ═══════════════════════════════════════════════════════════════════════════════
 *
 * This module periodically reads the in-memory market snapshot, generates
 * signals, and — only when every guard passes — opens and manages real SPY 0DTE
 * positions through the SAME guarded Tradier adapter the manual routes use.
 *
 * Real autonomous orders require ALL of the following (any one missing → no order):
 *   1. TRADIER_AUTO_TRADE=true            (master autonomy switch)
 *   2. TRADIER_ENABLE_LIVE_TRADING=true   (existing live switch)
 *   3. TRADIER_ACCOUNT_ID + TRADIER_TOKEN (credentials)
 *   4. Kill switch OFF
 *   5. Runtime "running" flag on (default on; can be toggled off via API)
 *   6. Entry guards: session/cutoff, news blackout, risk limits, max positions
 *   7. ACTIONABLE same-day 0DTE signal (later-dated expiries are refused)
 *
 * The engine supplies confirmLiveOrder=true internally because the user
 * explicitly asked for autonomous entry/exit. It never bypasses the same-day
 * 0DTE guard (enforced inside the adapter) or any risk limit.
 *
 * When TRADIER_AUTO_TRADE is false (the default), or live env is incomplete,
 * the engine runs in OBSERVE-ONLY mode: it evaluates and logs what it WOULD do
 * but routes every order through the paper path — no real trade is placed.
 *
 * ⚠  HIGH-RISK AUTOMATION. 0DTE options can expire worthless. Not financial advice.
 */

import type { BotConfig } from "./config.js";
import {
  getBotConfig,
  isNearHighImpactEvent,
  getAutoTradeReadiness,
  chopDetectOptsFromConfig,
} from "./config.js";
import { isZeroDteSymbol } from "./occSymbol.js";
import {
  evaluateDataFreshness,
  generateSignals,
  type SnapshotForSignal,
  type BotSignal,
} from "./signalEngine.js";
import {
  classifySource,
  classifyMissedReason,
  recordMissedTrade,
  getMissedTrades,
  getMissedTradeSummary,
  setDayRollHook,
  type MissedTrade,
} from "./botInsights.js";
import { detectMarketRegime, type MarketRegime } from "./marketStructure.js";
import { marketDateNY } from "./occSymbol.js";
import {
  getArchiveConfig,
  flushCandlesCsv,
  flushMissedTrades,
  flushScorecard,
} from "./dailyArchive.js";
import {
  buildOptionOrderPayload,
  executeOrder,
  fetchOptionMark,
} from "./tradierAdapter.js";
import { canOpenPosition, evaluatePosition, regimeAwareStopFraction, sizePosition } from "./riskManager.js";
import { fetchAccountSnapshot } from "./tradierAdapter.js";
import {
  reconcileBrokerPositions,
  type BrokerPositionClassification,
} from "./positionReconciler.js";
import {
  openPaperPosition,
  closePaperPosition,
  updateTrail,
  getOpenPositions,
  getDailyLossSnapshot,
  markExitPending,
  computePartialExitPlan,
  nextPartialTrim,
  trimPaperPosition,
  computeDailyScorecard,
  computeSourceScorecards,
  recordMiddayEntryZone,
  type PaperPosition,
} from "./paperState.js";

/**
 * Whether a setup title represents a structured breakout/retest confirmation.
 * Used by the midday chop limiter (Rule #3) as the caller-supplied
 * `breakoutConfirmed` flag: near-VWAP chop entries are only allowed when one of
 * these structured Phase-3 setups confirms a breakout. Mirrors the (private)
 * isStructuredPhase3 classifier in signalEngine so the gate and engine agree.
 */
function isBreakoutConfirmedSetup(title: string | null | undefined): boolean {
  const t = title ?? "";
  return (
    t.includes("OPENING_RANGE_BREAK_RETEST_") ||
    t.includes("FAILED_BREAKOUT_REVERSAL_") ||
    t.includes("RETEST_CONTINUATION_")
  );
}

export type AutomationEventKind =
  | "tick"
  | "entry"
  | "exit"
  | "skip"
  | "block"
  | "error"
  | "lifecycle";

export interface AutomationEvent {
  at: string;
  kind: AutomationEventKind;
  message: string;
  /** "LIVE" when a real order was sent, "PAPER" when simulated/observe-only. */
  mode: "LIVE" | "PAPER";
  detail?: Record<string, unknown>;
}

export interface AutomationStatus {
  /** TRADIER_AUTO_TRADE=true AND live env complete — real autonomous orders allowed. */
  enabled: boolean;
  /** Runtime toggle. When false the loops idle even if enabled. */
  running: boolean;
  /** True when the engine is in observe-only (paper) mode for any reason. */
  observeOnly: boolean;
  lastTick: string | null;
  lastEntryTick: string | null;
  lastExitTick: string | null;
  nextTickApprox: string | null;
  lastAction: string | null;
  /** Reasons currently preventing autonomous entry, for the UI. */
  blockers: string[];
  /** Whether exit management has a live mark source (Tradier quotes). */
  exitManagement: "live-quotes" | "degraded";
  managedPositions: Array<{
    id: string;
    symbol: string;
    side: "Call" | "Put";
    contracts: number;
    entryPremium: number;
    stopPrice: number;
    trailStartPrice: number;
    trailArmed: boolean;
    peakPremium: number;
    lastMark: number | null;
    /** True when this position was adopted from a live Tradier broker position. */
    adoptedFromBroker: boolean;
    /** Premium at which the trail exits (peak × (1 − giveback)) once armed. */
    trailExitPrice: number | null;
    /** Give-back fraction used for the trailing exit (e.g. 0.05 = 5%). */
    trailGivebackFraction: number;
    /** Original contract count this position opened with (for the partial ladder). */
    originalContracts: number;
    /** Partial-trim tier fractions already executed for this position (e.g. [0.25]). */
    partialsExecuted: number[];
    /** Realized USD P&L booked from partial trims so far. */
    partialRealizedPnl: number;
  }>;
  /** Symbols adopted from the broker in the most recent reconciliation pass. */
  adoptedSymbols: string[];
  /**
   * Broker positions the bot already handled (managed/exit-pending/closed) that
   * the broker is still reporting. Intentionally NOT re-adopted or re-exited —
   * shown so the operator sees them as pending settlement, not lost.
   */
  pendingBrokerPositions: string[];
  /** Broker positions surfaced for operator review (not managed by the bot). */
  reviewBrokerPositions: BrokerPositionClassification[];
  /**
   * Warning shown when the broker holds positions the bot cannot adopt for exit
   * management (e.g. shorts, non-SPY, non-0DTE), so the trail cannot act on them.
   */
  brokerReconcileWarning: string | null;
  recentEvents: AutomationEvent[];
  intervals: { entryMs: number; exitMs: number };
}

const MAX_EVENTS = 60;

// ── Engine singleton state ─────────────────────────────────────────────────────
let entryTimer: NodeJS.Timeout | null = null;
let exitTimer: NodeJS.Timeout | null = null;
let running = true; // runtime toggle; env switch still required for real orders
let lastTick: string | null = null;
let lastEntryTick: string | null = null;
let lastExitTick: string | null = null;
let lastAction: string | null = null;
let exitManagement: "live-quotes" | "degraded" = "degraded";
let entryInFlight = false;
let exitInFlight = false;

const events: AutomationEvent[] = [];
/** symbol → epoch ms of last entry, for per-contract re-entry cooldown. */
const entryCooldown = new Map<string, number>();
/** side → epoch ms of last A+ opening-exception entry, for the optional one-per-direction cooldown. */
const aplusOpeningEntryByDir = new Map<"Call" | "Put", number>();
/** position id → last observed option mark, for status display. */
const lastMarks = new Map<string, number>();

/** Last broker-reconciliation outcome, surfaced in status for visibility. */
let lastReconcile: {
  adopted: string[];
  pending: string[];
  review: BrokerPositionClassification[];
  warning: string | null;
} = { adopted: [], pending: [], review: [], warning: null };

let getSnapshotFn: (() => SnapshotForSignal) | null = null;

function logEvent(
  kind: AutomationEventKind,
  message: string,
  mode: "LIVE" | "PAPER",
  detail?: Record<string, unknown>,
): void {
  const evt: AutomationEvent = { at: new Date().toISOString(), kind, message, mode };
  if (detail) evt.detail = detail;
  events.push(evt);
  if (events.length > MAX_EVENTS) events.splice(0, events.length - MAX_EVENTS);
  if (kind !== "tick") lastAction = `${message}`;
}

/** Real autonomous orders allowed only when the master switch + live env are all set. */
function autonomyLive(cfg: BotConfig): boolean {
  return cfg.autoTradeEnabled && cfg.liveEnabled && !cfg.killSwitchActive;
}

/**
 * Compute the list of current blockers preventing autonomous ENTRY. Empty when
 * the engine is clear to enter on the next ACTIONABLE signal.
 */
function entryBlockers(cfg: BotConfig, now = new Date()): string[] {
  const blockers: string[] = [];
  if (!cfg.autoTradeEnabled) blockers.push("TRADIER_AUTO_TRADE is not true (autonomy OFF)");
  if (!cfg.liveEnabled) blockers.push("Live trading not enabled (env incomplete)");
  if (cfg.killSwitchActive) blockers.push("Kill switch is ON");
  if (!running) blockers.push("Automation runtime toggle is OFF");
  // No time-of-day entry gates: entries may open at any time of the session.
  // The hard-flatten cutoffs only close existing positions in the exit loop.

  // Fresh-data readiness — surface a stale snapshot as a blocker so the operator
  // sees that the automation is not working off fresh candles (the most likely
  // cause of a missed open move). Only meaningful when a snapshot is available.
  if (getSnapshotFn) {
    try {
      const snap = getSnapshotFn();
      const freshness = evaluateDataFreshness(snap.spy?.candles, cfg, now, cfg.requireFreshData);
      if (freshness.enforced && !freshness.ready) blockers.push(freshness.detail);
    } catch {
      // ignore snapshot read errors here; surfaced elsewhere
    }
  }

  const loss = getDailyLossSnapshot();
  const openCount = getOpenPositions().length;
  const guard = canOpenPosition(
    { tradesOpened: loss.tradesOpened, dailyLossUsed: loss.dailyLossUsed, netRealizedPnlToday: loss.netRealizedPnlToday },
    openCount,
    cfg,
    now,
  );
  if (!guard.allowed) blockers.push(guard.reason);

  return blockers;
}

// ── Entry loop ──────────────────────────────────────────────────────────────────

async function entryTick(): Promise<void> {
  if (entryInFlight) return;
  entryInFlight = true;
  try {
    const cfg = getBotConfig();
    const now = new Date();
    lastTick = now.toISOString();
    lastEntryTick = lastTick;

    if (!getSnapshotFn) return;
    const live = autonomyLive(cfg);
    const mode: "LIVE" | "PAPER" = live ? "LIVE" : "PAPER";

    if (!running) return; // idle but keep ticking for status

    // Hard guards before we even look at signals.
    const blockers = entryBlockers(cfg, now);
    // In observe-only mode we still evaluate signals (to surface intent), but a
    // real order is impossible. In live mode any blocker stops entry entirely.
    if (live && blockers.length) {
      return; // silent — status surfaces blockers; avoid log spam every tick
    }

    const snapshot = getSnapshotFn();
    const signals = generateSignals(snapshot, cfg, now);

    const actionable = signals.filter(
      (s) =>
        s.status === "ACTIONABLE" &&
        s.contract &&
        s.isZeroDte &&
        s.confidence >= cfg.autoMinConfidence,
    );

    if (!actionable.length) return;

    // Daily-loss guard runs on NET realized P&L (de-duplicated), not gross
    // losing-trade dollars. Opening a new entry does not realize a loss, so the
    // loss figure is fixed for the tick; only the local trade count advances as
    // we open positions in this loop.
    const loss = getDailyLossSnapshot();
    let tradesOpenedThisDay = loss.tradesOpened;
    let openCount = getOpenPositions().length;

    // Best-effort live cash for sizing; falls back to configured start balance
    // inside sizePosition when unavailable. Fetched once per tick.
    let availableCash: number | undefined;
    if (cfg.liveEnabled) {
      try {
        const acct = await fetchAccountSnapshot(cfg);
        availableCash =
          acct.optionBuyingPower ?? acct.cash ?? acct.buyingPower ?? undefined;
      } catch {
        availableCash = undefined;
      }
    }

    for (const sig of actionable) {
      const contract = sig.contract!;
      const aplusOpeningApplied = sig.mtf?.aplusOpening?.applied === true;

      // Re-entry cooldown per contract symbol.
      const lastEntry = entryCooldown.get(contract.symbol) ?? 0;
      if (now.getTime() - lastEntry < cfg.autoEntryCooldownMs) {
        continue;
      }

      // Optional one-per-direction cooldown for A+ opening-exception entries only
      // (off by default). Throttles repeated early same-side exception entries
      // without touching normal post-window flow or the opposite direction.
      if (
        aplusOpeningApplied &&
        sig.bias &&
        cfg.aplusOpeningExceptionCooldownSec > 0
      ) {
        const lastDir = aplusOpeningEntryByDir.get(sig.bias) ?? 0;
        if (now.getTime() - lastDir < cfg.aplusOpeningExceptionCooldownSec * 1000) {
          continue;
        }
      }

      // Avoid duplicate open in the same contract symbol.
      const dup = getOpenPositions().some((p) => p.symbol === contract.symbol);
      if (dup) continue;

      // Risk gate (re-checked here so each entry respects live counters). The
      // candidate side is passed so the same-direction hard-stop cooldown (#4)
      // can block a fresh same-side re-entry while allowing opposite reversals.
      const guardOnes = snapshot.spy?.candles;
      const guardLastBar = guardOnes && guardOnes.length ? guardOnes[guardOnes.length - 1] : null;
      const guard = canOpenPosition(
        { tradesOpened: tradesOpenedThisDay, dailyLossUsed: loss.dailyLossUsed, netRealizedPnlToday: loss.netRealizedPnlToday },
        openCount,
        cfg,
        now,
        sig.bias ?? undefined,
        sig.mtf?.regime?.regime ?? null,
        {
          spot: Number.isFinite(snapshot.spy?.price) ? snapshot.spy.price : undefined,
          vwap: guardLastBar?.vwap ?? undefined,
          breakoutConfirmed: isBreakoutConfirmedSetup(sig.setup?.title),
          aplusOpeningException: sig.mtf?.aplusOpening?.applied === true,
        },
      );
      if (!guard.allowed) {
        logEvent("block", `Entry blocked: ${guard.reason}`, mode, { symbol: contract.symbol });
        // Log the risk-gate block (cooldown / late cutoff / daily loss / trade cap /
        // max open) as a missed trade so the dashboard explains the skipped entry.
        // These guards live in canOpenPosition, downstream of generateSignals, so
        // they are not captured by the signal-engine missed-trade chokepoint.
        const ones = snapshot.spy?.candles;
        const lastBar = ones && ones.length ? ones[ones.length - 1] : null;
        recordMissedTrade(
          {
            direction: sig.bias,
            setupSource: classifySource(sig.setup?.title),
            setupTitle: sig.setup?.title ?? null,
            confidence: sig.confidence ?? null,
            status: "BLOCKED",
            reason: classifyMissedReason(guard.reason),
            detail: guard.reason,
            regime: null,
            spot: Number.isFinite(snapshot.spy?.price) ? snapshot.spy.price : null,
            vwap: lastBar?.vwap ?? null,
            contractSymbol: contract.symbol,
          },
          now,
        );
        break;
      }

      // Defensive: never open a non-same-day contract autonomously.
      if (!isZeroDteSymbol(contract.symbol, now)) {
        logEvent("block", `Refused non-0DTE contract ${contract.symbol}`, mode);
        continue;
      }

      // Optional hard size cap for A+ opening-exception entries (off by default).
      // Folds into the existing sizeHint so the early exception trades stay small
      // without touching normal post-window sizing.
      if (aplusOpeningApplied && cfg.aplusOpeningExceptionMaxContracts > 0) {
        const capped = Math.min(
          sig.sizeHintMaxContracts ?? cfg.aplusOpeningExceptionMaxContracts,
          cfg.aplusOpeningExceptionMaxContracts,
        );
        sig.sizeHintMaxContracts = capped;
      }

      const opened = await openOne(sig, cfg, live, mode, now, availableCash);
      if (opened) {
        openCount += 1;
        tradesOpenedThisDay += 1;
        if (aplusOpeningApplied && sig.bias) {
          aplusOpeningEntryByDir.set(sig.bias, now.getTime());
        }
        // Record the entry's spot/zone for the midday chop limiter's repeat-zone
        // rule. Window filtering happens in the gate; this records unconditionally.
        if (sig.bias && Number.isFinite(snapshot.spy?.price)) {
          recordMiddayEntryZone(sig.bias, snapshot.spy.price, now);
        }
      }
    }
  } catch (err) {
    logEvent("error", `Entry loop error: ${err instanceof Error ? err.message : String(err)}`, "PAPER");
  } finally {
    entryInFlight = false;
  }
}

async function openOne(
  sig: BotSignal,
  cfg: BotConfig,
  live: boolean,
  mode: "LIVE" | "PAPER",
  now: Date,
  availableCash?: number,
): Promise<boolean> {
  const contract = sig.contract!;
  const mid = sig.suggestedEntryPremium ?? contract.ask ?? contract.last ?? 0.5;
  const entryPremium = mid > 0 ? mid : 0.5;
  const useLimit = mid > 0;

  // Size under cash + per-trade-loss constraints. Skip entry if even the hard
  // minimum's projected stop loss exceeds the per-trade cap, or cash is short.
  const sizing = sizePosition(entryPremium, cfg, availableCash, sig.sizeHintMaxContracts ?? undefined);
  if (!sizing.allowed || sizing.contracts < 1) {
    logEvent("skip", `Entry skipped for ${contract.symbol}: ${sizing.reason}`, mode, { symbol: contract.symbol });
    return false;
  }

  const payload = buildOptionOrderPayload({
    optionSymbol: contract.symbol,
    side: "buy_to_open",
    contracts: sizing.contracts,
    orderType: useLimit ? "limit" : "market",
    // For limit buys, allow a small slippage cushion above mid to improve fills.
    limitPrice: useLimit ? round(mid * 1.05) : undefined,
  });

  try {
    // confirmLiveOrder is supplied internally ONLY in live autonomy mode. When
    // observe-only, executeOrder routes to paper regardless.
    const result = await executeOrder(payload, cfg, live);

    const pos = openPaperPosition({
      symbol: contract.symbol,
      side: contract.side,
      strike: contract.strike,
      expiry: contract.expiry,
      contracts: sizing.contracts,
      entryPremium,
      // Regime-aware hard stop: when enabled, the stop fraction baked in at entry
      // is chosen by the entry regime (trend=wider, chop=tighter). Disabled by
      // default → falls back to the flat cfg.stopLossFraction.
      stopFraction: regimeAwareStopFraction(cfg, sig.mtf?.regime?.regime ?? null),
      takeProfitFraction: cfg.takeProfitFraction,
      trailStartFraction: cfg.trailStartFraction,
      trailGivebackFraction: cfg.trailGivebackFraction,
      breakevenArmFraction: cfg.breakevenArmFraction,
      profitLockArmFraction: cfg.profitLockArmFraction,
      profitLockProfitFraction: cfg.profitLockProfitFraction,
      setupSource: classifySource(sig.setup?.title),
      setupTitle: sig.setup?.title,
      // Real broker fill price is fetched separately (Phase 2 fill-tracking); the
      // submit response carries only an order id, so leave actual fill null here.
      actualFillPremium: null,
    });

    entryCooldown.set(contract.symbol, now.getTime());

    logEvent(
      "entry",
      `${mode === "LIVE" ? "LIVE" : "OBSERVE"} buy_to_open ${sizing.contracts}x ${contract.symbol} @ ~${mid.toFixed(2)} (${contract.side}, conf ${sig.confidence}) — ${sizing.reason}`,
      mode,
      { orderId: result.orderId, status: result.status, positionId: pos.id, simulated: result.simulated, contracts: sizing.contracts },
    );
    return true;
  } catch (err) {
    logEvent(
      "error",
      `Entry order failed for ${contract.symbol}: ${err instanceof Error ? err.message : String(err)}`,
      mode,
    );
    return false;
  }
}

// ── Exit / position-management loop ──────────────────────────────────────────────

async function exitTick(): Promise<void> {
  if (exitInFlight) return;
  exitInFlight = true;
  const tickNow = new Date();
  try {
    const cfg = getBotConfig();
    const now = tickNow;
    lastExitTick = now.toISOString();

    // Reconcile broker positions FIRST so positions held at the broker but
    // missing from local state (after a restart/redeploy) are adopted into
    // managed state before exits are evaluated this same tick. Adoption only
    // runs when full live autonomy is armed; it never opens or sizes a trade.
    await reconcileTick(cfg, now);

    const open = getOpenPositions();
    if (!open.length) {
      exitManagement = cfg.tradierToken ? "live-quotes" : "degraded";
      return;
    }

    const live = autonomyLive(cfg);
    const mode: "LIVE" | "PAPER" = live ? "LIVE" : "PAPER";

    // Phase 4: compute the current regime once per tick (for the adaptive trail).
    // Best-effort — when no candle snapshot is available, regime is null and the
    // exit rules fall back to the fixed give-back exactly as before.
    let regime: MarketRegime | null = null;
    if (cfg.adaptiveTrailEnabled && getSnapshotFn) {
      try {
        const snap = getSnapshotFn();
        const c5 = snap.spy.candles5m ?? [];
        const c15 = snap.spy.candles15m ?? [];
        const c30 = snap.spy.candles30m ?? [];
        if (c5.length || c15.length || c30.length) {
          regime = detectMarketRegime(
            { candles5m: c5, candles15m: c15, candles30m: c30 },
            { chopTrendScoreMax: cfg.chopTrendScoreMax, chopDetect: chopDetectOptsFromConfig(cfg) },
          ).regime;
        }
      } catch {
        regime = null;
      }
    }

    let anyLiveMark = false;
    for (const pos of open) {
      const mark = await resolveMark(pos, cfg);
      if (mark.source === "tradier") anyLiveMark = true;
      lastMarks.set(pos.id, mark.value);

      // Keep the trailing-stop peak/armed flags current for the full position
      // (single or remaining runner of a multi-contract position).
      updateTrail(pos.id, mark.value);

      // Phase 4: contract-aware partial trims. Runs BEFORE the full-exit check so
      // a profit tier can scale out while the runner keeps managing on the trail.
      // The full-exit (stop/flatten) below still governs the remaining runner.
      const trimmed = await maybePartialTrim(pos, mark.value, cfg, live, mode);
      const current = trimmed ?? pos;

      const action = evaluatePosition(current, mark.value, cfg, now, { regime });
      if (action.kind === "hold") continue;

      // stop or flatten — always allowed; closing is never blocked by 0DTE guard.
      await closePosition(current, action.closePremium, action.reason, cfg, live, mode);
    }

    exitManagement = anyLiveMark ? "live-quotes" : "degraded";
  } catch (err) {
    logEvent("error", `Exit loop error: ${err instanceof Error ? err.message : String(err)}`, "PAPER");
  } finally {
    // Observability-only data-capture flush. Runs every exit tick (throttled),
    // independent of open positions, so chop / no-trade days are still archived.
    maybeFlushArchive(tickNow);
    exitInFlight = false;
  }
}

/**
 * Adopt eligible live broker positions into managed state and record the
 * outcome for status visibility. Logs an event only when something is adopted
 * or when broker positions exist that cannot be adopted (avoids per-tick spam).
 */
async function reconcileTick(cfg: BotConfig, now: Date): Promise<void> {
  try {
    const result = await reconcileBrokerPositions(cfg, now);
    if (!result.ran) {
      lastReconcile = { adopted: [], pending: [], review: [], warning: null };
      return;
    }

    const warning = result.unmanagedBrokerPositions
      ? "Broker holds option position(s) the bot cannot adopt for exit management " +
        "(not SPY same-day 0DTE long). The trailing exit cannot act on these."
      : null;

    lastReconcile = {
      adopted: result.adopted,
      pending: result.pendingBrokerPositions,
      review: result.review,
      warning,
    };

    if (result.adopted.length) {
      logEvent(
        "lifecycle",
        `Adopted ${result.adopted.length} live broker position(s) for exit management: ${result.adopted.join(", ")}`,
        "LIVE",
        { adopted: result.adopted },
      );
    }
    // Pending (already-handled, still-reported) positions are deliberately NOT
    // logged every tick — that per-tick spam was the visible symptom of the bug.
    // They are surfaced in status only.
  } catch (err) {
    logEvent("error", `Reconcile error: ${err instanceof Error ? err.message : String(err)}`, "PAPER");
  }
}

/**
 * Resolve a current mark for a position. Prefers a live Tradier quote; falls
 * back to the position's entry premium and flags exit management as degraded.
 */
async function resolveMark(
  pos: PaperPosition,
  cfg: BotConfig,
): Promise<{ value: number; source: "tradier" | "fallback" }> {
  const live = await fetchOptionMark(pos.symbol, cfg);
  if (live !== null) return { value: live, source: "tradier" };
  return { value: pos.entryPremium, source: "fallback" };
}

/**
 * Phase 4: evaluate and (when armed) execute ONE partial-exit trim for a
 * position this tick. Returns the updated position when a trim was booked, or
 * null when no trim occurred (caller keeps managing the unchanged position).
 *
 * Safety contract:
 *  • Planning gate: only runs when partialExitPlanningEnabled.
 *  • Skips adopted broker positions (no reliable original-size ladder).
 *  • Single contract / runner ≤1 never trims (nextPartialTrim enforces this).
 *  • LIVE sell_to_close fires ONLY when partialExitsLiveEnabled AND full live
 *    autonomy is armed (live === true). Otherwise the trim is paper/booked only.
 *  • Idempotent: trimPaperPosition records the tier and refuses re-execution, so
 *    a tier never sends twice; the live order is sent BEFORE booking, and if it
 *    throws we log and DO NOT book (so the next tick can retry cleanly).
 *  • Never opens a compensating order on failure.
 */
async function maybePartialTrim(
  pos: PaperPosition,
  mark: number,
  cfg: BotConfig,
  live: boolean,
  mode: "LIVE" | "PAPER",
): Promise<PaperPosition | null> {
  if (!cfg.partialExitPlanningEnabled) return null;
  if (pos.adoptedFromBroker) return null;
  if (!(pos.contracts >= 2)) return null;

  const ladderSize = pos.originalContracts ?? pos.contracts;
  const plan = computePartialExitPlan(ladderSize, pos.entryPremium, pos.peakPremium);
  const decision = nextPartialTrim(plan, pos.contracts, pos.peakPremium, pos.partialsExecuted ?? []);
  const trim = decision.trim;
  if (!trim) return null;

  const livePartial = live && cfg.partialExitsLiveEnabled;

  // Validate position identity + remaining quantity before any close.
  if (!pos.symbol || !(pos.contracts - trim.contracts >= 1) || !Number.isInteger(trim.contracts)) {
    logEvent("error", `Partial trim rejected (identity/qty) for ${pos.symbol}: trim ${trim.contracts} of ${pos.contracts}`, mode, { positionId: pos.id });
    return null;
  }

  if (livePartial) {
    try {
      const payload = buildOptionOrderPayload({
        optionSymbol: pos.symbol,
        side: "sell_to_close",
        contracts: trim.contracts,
        orderType: mark > 0 ? "limit" : "market",
        limitPrice: mark > 0 ? round(mark * 0.95) : undefined,
      });
      await executeOrder(payload, cfg, true);
    } catch (err) {
      // Failed partial: log and keep managing the remaining position safely.
      // Do NOT book the trim (so the tier is retried next tick) and do NOT open
      // any compensating order.
      logEvent("error", `Live partial sell_to_close FAILED for ${pos.symbol}: ${err instanceof Error ? err.message : String(err)}`, mode, { positionId: pos.id });
      return null;
    }
  }

  const updated = trimPaperPosition(pos.id, trim.contracts, trim.atProfitFraction, mark, decision.reason);
  if (updated) {
    logEvent(
      "exit",
      `${livePartial ? "LIVE" : mode === "LIVE" ? "OBSERVE" : "PAPER"} partial sell_to_close ${trim.contracts}x ${pos.symbol} @ ${mark.toFixed(2)} — ${decision.reason} (runner ${updated.contracts} left)`,
      livePartial ? "LIVE" : mode,
      { positionId: pos.id, tier: trim.atProfitFraction, trimContracts: trim.contracts, runnerContracts: updated.contracts },
    );
  }
  return updated;
}

async function closePosition(
  pos: PaperPosition,
  premium: number,
  reason: string,
  cfg: BotConfig,
  live: boolean,
  mode: "LIVE" | "PAPER",
): Promise<void> {
  // The full remaining position is always sold — no partial trims.
  const sellQty = pos.contracts;

  // Send the live close first (so paper state mirrors what the broker did).
  if (live) {
    try {
      const closePayload = buildOptionOrderPayload({
        optionSymbol: pos.symbol,
        side: "sell_to_close",
        contracts: sellQty,
        orderType: premium > 0 ? "limit" : "market",
        limitPrice: premium > 0 ? round(premium * 0.95) : undefined,
      });
      await executeOrder(closePayload, cfg, true);
    } catch (err) {
      logEvent("error", `Live close failed for ${pos.symbol}: ${err instanceof Error ? err.message : String(err)}`, mode);
      // Do not mutate local state if the broker order errored — retry next tick.
      return;
    }
    // The live sell_to_close was accepted. Immediately flag the broker identity
    // as exit-pending so that if the broker keeps reporting the (now-closing)
    // position on the next tick — before settlement — reconciliation does NOT
    // submit another sell_to_close or re-adopt it. closePaperPosition below then
    // promotes the identity to terminally "closed".
    markExitPending(pos.id);
  }

  const closed = closePaperPosition(pos.id, premium, reason);
  if (closed) {
    lastMarks.delete(pos.id);
    logEvent("exit", `${mode === "LIVE" ? "LIVE" : "OBSERVE"} sell_to_close ${sellQty}x ${pos.symbol} @ ${premium.toFixed(2)} — ${reason} (PnL $${closed.pnl?.toFixed(2) ?? "?"})`, mode, { positionId: pos.id });
  }
}

// ── Public control surface ────────────────────────────────────────────────────

/**
 * Start the automation engine. Safe to call once at server boot. The timers
 * always run (so status stays fresh), but real orders require the env switches.
 */
export function startAutomationEngine(getSnapshot: () => SnapshotForSignal): void {
  getSnapshotFn = getSnapshot;
  // Capture the outgoing day's missed log + scorecard before the insights store
  // clears on the day roll, so a no-trade / chop day stays analyzable.
  setDayRollHook(captureRolledDay);
  if (entryTimer || exitTimer) return; // already started

  const cfg = getBotConfig();
  logEvent(
    "lifecycle",
    cfg.autoTradeEnabled && cfg.liveEnabled
      ? "Automation engine started — AUTONOMOUS LIVE trading ARMED"
      : "Automation engine started — observe-only (set TRADIER_AUTO_TRADE=true + live env to arm)",
    cfg.autoTradeEnabled && cfg.liveEnabled ? "LIVE" : "PAPER",
  );

  entryTimer = setInterval(() => void entryTick(), cfg.automationIntervalMs);
  exitTimer = setInterval(() => void exitTick(), cfg.exitManagementIntervalMs);
  // Prevent the timers from keeping a test process alive.
  entryTimer.unref?.();
  exitTimer.unref?.();
}

export function stopAutomationEngine(): void {
  if (entryTimer) clearInterval(entryTimer);
  if (exitTimer) clearInterval(exitTimer);
  entryTimer = null;
  exitTimer = null;
}

/** Runtime toggle — does NOT enable real orders by itself (env switch still required). */
export function setAutomationRunning(value: boolean): void {
  running = value;
  logEvent("lifecycle", value ? "Automation runtime RESUMED" : "Automation runtime PAUSED", "PAPER");
}

export function getAutomationStatus(): AutomationStatus {
  const cfg = getBotConfig();
  const now = new Date();
  const enabled = cfg.autoTradeEnabled && cfg.liveEnabled;
  const observeOnly = !autonomyLive(cfg) || !running;

  const managed = getOpenPositions().map((p) => ({
    id: p.id,
    symbol: p.symbol,
    side: p.side,
    contracts: p.contracts,
    entryPremium: p.entryPremium,
    stopPrice: p.stopPrice,
    trailStartPrice: p.trailStartPrice,
    trailArmed: p.trailArmed,
    peakPremium: p.peakPremium,
    breakevenArmPrice: p.breakevenArmPrice ?? null,
    breakevenArmed: p.breakevenArmed === true,
    lastMark: lastMarks.get(p.id) ?? null,
    adoptedFromBroker: p.adoptedFromBroker === true,
    trailExitPrice: p.trailArmed
      ? round(p.peakPremium * (1 - p.trailGivebackFraction))
      : null,
    trailGivebackFraction: p.trailGivebackFraction,
    originalContracts: p.originalContracts ?? p.contracts,
    partialsExecuted: p.partialsExecuted ?? [],
    partialRealizedPnl: p.partialRealizedPnl ?? 0,
  }));

  const nextTickApprox = lastEntryTick
    ? new Date(new Date(lastEntryTick).getTime() + cfg.automationIntervalMs).toISOString()
    : null;

  return {
    enabled,
    running,
    observeOnly,
    lastTick,
    lastEntryTick,
    lastExitTick,
    nextTickApprox,
    lastAction,
    blockers: entryBlockers(cfg, now),
    exitManagement,
    managedPositions: managed,
    adoptedSymbols: lastReconcile.adopted,
    pendingBrokerPositions: lastReconcile.pending,
    reviewBrokerPositions: lastReconcile.review,
    brokerReconcileWarning: lastReconcile.warning,
    recentEvents: events.slice(-MAX_EVENTS).reverse(),
    intervals: { entryMs: cfg.automationIntervalMs, exitMs: cfg.exitManagementIntervalMs },
  };
}

function round(v: number, dp = 2): number {
  const f = 10 ** dp;
  return Math.round(v * f) / f;
}

/**
 * Snapshot of the last observed option marks keyed by position id. Used by the
 * account/P&L endpoint to value open positions for unrealized P&L. Marks are
 * only populated while the exit-management loop is running and a live quote was
 * reachable; positions absent from this map have no fresh mark.
 */
export function getMarkSnapshot(): Map<string, number> {
  return new Map(lastMarks);
}

// ── Daily data-capture archive (observability only) ──────────────────────────
//
// Persists, per NY market date, three artifacts so a no-trade / chop day can be
// deep-dived and backtested AFTER the in-memory stores reset at the next day
// roll: a replayable 1m RTH SPY CSV, the blocked/missed-setup log, and the daily
// + per-source scorecard with the active strategy settings. NEVER places an
// order, contacts a broker, or reads/writes a secret — it only writes derived,
// already-public-to-the-dashboard data to the local filesystem, and every write
// is wrapped so a filesystem error can never break a trading tick.

/** Throttle so the continuous flush rewrites at most once per this interval. */
const ARCHIVE_FLUSH_MIN_INTERVAL_MS = 60_000;
let lastArchiveFlushMs = 0;

/** Build the same strategy block the /api/bot/scorecard endpoint serves. */
function strategySnapshot(cfg: BotConfig): Record<string, unknown> {
  return {
    preferredContractsPerTrade: cfg.preferredContractsPerTrade,
    minContractsPerTrade: cfg.minContractsPerTrade,
    maxContractsPerTrade: cfg.maxContractsPerTrade,
    stopLossFraction: cfg.stopLossFraction,
    breakevenArmFraction: cfg.breakevenArmFraction,
    trailStartFraction: cfg.trailStartFraction,
    trailGivebackFraction: cfg.trailGivebackFraction,
    contractSelectionMode: cfg.contractSelectionMode,
    maxDailyLoss: cfg.maxDailyLoss,
    maxLossPerTrade: cfg.maxLossPerTrade,
    liveEnabled: cfg.liveEnabled,
    autoTradeEnabled: cfg.autoTradeEnabled && cfg.liveEnabled,
    killSwitchActive: cfg.killSwitchActive,
    autoReady: getAutoTradeReadiness().autoReady,
  };
}

/** Assemble the scorecard payload mirroring GET /api/bot/scorecard. */
function scorecardPayload(cfg: BotConfig): Record<string, unknown> {
  return {
    mode: cfg.liveEnabled ? "LIVE" : "PAPER",
    scorecard: computeDailyScorecard(getMarkSnapshot()),
    sourceScorecards: computeSourceScorecards(),
    strategy: strategySnapshot(cfg),
  };
}

/** Assemble the missed-trade payload mirroring GET /api/bot/insights. */
function missedPayload(cfg: BotConfig, missed: MissedTrade[]): Record<string, unknown> {
  return {
    mode: cfg.liveEnabled ? "LIVE" : "PAPER",
    missedTrades: missed,
    missedSummary: getMissedTradeSummary(),
  };
}

/**
 * Flush the current NY market date's archive artifacts. Idempotent (full
 * rewrite, deduped by candle timestamp), throttled, and never throws.
 */
function flushArchive(now: Date, candles: readonly unknown[]): void {
  try {
    const cfg = getArchiveConfig();
    if (!cfg.enabled) return;
    const date = marketDateNY(now);
    flushCandlesCsv(cfg, candles, date);
    flushMissedTrades(cfg, date, missedPayload(getBotConfig(), getMissedTrades()), );
    flushScorecard(cfg, date, scorecardPayload(getBotConfig()));
  } catch {
    /* observability only — never break a trading tick */
  }
}

/**
 * Throttled continuous flush called from the exit-management loop. Captures the
 * live rolling candle window + current missed/scorecard state for today so the
 * day is replayable even before the close.
 */
function maybeFlushArchive(now: Date): void {
  const t = now.getTime();
  if (t - lastArchiveFlushMs < ARCHIVE_FLUSH_MIN_INTERVAL_MS) return;
  lastArchiveFlushMs = t;
  // Pass the live candle window through unchanged (typed as unknown[]) so the
  // archive's normalizeCandle decides what is valid. Casting to CandleRow[] here
  // is what previously masked a live field-shape mismatch and dropped every bar.
  const candles = getSnapshotFn?.().spy?.candles ?? [];
  flushArchive(now, candles);
}

/**
 * Day-roll capture: persist the OUTGOING day's missed-trade log the instant the
 * insights store rolls, before it is cleared. Candles for the prior day are no
 * longer in the rolling window, so this final write keeps the JSON artifacts;
 * the CSV was already written by the continuous flush during the session.
 */
function captureRolledDay(priorDate: string, missed: MissedTrade[]): void {
  try {
    const cfg = getArchiveConfig();
    if (!cfg.enabled) return;
    flushMissedTrades(cfg, priorDate, missedPayload(getBotConfig(), missed));
    flushScorecard(cfg, priorDate, scorecardPayload(getBotConfig()));
  } catch {
    /* observability only */
  }
}
