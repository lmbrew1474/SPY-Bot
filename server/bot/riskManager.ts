/**
 * Risk management module.
 *
 * Evaluates open paper positions against current market data and emits
 * risk actions: stop, trail, flatten-near-close.
 *
 * All actions are PAPER ONLY unless live mode is explicitly enabled and
 * confirmed in the request. See tradierAdapter.ts for live-order guards.
 *
 * NOT FINANCIAL ADVICE. This is software infrastructure.
 */

import type { BotConfig } from "./config.js";
import {
  isPastCutoff,
  entryTimeWindowBlock,
  inMiddayChopWindow,
  middayChopWindowStartMs,
} from "./config.js";
import type { PaperPosition, Side } from "./paperState.js";
import {
  closePaperPosition,
  getHardStopCooldown,
  getMiddayHardStopCount,
  getMostRecentMiddayHardStop,
  getMiddayEntryZones,
  getOpenPositions,
  updateTrail,
} from "./paperState.js";

export type RiskAction =
  | { kind: "stop"; positionId: string; reason: string; closePremium: number }
  | { kind: "flatten"; positionId: string; reason: string; closePremium: number }
  | { kind: "hold"; positionId: string; reason: string };

import type { MarketRegime } from "./marketStructure.js";

/**
 * Optional exit-time context for the Phase 4 adaptive/protective rules. All
 * fields are optional; when omitted, evaluatePosition reproduces the prior
 * (Phase 1-3) behavior exactly. `regime` lets the adaptive trail widen/tighten
 * the give-back; `now` is already a param. Pure — context is read-only.
 */
export interface ExitContext {
  /** Higher-timeframe regime at exit time (null/undefined when unknown). */
  regime?: MarketRegime | null;
}

/**
 * Phase 4: runner protection. Once the position's PEAK reaches the trigger MFE
 * (e.g. +75%), lock a higher floor (e.g. +40% profit). Returns the protective
 * stop premium when armed, else null. Pure. The caller takes Math.max with the
 * existing stop so this NEVER loosens — the highest protective stop wins.
 */
export function runnerProtectionStop(
  entryPremium: number,
  peakPremium: number,
  cfg: BotConfig,
): number | null {
  if (!cfg.runnerProtectionEnabled) return null;
  if (!(entryPremium > 0) || !(peakPremium > 0)) return null;
  const triggerPremium = entryPremium * (1 + cfg.runnerLockTriggerFraction);
  if (peakPremium < triggerPremium) return null;
  return roundExit(entryPremium * (1 + cfg.runnerLockFraction));
}

/**
 * Pick the hard-stop fraction to BAKE INTO a new position at entry, based on the
 * entry regime. When regime-aware stops are disabled (default) this returns the
 * flat `cfg.stopLossFraction` so behavior is byte-identical. When enabled,
 * TREND_UP/TREND_DOWN use the wider `trendStopLossFraction` (let trend winners
 * breathe through a shakeout) and RANGE_CHOP/unknown use the tighter
 * `chopStopLossFraction` (cap chop bleed). Pure; only the stop chosen at entry is
 * affected — an open position keeps the stop it was opened with.
 */
export function regimeAwareStopFraction(
  cfg: BotConfig,
  regime: "TREND_UP" | "TREND_DOWN" | "RANGE_CHOP" | null | undefined,
): number {
  if (!cfg.regimeAwareStopEnabled) return cfg.stopLossFraction;
  if (regime === "TREND_UP" || regime === "TREND_DOWN") return cfg.trendStopLossFraction;
  return cfg.chopStopLossFraction;
}

/**
 * Phase 4: pick the effective give-back fraction for the trailing stop based on
 * regime and proximity to the close. Trend → wider; chop/range → tighter; near
 * close → tightest. Returns the position's own fraction when adaptive trailing
 * is disabled (zero baseline impact). Pure.
 */
export function adaptiveTrailGiveback(
  baseGiveback: number,
  regime: MarketRegime | null | undefined,
  cfg: BotConfig,
  now: Date,
): { giveback: number; mode: string } {
  if (!cfg.adaptiveTrailEnabled) return { giveback: baseGiveback, mode: "fixed" };
  // Near-close tightening takes precedence (protect profit into the flatten).
  const minsToCutoff = minutesToCutoff(cfg, now);
  if (minsToCutoff != null && minsToCutoff <= cfg.adaptiveTrailNearCloseMin) {
    return { giveback: cfg.adaptiveTrailNearCloseGiveback, mode: "near-close" };
  }
  if (regime === "TREND_UP" || regime === "TREND_DOWN") {
    return { giveback: cfg.adaptiveTrailTrendGiveback, mode: "trend" };
  }
  if (regime === "RANGE_CHOP") {
    return { giveback: cfg.adaptiveTrailChopGiveback, mode: "chop" };
  }
  return { giveback: baseGiveback, mode: "fixed" };
}

