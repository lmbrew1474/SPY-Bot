/**
 * In-memory paper trading state.
 *
 * Tracks simulated positions, fills, and daily counters.
 * All state is ephemeral (lost on restart). For persistence across restarts,
 * set BOT_PAPER_STATE_FILE=/tmp/spy-bot-paper.json to write/read a JSON file.
 *
 * ⚠  This module NEVER contacts any brokerage. It is pure simulation.
 */

import fs from "node:fs";

export type Side = "Call" | "Put";

export interface PaperPosition {
  id: string;
  symbol: string;       // OCC-style option symbol
  underlying: "SPY";
  side: Side;
  strike: number;
  expiry: string;       // YYYY-MM-DD
  contracts: number;
  entryPremium: number; // per-contract cost (ask price at entry)
  entryAt: string;      // ISO timestamp
  stopPrice: number;    // stop-loss threshold (entry × (1 − stopFraction))
  /**
   * Trailing-stop profit-exit levels. Applies to single contracts AND to the
   * remaining runner of a multi-contract position. There is no fixed full
   * take-profit: trailStartPrice only ARMS the trail; the winner then runs
   * until it gives back trailGivebackFraction from its post-arm peak.
   */
  takeProfitPrice: number; // DEPRECATED — retained for back-compat, not used for exits
  trailStartPrice: number; // premium at which the give-back trail arms (+trailStart)
  trailGivebackFraction: number; // fraction of peak to give back once armed
  trailArmed: boolean;     // true once trailStartPrice was reached
  peakPremium: number;     // highest observed premium (for the trail)
  /**
   * Premium at which the breakeven-protect stop arms (entry × (1 + breakeven
   * arm fraction), e.g. +15%). 0/absent when breakeven protection is disabled.
   */
  breakevenArmPrice?: number;
  /**
   * True once peakPremium has reached breakevenArmPrice and the stop was raised
   * to (at least) the entry premium. Once armed it stays armed; the stop is
   * never loosened below entry afterward.
   */
  breakevenArmed?: boolean;
  /**
   * Premium at which the profit-lock tier arms (entry × (1 + profit-lock arm
   * fraction), e.g. +15%). 0/absent when profit-lock is disabled. A second
   * protection tier ABOVE breakeven: when reached, the stop is raised to lock a
   * positive profit (profitLockStopPrice).
   */
  profitLockArmPrice?: number;
  /** Stop level the profit-lock tier raises to (entry × (1 + profit fraction), e.g. +5%). */
  profitLockStopPrice?: number;
  /**
   * True once peakPremium has reached profitLockArmPrice and the stop was raised
   * to profitLockStopPrice. Once armed it stays armed; the stop is never loosened
   * below the locked-profit level afterward.
   */
  profitLockArmed?: boolean;
  /** True when this position is managed as a single contract (qty < 2 at entry). */
  singleContract: boolean;
  /**
   * True when this position was ADOPTED from a live Tradier broker position
   * (e.g. after an app restart/redeploy lost local state) rather than opened by
   * the bot's own entry path. Adopted positions are managed for EXIT only — the
   * bot never re-opens or sizes them. Optional/absent for bot-opened positions.
   */
  adoptedFromBroker?: boolean;
  /** Broker-reported acquisition timestamp (ISO), when adopted. */
  brokerDateAcquired?: string;
  /** Stable broker-identity key (symbol|dateAcquired) for adopted positions. */
  brokerKey?: string;
  status: "open" | "closed";
  closeReason?: string;
  closePremium?: number;
  closeAt?: string;
  /** PnL in USD (positive = profit) — populated on close */
  pnl?: number;
  /**
   * Setup source bucket this entry came from (for the per-source scorecard):
   * "pullback" | "vwap" | "pattern-reversal" | "generic". Absent for adopted/legacy positions.
   */
  setupSource?: "pullback" | "vwap" | "pattern-reversal" | "generic";
  /** Original setup title/tag (e.g. "PULLBACK_CONTINUATION_PUT"), for display. */
  setupTitle?: string;
  /**
   * Fill / model tracking foundation (Phase 1). modeledEntryPremium is the
   * mid-based premium the signal engine expected at entry; actualFillPremium is
   * the real broker fill when a live execution reports one (null in paper/model).
   * entrySlippage = actual − modeled (positive = paid more than modeled). These
   * are placeholders until a live fill-price feed is wired (Phase 2+); they never
   * affect P&L, which is always computed from entryPremium/closePremium.
   */
  modeledEntryPremium?: number;
  actualFillPremium?: number | null;
  entrySlippage?: number | null;
  /**
   * Exit-side fill / model tracking (Phase 1B). modeledExitPremium is the premium
   * the engine used to close (closePremium); actualExitFillPremium is the real
   * broker exit fill when reported (null in paper/model). exitSlippage = actual −
   * modeled exit; totalSlippage = entrySlippage + exitSlippage when either side is
   * known, else null. Reporting-only — never affects P&L.
   */
  modeledExitPremium?: number | null;
  actualExitFillPremium?: number | null;
  exitSlippage?: number | null;
  totalSlippage?: number | null;
  /**
   * Phase 4 partial-exit execution tracking. originalContracts is the size the
   * position was opened with (so a trimmed runner still maps to the correct
   * ladder). partialsExecuted records which trim tiers have already fired
   * (keyed by the tier's atProfitFraction, e.g. 0.25/0.5/0.3/0.35) so a tier is
   * NEVER executed twice — idempotency for live partial sell-to-close. Both are
   * absent on legacy/adopted positions and on positions that never trimmed.
   */
  originalContracts?: number;
  partialsExecuted?: number[];
  /** Realized USD P&L booked from partial trims so far (report/visibility). */
  partialRealizedPnl?: number;
}

export interface PaperFill {
  id: string;
  positionId: string;
  action: "buy-to-open" | "sell-to-close";
  contracts: number;
  premium: number;
  at: string;
  reason: string;
  simulated: true;
}

interface DailyCounter {
  date: string; // YYYY-MM-DD
  tradesOpened: number;
  /**
   * INFORMATIONAL ONLY: gross USD from losing closed trades today (positive
   * number = sum of |pnl| over losers, winners excluded). This is NOT the
   * day's P&L and must NOT drive the daily-loss guard — it ignores winners and
   * so overstates the loss. The daily-loss guard uses NET realized P&L (see
   * getDailyLossSnapshot). Retained as a metric to surface "how much was lost
   * on losers" distinct from net result.
   */
  grossLossToday: number;
}

/**
 * Lifecycle of a broker position that the bot has taken responsibility for.
 *   • "managed"      — adopted and open; exit loop is managing it.
 *   • "exit-pending" — a sell_to_close was attempted/completed locally; we are
 *                      waiting for the broker to stop reporting the position. We
 *                      MUST NOT re-adopt or re-exit while in this state.
 *   • "closed"       — terminal; the identity was managed once and is done. Even
 *                      if the broker still reports it (settlement lag), it is
 *                      never re-adopted or re-exited.
 */
export type BrokerAdoptionStatus = "managed" | "exit-pending" | "closed";

/**
 * Stable identity for a broker position across reconciliation ticks. The same
 * underlying broker lot must map to the same identity so it is adopted/exited
 * exactly once, even if the broker keeps reporting it after a close attempt.
 *
 * Identity = OCC symbol + broker dateAcquired. A genuinely new position in the
 * same symbol (new dateAcquired) yields a different key and is adoptable.
 */
