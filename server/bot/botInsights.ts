/**
 * Bot insights — missed-trade / blocked-setup log + per-setup-source scorecard.
 *
 * Two ephemeral, daily-reset, bounded in-memory stores used by the dashboard to
 * explain WHAT the bot skipped and HOW each setup source is performing:
 *
 *   1. Missed-trade log: every setup candidate that was NOT entered (blocked or
 *      downgraded to review), with the reason, guardrail, regime, and price
 *      context. Bounded to the last N entries; cleared on the day roll.
 *   2. Per-source scorecard: live/paper performance aggregated by setup source
 *      (PULLBACK_*, VWAP_*, GENERIC_*). Computed on demand from tracked positions
 *      (see paperState.computeSourceScorecards) — this module only owns the
 *      missed-trade log and the shared source-classification helpers.
 *
 * ⚠  Pure bookkeeping. This module never contacts a broker and never affects any
 *    trade decision — it only records what the decision pipeline already decided.
 */

export type SetupSource = "pullback" | "vwap" | "pattern-reversal" | "generic";

/** Canonical reason buckets for a missed/blocked setup (drives dashboard grouping). */
export type MissedReason =
  | "kill-switch"
  | "stale-data"
  | "news-blackout"
  | "mtf-conflict"
  | "no-contract"
  | "later-dated"
  | "premium-floor"
  | "max-spread"
  | "liquidity-volume"
  | "liquidity-oi"
  | "liquidity-bid"
  | "liquidity-spread"
  | "liquidity-premium-ceiling"
  | "liquidity-stale-quote"
  | "chop-vwap"
  | "chop-range"
  | "call-vwap-extension"
  | "generic-continuation-floor"
  | "morning-momentum-exception"
  | "call-ltf-pullback-relax"
  | "timeframe-model-15m"
  | "timeframe-model-30m-strong-opposite"
  | "aplus-floor"
  | "pullback-floor"
  | "cooldown"
  | "midday-chop-limiter"
  | "late-cutoff"
  | "daily-loss"
  | "time-guard"
  | "max-open"
  | "trade-cap"
  | "in-position"
  | "low-confidence"
  | "other";

export interface MissedTrade {
  id: string;
  at: string; // ISO timestamp
  date: string; // YYYY-MM-DD (for daily reset / grouping)
  direction: "Call" | "Put" | null;
  setupSource: SetupSource | null;
  setupTitle: string | null;
  confidence: number | null;
  /** Signal verdict that caused the miss. */
  status: "BLOCKED" | "REQUIRES_REVIEW" | "SKIPPED";
  reason: MissedReason;
  /** Full human-readable reason text from the decision pipeline. */
  detail: string;
  /** Detected market regime at the time, when known. */
  regime: string | null;
  /** SPY spot at the time, when known. */
  spot: number | null;
  /** 1m VWAP at the time, when known. */
  vwap: number | null;
  /** Selected contract symbol, when one was chosen before the block. */
  contractSymbol: string | null;
}

const MAX_MISSED = 200;

interface InsightsState {
  date: string;
  missed: MissedTrade[];
}

function todayStr(): string {
  return new Date().toISOString().slice(0, 10);
}

let state: InsightsState = { date: todayStr(), missed: [] };

/**
 * Optional hook fired with the OUTGOING day's date + missed log the instant the
 * day rolls, BEFORE the in-memory store is cleared. Used by the data-capture
 * archive to persist the prior day's missed-trade log so a chop day stays
 * analyzable after reset. Pure observability — never affects a trade decision,
 * and any throw is swallowed so the roll always completes.
 */
let dayRollHook: ((priorDate: string, missed: MissedTrade[]) => void) | null =
  null;

export function setDayRollHook(
  hook: ((priorDate: string, missed: MissedTrade[]) => void) | null,
): void {
  dayRollHook = hook;
}

function maybeRollDay(): void {
  const today = todayStr();
  if (state.date !== today) {
    if (dayRollHook && state.missed.length > 0) {
      try {
        dayRollHook(state.date, state.missed.slice());
      } catch {
        /* never let archiving break the day roll */
      }
    }
    state = { date: today, missed: [] };
  }
}

let seq = 0;

/**
 * Record a missed/blocked setup. Bounded (keeps the most recent MAX_MISSED) and
 * daily-reset. Returns the stored record. Never throws.
 */
export function recordMissedTrade(
  m: Omit<MissedTrade, "id" | "at" | "date">,
  now: Date = new Date(),
): MissedTrade {
  maybeRollDay();
  const rec: MissedTrade = {
    id: `missed-${now.getTime()}-${seq++}`,
    at: now.toISOString(),
    date: state.date,
    ...m,
  };
  state.missed.push(rec);
  if (state.missed.length > MAX_MISSED) {
    state.missed.splice(0, state.missed.length - MAX_MISSED);
  }
  return rec;
}

/** All missed trades for the current day (most recent last). */
export function getMissedTrades(): MissedTrade[] {
  maybeRollDay();
  return state.missed.slice();
}