export type EffectiveTrailConfig = {
  // Trail-arm trigger (when the give-back trailing stop becomes active).
  trailStartFraction: number;
  // Whether the adaptive (regime-aware) give-back is overriding the base knob.
  adaptiveTrailEnabled: boolean;
  // The give-back fraction that ACTUALLY binds at exit time.
  effectiveGiveback: number;
  effectiveGivebackMode: string; // "fixed" | "trend" | "chop" | "near-close"
  // The base config knob (BOT_TRAIL_GIVEBACK_FRACTION). Dead when adaptive is on.
  baseGivebackFraction: number;
  baseGivebackOverridden: boolean;
  // The adaptive regime give-backs (the knobs that bind when adaptive is on).
  adaptiveTrailTrendGiveback: number;
  adaptiveTrailChopGiveback: number;
  adaptiveTrailNearCloseGiveback: number;
  adaptiveTrailNearCloseMin: number;
  // Human-readable one-liner for the dashboard / status payload.
  summary: string;
};

/**
 * Describe the trail-stop geometry that ACTUALLY binds, given the live config.
 *
 * When `adaptiveTrailEnabled` is true, `evaluatePosition` overrides the
 * position's base `trailGivebackFraction` (the `BOT_TRAIL_GIVEBACK_FRACTION`
 * env knob) with a regime-aware give-back. This helper surfaces that fact so the
 * dashboard can show the effective settings and flag the base knob as overridden
 * instead of silently ignoring it. Pure; no side effects.
 */
export function getEffectiveTrailConfig(cfg: BotConfig): EffectiveTrailConfig {
  const adaptiveOn = cfg.adaptiveTrailEnabled;
  // The "trend" give-back is the headline effective value when adaptive is on
  // (most of the session is trend/range, not near-close); we report the full
  // regime set alongside it.
  const effectiveGiveback = adaptiveOn
    ? cfg.adaptiveTrailTrendGiveback
    : cfg.trailGivebackFraction;
  const effectiveGivebackMode = adaptiveOn ? "trend" : "fixed";
  const pct = (v: number) => `${(v * 100).toFixed(0)}%`;
  const summary = adaptiveOn
    ? `Trail arms at +${pct(cfg.trailStartFraction)} MFE. Adaptive give-back is ON and OVERRIDES the base ` +
      `give-back (${pct(cfg.trailGivebackFraction)}, BOT_TRAIL_GIVEBACK_FRACTION — currently ignored): ` +
      `trend ${pct(cfg.adaptiveTrailTrendGiveback)} / chop ${pct(cfg.adaptiveTrailChopGiveback)} / ` +
      `near-close ${pct(cfg.adaptiveTrailNearCloseGiveback)} (last ${cfg.adaptiveTrailNearCloseMin} min).`
    : `Trail arms at +${pct(cfg.trailStartFraction)} MFE, fixed give-back ${pct(cfg.trailGivebackFraction)} from peak ` +
      `(adaptive trail OFF — BOT_TRAIL_GIVEBACK_FRACTION binds).`;
  return {
    trailStartFraction: cfg.trailStartFraction,
    adaptiveTrailEnabled: adaptiveOn,
    effectiveGiveback,
    effectiveGivebackMode,
    baseGivebackFraction: cfg.trailGivebackFraction,
    baseGivebackOverridden: adaptiveOn,
    adaptiveTrailTrendGiveback: cfg.adaptiveTrailTrendGiveback,
    adaptiveTrailChopGiveback: cfg.adaptiveTrailChopGiveback,
    adaptiveTrailNearCloseGiveback: cfg.adaptiveTrailNearCloseGiveback,
    adaptiveTrailNearCloseMin: cfg.adaptiveTrailNearCloseMin,
    summary,
  };
}

/** Minutes from `now` until the hard-flatten cutoff (CT), or null when unknown. */
function minutesToCutoff(cfg: BotConfig, now: Date): number | null {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: "America/Chicago",
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  }).formatToParts(now);
  const hh = Number(parts.find((p) => p.type === "hour")?.value);
  const mm = Number(parts.find((p) => p.type === "minute")?.value);
  if (!Number.isFinite(hh) || !Number.isFinite(mm)) return null;
  const nowMin = hh * 60 + mm;
  const cutoffMin = cfg.flattenHourCT * 60 + cfg.flattenMinuteCT;
  return cutoffMin - nowMin;
}