export interface BrokerAdoptionRecord {
  key: string;            // identity key (symbol|dateAcquired)
  symbol: string;
  dateAcquired: string | null;
  status: BrokerAdoptionStatus;
  positionId: string | null; // local PaperPosition.id, when one exists
  firstSeenAt: string;        // ISO
  lastUpdatedAt: string;      // ISO
}

interface PaperState {
  positions: PaperPosition[];
  fills: PaperFill[];
  daily: DailyCounter;
  /** Broker-position identities the bot has adopted/exited, keyed by identity. */
  brokerAdoptions: Record<string, BrokerAdoptionRecord>;
  /**
   * Epoch-ms timestamp of the most recent HARD STOP exit per direction. A fresh
   * SAME-DIRECTION entry is blocked until this + the configured cooldown. Only
   * hard stops write here (not breakeven / profit-lock / trail / flatten exits).
   * Keyed by side: { Call?: ms, Put?: ms }.
   */
  hardStopAt: Partial<Record<Side, number>>;
  /**
   * Midday-chop-limiter intraday bookkeeping (only consulted when the limiter is
   * enabled). Per side: every hard-stop close epoch-ms, and every entry's
   * { at, spot }. Recorded unconditionally; the gate filters to the CT window by
   * timestamp so this stays config-free. Cleared on the day roll.
   */
  middayChop: {
    hardStops: Partial<Record<Side, number[]>>;
    entryZones: Partial<Record<Side, Array<{ at: number; spot: number }>>>;
  };
}

function freshMiddayChop(): PaperState["middayChop"] {
  return { hardStops: {}, entryZones: {} };
}

/**
 * Build the stable identity key for a broker position. Symbol is normalized;
 * dateAcquired is included so a NEW lot in the same symbol (different acquire
 * time) is treated as a distinct, separately-adoptable position. A null/missing
 * dateAcquired collapses to the symbol alone (best we can do without it).
 */
export function brokerAdoptionKey(symbol: string, dateAcquired: string | null | undefined): string {
  const sym = (symbol ?? "").trim().toUpperCase();
  const acq = dateAcquired ? String(dateAcquired) : "";
  return acq ? `${sym}|${acq}` : sym;
}

const STATE_FILE = process.env.BOT_PAPER_STATE_FILE ?? null;

function todayStr() {
  return new Date().toISOString().slice(0, 10);
}

function loadFromFile(): PaperState | null {
  if (!STATE_FILE) return null;
  try {
    const raw = fs.readFileSync(STATE_FILE, "utf-8");
    const parsed = JSON.parse(raw) as Partial<PaperState> & {
      daily?: Partial<DailyCounter> & { realizedLoss?: number };
    };
    // Back-compat: older state files predate brokerAdoptions and named the
    // gross-loss counter `realizedLoss`. Migrate it into grossLossToday.
    const pd = parsed.daily;
    const daily: DailyCounter = pd
      ? {
          date: pd.date ?? todayStr(),
          tradesOpened: pd.tradesOpened ?? 0,
          grossLossToday: pd.grossLossToday ?? pd.realizedLoss ?? 0,
        }
      : { date: todayStr(), tradesOpened: 0, grossLossToday: 0 };
    return {
      positions: parsed.positions ?? [],
      fills: parsed.fills ?? [],
      daily,
      brokerAdoptions: parsed.brokerAdoptions ?? {},
      hardStopAt: (parsed as Partial<PaperState>).hardStopAt ?? {},
      middayChop: (parsed as Partial<PaperState>).middayChop ?? freshMiddayChop(),
    };
  } catch {
    return null;
  }
}

function freshState(): PaperState {
  return {
    positions: [],
    fills: [],
    daily: { date: todayStr(), tradesOpened: 0, grossLossToday: 0 },
    brokerAdoptions: {},
    hardStopAt: {},
    middayChop: freshMiddayChop(),
  };
}

let state: PaperState = loadFromFile() ?? freshState();

function persistIfConfigured() {
  if (!STATE_FILE) return;
  try {
    fs.writeFileSync(STATE_FILE, JSON.stringify(state, null, 2), "utf-8");
  } catch {
    // Non-fatal: log but continue
    console.warn("[bot] Could not persist paper state to", STATE_FILE);
  }
}

/** Reset daily counters if date has rolled over */
function maybeRollDay() {
  const today = todayStr();
  if (state.daily.date !== today) {
    state.daily = { date: today, tradesOpened: 0, grossLossToday: 0 };
    // A 0DTE broker position cannot survive to a new trading day. Clearing the
    // adoption ledger lets a genuinely new same-symbol lot be adopted tomorrow
    // while still blocking same-day re-adoption of a closed/exited identity.
    state.brokerAdoptions = {};
    // Hard-stop cooldowns are intraday only — clear them on the day roll.
    state.hardStopAt = {};
    // Midday-chop bookkeeping is intraday only — clear it on the day roll.
    state.middayChop = freshMiddayChop();
  }
}

/** All open positions */
export function getOpenPositions(): PaperPosition[] {
  maybeRollDay();
  return state.positions.filter((p) => p.status === "open");
}

/** All positions (open + closed, capped at last 100 for memory) */
export function getAllPositions(): PaperPosition[] {
  return state.positions.slice(-100);
}

/** All fills (capped at last 200) */
export function getRecentFills(): PaperFill[] {
  return state.fills.slice(-200);
}

/** Daily stats */
export function getDailyStats() {
  maybeRollDay();
  return { ...state.daily };
}