/** Counts of today's missed trades grouped by reason bucket. */
export function getMissedTradeSummary(): {
  date: string;
  total: number;
  byReason: Record<string, number>;
  bySource: Record<string, number>;
} {
  maybeRollDay();
  const byReason: Record<string, number> = {};
  const bySource: Record<string, number> = {};
  for (const m of state.missed) {
    byReason[m.reason] = (byReason[m.reason] ?? 0) + 1;
    const src = m.setupSource ?? "unknown";
    bySource[src] = (bySource[src] ?? 0) + 1;
  }
  return { date: state.date, total: state.missed.length, byReason, bySource };
}

/** Reset the insights store (tests + day roll). */
export function resetInsights(): void {
  state = { date: todayStr(), missed: [] };
  seq = 0;
}

/**
 * Classify a setup title into its source bucket. Mirrors the (private) classifier
 * in signalEngine so both the engine and the scorecard agree on source labels.
 *   pullback         → PULLBACK_CONTINUATION_*
 *   vwap             → [vwap-reclaim] / [vwap-fade]
 *   pattern-reversal → [DOUBLE_TOP] / [DOUBLE_BOTTOM]
 *   generic          → everything else
 */
export function classifySource(title: string | null | undefined): SetupSource {
  const t = title ?? "";
  if (t.includes("PULLBACK_CONTINUATION_")) return "pullback";
  if (t.includes("[vwap-reclaim]") || t.includes("[vwap-fade]")) return "vwap";
  if (t.includes("DOUBLE_TOP") || t.includes("DOUBLE_BOTTOM")) return "pattern-reversal";
  return "generic";
}

/**
 * Map a free-text decision reason to a canonical MissedReason bucket. Matching is
 * on stable keywords the signal engine / risk manager emit. Order matters
 * (more-specific first).
 */
export function classifyMissedReason(detail: string | null | undefined): MissedReason {
  const r = (detail ?? "").toLowerCase();
  if (!r) return "other";
  if (r.includes("kill switch")) return "kill-switch";
  if (r.includes("not ready") || r.includes("stale")) {
    if (r.includes("quote")) return "liquidity-stale-quote";
    return "stale-data";
  }
  if (r.includes("calendar event") || r.includes("blackout")) return "news-blackout";
  if (r.includes("liquidity filter")) {
    if (r.includes("volume")) return "liquidity-volume";
    if (r.includes("open interest")) return "liquidity-oi";
    // Spread before bid: the spread message contains "bid/ask spread".
    if (r.includes("spread")) return "liquidity-spread";
    if (r.includes("minimum-bid") || r.includes("min bid")) return "liquidity-bid";
    if (r.includes("premium ceiling")) return "liquidity-premium-ceiling";
    if (r.includes("stale") || r.includes("old") || r.includes("timestamp")) return "liquidity-stale-quote";
    return "other";
  }
  if (r.includes("call max vwap extension")) return "call-vwap-extension";
  if (r.includes("call-ltf-pullback")) return "call-ltf-pullback-relax";
  if (r.includes("morning-momentum")) return "morning-momentum-exception";
  if (r.includes("ltf_1_5_15 strong-opposite") || (r.includes("30m strongly opposite") && r.includes("ltf_1_5_15")))
    return "timeframe-model-30m-strong-opposite";
  if (r.includes("ltf_1_5_15")) return "timeframe-model-15m";
  if (r.includes("chop filter")) {
    if (r.includes("vwap")) return "chop-vwap";
    return "chop-range";
  }
  if (r.includes("minimum-premium") || r.includes("min premium") || r.includes("too cheap")) return "premium-floor";
  if (r.includes("max-spread") || r.includes("spread")) return "max-spread";
  if (r.includes("a+ gate") || r.includes("a+ floor")) return "aplus-floor";
  if (r.includes("generic-continuation") && r.includes("floor")) return "generic-continuation-floor";
  if (r.includes("pullback-continuation gate") || r.includes("pullback floor")) return "pullback-floor";
  // Midday chop limiter before the generic cooldown rule — its message also
  // contains "cooldown" but should bucket as its own reason.
  if (r.includes("midday chop limiter")) return "midday-chop-limiter";
  if (r.includes("same-direction cooldown") || r.includes("cooldown")) return "cooldown";
  if (r.includes("daily loss")) return "daily-loss";
  if (r.includes("daily trade limit") || r.includes("trade limit")) return "trade-cap";
  if (r.includes("max open positions")) return "max-open";
  if (r.includes("entries allowed") === false && (r.includes("after open") || r.includes("before close"))) return "time-guard";
  if (r.includes("cutoff")) return "late-cutoff";
  if (r.includes("no same-day 0dte") && r.includes("refusing later-dated")) return "later-dated";
  if (r.includes("no same-day 0dte") || r.includes("manual same-day contract")) return "no-contract";
  if (r.includes("higher timeframe") || r.includes("contradict") || r.includes("htf")) return "mtf-conflict";
  if (r.includes("already") && r.includes("position")) return "in-position";
  if (r.includes("confidence")) return "low-confidence";
  return "other";
}