function roundExit(v: number, dp = 2): number {
  const f = 10 ** dp;
  return Math.round(v * f) / f;
}

/**
 * Given a current option mark price and an open position, determine what
 * risk action to take.
 *
 * The SAME runner-style exit logic applies to every position regardless of
 * size — there is no partial trim ladder. The full position runs together
 * until a stop, the trailing stop, or a flatten/invalidation closes it. There
 * is NO fixed full take-profit: a winner arms a give-back trailing stop at
 * +trailStart (default +25%) and then runs until it drops trailGiveback
 * (default 5%) from its post-arm peak.
 *
 *    1. Past hard-flatten cutoff → flatten (full position)
 *    2. Stop-loss breach (−stopLossFraction premium) → stop (full position)
 *    3. Give-back trailing stop, once armed (peak × (1 − giveback)) → stop
 *       (full position)
 *    4. Otherwise → hold (let the winner run)
 *
 * The trailing stop reads pos.peakPremium / pos.trailArmed, which callers update
 * via updateTrail() before evaluating (runRiskPass / the automation exit loop).
 */
export function evaluatePosition(
  pos: PaperPosition,
  currentPremium: number,
  cfg: BotConfig,
  now = new Date(),
  ctx: ExitContext = {},
): RiskAction {
  // 1. Hard flatten near close (applies to the full position)
  if (isPastCutoff(cfg, now)) {
    return {
      kind: "flatten",
      positionId: pos.id,
      reason: `Hard flatten: past ${cfg.flattenHourCT}:${String(cfg.flattenMinuteCT).padStart(2, "0")} CT cutoff`,
      closePremium: currentPremium,
    };
  }

  // Phase 4: runner protection. Once the PEAK reached the trigger MFE, raise the
  // effective stop to lock a higher profit floor. The highest protective stop
  // wins (Math.max), so this never loosens the breakeven / profit-lock stop.
  const runnerStop = runnerProtectionStop(pos.entryPremium, pos.peakPremium, cfg);
  const effectiveStop = runnerStop != null ? Math.max(pos.stopPrice, runnerStop) : pos.stopPrice;
  const runnerArmed = runnerStop != null && effectiveStop > pos.stopPrice;

  // 2. Stop loss: current premium ≤ stop price (applies to the full position).
  //    The stop price may have been RAISED to entry by the breakeven-protect
  //    rule once the position reached +breakevenArmFraction MFE (see updateTrail);
  //    in that case this is a breakeven/scratch exit, not a -stopLossFraction loss.
  if (currentPremium <= effectiveStop) {
    let reason: string;
    if (runnerArmed) {
      reason = `Runner-protection stop: premium ${currentPremium.toFixed(2)} ≤ locked floor ${effectiveStop.toFixed(2)} (raised to +${(cfg.runnerLockFraction * 100).toFixed(0)}% after peak reached +${(cfg.runnerLockTriggerFraction * 100).toFixed(0)}% MFE)`;
    } else if (pos.profitLockArmed) {
      reason = `Profit-lock stop: premium ${currentPremium.toFixed(2)} ≤ locked stop ${pos.stopPrice.toFixed(2)} (raised to +${(cfg.profitLockProfitFraction * 100).toFixed(0)}% profit after reaching +${(cfg.profitLockArmFraction * 100).toFixed(0)}% MFE)`;
    } else if (pos.breakevenArmed) {
      reason = `Breakeven stop: premium ${currentPremium.toFixed(2)} ≤ protected stop ${pos.stopPrice.toFixed(2)} (raised to entry ${pos.entryPremium.toFixed(2)} after reaching +${(cfg.breakevenArmFraction * 100).toFixed(0)}% MFE)`;
    } else {
      reason = `Stop loss: premium ${currentPremium.toFixed(2)} ≤ stop ${pos.stopPrice.toFixed(2)} (${(cfg.stopLossFraction * 100).toFixed(0)}% loss)`;
    }
    return {
      kind: "stop",
      positionId: pos.id,
      reason,
      closePremium: currentPremium,
    };
  }

  // ── Give-back trailing stop (full position, single OR multi contract) ──────
  // No fixed full take-profit and NO partial trims: +trailStart only ARMS the
  // trail, then the entire position runs until it gives back trailGiveback from
  // its post-arm peak, at which point the full remaining size is closed. Phase 4
  // adaptive trailing can widen (trend) or tighten (chop / near-close) the
  // give-back; disabled by default → uses the position's fixed fraction.
  if (pos.trailArmed) {
    const adapt = adaptiveTrailGiveback(pos.trailGivebackFraction, ctx.regime, cfg, now);
    const giveback = adapt.giveback;
    const trailStop = pos.peakPremium * (1 - giveback);
    if (currentPremium <= trailStop) {
      const modeNote = adapt.mode !== "fixed" ? ` [${adapt.mode}]` : "";
      return {
        kind: "stop",
        positionId: pos.id,
        reason: `Trailing stop: premium ${currentPremium.toFixed(2)} ≤ ${(giveback * 100).toFixed(0)}% give-back from peak ${pos.peakPremium.toFixed(2)} (trail ${trailStop.toFixed(2)}; armed at +${(pos.trailStartPrice / pos.entryPremium * 100 - 100).toFixed(0)}%)${modeNote}`,
        closePremium: currentPremium,
      };
    }
  }

  // ── Phase 4: time-in-trade stop / tighten ──────────────────────────────────
  // A trade that has not moved favorably within a small number of minutes is a
  // stale entry. After timeInTradeMinutes, if the PEAK MFE is below the floor,
  // either exit (action="exit") or tighten the stop to breakeven (action=
  // "tighten"). Scope defaults to generic/low-confidence positions so it never
  // kills a valid structured pullback/retest runner. Disabled by default.
  if (cfg.timeInTradeStopEnabled && !pos.trailArmed && !pos.profitLockArmed) {
    const inScope =
      cfg.timeInTradeScope === "all" || (pos.setupSource ?? "generic") === "generic";
    if (inScope) {
      const entryMs = new Date(pos.entryAt).getTime();
      const ageMin = Number.isFinite(entryMs) ? (now.getTime() - entryMs) / 60_000 : 0;
      const mfeFraction = pos.entryPremium > 0 ? pos.peakPremium / pos.entryPremium - 1 : 0;
      if (ageMin >= cfg.timeInTradeMinutes && mfeFraction < cfg.timeInTradeMinMfe) {
        if (cfg.timeInTradeAction === "exit") {
          return {
            kind: "stop",
            positionId: pos.id,
            reason: `Time-in-trade stop: ${ageMin.toFixed(0)}m elapsed with peak MFE +${(mfeFraction * 100).toFixed(0)}% < +${(cfg.timeInTradeMinMfe * 100).toFixed(0)}% floor — stale entry exited`,
            closePremium: currentPremium,
          };
        }
        // "tighten": raise the stop to breakeven if current premium already sits
        // at/above entry; otherwise close (cannot tighten above the market).
        if (currentPremium <= pos.entryPremium) {
          return {
            kind: "stop",
            positionId: pos.id,
            reason: `Time-in-trade stop: ${ageMin.toFixed(0)}m elapsed with peak MFE +${(mfeFraction * 100).toFixed(0)}% < +${(cfg.timeInTradeMinMfe * 100).toFixed(0)}% floor and premium ≤ entry — stale entry closed`,
            closePremium: currentPremium,
          };
        }
        // else: fall through to hold; updateTrail-style breakeven already covers
        // raising the stop, and the position is currently in profit.
      }
    }
  }

  const beNote = pos.breakevenArmed
    ? `, BE-protected @ ${pos.stopPrice.toFixed(2)}`
    : pos.breakevenArmPrice
      ? `, BE arms @ ${pos.breakevenArmPrice.toFixed(2)}`
      : "";
  return {
    kind: "hold",
    positionId: pos.id,
    reason: `Holding (let it run, full position). Current: ${currentPremium.toFixed(2)}, Stop: ${pos.stopPrice.toFixed(2)}${beNote}, Trail ${pos.trailArmed ? `armed @ peak ${pos.peakPremium.toFixed(2)}, exits @ ${(pos.peakPremium * (1 - pos.trailGivebackFraction)).toFixed(2)}` : `arms @ ${pos.trailStartPrice.toFixed(2)}`}`,
  };
}