/** Open a new simulated position */
export function openPaperPosition(params: {
  symbol: string;
  side: Side;
  strike: number;
  expiry: string;
  contracts: number;
  entryPremium: number;
  stopFraction: number;
  takeProfitFraction?: number;
  trailStartFraction?: number;
  trailGivebackFraction?: number;
  breakevenArmFraction?: number;
  profitLockArmFraction?: number;
  profitLockProfitFraction?: number;
  /** Setup source bucket for the per-source scorecard. */
  setupSource?: "pullback" | "vwap" | "pattern-reversal" | "generic";
  /** Original setup title/tag for display. */
  setupTitle?: string;
  /** Real broker fill premium when a live execution reports one (else omit/null). */
  actualFillPremium?: number | null;
}): PaperPosition {
  maybeRollDay();
  const id = `paper-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
  const singleContract = params.contracts < 2;
  const tpFrac = params.takeProfitFraction ?? 0.40;
  const trailStartFrac = params.trailStartFraction ?? 0.25;
  const trailGiveback = params.trailGivebackFraction ?? 0.05;
  const breakevenArmFrac = params.breakevenArmFraction ?? 0.10;
  const profitLockArmFrac = params.profitLockArmFraction ?? 0.15;
  const profitLockProfitFrac = params.profitLockProfitFraction ?? 0.05;
  const pos: PaperPosition = {
    id,
    symbol: params.symbol,
    underlying: "SPY",
    side: params.side,
    strike: params.strike,
    expiry: params.expiry,
    contracts: params.contracts,
    originalContracts: params.contracts,
    partialsExecuted: [],
    partialRealizedPnl: 0,
    entryPremium: params.entryPremium,
    entryAt: new Date().toISOString(),
    stopPrice: round(params.entryPremium * (1 - params.stopFraction)),
    takeProfitPrice: round(params.entryPremium * (1 + tpFrac)),
    trailStartPrice: round(params.entryPremium * (1 + trailStartFrac)),
    trailGivebackFraction: trailGiveback,
    trailArmed: false,
    peakPremium: params.entryPremium,
    breakevenArmPrice: breakevenArmFrac > 0 ? round(params.entryPremium * (1 + breakevenArmFrac)) : 0,
    breakevenArmed: false,
    profitLockArmPrice: profitLockArmFrac > 0 ? round(params.entryPremium * (1 + profitLockArmFrac)) : 0,
    profitLockStopPrice: profitLockArmFrac > 0 ? round(params.entryPremium * (1 + profitLockProfitFrac)) : 0,
    profitLockArmed: false,
    singleContract,
    status: "open",
    setupSource: params.setupSource,
    setupTitle: params.setupTitle,
    modeledEntryPremium: params.entryPremium,
    actualFillPremium:
      typeof params.actualFillPremium === "number" && Number.isFinite(params.actualFillPremium)
        ? round(params.actualFillPremium)
        : null,
    entrySlippage:
      typeof params.actualFillPremium === "number" && Number.isFinite(params.actualFillPremium)
        ? round(params.actualFillPremium - params.entryPremium)
        : null,
  };

  const fill: PaperFill = {
    id: `fill-${Date.now()}`,
    positionId: id,
    action: "buy-to-open",
    contracts: params.contracts,
    premium: params.entryPremium,
    at: pos.entryAt,
    reason: "Signal triggered buy-to-open (paper)",
    simulated: true,
  };

  state.positions.push(pos);
  state.fills.push(fill);
  state.daily.tradesOpened += 1;
  persistIfConfigured();
  return pos;
}

/**
 * Adopt an existing LIVE broker position into local managed state so the exit
 * loop (hard stop / +35% arm / 5% give-back trail / flatten) can manage it
 * after a restart/redeploy that wiped local state.
 *
 * This does NOT place any order — it only reconstructs a ManagedPosition from
 * broker data. The caller is responsible for all live/auto/kill-switch guards
 * and for only passing same-day 0DTE long option positions.
 *
 * Trail arming: if currentMark >= entry × (1 + trailStartFraction) the trail is
 * armed immediately and peak seeded to max(currentMark, entry). Otherwise the
 * trail is disarmed and peak tracks max(entry, currentMark) so a later rise can
 * arm it and a subsequent give-back can exit.
 *
 * Idempotency / de-duplication:
 *   • If a position for the same symbol is already OPEN, return it unchanged.
 *   • If the broker IDENTITY (symbol + dateAcquired) has EVER been adopted this
 *     trading day — whether it is still managed, exit-pending, or already
 *     closed — it is NOT re-adopted. This is the critical guard: after the bot
 *     exits an adopted position the broker may keep reporting it (settlement
 *     lag), and without this check reconcile would re-adopt it every tick,
 *     producing duplicate closed positions, compounded realized loss, and
 *     repeated sell_to_close orders/events.
 *   • A genuinely NEW lot in the same symbol (different dateAcquired) has a
 *     different identity key and IS adoptable.
 *
 * The returned `adopted` flag is true only when a brand-new managed position was
 * created. `reason` explains a refusal so callers/status can classify it.
 */
export function adoptBrokerPosition(params: {
  symbol: string;
  side: Side;
  strike: number;
  expiry: string;
  contracts: number;
  entryPremium: number;
  currentMark: number;
  stopFraction: number;
  trailStartFraction: number;
  trailGivebackFraction: number;
  breakevenArmFraction?: number;
  profitLockArmFraction?: number;
  profitLockProfitFraction?: number;
  brokerDateAcquired?: string | null;
}): { position: PaperPosition | null; adopted: boolean; reason?: string } {
  maybeRollDay();

  const key = brokerAdoptionKey(params.symbol, params.brokerDateAcquired);
  const nowIso = new Date().toISOString();

  // De-dup by stable broker identity: once an identity has been adopted this
  // day (in any lifecycle state), never adopt it again.
  const prior = state.brokerAdoptions[key];
  if (prior) {
    if (prior.status === "managed" && prior.positionId) {
      const open = state.positions.find(
        (p) => p.id === prior.positionId && p.status === "open",
      );
      if (open) return { position: open, adopted: false, reason: "already-managed" };
    }
    // exit-pending or closed (or managed but local position gone) → do not
    // re-adopt. The broker is still reporting a position we already handled.
    prior.lastUpdatedAt = nowIso;
    persistIfConfigured();
    return { position: null, adopted: false, reason: prior.status };
  }

  // Never create a duplicate local position for a symbol already managed
  // (defensive — covers a managed position whose identity key drifted).
  const existing = state.positions.find(
    (p) => p.status === "open" && p.symbol === params.symbol,
  );
  if (existing) return { position: existing, adopted: false, reason: "already-managed" };

  const id = `adopted-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
  const entry = params.entryPremium;
  const trailStartPrice = round(entry * (1 + params.trailStartFraction));
  const armed = params.currentMark >= trailStartPrice;
  const peak = round(Math.max(entry, params.currentMark));
  // Breakeven protection works for adopted positions too when the peak (here the
  // best mark known at adoption) already reached the +breakeven threshold: the
  // stop is raised to entry immediately and never loosened afterward.
  const breakevenArmFrac = params.breakevenArmFraction ?? 0.10;
  const breakevenArmPrice = breakevenArmFrac > 0 ? round(entry * (1 + breakevenArmFrac)) : 0;
  const breakevenArmed = breakevenArmPrice > 0 && peak >= breakevenArmPrice;
  const profitLockArmFrac = params.profitLockArmFraction ?? 0.15;
  const profitLockProfitFrac = params.profitLockProfitFraction ?? 0.05;
  const profitLockArmPrice = profitLockArmFrac > 0 ? round(entry * (1 + profitLockArmFrac)) : 0;
  const profitLockStopPrice = profitLockArmFrac > 0 ? round(entry * (1 + profitLockProfitFrac)) : 0;
  const profitLockArmed = profitLockArmPrice > 0 && peak >= profitLockArmPrice;
  const baseStop = round(entry * (1 - params.stopFraction));
  // Never loosen: a breakeven/profit-lock-armed adopted position starts with its
  // stop raised to the highest applicable protected level (≥ the -stopFraction
  // hard stop). Profit-lock (+profit) is above breakeven (entry) when armed.
  let stopPrice = baseStop;
  if (breakevenArmed) stopPrice = Math.max(stopPrice, round(entry));
  if (profitLockArmed) stopPrice = Math.max(stopPrice, profitLockStopPrice);

  const pos: PaperPosition = {
    id,
    symbol: params.symbol,
    underlying: "SPY",
    side: params.side,
    strike: params.strike,
    expiry: params.expiry,
    contracts: params.contracts,
    entryPremium: entry,
    entryAt: params.brokerDateAcquired ?? new Date().toISOString(),
    stopPrice,
    takeProfitPrice: round(entry * (1 + params.trailStartFraction)),
    trailStartPrice,
    trailGivebackFraction: params.trailGivebackFraction,
    trailArmed: armed,
    peakPremium: peak,
    breakevenArmPrice,
    breakevenArmed,
    profitLockArmPrice,
    profitLockStopPrice,
    profitLockArmed,
    singleContract: params.contracts < 2,
    adoptedFromBroker: true,
    brokerDateAcquired: params.brokerDateAcquired ?? undefined,
    brokerKey: key,
    status: "open",
  };

  state.positions.push(pos);
  state.brokerAdoptions[key] = {
    key,
    symbol: params.symbol,
    dateAcquired: params.brokerDateAcquired ?? null,
    status: "managed",
    positionId: id,
    firstSeenAt: nowIso,
    lastUpdatedAt: nowIso,
  };
  persistIfConfigured();
  return { position: pos, adopted: true };
}