/**
 * Run risk evaluation across all open paper positions given current option
 * mark prices (keyed by position.id → current premium).
 *
 * Applies stops, trailing stops, and flattens to paper state automatically.
 * Returns a log of actions taken.
 */
export function runRiskPass(
  premiumMap: Map<string, number>,
  cfg: BotConfig,
  now = new Date(),
): Array<{ positionId: string; action: RiskAction; applied: boolean; note: string }> {
  const results: Array<{ positionId: string; action: RiskAction; applied: boolean; note: string }> = [];
  const open = getOpenPositions();

  for (const pos of open) {
    const currentPremium = premiumMap.get(pos.id) ?? pos.entryPremium;
    // Keep the trailing-stop peak/armed flags current before evaluating. The
    // trail applies to the full position regardless of size, so update it for
    // every open position.
    updateTrail(pos.id, currentPremium);
    const action = evaluatePosition(pos, currentPremium, cfg, now);

    let applied = false;
    let note = "";

    switch (action.kind) {
      case "stop":
      case "flatten": {
        const closed = closePaperPosition(pos.id, action.closePremium, action.reason);
        applied = !!closed;
        note = applied
          ? `Closed: PnL $${closed?.pnl?.toFixed(2) ?? "?"}`
          : "Position not found or already closed";
        break;
      }
      case "hold":
        applied = false;
        note = action.reason;
        break;
    }

    results.push({ positionId: pos.id, action, applied, note });
  }

  return results;
}

/**
 * Check if opening a new position is allowed under daily guardrails.
 * Returns { allowed: boolean; reason: string }
 *
 * Pass `side` (the candidate entry direction) to apply the same-direction
 * hard-stop cooldown (#4): after a HARD STOP on that side, a fresh same-side
 * entry is blocked for cfg.hardStopDirectionCooldownSec. Opposite-direction
 * entries are never blocked by it. Omitting `side` skips the cooldown (legacy
 * callers that do not know the candidate direction are unaffected).
 */
/**
 * Midday chop limiter — returns a block reason string, or null when the candidate
 * passes. Caller has already confirmed the master flag is on, a `side` exists, and
 * `now` is inside the CT window. Pure read of paperState + cfg; never mutates. All
 * returned reasons contain the stable keyword "midday chop limiter" so
 * classifyMissedReason buckets them as `midday-chop-limiter`.
 *
 *   #2 same-direction count cooldown: ≥ cfg.middayChopSameDirHardStops hard stops
 *      on `side` inside the window today ⇒ pause `side` for cfg.middayChopCooldownSec
 *      from the most recent in-window hard stop.
 *   #3 near-VWAP breakout confirm: spot within cfg.middayChopNearVwapBps of VWAP in
 *      RANGE_CHOP/unknown regime ⇒ block unless ctx.breakoutConfirmed.
 *   #4 repeat-zone: in RANGE_CHOP/unknown regime only, a prior in-window same-side
 *      entry within cfg.middayChopRepeatZoneBps of spot (inside the cooldown) ⇒ block
 *      the re-entry. Trend regimes are exempt — repeat-zone re-entries are often the
 *      right continuation trade on a trending midday (2026-06-16 backtest: blocking
 *      them in TREND cost ~$232 on Jun-12), so #4 stays scoped to chop like #3.
 */
function middayChopLimiterBlock(
  side: Side,
  cfg: BotConfig,
  now: Date,
  regime: "TREND_UP" | "TREND_DOWN" | "RANGE_CHOP" | null | undefined,
  ctx: EntryContext | undefined,
): string | null {
  const cooldownMs = Math.max(0, cfg.middayChopCooldownSec) * 1000;
  const windowStartMs = middayChopWindowStartMs(cfg, now) ?? now.getTime();
  const nowMs = now.getTime();

  // #2 — same-direction hard-stop count cooldown.
  if (cfg.middayChopSameDirHardStops > 0) {
    const count = getMiddayHardStopCount(side, windowStartMs, now);
    if (count >= cfg.middayChopSameDirHardStops) {
      const last = getMostRecentMiddayHardStop(side);
      const remainingSec =
        last != null ? Math.ceil((last + cooldownMs - nowMs) / 1000) : 0;
      if (remainingSec > 0) {
        return `Midday chop limiter: ${side} paused — ${count} same-direction hard stops in the midday window, ${remainingSec}s cooldown remaining (opposite direction still allowed)`;
      }
    }
  }

  const spot = ctx?.spot;
  const vwap = ctx?.vwap;

  // #3 — near-VWAP chop requires breakout confirmation.
  if (
    cfg.middayChopRequireBreakoutConfirm &&
    typeof spot === "number" &&
    Number.isFinite(spot) &&
    spot > 0 &&
    typeof vwap === "number" &&
    Number.isFinite(vwap) &&
    (regime === "RANGE_CHOP" || regime == null) &&
    !ctx?.breakoutConfirmed
  ) {
    const distBps = (Math.abs(spot - vwap) / spot) * 10_000;
    if (distBps <= cfg.middayChopNearVwapBps) {
      return `Midday chop limiter: near-VWAP chop requires breakout confirmation — spot ${spot.toFixed(2)} is ${distBps.toFixed(1)}bps from VWAP ${vwap.toFixed(2)} (≤ ${cfg.middayChopNearVwapBps}bps) with no confirmed breakout`;
    }
  }

  // #4 — repeat-zone re-entry block (RANGE_CHOP/unknown only; trend regimes exempt).
  if (
    cfg.middayChopRepeatZoneBps > 0 &&
    (regime === "RANGE_CHOP" || regime == null) &&
    typeof spot === "number" &&
    Number.isFinite(spot) &&
    spot > 0
  ) {
    const zones = getMiddayEntryZones(side, nowMs - cooldownMs);
    const hit = zones.find(
      (z) => (Math.abs(spot - z.spot) / spot) * 10_000 <= cfg.middayChopRepeatZoneBps,
    );
    if (hit) {
      const distBps = (Math.abs(spot - hit.spot) / spot) * 10_000;
      return `Midday chop limiter: repeat-zone block — ${side} already entered near ${hit.spot.toFixed(2)} in the midday window (spot ${spot.toFixed(2)}, ${distBps.toFixed(1)}bps ≤ ${cfg.middayChopRepeatZoneBps}bps within ${cfg.middayChopCooldownSec}s)`;
    }
  }

  return null;
}