/**
 * Update the running peak premium for the give-back trailing stop and arm the
 * trail once the start threshold has been reached. Applies to single contracts
 * and to the runner of a multi-contract position. No-op for closed/missing
 * positions. Returns the updated position (or null).
 */
export function updateTrail(positionId: string, currentPremium: number): PaperPosition | null {
  const pos = state.positions.find((p) => p.id === positionId && p.status === "open");
  if (!pos) return null;
  if (currentPremium > pos.peakPremium) pos.peakPremium = round(currentPremium);
  if (!pos.trailArmed && currentPremium >= pos.trailStartPrice) pos.trailArmed = true;

  // Breakeven protection: once the position's PEAK (max favorable excursion) has
  // reached the +breakeven threshold, raise the stop to the entry premium. This
  // only ever RAISES the stop (Math.max), so it can never loosen an existing
  // tighter stop, and it persists even if price later falls back below the arm
  // level. The +trailStart give-back trail still supersedes it once armed.
  if (pos.breakevenArmPrice && pos.breakevenArmPrice > 0 && pos.peakPremium >= pos.breakevenArmPrice) {
    pos.breakevenArmed = true;
    const breakevenStop = round(pos.entryPremium);
    if (breakevenStop > pos.stopPrice) pos.stopPrice = breakevenStop;
  }

  // Profit-lock tier: a second protection step ABOVE breakeven. Once the PEAK
  // reaches the +profit-lock arm threshold (e.g. +15%), raise the stop to lock a
  // positive profit (e.g. +5%). Like breakeven this only ever RAISES the stop
  // (Math.max via the > guard) and persists if price later falls back. The
  // +trailStart give-back trail still supersedes it once the bigger winner arms.
  if (pos.profitLockArmPrice && pos.profitLockArmPrice > 0 && pos.peakPremium >= pos.profitLockArmPrice) {
    pos.profitLockArmed = true;
    const profitLockStop = pos.profitLockStopPrice ?? 0;
    if (profitLockStop > pos.stopPrice) pos.stopPrice = profitLockStop;
  }

  persistIfConfigured();
  return pos;
}

/** Close an open paper position */
export function closePaperPosition(
  positionId: string,
  closePremium: number,
  reason: string,
  actualExitFillPremium: number | null = null,
): PaperPosition | null {
  const pos = state.positions.find((p) => p.id === positionId && p.status === "open");
  if (!pos) return null;

  const pnl = round((closePremium - pos.entryPremium) * pos.contracts * 100);
  pos.status = "closed";
  pos.closeReason = reason;
  pos.closePremium = closePremium;
  pos.closeAt = new Date().toISOString();
  pos.pnl = pnl;

  // Exit-side fill/slippage tracking (Phase 1B). Reporting-only; P&L above is
  // unchanged (always entryPremium/closePremium based).
  pos.modeledExitPremium = closePremium;
  pos.actualExitFillPremium =
    typeof actualExitFillPremium === "number" && Number.isFinite(actualExitFillPremium)
      ? actualExitFillPremium
      : null;
  pos.exitSlippage =
    pos.actualExitFillPremium != null ? round(pos.actualExitFillPremium - closePremium) : null;
  const entrySlip = typeof pos.entrySlippage === "number" ? pos.entrySlippage : null;
  pos.totalSlippage =
    entrySlip != null || pos.exitSlippage != null
      ? round((entrySlip ?? 0) + (pos.exitSlippage ?? 0))
      : null;

  // Track gross loss on losers only — INFORMATIONAL. The daily-loss guard uses
  // NET realized P&L (getDailyLossSnapshot), not this figure.
  if (pnl < 0) {
    state.daily.grossLossToday = round(state.daily.grossLossToday + Math.abs(pnl));
  }

  // Same-direction hard-stop cooldown (#4): ONLY a hard-stop exit arms the
  // per-direction cooldown. Breakeven / profit-lock / trailing / flatten exits
  // do NOT, so a winner that trailed out never blocks the next same-side entry.
  if (classifyExitReason(reason) === "hardStop") {
    const ts = new Date(pos.closeAt).getTime();
    state.hardStopAt[pos.side] = ts;
    // Midday-chop limiter (#2): log every hard-stop timestamp per side. The gate
    // filters these to the CT window, so recording is unconditional and config-free.
    (state.middayChop.hardStops[pos.side] ??= []).push(ts);
  }

  // Mark the broker identity as terminally closed so reconciliation never
  // re-adopts (and never re-exits) it, even if the broker keeps reporting the
  // position due to settlement lag. This is what stops the duplicate
  // sell_to_close / compounded-loss loop for adopted positions.
  if (pos.brokerKey && state.brokerAdoptions[pos.brokerKey]) {
    state.brokerAdoptions[pos.brokerKey].status = "closed";
    state.brokerAdoptions[pos.brokerKey].lastUpdatedAt = pos.closeAt;
  }

  const fill: PaperFill = {
    id: `fill-${Date.now()}`,
    positionId,
    action: "sell-to-close",
    contracts: pos.contracts,
    premium: closePremium,
    at: pos.closeAt,
    reason: `${reason} (paper)`,
    simulated: true,
  };
  state.fills.push(fill);
  persistIfConfigured();
  return pos;
}

/**
 * Mark an adopted broker identity as "exit-pending": a live sell_to_close has
 * been submitted but we have NOT yet confirmed the broker dropped the position.
 * Prevents re-adoption/re-exit on subsequent ticks while the order settles.
 * No-op when the symbol/identity isn't a tracked adoption.
 */
export function markExitPending(positionId: string): void {
  const pos = state.positions.find((p) => p.id === positionId);
  if (!pos?.brokerKey) return;
  const rec = state.brokerAdoptions[pos.brokerKey];
  if (rec && rec.status === "managed") {
    rec.status = "exit-pending";
    rec.lastUpdatedAt = new Date().toISOString();
    persistIfConfigured();
  }
}

/** Read-only view of broker-adoption identities (for status/visibility). */
export function getBrokerAdoptions(): BrokerAdoptionRecord[] {
  maybeRollDay();
  return Object.values(state.brokerAdoptions);
}

export interface BotPnlSummary {
  /** Realized P&L (USD) across all closed bot-tracked positions. */
  realizedPnl: number;
  /** Realized P&L for closed positions opened today (USD). */
  realizedPnlToday: number;
  /**
   * Unrealized P&L (USD) on open positions, valued at supplied marks. Null when
   * no open position has a usable mark (so the UI can show "unavailable").
   */
  unrealizedPnl: number | null;
  /** Count of currently open bot-tracked positions. */
  openPositionCount: number;
  /** How many open positions had a usable mark for the unrealized figure. */
  markedPositionCount: number;
  /** True when at least one open position lacked a mark (unrealized is partial). */
  unrealizedPartial: boolean;
  /** realizedPnl + unrealizedPnl when computable, else realizedPnl. */
  totalPnl: number;
}

/**
 * Compute bot-managed P&L from locally tracked paper/live positions.
 *
 * Realized P&L is the sum of `pnl` on closed positions (already in USD, signed).
 * Unrealized P&L values each open position at `marks[positionId]` (per-contract
 * premium); positions without a mark are excluded and flagged as partial. When
 * no open position has a mark, unrealizedPnl is null (UI shows "unavailable").
 *
 * Local tracking is the source of truth for bot-managed P&L; it is independent
 * of the broker account balance and may diverge from real fills.
 */
export function computeBotPnl(marks?: Map<string, number>): BotPnlSummary {
  maybeRollDay();
  const today = todayStr();

  let realizedPnl = 0;
  let realizedPnlToday = 0;
  for (const p of state.positions) {
    if (p.status !== "closed" || typeof p.pnl !== "number") continue;
    realizedPnl += p.pnl;
    if (p.entryAt.slice(0, 10) === today) realizedPnlToday += p.pnl;
  }

  const open = state.positions.filter((p) => p.status === "open");
  let unrealized = 0;
  let markedPositionCount = 0;
  for (const p of open) {
    const mark = marks?.get(p.id);
    if (mark === undefined || !Number.isFinite(mark)) continue;
    unrealized += (mark - p.entryPremium) * p.contracts * 100;
    markedPositionCount += 1;
  }

  const hasUnrealized = markedPositionCount > 0;
  const unrealizedPnl = hasUnrealized ? round(unrealized) : null;

  return {
    realizedPnl: round(realizedPnl),
    realizedPnlToday: round(realizedPnlToday),
    unrealizedPnl,
    openPositionCount: open.length,
    markedPositionCount,
    unrealizedPartial: hasUnrealized && markedPositionCount < open.length,
    totalPnl: round(realizedPnl + (unrealizedPnl ?? 0)),
  };
}

/**
 * Canonical exit-reason buckets for the daily scorecard. Derived from the
 * free-text closeReason string written by evaluatePosition (riskManager) and
 * the manual/auto close paths, so the dashboard can show WHY trades closed
 * without coupling the UI to exact reason wording.
 *
 *   • hardStop      — "Stop loss: …" (the -stopLossFraction hard stop)
 *   • breakevenStop — "Breakeven stop: …" (stop raised to entry after +BE MFE)
 *   • profitLockStop— "Profit-lock stop: …" (stop raised to +profit after +PL MFE)
 *   • trailingStop  — "Trailing stop: …" (give-back exit on an armed winner)
 *   • runnerProtectionStop — "Runner-protection stop: …" (Phase 4 locked floor after big MFE)
 *   • timeInTradeStop      — "Time-in-trade stop: …" (Phase 4 stale-entry exit/tighten)
 *   • hardFlatten   — "Hard flatten: …" / auto-flatten near the close/cutoff
 *   • manualOther   — manual API closes and anything else not matched above
 */
export type ExitReasonBucket =
  | "hardStop"
  | "breakevenStop"
  | "profitLockStop"
  | "trailingStop"
  | "runnerProtectionStop"
  | "timeInTradeStop"
  | "hardFlatten"
  | "manualOther";

/**
 * Classify a closeReason string into a canonical bucket. Matching is done on
 * stable prefixes/keywords that evaluatePosition (riskManager) emits. Order
 * matters: breakeven is checked before the generic hard stop because the
 * breakeven reason also closes at/under the stop price.
 */
export function classifyExitReason(reason: string | undefined): ExitReasonBucket {
  const r = (reason ?? "").toLowerCase();
  if (!r) return "manualOther";
  if (r.includes("runner-protection")) return "runnerProtectionStop";
  if (r.includes("time-in-trade")) return "timeInTradeStop";
  if (r.includes("profit-lock")) return "profitLockStop";
  if (r.includes("breakeven")) return "breakevenStop";
  if (r.includes("trailing stop")) return "trailingStop";
  if (r.includes("hard flatten") || r.includes("flatten") || r.includes("cutoff")) return "hardFlatten";
  if (r.includes("stop loss") || r.startsWith("stop")) return "hardStop";
  return "manualOther";
}

export interface DailyScorecard {
  date: string;
  /** NET realized P&L (USD) on closed positions opened today (winners net losers). */
  realizedPnlToday: number;
  /** Closed trades opened today. */
  tradeCount: number;
  wins: number;
  losses: number;
  /** Closed today with exactly $0 P&L (scratch). Not counted as win or loss. */
  scratches: number;
  /** wins / (wins + losses), 0..1. 0 when no decided trades. */
  winRate: number;
  /** Average winner P&L (USD, positive) over winning trades; 0 when none. */
  avgWinner: number;
  /** Average loser P&L (USD, negative) over losing trades; 0 when none. */
  avgLoser: number;
  /** Largest single-trade P&L today (USD); 0 when no closed trades. */
  bestTrade: number;
  /** Smallest single-trade P&L today (USD); 0 when no closed trades. */
  worstTrade: number;
  /** Currently open tracked positions (any entry date). */
  openPositionCount: number;
  /** Total option contracts traded today (sum of contracts on trades opened today, open + closed). */
  contractsTraded: number;
  /** Unrealized P&L (USD) on open positions valued at supplied marks; null when no mark. */
  unrealizedPnl: number | null;
  /** How many open positions had a usable mark for the unrealized figure. */
  markedPositionCount: number;
  /** True when at least one open position lacked a mark (unrealized is partial). */
  unrealizedPartial: boolean;
  /** Counts of closed trades today by canonical exit-reason bucket. */
  exitReasons: Record<ExitReasonBucket, number>;
  /** Counts of trades opened today by entry contract size (e.g. {"2":1,"3":0,"4":3}). */
  sizingDistribution: Record<string, number>;
}

/**
 * Compute the dashboard daily scorecard for the current trading day from
 * locally tracked positions. Read-only: never contacts a broker and never
 * mutates state. Unrealized P&L mirrors computeBotPnl (open positions valued at
 * supplied marks; null when none have a mark).
 *
 * "Today" is matched on entryAt date (positions opened today). Realized figures
 * count closed positions opened today; sizing distribution and contractsTraded
 * count every position opened today (open + closed) so the operator can verify
 * the 4/3/2 sizing ladder regardless of whether a trade has closed yet.
 */