/**
 * Optional entry-time context for the midday chop limiter. All fields optional;
 * when omitted the limiter's near-VWAP (#3) and repeat-zone (#4) rules simply
 * skip (they need spot/vwap), while the hard-stop-count rule (#2) still applies.
 * Pure read-only context — never mutated.
 */
export interface EntryContext {
  /** SPY spot at decision time. */
  spot?: number;
  /** 1m VWAP at decision time. */
  vwap?: number;
  /**
   * Whether the candidate signal is a confirmed breakout (caller-derived from the
   * signal). When true, the near-VWAP chop rule (#3) does not block it.
   */
  breakoutConfirmed?: boolean;
  /**
   * True when the MTF stack APPLIED the A+ opening exception for this candidate
   * (mtf.aplusOpening.applied). It permits the entry past the first-N-minute
   * opening guardrail ONLY — the CT latest-entry cutoff and closing guardrail are
   * never bypassed, and every other risk gate below still applies. Off by default.
   */
  aplusOpeningException?: boolean;
}

export function canOpenPosition(
  daily: {
    tradesOpened: number;
    /**
     * NET realized loss consumed today (USD, positive): max(0, -net P&L). This
     * is what gates the daily-loss cap — NOT the gross sum of losing trades.
     * Winners offset losers, so a profitable-net day uses little or none of the
     * cap even after large gross losses.
     */
    dailyLossUsed: number;
    /** NET realized P&L today (signed) — used only for the block message. */
    netRealizedPnlToday?: number;
  },
  openCount: number,
  cfg: BotConfig,
  now = new Date(),
  side?: Side,
  regime?: "TREND_UP" | "TREND_DOWN" | "RANGE_CHOP" | null,
  ctx?: EntryContext,
): { allowed: boolean; reason: string } {
  if (cfg.killSwitchActive) {
    return { allowed: false, reason: "Kill switch is active — bot is paused" };
  }
  // Open/close ENTRY-ONLY guardrail: no new entries in the first 15 min after
  // the regular open or the last 15 min before the regular close (ET), plus the
  // latest-entry cutoff (CT). Exits are never routed through canOpenPosition, so
  // this blocks opening only — stops, trailing stops, breakeven/profit-lock, and
  // the hard flatten still apply.
  const timeBlock = entryTimeWindowBlock(cfg, now, ctx?.aplusOpeningException === true);
  if (timeBlock) {
    return { allowed: false, reason: timeBlock };
  }
  // Same-direction hard-stop cooldown (#4): only blocks the SAME side as a recent
  // hard stop; opposite-direction reversals stay possible. Skipped when `side` is
  // omitted or the cooldown is disabled (<= 0).
  if (side) {
    // Regime-aware (2026-06-12 deep dive): RANGE_CHOP uses the longer chop cooldown
    // to throttle midday hard-stop re-entry clusters; trend regimes keep the shorter
    // one. Opposite-direction high-quality reversals are never blocked.
    const cooldownSec =
      regime === "RANGE_CHOP"
        ? cfg.hardStopChopCooldownSec
        : cfg.hardStopDirectionCooldownSec;
    const cd = getHardStopCooldown(side, cooldownSec, now);
    if (cd.blocked) {
      const regimeNote = regime === "RANGE_CHOP" ? " (RANGE_CHOP chop cooldown)" : "";
      return {
        allowed: false,
        reason: `Same-direction cooldown: ${cd.remainingSec}s remaining after a ${side} hard stop (no fresh ${side} entry for ${cooldownSec}s${regimeNote}; opposite direction still allowed)`,
      };
    }
  }
  // Midday chop limiter (2026-06-15 replay: morning gains given back in midday
  // churn). Disabled by default; only fires inside the CT window and only for the
  // candidate `side` — the opposite direction is never blocked here. All three
  // sub-rules below only ADD blocks; they never open a trade or loosen a guard.
  if (cfg.middayChopLimiterEnabled && side && inMiddayChopWindow(cfg, now)) {
    const block = middayChopLimiterBlock(side, cfg, now, regime, ctx);
    if (block) {
      return { allowed: false, reason: block };
    }
  }
  // The hard-flatten cutoff (isPastCutoff) only closes existing positions in
  // evaluatePosition — it never blocks opening a new one.
  // maxTradesPerDay <= 0 means unlimited — skip the daily trade-count cap.
  if (cfg.maxTradesPerDay > 0 && daily.tradesOpened >= cfg.maxTradesPerDay) {
    return { allowed: false, reason: `Daily trade limit reached (${daily.tradesOpened}/${cfg.maxTradesPerDay})` };
  }
  // Daily-loss cap is on NET realized P&L (winners net against losers), so it
  // tracks actual account drawdown rather than gross losing-trade dollars.
  if (daily.dailyLossUsed >= cfg.maxDailyLoss) {
    const net = daily.netRealizedPnlToday;
    const netStr = typeof net === "number" ? ` (net realized P&L $${net.toFixed(2)})` : "";
    return {
      allowed: false,
      reason: `Daily loss limit reached: net realized loss $${daily.dailyLossUsed.toFixed(2)} / $${cfg.maxDailyLoss}${netStr}`,
    };
  }
  // maxOpenPositions <= 0 means unlimited — skip the concurrent-position cap.
  if (cfg.maxOpenPositions > 0 && openCount >= cfg.maxOpenPositions) {
    return { allowed: false, reason: `Max open positions reached (${openCount}/${cfg.maxOpenPositions})` };
  }
  return { allowed: true, reason: "Within all risk limits" };
}