export function computeDailyScorecard(marks?: Map<string, number>): DailyScorecard {
  maybeRollDay();
  const today = todayStr();

  const exitReasons: Record<ExitReasonBucket, number> = {
    hardStop: 0,
    breakevenStop: 0,
    profitLockStop: 0,
    trailingStop: 0,
    runnerProtectionStop: 0,
    timeInTradeStop: 0,
    hardFlatten: 0,
    manualOther: 0,
  };
  const sizingDistribution: Record<string, number> = {};

  let realizedPnlToday = 0;
  let tradeCount = 0;
  let wins = 0;
  let losses = 0;
  let scratches = 0;
  let winnerSum = 0;
  let loserSum = 0;
  let bestTrade = 0;
  let worstTrade = 0;
  let contractsTraded = 0;

  for (const p of state.positions) {
    const openedToday = p.entryAt.slice(0, 10) === today;
    if (!openedToday) continue;

    // Sizing distribution + total contracts cover every position opened today,
    // whether still open or already closed, so 4/3/2 behavior is verifiable.
    const sizeKey = String(p.contracts);
    sizingDistribution[sizeKey] = (sizingDistribution[sizeKey] ?? 0) + 1;
    contractsTraded += p.contracts;

    if (p.status !== "closed" || typeof p.pnl !== "number") continue;

    tradeCount += 1;
    realizedPnlToday += p.pnl;
    exitReasons[classifyExitReason(p.closeReason)] += 1;

    if (p.pnl > 0) {
      wins += 1;
      winnerSum += p.pnl;
    } else if (p.pnl < 0) {
      losses += 1;
      loserSum += p.pnl;
    } else {
      scratches += 1;
    }

    if (tradeCount === 1) {
      bestTrade = p.pnl;
      worstTrade = p.pnl;
    } else {
      if (p.pnl > bestTrade) bestTrade = p.pnl;
      if (p.pnl < worstTrade) worstTrade = p.pnl;
    }
  }

  const open = state.positions.filter((p) => p.status === "open");
  let unrealized = 0;
  let markedPositionCount = 0;
  for (const p of open) {
    const mark = marks?.get(p.id);
    if (mark === undefined || !Number.isFinite(mark)) continue;
    unrealized += (mark - p.entryPremium) * p.contracts * 100;
    markedPositionCount += 1;
  }
  const hasUnrealized = markedPositionCount > 0;

  const decided = wins + losses;

  return {
    date: today,
    realizedPnlToday: round(realizedPnlToday),
    tradeCount,
    wins,
    losses,
    scratches,
    winRate: decided > 0 ? round(wins / decided, 4) : 0,
    avgWinner: wins > 0 ? round(winnerSum / wins) : 0,
    avgLoser: losses > 0 ? round(loserSum / losses) : 0,
    bestTrade: round(bestTrade),
    worstTrade: round(worstTrade),
    openPositionCount: open.length,
    contractsTraded,
    unrealizedPnl: hasUnrealized ? round(unrealized) : null,
    markedPositionCount,
    unrealizedPartial: hasUnrealized && markedPositionCount < open.length,
    exitReasons,
    sizingDistribution,
  };
}

/** Per-setup-source performance row for the live scorecard. */
export interface SourceScorecardRow {
  /** Source bucket: "pullback" | "vwap" | "generic" | "unknown". */
  source: string;
  trades: number;
  wins: number;
  losses: number;
  scratches: number;
  winRate: number;
  netPnl: number;
  avgWin: number;
  avgLoss: number;
  /** gross wins / |gross losses|; null when there are no losses. */
  profitFactor: number | null;
  /** Counts of closed trades by exit-reason bucket. */
  exitReasons: Record<ExitReasonBucket, number>;
  openPositions: number;
  /**
   * Fill-quality aggregates (Phase 1B). Averaged over positions that report an
   * actual fill on that side; null when none do (never 0-as-unknown). Reporting-
   * only — these never affect netPnl. modelVsActualPnlDelta is the summed
   * total-slippage P&L impact (Σ totalSlippage × contracts × 100) where known.
   */
  avgEntrySlippage: number | null;
  avgExitSlippage: number | null;
  totalSlippage: number | null;
  modelVsActualPnlDelta: number | null;
}

/**
 * Per-setup-source live scorecard for the current trading day. Aggregates the
 * same locally-tracked closed positions as computeDailyScorecard but grouped by
 * setupSource (pullback / vwap / generic / unknown). Read-only; never mutates
 * state or contacts a broker. Positions opened before this feature (no
 * setupSource) fall into the "unknown" bucket.
 */
export function computeSourceScorecards(): SourceScorecardRow[] {
  maybeRollDay();
  const today = todayStr();

  const rows = new Map<string, SourceScorecardRow>();
  const winSum = new Map<string, number>();
  const lossSum = new Map<string, number>();
  const entrySlipSum = new Map<string, { sum: number; n: number }>();
  const exitSlipSum = new Map<string, { sum: number; n: number }>();
  const totalSlipPnl = new Map<string, { sum: number; n: number }>();

  const ensure = (src: string): SourceScorecardRow => {
    let row = rows.get(src);
    if (!row) {
      row = {
        source: src,
        trades: 0,
        wins: 0,
        losses: 0,
        scratches: 0,
        winRate: 0,
        netPnl: 0,
        avgWin: 0,
        avgLoss: 0,
        profitFactor: null,
        exitReasons: {
          hardStop: 0,
          breakevenStop: 0,
          profitLockStop: 0,
          trailingStop: 0,
          runnerProtectionStop: 0,
          timeInTradeStop: 0,
          hardFlatten: 0,
          manualOther: 0,
        },
        openPositions: 0,
        avgEntrySlippage: null,
        avgExitSlippage: null,
        totalSlippage: null,
        modelVsActualPnlDelta: null,
      };
      rows.set(src, row);
      winSum.set(src, 0);
      lossSum.set(src, 0);
      entrySlipSum.set(src, { sum: 0, n: 0 });
      exitSlipSum.set(src, { sum: 0, n: 0 });
      totalSlipPnl.set(src, { sum: 0, n: 0 });
    }
    return row;
  };

  for (const p of state.positions) {
    if (p.entryAt.slice(0, 10) !== today) continue;
    const src = p.setupSource ?? "unknown";
    const row = ensure(src);

    if (p.status === "open") {
      row.openPositions += 1;
      continue;
    }
    if (p.status !== "closed" || typeof p.pnl !== "number") continue;

    row.trades += 1;
    row.netPnl = round(row.netPnl + p.pnl);
    row.exitReasons[classifyExitReason(p.closeReason)] += 1;

    if (typeof p.entrySlippage === "number" && Number.isFinite(p.entrySlippage)) {
      const e = entrySlipSum.get(src)!;
      e.sum += p.entrySlippage;
      e.n += 1;
    }
    if (typeof p.exitSlippage === "number" && Number.isFinite(p.exitSlippage)) {
      const e = exitSlipSum.get(src)!;
      e.sum += p.exitSlippage;
      e.n += 1;
    }
    if (typeof p.totalSlippage === "number" && Number.isFinite(p.totalSlippage)) {
      const e = totalSlipPnl.get(src)!;
      e.sum += p.totalSlippage * p.contracts * 100;
      e.n += 1;
    }
    if (p.pnl > 0) {
      row.wins += 1;
      winSum.set(src, (winSum.get(src) ?? 0) + p.pnl);
    } else if (p.pnl < 0) {
      row.losses += 1;
      lossSum.set(src, (lossSum.get(src) ?? 0) + p.pnl);
    } else {
      row.scratches += 1;
    }
  }

  for (const [src, row] of Array.from(rows.entries())) {
    const decided = row.wins + row.losses;
    row.winRate = decided > 0 ? round(row.wins / decided, 4) : 0;
    const gw = winSum.get(src) ?? 0;
    const gl = lossSum.get(src) ?? 0;
    row.avgWin = row.wins > 0 ? round(gw / row.wins) : 0;
    row.avgLoss = row.losses > 0 ? round(gl / row.losses) : 0;
    row.profitFactor = gl < 0 ? round(gw / Math.abs(gl), 2) : null;

    const es = entrySlipSum.get(src)!;
    const xs = exitSlipSum.get(src)!;
    const tp = totalSlipPnl.get(src)!;
    row.avgEntrySlippage = es.n > 0 ? round(es.sum / es.n, 4) : null;
    row.avgExitSlippage = xs.n > 0 ? round(xs.sum / xs.n, 4) : null;
    row.totalSlippage =
      es.n > 0 || xs.n > 0 ? round((es.sum + xs.sum), 4) : null;
    row.modelVsActualPnlDelta = tp.n > 0 ? round(tp.sum) : null;
  }

  // Stable ordering: structured sources first, then generic, then unknown.
  const order: Record<string, number> = { pullback: 0, vwap: 1, generic: 2, unknown: 3 };
  return Array.from(rows.values()).sort(
    (a, b) => (order[a.source] ?? 9) - (order[b.source] ?? 9),
  );
}