export interface SizingDecision {
  /** Number of contracts to buy. 0 means the entry must be SKIPPED. */
  contracts: number;
  /** Whether opening at this size is permitted under cash + explicit cap. */
  allowed: boolean;
  /**
   * Projected dollar loss if the hard stop is hit on the sized position.
   * Informational only — it does NOT downsize or block the entry. The actual
   * risk control is the premium-based hard stop in evaluatePosition.
   */
  projectedStopLoss: number;
  /** Total cost of the sized position in USD. */
  cost: number;
  /** Preferred target size (cfg.preferredContractsPerTrade) for this trade. */
  preferred: number;
  /** Hard minimum size (cfg.minContractsPerTrade, default 2) below which the entry is skipped. */
  minimum: number;
  /**
   * True when the sized quantity is below the preferred target because cash or
   * an explicit maxContractsPerTrade forced a smaller size. The reason string
   * describes which constraint bound it.
   */
  fellBackFromPreferred: boolean;
  reason: string;
}

/**
 * Size a new position for the given entry premium under the operator's sizing
 * preference plus the cash + explicit-cap constraints:
 *
 *   • Preference: aim for cfg.preferredContractsPerTrade (default 4). Step down
 *     the ladder (4 → 3 → 2) toward cfg.minContractsPerTrade (default 2, the
 *     hard minimum) when the preferred size cannot be afforded.
 *   • Cash: the position cost (premium × 100 × qty) must fit the working balance
 *     (default cfg.accountStartBalance when no live balance supplied).
 *   • Explicit cap: when cfg.maxContractsPerTrade is finite (> 0) it caps the
 *     desired quantity even below the preferred size.
 *
 * cfg.maxLossPerTrade is NO LONGER a pre-entry sizing blocker. The projected
 * dollar stop loss is still computed and reported (projectedStopLoss) for
 * visibility, but it never downsizes or blocks an entry — it was preventing
 * 4-contract entries even when cash/buying power was sufficient. The risk it
 * was approximating is now enforced purely by the actual premium-based hard
 * stop (cfg.stopLossFraction, default -20%) in evaluatePosition.
 *
 * desired = min(preferred, maxByCash, maxContractsPerTrade-if-finite).
 * If desired >= minimum the entry is allowed at that size; otherwise it is
 * SKIPPED (contracts=0). With defaults (preferred 4, min 2, no explicit cap) the
 * result is 4 when affordable, then 3, then 2 on fallback, or 0 when even 2
 * cannot be afforded.
 *
 * Size does not change exit behavior: every position (2, 3 or 4+ contracts) uses
 * the same no-trim runner exit — hard stop, +35% arm / 5% give-back trailing
 * stop, and flatten/invalidation (see evaluatePosition).
 */
export function sizePosition(
  entryPremium: number,
  cfg: BotConfig,
  availableCash?: number,
  maxContracts?: number,
): SizingDecision {
  const cash = Number.isFinite(availableCash) && (availableCash as number) > 0
    ? (availableCash as number)
    : cfg.accountStartBalance;

  const perContractCost = entryPremium * 100;
  const perContractStopLoss = entryPremium * cfg.stopLossFraction * 100;

  // Optional per-signal cap (e.g. the morning-momentum exception's reduced size).
  // When supplied and positive it can lower BOTH the preferred target and the hard
  // minimum, so a 2-contract exception is not skipped by a higher minContractsPerTrade.
  // When omitted/<=0 it is inert (Infinity) → sizing is byte-identical to before.
  const signalCap =
    Number.isFinite(maxContracts) && (maxContracts as number) > 0
      ? (maxContracts as number)
      : Infinity;

  const minimum = Math.min(Math.max(1, cfg.minContractsPerTrade), signalCap);
  const preferred = Math.min(Math.max(minimum, cfg.preferredContractsPerTrade), signalCap);

  if (!(perContractCost > 0)) {
    return {
      contracts: 0,
      allowed: false,
      projectedStopLoss: 0,
      cost: 0,
      preferred,
      minimum,
      fellBackFromPreferred: false,
      reason: "Invalid entry premium",
    };
  }

  const maxByCash = Math.floor(cash / perContractCost);
  // Per-trade dollar max-loss is NO LONGER a sizing constraint — it was blocking
  // 4-contract entries. The actual risk control is the premium-based hard stop
  // in evaluatePosition. projectedStopLoss is still reported for visibility.
  // Explicit per-trade cap only applies when finite (> 0); <= 0 means no cap.
  const hasExplicitCap = cfg.maxContractsPerTrade > 0;
  const explicitCap = Math.min(
    hasExplicitCap ? cfg.maxContractsPerTrade : Infinity,
    signalCap,
  );

  const allowed = maxByCash;
  const contracts = Math.min(preferred, allowed, explicitCap);

  // Even the hard minimum cannot be satisfied → skip the entry. With the
  // per-trade dollar max-loss blocker removed, the only reason sizing can fail
  // is insufficient cash for the minimum size.
  if (!Number.isFinite(contracts) || contracts < minimum) {
    return {
      contracts: 0,
      allowed: false,
      projectedStopLoss: round(perContractStopLoss * minimum),
      cost: round(perContractCost * minimum),
      preferred,
      minimum,
      fellBackFromPreferred: false,
      reason: `Insufficient cash: ${minimum} contract(s) cost $${(perContractCost * minimum).toFixed(0)} but only $${cash.toFixed(2)} available`,
    };
  }

  const fellBackFromPreferred = contracts < preferred;
  let reason: string;
  if (!fellBackFromPreferred) {
    reason = `Sized ${contracts} contract(s) at preferred target: cost $${(perContractCost * contracts).toFixed(0)}, projected stop risk $${(perContractStopLoss * contracts).toFixed(0)} (hard stop -${(cfg.stopLossFraction * 100).toFixed(0)}%)`;
  } else if (hasExplicitCap && explicitCap <= allowed && explicitCap < preferred) {
    reason = `Capped to ${contracts} contract(s) by max-per-trade cap (preferred ${preferred}): cost $${(perContractCost * contracts).toFixed(0)}, projected stop risk $${(perContractStopLoss * contracts).toFixed(0)}`;
  } else {
    reason = `Fallback to ${contracts} contract(s) due to cash cap (preferred ${preferred}): cost $${(perContractCost * contracts).toFixed(0)}, projected stop risk $${(perContractStopLoss * contracts).toFixed(0)} (hard stop -${(cfg.stopLossFraction * 100).toFixed(0)}%)`;
  }

  return {
    contracts,
    allowed: true,
    projectedStopLoss: round(perContractStopLoss * contracts),
    cost: round(perContractCost * contracts),
    preferred,
    minimum,
    fellBackFromPreferred,
    reason,
  };
}

function round(v: number, dp = 2): number {
  const f = 10 ** dp;
  return Math.round(v * f) / f;
}