/** Source used for the day's loss figure that drives the daily-loss guard. */
export type DailyLossSource = "broker-day-pnl" | "local-net-realized";

export interface DailyLossSnapshot {
  date: string;
  tradesOpened: number;
  /**
   * NET realized P&L for closed positions opened today (USD, signed; winners
   * net against losers). De-duplicated per adopted broker identity because each
   * identity is closed exactly once (see closePaperPosition / adoptBrokerPosition).
   * This is the figure the daily-loss guard is built on.
   */
  netRealizedPnlToday: number;
  /**
   * USD of net realized LOSS consumed against maxDailyLoss today:
   * max(0, -loss source). 0 when the day is net flat or net positive. The guard
   * blocks new entries when this reaches maxDailyLoss.
   */
  dailyLossUsed: number;
  /**
   * INFORMATIONAL: gross USD lost on losing trades only (winners excluded).
   * Always >= dailyLossUsed because it ignores offsetting winners. Surfaced so a
   * dashboard can show "lost on losers" without confusing it for the day's P&L.
   */
  grossLossToday: number;
  /** Which figure netRealizedPnlToday/dailyLossUsed was derived from. */
  source: DailyLossSource;
}

/**
 * Compute the day's loss snapshot that drives the daily-loss guard.
 *
 * The guard is based on NET realized P&L for the day — losers offset by winners
 * — NOT the gross sum of losing trades. Gross loss (state.daily.grossLossToday)
 * is retained only as an informational metric.
 *
 * Source selection:
 *   • If a live broker DAY P&L is supplied AND it is a finite number, use it as
 *     the day's realized result (broker is the source of truth for real money).
 *     The caller must pass ONLY a real day P&L (e.g. Tradier balances.day_pl) —
 *     never an all-time/total P&L and never a null/stale field. When the broker
 *     day figure is null/unavailable the caller should omit it.
 *   • Otherwise fall back to the local de-duplicated net realized P&L from
 *     closed positions opened today.
 *
 * dailyLossUsed = max(0, -netRealizedPnlToday). A net-positive or flat day uses 0.
 */
export function getDailyLossSnapshot(brokerDayPnl?: number | null): DailyLossSnapshot {
  maybeRollDay();
  const today = todayStr();

  let localNet = 0;
  for (const p of state.positions) {
    if (p.status !== "closed" || typeof p.pnl !== "number") continue;
    if (p.entryAt.slice(0, 10) === today) localNet += p.pnl;
  }
  localNet = round(localNet);

  const brokerUsable = typeof brokerDayPnl === "number" && Number.isFinite(brokerDayPnl);
  const netRealizedPnlToday = brokerUsable ? round(brokerDayPnl as number) : localNet;
  const source: DailyLossSource = brokerUsable ? "broker-day-pnl" : "local-net-realized";

  return {
    date: state.daily.date,
    tradesOpened: state.daily.tradesOpened,
    netRealizedPnlToday,
    dailyLossUsed: round(Math.max(0, -netRealizedPnlToday)),
    grossLossToday: round(state.daily.grossLossToday),
    source,
  };
}

/**
 * Same-direction hard-stop cooldown snapshot (#4) for a candidate entry side.
 *
 * Returns whether a fresh entry on `side` is currently blocked by a recent
 * HARD STOP on the SAME side, plus the seconds remaining. cooldownSec <= 0
 * disables the gate (always allowed). Opposite-direction entries are never
 * blocked by this — the caller asks per candidate side.
 */
export function getHardStopCooldown(
  side: Side,
  cooldownSec: number,
  now: Date = new Date(),
): { blocked: boolean; remainingSec: number; lastHardStopAt: number | null } {
  maybeRollDay();
  const last = state.hardStopAt[side] ?? null;
  if (cooldownSec <= 0 || last == null) {
    return { blocked: false, remainingSec: 0, lastHardStopAt: last };
  }
  const elapsedSec = (now.getTime() - last) / 1000;
  const remainingSec = Math.max(0, Math.ceil(cooldownSec - elapsedSec));
  return { blocked: remainingSec > 0, remainingSec, lastHardStopAt: last };
}

/**
 * Record a HARD STOP exit time for `side` directly (test/seam helper). The
 * normal path records this inside closePaperPosition when the reason classifies
 * as a hard stop; this lets callers/tests seed the cooldown deterministically.
 */
export function recordHardStop(side: Side, at: Date = new Date()): void {
  maybeRollDay();
  const ts = at.getTime();
  state.hardStopAt[side] = ts;
  (state.middayChop.hardStops[side] ??= []).push(ts);
  persistIfConfigured();
}

// ─── Midday chop limiter accessors (pure reads + explicit seam writers) ─────────

/** Count of `side` hard stops recorded at/after `sinceMs` (and at/before `now`). */
export function getMiddayHardStopCount(
  side: Side,
  sinceMs: number,
  now: Date = new Date(),
): number {
  maybeRollDay();
  const list = state.middayChop.hardStops[side] ?? [];
  const upto = now.getTime();
  return list.filter((t) => t >= sinceMs && t <= upto).length;
}

/** Epoch-ms of the most recent `side` hard stop, or null when none recorded today. */
export function getMostRecentMiddayHardStop(side: Side): number | null {
  maybeRollDay();
  const list = state.middayChop.hardStops[side] ?? [];
  return list.length ? list[list.length - 1] : null;
}

/** In-window `side` entry zones recorded at/after `sinceMs`. */
export function getMiddayEntryZones(
  side: Side,
  sinceMs: number,
): Array<{ at: number; spot: number }> {
  maybeRollDay();
  const list = state.middayChop.entryZones[side] ?? [];
  return list.filter((z) => z.at >= sinceMs);
}

/** Record a midday entry's price zone for repeat-zone detection (#4). */
export function recordMiddayEntryZone(
  side: Side,
  spot: number,
  at: Date = new Date(),
): void {
  if (!Number.isFinite(spot)) return;
  maybeRollDay();
  (state.middayChop.entryZones[side] ??= []).push({ at: at.getTime(), spot });
  persistIfConfigured();
}

/** Seed a midday hard-stop timestamp directly (test seam). */
export function recordMiddayHardStop(side: Side, at: Date = new Date()): void {
  maybeRollDay();
  (state.middayChop.hardStops[side] ??= []).push(at.getTime());
  persistIfConfigured();
}

// ─── Phase 4: contract-aware partial-exit PLANNING (paper/report-only) ──────────

export interface PartialExitTrim {
  /** Number of contracts to trim at this tier. */
  contracts: number;
  /** Profit fraction (e.g. 0.25 = +25%) at which this trim is planned. */
  atProfitFraction: number;
  /** Premium level the trim targets (entry × (1 + atProfitFraction)). */
  atPremium: number;
  /** Whether this tier's premium has already been reached (peak ≥ atPremium). */
  reached: boolean;
}

export interface PartialExitPlan {
  /** Total contracts the plan covers (= position size). */
  contracts: number;
  /** Planned trim tiers (may be empty for a single contract). */
  trims: PartialExitTrim[];
  /** Contracts left to run on the give-back trail after all trims. */
  runnerContracts: number;
  /** True when this is planning/report-only (no live partial orders placed). */
  planningOnly: true;
  /** Human-readable summary. */
  reason: string;
}

/**
 * Build a contract-aware partial-exit PLAN for a position. This is PLANNING /
 * REPORTING ONLY — it never places a partial close order and never changes the
 * runner exit logic in evaluatePosition. The live/paper exit path is unchanged:
 * the full position still runs on the give-back trail. The plan is surfaced for
 * visibility and as the foundation for a future safe partial-execution feature.
 *
 * Ladder (integrates with the +25% trail-arm runner — runners use the trail):
 *   • 4 contracts: trim 1 @ +25%, trim 1 @ +50%, trail 2
 *   • 3 contracts: trim 1 @ +30%, trail 2
 *   • 2 contracts: trim 1 @ +35%, trail 1
 *   • 1 contract:  NO trim-to-zero — trail only (runnerContracts = 1)
 *
 * `peakPremium` (optional) marks which tiers have already been reached. Pure.
 */
export function computePartialExitPlan(
  contracts: number,
  entryPremium: number,
  peakPremium?: number,
): PartialExitPlan {
  const peak = typeof peakPremium === "number" && Number.isFinite(peakPremium) ? peakPremium : entryPremium;
  const mkTrim = (qty: number, frac: number): PartialExitTrim => {
    const atPremium = round(entryPremium * (1 + frac));
    return { contracts: qty, atProfitFraction: frac, atPremium, reached: peak >= atPremium };
  };

  if (!(contracts >= 1) || !(entryPremium > 0)) {
    return { contracts: Math.max(0, contracts), trims: [], runnerContracts: Math.max(0, contracts), planningOnly: true, reason: "Invalid size/premium — no partial plan" };
  }

  if (contracts >= 4) {
    const trims = [mkTrim(1, 0.25), mkTrim(1, 0.50)];
    const runner = contracts - 2;
    return { contracts, trims, runnerContracts: runner, planningOnly: true,
      reason: `Plan (${contracts}): trim 1 @ +25%, trim 1 @ +50%, trail ${runner}` };
  }
  if (contracts === 3) {
    const trims = [mkTrim(1, 0.30)];
    return { contracts, trims, runnerContracts: 2, planningOnly: true,
      reason: "Plan (3): trim 1 @ +30%, trail 2" };
  }
  if (contracts === 2) {
    const trims = [mkTrim(1, 0.35)];
    return { contracts, trims, runnerContracts: 1, planningOnly: true,
      reason: "Plan (2): trim 1 @ +35%, trail 1" };
  }
  // Single contract: never trim to zero — trail only.
  return { contracts: 1, trims: [], runnerContracts: 1, planningOnly: true,
    reason: "Plan (1): no trim (single contract) — trail only" };
}

// ─── Phase 4: partial-exit EXECUTION selection + booking ────────────────────────

export interface PartialTrimDecision {
  /** The trim tier to execute now (null when none is due). */
  trim: PartialExitTrim | null;
  /** Why no trim is due, for logging/visibility. */
  reason: string;
}

/**
 * Decide which single partial-trim tier (if any) should execute right now for a
 * position, given its current peak and the tiers already executed. PURE — does
 * not mutate. Selection rules (all enforced here so the live path stays trivial):
 *  • Single-contract / runner of size ≤1 → never trim (no trim-to-zero).
 *  • A tier is eligible only when peak ≥ its atPremium (tier reached) AND it has
 *    not already executed (idempotency via executedFractions).
 *  • Trimming this tier must leave ≥1 runner contract (never trims the runner away).
 *  • Returns the LOWEST-fraction eligible tier so tiers fire in order, one/tick.
 */
export function nextPartialTrim(
  plan: PartialExitPlan,
  remainingContracts: number,
  peakPremium: number,
  executedFractions: number[] = [],
): PartialTrimDecision {
  if (!(remainingContracts >= 2)) {
    return { trim: null, reason: "no trim — single contract / runner (trail only)" };
  }
  const done = new Set(executedFractions);
  const eligible = plan.trims
    .filter((t) => t.contracts >= 1 && !done.has(t.atProfitFraction) && peakPremium >= t.atPremium)
    .sort((a, b) => a.atProfitFraction - b.atProfitFraction);
  for (const t of eligible) {
    // Never trim the last contract away: leave at least 1 runner.
    if (remainingContracts - t.contracts >= 1) {
      return { trim: t, reason: `trim ${t.contracts} @ +${Math.round(t.atProfitFraction * 100)}%` };
    }
  }
  return { trim: null, reason: "no trim tier due" };
}

/**
 * Book a partial trim against an OPEN position: reduce its contract count by
 * `trimContracts`, record the tier fraction as executed (idempotency), and add a
 * paper fill + realized partial P&L. Does NOT close the position — the runner
 * keeps managing on the existing trail/stop. Refuses to over-trim (leaves ≥1
 * runner) and refuses to re-book a tier already executed. Returns the updated
 * position, or null when the trim is rejected (caller must NOT have sent a live
 * order in that case). This is the local mirror of a live partial sell_to_close;
 * the caller is responsible for actually placing the broker order first when live.
 */
export function trimPaperPosition(
  positionId: string,
  trimContracts: number,
  atProfitFraction: number,
  premium: number,
  reason: string,
): PaperPosition | null {
  const pos = state.positions.find((p) => p.id === positionId && p.status === "open");
  if (!pos) return null;
  const qty = Math.floor(trimContracts);
  // Validate: integer ≥1, leaves ≥1 runner, tier not already executed.
  if (!(qty >= 1) || !(pos.contracts - qty >= 1)) return null;
  const executed = pos.partialsExecuted ?? [];
  if (executed.includes(atProfitFraction)) return null;

  if (pos.originalContracts == null) pos.originalContracts = pos.contracts;
  pos.contracts -= qty;
  pos.partialsExecuted = [...executed, atProfitFraction];
  const realized = round((premium - pos.entryPremium) * qty * 100);
  pos.partialRealizedPnl = round((pos.partialRealizedPnl ?? 0) + realized);

  if (realized < 0) {
    state.daily.grossLossToday = round(state.daily.grossLossToday + Math.abs(realized));
  }

  state.fills.push({
    id: `fill-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
    positionId,
    action: "sell-to-close",
    contracts: qty,
    premium,
    at: new Date().toISOString(),
    reason: `partial ${reason} (paper)`,
    simulated: true,
  });
  persistIfConfigured();
  return pos;
}

/** Reset all paper state (for testing) */
export function resetPaperState() {
  state = freshState();
  persistIfConfigured();
}

function round(v: number, dp = 2) {
  const f = 10 ** dp;
  return Math.round(v * f) / f;
}
