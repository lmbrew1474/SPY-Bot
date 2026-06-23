/**
 * Bot configuration — all values sourced from environment variables with
 * conservative defaults. No secrets are hardcoded.
 *
 * ═══════════════════════════════════════════════════════════════════════════════
 *  LIVE TRADING BOT — SPY 0DTE OPTIONS VIA TRADIER
 * ═══════════════════════════════════════════════════════════════════════════════
 *
 * This bot is designed for LIVE trading of SPY 0DTE options through Tradier.
 * Paper/simulation mode exists only as a safe fallback for testing.
 *
 * ─── LIVE TRADING GUARD (NON-NEGOTIABLE) ────────────────────────────────────
 * Real orders are BLOCKED until ALL of the following are present:
 *
 *   1. TRADIER_ENABLE_LIVE_TRADING=true     ← explicit opt-in env var
 *   2. TRADIER_ACCOUNT_ID=<your account id> ← real brokerage account
 *   3. TRADIER_TOKEN=<your API token>        ← real Tradier Bearer token
 *   4. { confirmLiveOrder: true }            ← per-request body field
 *
 * Missing any one of these → order is REJECTED before any network call.
 *
 * This design prevents accidental or unauthorized live orders during
 * development, CI, or misconfigured deploys.
 * ─────────────────────────────────────────────────────────────────────────────
 *
 * Required env vars for live mode:
 *   TRADIER_ENABLE_LIVE_TRADING=true
 *   TRADIER_ACCOUNT_ID=<account id>
 *   TRADIER_TOKEN=<API token>
 *
 * Optional tuning env vars (all have safe defaults):
 *   BOT_PREFERRED_CONTRACTS_PER_TRADE default: 4  (try to buy 4 contracts when
 *                                                 cash/buying power allows it)
 *   BOT_MIN_CONTRACTS_PER_TRADE   default: 3  (hard minimum fallback — if 4 is
 *                                              not affordable, fall back to
 *                                              3 contracts; if even 3 is not
 *                                              affordable, the entry is skipped)
 *   BOT_MAX_CONTRACTS_PER_TRADE   default: 0  (0 or -1 = NO explicit cap; when
 *                                              finite and >= 1 it caps qty)
 *   BOT_MAX_OPEN_POSITIONS        default: 0  (0 or -1 = UNLIMITED)
 *   BOT_MAX_TRADES_PER_DAY        default: 0  (0 or -1 = UNLIMITED)
 *   BOT_MAX_DAILY_LOSS            default: 600 (USD — max NET realized loss per day)
 *   BOT_STOP_LOSS_FRACTION        default: 0.20  (20% of premium — hard stop
 *                                                tuned for a small $1.3k account)
 *   BOT_REGIME_AWARE_STOP_ENABLED default: false (when true, the stop fraction
 *                                                baked in at entry is chosen by
 *                                                regime: trend=wider, chop=tighter)
 *   BOT_TREND_STOP_LOSS_FRACTION  default: 0.25  (used in TREND_UP/TREND_DOWN when
 *                                                regime-aware stop is enabled)
 *   BOT_CHOP_STOP_LOSS_FRACTION   default: 0.20  (used in RANGE_CHOP/unknown when
 *                                                regime-aware stop is enabled)
 *   BOT_TRIM1_FRACTION            DEPRECATED / unused for exits. The +30% trim
 *                                 was removed because it contradicted the
 *                                 trailing runner. Retained only so the env var
 *                                 still parses. Default: 0.30.
 *   BOT_TRIM2_FRACTION            DEPRECATED / unused for exits. The +60% trim
 *                                 was removed for the same reason. Retained only
 *                                 for back-compat parsing. Default: 0.60.
 *
 * ─── RISK PROFILE: FULL-POSITION RUNNER EXIT (ALL SIZES) ────────────────────
 * Every position — single OR multiple contracts — uses the SAME no-trim exit.
 * There is no partial trim ladder: the full position runs together and exits
 * only on the hard stop, the trailing stop, or a flatten/invalidation. Instead
 * of taking fixed profit, a winner is allowed to RUN: a give-back trailing stop
 * arms at +25% profit and then exits the full remaining size only when the
 * premium drops 5% from its post-arm peak. There is NO fixed full take-profit —
 * +25% only ARMS the trail; the winner can run well beyond it. The hard -20%
 * stop stays in force until the trade first reaches +25% and arms the trail.
 *
 *   BOT_BREAKEVEN_ARM_FRACTION    default: 0.10  (once +10% up, raise the stop to
 *                                                entry/breakeven — shrinks the
 *                                                0 → +25% dead zone; only RAISES
 *                                                the stop, never loosens it; <=0
 *                                                disables breakeven protection)
 *   BOT_TRAIL_START_FRACTION      default: 0.25  (arm the trail once +25% up)
 *   BOT_TRAIL_GIVEBACK_FRACTION   default: 0.05  (exit if it gives back 5% of
 *                                                the peak premium after arming)
 *   BOT_TAKE_PROFIT_FRACTION      DEPRECATED / unused for exits. Retained only
 *                                 for backward-compatible config parsing; the
 *                                 single-contract fixed take-profit was removed
 *                                 in favor of the +35% arm / 5% give-back trail.
 *   BOT_MAX_LOSS_PER_TRADE        default: 100   (USD; retained for reporting only.
 *                                                NO LONGER blocks or downsizes an
 *                                                entry — the premium-based hard
 *                                                stop (-20%) is the per-trade risk
 *                                                control. Kept so the projected
 *                                                stop-loss can still be surfaced.)
 *   BOT_ACCOUNT_START_BALANCE     default: 1326.24 (USD; used for sizing/backtest
 *                                                when no live Tradier balance.)
 *   BOT_MIN_OPTION_PREMIUM        default: 0.15  (skip/review entries whose mid
 *                                                premium is below $0.15/share)
 *   BOT_MAX_SPREAD_PCT            default: 0.30  (skip/review entries whose
 *                                                (ask−bid)/mid exceeds 30%)
 *
 * ─── CONTRACT SPREAD/LIQUIDITY FILTER (Phase 1B) ────────────────────────────
 * A post-selection, pre-entry quote-quality gate, SEPARATE from BOT_MAX_SPREAD_PCT
 * above. It validates the selected contract's bid/spread/depth. Mode-aware so
 * price-only/synthetic backtests are not broken when depth fields are absent.
 *   BOT_CONTRACT_LIQUIDITY_FILTER_ENABLED  default: true
 *   BOT_MAX_OPTION_SPREAD_PCT     default: 0.12  ((ask−bid)/mid ceiling; distinct
 *                                                from BOT_MAX_SPREAD_PCT)
 *   BOT_MIN_OPTION_VOLUME         default: 100   (skipped in paper if depth absent)
 *   BOT_MIN_OPTION_OPEN_INTEREST  default: 100   (skipped in paper if depth absent)
 *   BOT_MIN_OPTION_BID            default: 0.05  (minimum bid)
 *   BOT_MAX_OPTION_PREMIUM        default: 0     (0 disables the premium ceiling)
 *   BOT_QUOTE_STALE_SEC           default: 30    (stale-quote threshold; only
 *                                                applied when a quoteTime exists)
 *   BOT_LIQUIDITY_FILTER_MODE     default: live_strict_paper_warn (strict BLOCK in
 *                                                live-auto incl. missing/stale =
 *                                                fail-safe; warn/REQUIRES_REVIEW in
 *                                                paper, depth rules skipped when
 *                                                fields absent).
 *                                                live_strict_missing_timestamp_warn:
 *                                                same strict behavior EXCEPT a quote
 *                                                with a MISSING (not stale) timestamp
 *                                                WARNS instead of blocking — but only
 *                                                when the quote came from the current
 *                                                request and every other liquidity
 *                                                check passed. Present-but-stale
 *                                                timestamps still BLOCK.
 *
 * ─── INTRADAY TIME-OF-DAY GATES ─────────────────────────────────────────────
 * There are NO time-of-day ENTRY blockers. Entries are permitted at any time of
 * the session as long as the non-time safety gates pass (kill switch, daily loss
 * stop, same-day 0DTE guard, live/auto authorization, sizing/risk limits, and
 * the trend/quality filters). The only remaining time-of-day controls are the
 * hard-flatten EXITS below, which close existing positions near the close and
 * never block opening new ones.
 *
 *   BOT_FLATTEN_HOUR_CT           default: 14  (2 PM CT)
 *   BOT_FLATTEN_MINUTE_CT         default: 30  (→ 2:30 PM CT)
 *   BOT_MIN_CONFIDENCE            default: 55
 *   BOT_ALLOW_MEDIUM_CONFIDENCE   default: true
 *   BOT_MIN_UNUSUAL_SCORE         default: 60
 *   BOT_KILL_SWITCH               default: false
 *   BOT_NEWS_BLACKOUT_MINUTES     default: 10
 *   BOT_OTM_STRIKES               default: 1   (prefer contracts this many
 *                                               strikes out-of-the-money; 1 =
 *                                               first strike OTM for the bias.
 *                                               <= 0 = ATM/nearest-to-spot.
 *                                               Used by the fixed_otm mode.)
 *
 * ─── SMART CONTRACT SELECTION ───────────────────────────────────────────────
 * The selector can either target a FIXED strike offset (legacy) or SCORE the
 * same-day ATM / 1-OTM / 2-OTM candidates and pick the best under the same
 * premium/spread/0DTE guardrails. The smart mode prefers a stronger premium
 * (higher delta — less exposed to stalling below the +35% trail arm), an
 * in-band delta, and better liquidity, while penalising distance from spot.
 *
 *   BOT_CONTRACT_SELECTION_MODE   default: best_liquid  (fixed_otm | best_liquid)
 *   BOT_SELECTOR_MAX_OTM_STRIKES  default: 2   (never choose beyond 2 OTM; never ITM)
 *   BOT_SELECTOR_PREFERRED_MIN_PREMIUM default: 0.70 (full premium score at/above)
 *   BOT_SELECTOR_DELTA_MIN        default: 0.35 (target delta band lower bound)
 *   BOT_SELECTOR_DELTA_MAX        default: 0.55 (target delta band upper bound)
 *   BOT_SELECTOR_PREFERRED_MAX_SPREAD_PCT default: 0.25 (full tight-spread bonus ≤ this)
 *
 * ─── AUTONOMOUS TRADING (HANDS-OFF) — DEFAULTS OFF ──────────────────────────
 * Fully autonomous entry/exit is BLOCKED unless TRADIER_AUTO_TRADE=true AND all
 * live guards above are also satisfied. The automation engine supplies the
 * internal confirmLiveOrder=true when calling the guarded adapter; it never
 * bypasses the same-day 0DTE guard or the risk limits.
 *
 *   TRADIER_AUTO_TRADE              default: false  ← master autonomy switch
 *   BOT_AUTOMATION_INTERVAL_MS      default: 15000  (entry evaluation loop)
 *   BOT_EXIT_MANAGEMENT_INTERVAL_MS default: 8000   (exit/management loop)
 *   BOT_AUTO_MIN_CONFIDENCE         default: 70     (min confidence to auto-enter)
 *   BOT_FLATTEN_TIME_CT_HOUR        default: 14     (auto-flatten hour CT)
 *   BOT_FLATTEN_TIME_CT_MINUTE      default: 55     (→ 14:55 CT auto-flatten)
 *   BOT_AUTO_ENTRY_COOLDOWN_MS      default: 300000 (per-contract re-entry cooldown)
 *   BOT_PAPER_STATE_FILE          default: none (in-memory only)
 *   TRADIER_BASE_URL              default: https://api.tradier.com (live)
 *                                          https://sandbox.tradier.com (no live env)
 *
 * ─── FRESH-DATA GUARD (LIVE/RUNTIME ONLY) ───────────────────────────────────
 * During live automation / RTH the engine must act on fresh candles. If the
 * newest live 1m candle is older than the staleness threshold the signal is
 * marked NOT-READY (BLOCKED) so the dashboard/status surfaces it as a readiness
 * issue rather than silently trading a stale tape. Historical/offline backtests
 * pass requireFreshData=false so they are never blocked by this guard.
 *
 *   BOT_REQUIRE_FRESH_DATA          default: true  (enforce during live runtime)
 *   BOT_MAX_CANDLE_STALENESS_SEC    default: 120   (newest 1m candle must be ≤
 *                                                   this many seconds old; >2 min
 *                                                   is treated as stale)
 *
 * ─── OPEN-WINDOW LIQUIDATION OVERRIDE (NARROW, 09:30–09:35 ET) ───────────────
 * A gap-down liquidation that STARTS at the open cannot clear the strict
 * neutral-HTF block on the first bar. A tightly-scoped override allows a PUT
 * entry in the 09:30–09:35 ET window even when the higher timeframe is
 * neutral/chop — but NEVER when the HTF is bullish (opposing the put). It
 * requires ALL of: high-velocity downside impulse, a break below the premarket
 * low / key open support, a strong same-side options/liquidity score, and a
 * confidence floor. It never relaxes the premium/spread/sizing/0DTE gates.
 *
 *   BOT_OPEN_OVERRIDE_ENABLED         default: true
 *   BOT_OPEN_OVERRIDE_START_ET_MIN    default: 570 (09:30 ET, minutes from midnight ET)
 *   BOT_OPEN_OVERRIDE_END_ET_MIN      default: 575 (09:35 ET)
 *   BOT_OPEN_OVERRIDE_MIN_OPTION_SCORE default: 90 (same-side options/liquidity score)
 *   BOT_OPEN_OVERRIDE_MIN_CONFIDENCE  default: 80
 *   BOT_OPEN_OVERRIDE_MIN_IMPULSE_CANDLES default: 2 (consecutive same-dir 1m closes)
 *   BOT_OPEN_OVERRIDE_MIN_VELOCITY_ATR default: 1.5 (impulse range ≥ this × 1m ATR)
 *
 * ─── A+ OPENING EXCEPTION (BIDIRECTIONAL, UNTIL 30m CANDLE FORMS) ────────────
 * Before the first 30m candle of the session has fully formed, the aggregated
 * 30m trend is a single partial bar that scores NEUTRAL, so the strict
 * neutral-HTF block rejects every early entry — even a genuinely A+ opening
 * push/liquidation. A backtest of allowing A+ entries until the 30m candle
 * forms (first 30 min) improved net P&L (+$423 over baseline) with unchanged
 * max drawdown over a 6-trade early-A+ sample. This exception is a tightly
 * scoped, disabled-by-default bypass that flips a NEUTRAL-HTF block to "allow"
 * for a TRULY A+ opening entry inside the opening window — never when the HTF
 * CONTRADICTS, never for a low-confidence entry, never mid-range (the A+
 * proximity gate still applies), and only with real opening-range momentum
 * (a consecutive 1m impulse run at the configured velocity). It is distinct
 * from the narrow 09:30–09:35 Put-only liquidation override: it is
 * bidirectional, A+-proximity gated, and spans the configurable opening window.
 * It NEVER disables exits or any other risk control, and reproduces baseline
 * behavior byte-for-byte when disabled.
 *
 *   BOT_APLUS_OPENING_EXCEPTION_ENABLED          default: false (OFF)
 *   BOT_APLUS_OPENING_EXCEPTION_UNTIL_MIN        default: 30 (minutes after 09:30 ET open)
 *   BOT_APLUS_OPENING_EXCEPTION_MIN_CONFIDENCE   default: 85 (pre-MTF setup confidence floor)
 *   BOT_APLUS_OPENING_EXCEPTION_MIN_IMPULSE_CANDLES default: 2 (consecutive same-dir 1m closes)
 *   BOT_APLUS_OPENING_EXCEPTION_MIN_VELOCITY_ATR default: 1.0 (impulse range ≥ this × 1m ATR)
 *   BOT_APLUS_OPENING_EXCEPTION_MAX_CONTRACTS    default: 0 (0 = no extra size cap)
 *   BOT_APLUS_OPENING_EXCEPTION_COOLDOWN_SEC     default: 0 (0 = rely on existing per-symbol cooldown)
 *
 * ─── CONTINUATION RE-ARM WINDOW ─────────────────────────────────────────────
 * After a confirmed (aligned + 5m + 1m) liquidation/continuation setup, the
 * engine stays "armed" for a short window so a single green bounce 1m candle
 * does not immediately cancel a valid continuation. Invalidation and all risk
 * gates still apply.
 *
 *   BOT_REARM_WINDOW_SEC             default: 150 (2.5 min armed after last 1m trigger)
 *
 * ─── SETUP RANKING + CHOP / RE-ENTRY / LATE-ENTRY TUNING ────────────────────
 * Tuning derived from the 2026-06-11 real SPY chart replay. All entry-side and
 * default-safe (a 0 / disabled default reproduces prior behavior unless set):
 *
 *   BOT_STRUCTURED_RANK_ENABLED   default: true  (rank structured setups —
 *                                 PULLBACK_CONTINUATION_*, tagged VWAP
 *                                 reclaim/fade — ABOVE generic single-bar
 *                                 continuation/rejection cards when several
 *                                 candidates qualify, so a weak one-shot card no
 *                                 longer wins over a stronger structured setup.
 *                                 The A+ gate and smart selector run unchanged
 *                                 AFTER ranking; this only re-orders candidates.)
 *   BOT_MIN_VWAP_SEPARATION_BPS   default: 0   (min |trigger − VWAP| as bps of
 *                                 spot for a GENERIC continuation / single-bar
 *                                 VWAP entry. Targets hard-stop losers entered in
 *                                 the VWAP chop band. 0 = disabled. Structured
 *                                 pullback-continuation with a valid level hold +
 *                                 trigger is EXEMPT.)
 *   BOT_MIN_TRIGGER_RANGE_BPS     default: 0   (min 1m trigger-candle range
 *                                 (high − low) as bps of spot for a GENERIC entry.
 *                                 Filters tiny indecision bars in chop. 0 =
 *                                 disabled. Structured pullback-continuation is
 *                                 EXEMPT.)
 *   BOT_PULLBACK_CONFIDENCE_BOOST default: 0   (additive confidence points for a
 *                                 PULLBACK_CONTINUATION_* setup — the cleanest
 *                                 source in the replay. Influences the confidence
 *                                 floor/ranking ONLY; sizing is cash-bound and is
 *                                 NEVER changed by this. Does NOT bypass the A+
 *                                 gate, proximity, or the non-contradicting 30m
 *                                 trend. Clamped so it cannot exceed 100.)
 *   BOT_HARD_STOP_DIRECTION_COOLDOWN_SEC default: 300 (after a HARD STOP exit,
 *                                 block fresh SAME-DIRECTION entries for this many
 *                                 seconds. Opposite-direction high-quality
 *                                 reversals stay allowed. ONLY hard stops arm this
 *                                 — breakeven / profit-lock / trail / flatten exits
 *                                 do NOT. 0 = disabled.)
 *   BOT_LATEST_ENTRY_CUTOFF_LOCAL default: 14:25 (latest CT wall-clock time a
 *                                 FRESH entry may open; entries at/after this are
 *                                 blocked so late chop trades do not open right
 *                                 before the 14:30 CT flatten. Existing positions
 *                                 are still managed / flattened normally — this is
 *                                 an ENTRY-ONLY gate. Empty string disables it.)
 *
 * ─── REGIME-AWARE CHOP FILTERING (2026-06-09..11 real-week replay) ──────────
 * The tight chop filters above hurt TRENDING tape but help RANGE/CHOP tape, so
 * they now auto-activate by detected regime instead of running globally:
 *
 *   BOT_REGIME_FILTERS_ENABLED    default: true  (master auto switch: apply the
 *                                 chop filters ONLY in a RANGE_CHOP regime; leave
 *                                 them OFF in TREND_UP / TREND_DOWN so trend tape
 *                                 behaves like the winning defaults. The legacy
 *                                 BOT_MIN_VWAP_SEPARATION_BPS / BOT_MIN_TRIGGER_
 *                                 RANGE_BPS stay an always-on, regime-independent
 *                                 manual override.)
 *   BOT_CHOP_VWAP_SEPARATION_BPS  default: 8   (min |trigger − VWAP| bps applied
 *                                 to a GENERIC entry when regime is RANGE_CHOP /
 *                                 forced. Effective = max(global, active ? this : 0).)
 *   BOT_CHOP_TRIGGER_RANGE_BPS    default: 4   (min 1m trigger-candle range bps
 *                                 applied when regime is RANGE_CHOP / forced.)
 *   BOT_FORCE_CHOP_FILTERS        default: false (apply the chop filters in ALL
 *                                 regimes, bypassing regime detection — reproduces
 *                                 the always-on tuned variant.)
 *   BOT_CHOP_TREND_SCORE_MAX      default: 22  (|composite 30m+15m trend score|
 *                                 at/below which the tape is classified RANGE_CHOP.)
 *
 * ⚠  HIGH-RISK INSTRUMENT: 0DTE options can expire worthless. This software
 *    does not guarantee any trading outcomes. Use at your own risk.
 */

import type { FillMode } from "./optionsReplay.js";
import type { ChopDetectOpts } from "./marketStructure.js";

export interface BotConfig {
  // ── Execution mode ──────────────────────────────────────────────────────────
  /** true only when TRADIER_ENABLE_LIVE_TRADING=true AND account+token present */
  liveEnabled: boolean;
  /** Tradier brokerage account ID — required for live orders */
  accountId: string | null;
  /** Tradier API bearer token */
  tradierToken: string | null;
  /** Tradier base URL: sandbox (default when no live env) or production */
  tradierBaseUrl: string;

  // ── Risk guardrails ──────────────────────────────────────────────────────────
  /**
   * Hard cap on option contracts per single trade. <= 0 means NO explicit cap
   * (sizing is then bounded only by preferred size, cash, and per-trade risk).
   * When finite and >= 1, it caps the desired quantity. Default: 0 (no cap).
   */
  maxContractsPerTrade: number;
  /**
   * Preferred contracts to buy per trade when cash and the per-trade loss cap
   * allow it. Default: 4. Steps down the ladder (4 → 3 → 2) toward
   * minContractsPerTrade when the preferred size cannot be afforded or would
   * breach the per-trade loss cap.
   */
  preferredContractsPerTrade: number;
  /**
   * Hard minimum contracts per trade. If the largest affordable / risk-safe
   * size is below this, the entry is SKIPPED rather than opened. Default: 2,
   * so the sizing ladder is 4 (preferred) → 3 → 2, blocking only below 2.
   */
  minContractsPerTrade: number;
  /** Max concurrent open positions. <= 0 means UNLIMITED. Default: 0 (unlimited) */
  maxOpenPositions: number;
  /** Max trades initiated per calendar day. <= 0 means UNLIMITED. Default: 0 (unlimited) */
  maxTradesPerDay: number;
  /** Max total NET realized loss per day (USD). Default: $600 */
  maxDailyLoss: number;
  /** Hard stop-loss as fraction of entry premium. Default: 0.20 (20%) */
  stopLossFraction: number;
  // ── Regime-aware hard stop (2026-06-16 scenario: wider stop helps trend, hurts chop) ──
  /**
   * Master switch for the regime-aware hard stop. When OFF (default) every entry
   * uses the flat `stopLossFraction` and behavior is byte-identical to before.
   * When ON, the stop fraction baked into a NEW position at entry is selected by
   * the entry regime: TREND_UP/TREND_DOWN use `trendStopLossFraction` (wider, lets
   * trend winners breathe); RANGE_CHOP/unknown use `chopStopLossFraction` (tighter,
   * limits chop bleed). Only affects positions opened while ON; existing positions
   * keep the stop they were opened with. Default: false.
   */
  regimeAwareStopEnabled: boolean;
  /** Regime-aware: hard stop fraction used in TREND_UP/TREND_DOWN regimes. Default: 0.25 (25%). */
  trendStopLossFraction: number;
  /** Regime-aware: hard stop fraction used in RANGE_CHOP / unknown regimes. Default: 0.20 (20%). */
  chopStopLossFraction: number;
  /**
   * DEPRECATED / unused for exits. The +30% partial trim was removed because it
   * contradicted the trailing runner; the full position now runs together.
   * Retained only so BOT_TRIM1_FRACTION still parses (hidden internal config —
   * never surfaced in /api/bot/status, /api/bot/signals, or the dashboard).
   * Default: 0.30.
   */
  trim1Fraction: number;
  /**
   * DEPRECATED / unused for exits. The +60% partial trim was removed for the
   * same reason. Retained only for back-compat parsing (hidden internal config —
   * never surfaced in any API response or the dashboard). Default: 0.60.
   */
  trim2Fraction: number;

  // ── Trailing-stop profit exit (single contract + multi-contract runner) ───────
  /**
   * DEPRECATED / unused for exits. The single-contract fixed take-profit was
   * removed in favor of the +35% arm / 5% give-back trailing stop so winners
   * can run. Retained only so BOT_TAKE_PROFIT_FRACTION still parses without
   * error. Not read by evaluatePosition. Default: 0.40.
   */
  takeProfitFraction: number;
  /**
   * Gain fraction at which the give-back trailing stop ARMS. Once premium has
   * reached at least entry × (1 + this), the give-back trail becomes active and
   * the winner is allowed to run. Until then the hard -stopLossFraction stop is
   * the only downside exit. Applies to single contracts and to the remaining
   * runner of a multi-contract position. Default: 0.25 (+25%).
   */
  trailStartFraction: number;
  /**
   * Give-back fraction for the trailing stop, measured against the peak premium
   * observed after the trail armed. Exit if premium falls to peak × (1 - this).
   * Default: 0.05 (5% drop from peak).
   */
  trailGivebackFraction: number;
  /**
   * Breakeven-protect arm fraction. Once a position's premium reaches at least
   * entry × (1 + this) at any point (MFE), the stop is RAISED to the entry
   * premium (breakeven) so a trade that ran up but then reverses no longer gives
   * back a full -stopLossFraction loss. This shrinks the 0 → +trailStart dead
   * zone where only the hard stop protected the position. The breakeven stop
   * NEVER loosens an existing stop — it only raises it — and the profit-lock tier
   * (+profitLockArmFraction) and the +trailStart give-back trail still supersede
   * it once the bigger winner arms (the higher stop always wins).
   * Default: 0.10 (+10%). Set <= 0 via BOT_BREAKEVEN_ARM_FRACTION to disable.
   */
  breakevenArmFraction: number;
  /**
   * Profit-lock arm fraction. Once a position's premium PEAK (MFE) reaches at
   * least entry × (1 + this), the stop is RAISED to lock in a positive profit at
   * entry × (1 + profitLockProfitFraction) — a second protection tier ABOVE the
   * breakeven (entry) stop. Like breakeven it only ever RAISES the stop and is
   * superseded by the +trailStart give-back trail once the bigger winner arms.
   * Default: 0.15 (+15% MFE arms the profit lock). Set <= 0 to disable.
   */
  profitLockArmFraction: number;
  /**
   * Profit fraction locked in once the profit-lock tier arms: the stop is raised
   * to entry × (1 + this) so a winner that reached +profitLockArmFraction can no
   * longer scratch to breakeven. Must be < profitLockArmFraction to be meaningful.
   * Default: 0.05 (lock +5% profit).
   */
  profitLockProfitFraction: number;
  /**
   * Reference dollar figure for one trade's projected stop loss (USD). NO LONGER
   * a pre-entry blocker — it does not refuse or downsize an entry. The actual
   * per-trade risk control is the premium-based hard stop (stopLossFraction,
   * default -20%) enforced in evaluatePosition. Retained only so the projected
   * stop loss can be surfaced for visibility. Default: 100.
   */
  maxLossPerTrade: number;
  /**
   * Assumed account starting/working balance (USD) used for position sizing and
   * backtests when no live Tradier balance is available. Default: 1326.24.
   */
  accountStartBalance: number;

  // ── Contract-quality entry filters ────────────────────────────────────────────
  /**
   * Minimum acceptable option premium (mid of bid/ask, per share) for an entry.
   * Cheap sub-$0.15 0DTE contracts have terrible relative spreads and are
   * effectively lottery tickets, so a candidate below this is downgraded to
   * REQUIRES_REVIEW rather than entered. Default: 0.15 ($0.15/share).
   */
  minOptionPremium: number;
  /**
   * Maximum acceptable quoted bid/ask spread as a fraction of the mid premium.
   * A wide spread means the spread cost dominates the edge, so a candidate whose
   * (ask − bid) / mid exceeds this is downgraded to REQUIRES_REVIEW rather than
   * entered. Default: 0.30 (30% of mid). Set <= 0 to disable the spread check.
   */
  maxSpreadPct: number;

  // ── Intraday time-of-day exits (CT) ───────────────────────────────────────────
  // There are no time-of-day ENTRY filters. Only the hard-flatten EXIT cutoffs
  // below remain, and they close existing positions rather than block entries.
  /** Hard-flatten all positions at or after this CT hour (24h). Default: 14 */
  flattenHourCT: number;
  /** Hard-flatten at or after this CT minute. Default: 30 → 14:30 CT */
  flattenMinuteCT: number;
  /** Minimum confidence score (0–100) for a setup to trigger a signal. Default: 55 */
  minConfidence: number;
  /** Whether to include medium-confidence setups (50–69). Default: true */
  allowMediumConfidence: boolean;
  /** Minimum unusual-options score to corroborate a setup. Default: 60 */
  minUnusualScore: number;
  /**
   * How many strikes out-of-the-money to prefer when selecting the same-day
   * 0DTE contract. Default: 1 (first strike OTM for the bias — slightly more
   * aggressive than ATM toward price targets). A value <= 0 selects the strike
   * nearest to spot (ATM-style). Calls count strikes ABOVE spot, Puts BELOW.
   * Used by the fixed_otm selection mode (and as the fallback target).
   */
  otmStrikes: number;

  // ── Smart contract selection ─────────────────────────────────────────────────
  /**
   * Contract-selection mode:
   *   "fixed_otm"   — legacy behavior: always target BOT_OTM_STRIKES OTM.
   *   "best_liquid" — SCORE the same-day ATM / 1-OTM / 2-OTM candidates and pick
   *                   the best one under the same premium/spread/0DTE guardrails,
   *                   preferring stronger premium, in-band delta, and liquidity.
   * Default: "best_liquid". Set BOT_CONTRACT_SELECTION_MODE=fixed_otm to restore
   * the strict fixed-1-OTM behavior. Both modes obey every existing hard gate.
   */
  contractSelectionMode: "fixed_otm" | "best_liquid";
  /**
   * Furthest OTM (in strikes) the smart selector will consider. The selector
   * NEVER chooses beyond this many strikes OTM and never an ITM strike.
   * Default: 2 (ATM, 1 OTM, 2 OTM).
   */
  selectorMaxOtmStrikes: number;
  /**
   * Preferred minimum mid premium for the smart selector. Candidates at/above
   * this earn the full premium-strength score (deeper = higher delta = less
   * exposed to the sub-arm "stall" failure mode). NOT a hard gate — the hard
   * floor is still minOptionPremium. Default: 0.70.
   */
  selectorPreferredMinPremium: number;
  /** Smart-selector target delta band lower bound (absolute). Default: 0.35. */
  selectorDeltaMin: number;
  /** Smart-selector target delta band upper bound (absolute). Default: 0.55. */
  selectorDeltaMax: number;
  /**
   * Spread fraction at/under which a smart-selector candidate earns the full
   * tight-spread bonus (scores degrade between this and maxSpreadPct).
   * Default: 0.25 (25% of mid).
   */
  selectorPreferredMaxSpreadPct: number;
  /** Whether bot signal generation is globally paused. Default: false */
  killSwitchActive: boolean;
  /** Block entries within this many minutes of a high-impact calendar event. Default: 10 */
  newsBlackoutMinutes: number;

  // ── Open/close entry-only time guardrail ──────────────────────────────────────
  /**
   * Master switch for the open/close entry-only time guardrail. When true, NEW
   * entries are blocked during the first entryBlackoutOpenMin minutes after the
   * regular open (09:30 ET) and the last entryBlackoutCloseMin minutes before the
   * regular close (16:00 ET). This gates ENTRIES ONLY — exits (stops, trailing
   * stops, breakeven/profit-lock, hard flatten) are never affected. Default: true.
   */
  entryTimeGuardEnabled: boolean;
  /** No new entries for this many minutes after the 09:30 ET regular open. Default: 15 */
  entryBlackoutOpenMin: number;
  /** No new entries for this many minutes before the 16:00 ET regular close. Default: 15 */
  entryBlackoutCloseMin: number;

  // ── Autonomous trading ───────────────────────────────────────────────────────
  /**
   * Master switch for fully autonomous entry/exit. Real autonomous orders are
   * BLOCKED unless this is true AND liveEnabled is true. Default: false (OFF).
   * Set via TRADIER_AUTO_TRADE=true. This is in addition to every existing
   * live guard — it never replaces them.
   */
  autoTradeEnabled: boolean;
  /** Entry-evaluation loop interval (ms). Default: 15000 */
  automationIntervalMs: number;
  /** Exit/position-management loop interval (ms). Default: 8000 */
  exitManagementIntervalMs: number;
  /** Minimum signal confidence for an autonomous entry. Default: 70 */
  autoMinConfidence: number;
  /** Hard-flatten all bot-managed positions at/after this CT hour. Default: 14 */
  autoFlattenHourCT: number;
  /** Hard-flatten at/after this CT minute. Default: 55 → 14:55 CT */
  autoFlattenMinuteCT: number;
  /** Cooldown (ms) before the same contract symbol may be re-entered. Default: 300000 (5 min) */
  autoEntryCooldownMs: number;

  // ── Fresh-data guard (live/runtime only) ──────────────────────────────────────
  /**
   * Enforce the fresh-data guard during live automation / RTH. When true and the
   * newest live 1m candle is older than maxCandleStalenessSec, signals are marked
   * NOT-READY (BLOCKED) and surfaced in status. Offline backtests pass
   * requireFreshData=false to generateSignals to bypass this. Default: true.
   */
  requireFreshData: boolean;
  /** Max allowed age (seconds) of the newest live 1m candle before it is stale. Default: 120 */
  maxCandleStalenessSec: number;

  // ── Open-window liquidation override (narrow 09:30–09:35 ET) ──────────────────
  /** Master switch for the open-window liquidation override. Default: true */
  openOverrideEnabled: boolean;
  /** Override window start, minutes-from-midnight ET. Default: 570 (09:30 ET) */
  openOverrideStartEtMin: number;
  /** Override window end (exclusive-ish), minutes-from-midnight ET. Default: 575 (09:35 ET) */
  openOverrideEndEtMin: number;
  /** Min same-side options/liquidity (unusual) score required for the override. Default: 90 */
  openOverrideMinOptionScore: number;
  /** Min setup confidence required for the override. Default: 80 */
  openOverrideMinConfidence: number;
  /** Min consecutive same-direction 1m closes for a valid impulse. Default: 2 */
  openOverrideMinImpulseCandles: number;
  /** Min impulse range as a multiple of the trailing 1m ATR. Default: 1.5 */
  openOverrideMinVelocityAtr: number;

  // ── A+ opening exception (bidirectional, until the 30m candle forms) ──────────
  /** Master switch for the A+ opening exception. Default: false (OFF). */
  aplusOpeningExceptionEnabled: boolean;
  /**
   * The exception only applies in the first N minutes after the 09:30 ET open
   * (i.e. before the first 30m candle has formed). Default: 30.
   */
  aplusOpeningExceptionUntilMin: number;
  /** Min pre-MTF setup confidence required for the exception. Default: 85. */
  aplusOpeningExceptionMinConfidence: number;
  /** Min consecutive same-direction 1m closes for a valid opening impulse. Default: 2. */
  aplusOpeningExceptionMinImpulseCandles: number;
  /** Min opening-impulse range as a multiple of the trailing 1m ATR. Default: 1.0. */
  aplusOpeningExceptionMinVelocityAtr: number;
  /** Optional hard size cap (contracts) for exception entries. 0 = no extra cap. Default: 0. */
  aplusOpeningExceptionMaxContracts: number;
  /**
   * Optional one-per-direction cooldown (seconds) for exception entries, on top
   * of the existing per-symbol cooldown. 0 = disabled. Default: 0.
   */
  aplusOpeningExceptionCooldownSec: number;

  // ── Continuation re-arm window ────────────────────────────────────────────────
  /**
   * Seconds to stay "armed" after a confirmed 1m trigger so a single bounce
   * candle does not immediately re-block a valid continuation. Default: 150.
   */
  rearmWindowSec: number;

  // ── A+ entry gate (supply/demand · support/resistance · step-in proximity) ────
  /**
   * Master switch for the A+ entry quality gate. When true, an otherwise
   * ACTIONABLE entry is additionally required to be a HIGH-QUALITY setup whose
   * trigger price is NEAR a relevant structure level — a supply/demand zone,
   * a support/resistance level, or a buyer/seller step-in level — rather than a
   * mid-range chase. Calls must be near demand/support (or a reclaimed
   * resistance); Puts near supply/resistance (or a lost support). Mid-range
   * entries with no nearby level are downgraded to REQUIRES_REVIEW. Default: false
   * (opt-in via BOT_APLUS_ENTRY_ONLY=true) so existing behavior is preserved.
   */
  aplusEntryOnly: boolean;
  /**
   * Proximity threshold for the A+ gate, as a fraction of spot. The trigger
   * price must sit within this band of a relevant structure level to qualify.
   * Default: 0.0015 (0.15% of spot — ~$1.09 at SPY 725). Tunable for the
   * backtest only. Set <= 0 to disable the distance check (quality-only A+).
   */
  aplusProximityPct: number;
  /**
   * Minimum corroboration strength (1..100) of the nearby structure level for an
   * A+ entry. Levels below this are treated as too weak to anchor an A+ entry.
   * Default: 50. Set <= 0 to accept any level regardless of strength.
   */
  aplusMinLevelStrength: number;
  /**
   * Minimum (MTF-adjusted) confidence for an A+ entry. "Only enter A+ setups"
   * means the strongest setups: this floor sits above the base minConfidence.
   * Default: 70. Only applied when aplusEntryOnly is true.
   */
  aplusMinConfidence: number;
  /**
   * Enable the VWAP RECLAIM bullish/call setup: a prior 2m bar that closed BELOW
   * VWAP followed by a current 2m bar that CLOSES BACK ABOVE VWAP, confirmed by
   * non-negative/rising MACD momentum and a close within vwapProximityBps of VWAP
   * (so it reclaims AT the line, not a chase well above it). Produces a tagged
   * "VWAP reclaim (2m)" Call setup. Default: true.
   */
  vwapReclaimEnabled: boolean;
  /**
   * Enable the VWAP FADE/REJECTION bearish/put setup: price TESTS VWAP from below
   * (the 2m bar's high reaches at/above VWAP within vwapProximityBps) but FAILS to
   * hold it, CLOSING BACK BELOW VWAP with non-positive/falling MACD momentum.
   * Produces a tagged "VWAP fade (2m)" Put setup. Default: true.
   */
  vwapFadeEnabled: boolean;
  /**
   * Proximity band around VWAP, in BASIS POINTS of spot, for the reclaim/fade
   * confirmation. The reclaim close must be within this band above VWAP, and the
   * fade test must reach within this band of VWAP, so neither chases a move that
   * has already extended far from the line. Default: 12 (0.12% of spot, ~$0.87 at
   * SPY 725). Set <= 0 to disable the proximity check (confirmation-only).
   */
  vwapProximityBps: number;
  /**
   * Minimum confidence (1..100) a VWAP reclaim/fade setup must reach to be emitted
   * as a directional (Call/Put) card; below this it is surfaced as "Wait". Keeps
   * weak, unconfirmed VWAP crosses from producing actionable signals. Default: 58.
   */
  vwapMinConfidence: number;

  // ── Pullback-continuation setups (PULLBACK_CONTINUATION_CALL / _PUT) ───────────
  /**
   * Master switch for pullback-continuation entries. When true the MTF stack
   * detects a higher/lower continuation after a pullback into a confluence zone
   * (VWAP / 200 EMA / support·demand for Calls, resistance·supply for Puts) that
   * HOLDS the level, then RESUMES with a 1m trigger candle. Produces tagged
   * PULLBACK_CONTINUATION_CALL/PUT sources. Still fully gated by the A+ proximity
   * gate, the confidence floor, and a non-contradicting 30m trend. Default: true.
   */
  pullbackContinuationEnabled: boolean;
  /**
   * Enable the session-trend-memory bypass for pullback continuation. When true a
   * pullback that has TRANSIENTLY flattened the 5m/15m trend into the neutral band
   * is forgiven IF the longer-window 30m session trend memory still backs the
   * direction. The bypass NEVER forgives a CONTRADICTORY 30m trend and NEVER opens
   * a trade lacking the 5m pullback-hold + 1m resume confirmation. Default: true.
   */
  pullbackMtfMemoryBypassEnabled: boolean;
  /**
   * Minimum (MTF-adjusted) confidence a pullback-continuation entry must reach to
   * be auto-actionable. Sits at/above the base A+ floor so only high-quality
   * pullbacks auto-enter; weaker ones surface as REQUIRES_REVIEW. Default: 70.
   */
  pullbackMinConfidence: number;
  /**
   * Restrict pullback-continuation bypass entries to TRENDING regimes only. When
   * true (default), a PULLBACK_CONTINUATION_CALL/PUT is BLOCKED when the market
   * regime is RANGE_CHOP — pullback continuation is a trend-continuation setup, so
   * firing it in chop produces the low-quality 0-for-N days observed on 2026-06-11.
   * The 30m-session-memory bypass still applies inside genuine trends. Set false to
   * restore the prior regime-agnostic behavior. Default: true.
   */
  pullbackTrendOnly: boolean;
  /**
   * Escape hatch for pullbackTrendOnly: when true, pullback-continuation entries are
   * permitted even in RANGE_CHOP (the prior behavior). Only consulted when
   * pullbackTrendOnly is true; ignored otherwise. Default: false.
   */
  pullbackAllowChop: boolean;

  // ── Call-side lower-timeframe confirmation relaxation (2026-06-11 diagnostic) ──
  /**
   * Relax ONLY the Call-side "lower-timeframe confirmation incomplete" block. When
   * the 30m + 15m higher timeframe is ALIGNED bullish and the 5m setup has already
   * confirmed but the 1m trigger is still pending, allow the Call entry instead of
   * blocking — provided the quality requirements below are met. Never touches the
   * Put side, never relaxes a contradicting/neutral HTF, never opens without the 5m
   * structure confirmed. Default: true (per 2026-06-11 blocked-setup diagnostic,
   * Call LTF-incomplete was the only bucket with a positive forward bias). The
   * relaxed entries are tagged CALL_LTF_RELAXED so the scorecard can track them.
   */
  relaxCallLtfConfirmation: boolean;
  /**
   * Minimum BASE setup confidence a Call LTF-incomplete entry must reach before the
   * relaxation applies. Keeps weak generic VWAP-chop calls blocked. Default: 70.
   */
  callLtfRelaxMinConfidence: number;
  /**
   * Require a genuinely bullish 30m trend (not merely non-contradicting) for the
   * Call LTF relaxation. Default: true.
   */
  callLtfRelaxRequireTrend: boolean;
  /**
   * Require A+ proximity (near a supply/demand · S/R · step-in level) for the Call
   * LTF relaxation, so mid-range chases stay blocked. Only enforced when the A+
   * gate itself is enabled (aplusEntryOnly). Default: true.
   */
  callLtfRelaxRequireAplus: boolean;
  /**
   * Smarter Call-only LTF bypass for the 5m-PENDING case (2026-06-12 deep dive).
   * The old `relaxCallLtfConfirmation` only relaxes the 5m-CONFIRMED / 1m-pending
   * case, which releases LATE on already-extended candles. This bypass instead
   * allows a Call when 30m AND 15m are genuinely bullish/aligned, the 1m trigger
   * has fired, but the 5m confirmation is merely PENDING (not bearish/contradicting)
   * — the population that drove ~120 missed-winner Call blocks. Gated by a
   * confidence floor, optional A+ proximity, and the Call VWAP-extension veto so it
   * never re-creates the chase losses. Tagged CALL_LTF_5M_PENDING_RELAXED. Default: true.
   */
  callLtfAllow5mPending: boolean;
  /**
   * Minimum BASE setup confidence the 5m-pending Call bypass requires. Default: 70.
   */
  callLtf5mPendingMinConfidence: number;
  /**
   * Require A+ proximity for the 5m-pending Call bypass (only enforced when the A+
   * gate aplusEntryOnly is itself enabled). Default: true.
   */
  callLtf5mPendingRequireAplus: boolean;
  /**
   * Maximum distance ABOVE VWAP (in BASIS POINTS of spot) at which a fresh Call may
   * be opened. Blocks chasing extended calls into local tops — the dominant
   * hard-stop bleed in the 2026-06-12 replay (conf-99 entries at local highs).
   * Applies to GENERIC and Call-LTF-relaxed/5m-pending entries; structured
   * high-quality retest/OR setups are EXEMPT. Set <= 0 to disable. Default: 45.
   */
  callMaxVwapExtBps: number;
  /**
   * Source-specific confidence floor for fully-confirmed generic 5m-continuation
   * CALL entries (the GENERIC_CONTINUATION_5m source). In the 2026-06-12 deep dive
   * this was the only net-negative Call source (choppy mid-tape continuations that
   * hard-stop). A Call whose entry came through the confirmed continuation gate and
   * scores below this floor is downgraded to REQUIRES_REVIEW rather than auto-entered.
   * This is INTENTIONALLY narrower than the global autoMinConfidence: it leaves the
   * global gate, the CALL_LTF_5M_PENDING_RELAXED bypass, VWAP-reclaim/loss generics,
   * and all PUT continuations untouched. Set <= 0 to disable. Default: 80.
   */
  genericContinuationCallMinConfidence: number;
  /**
   * Source-specific confidence floor for generic 5m-continuation PUT entries.
   * Defaults to 0 (disabled) to PRESERVE current put behavior — especially the
   * low-confidence TREND_DOWN puts that carry trend-down weeks. Only raise this if
   * a future analysis shows put continuations dragging. Set <= 0 to disable. Default: 0.
   */
  genericContinuationPutMinConfidence: number;

  // ── Morning-momentum pullback exception (EXPERIMENTAL, disabled by default) ────
  /**
   * EXPERIMENTAL, OFF BY DEFAULT. Narrow exception that admits reduced-size CALL
   * entries scoring just below the global autoMinConfidence (62-69) — but ONLY on a
   * clean TREND_UP morning with excellent location: in the configured CT window,
   * price above the daily open, MTF gate=allow (not countertrend), near VWAP/support,
   * not over-extended above VWAP, and not chasing into nearby resistance. When the
   * exception qualifies, the signal's confidence is lifted to exactly autoMinConfidence
   * (70) so it passes the EXISTING downstream gates with zero change to the global
   * gate, and sizeHintMaxContracts caps the trade (default 2). It NEVER downgrades a
   * signal, NEVER relaxes a BLOCKED/REQUIRES_REVIEW, NEVER touches Puts, and runs
   * AFTER the Call VWAP-extension veto. With this flag false, behavior is byte-identical
   * to today. Default: false.
   */
  morningMomentumExceptionEnabled: boolean;
  /** Lowest confidence the exception will lift (inclusive). Default: 62. */
  morningMomentumMinConfidence: number;
  /** Highest confidence the exception will lift (inclusive). Default: 69. */
  morningMomentumMaxConfidence: number;
  /** Exception window start, local CT "HH:MM". Default: "09:45" (after open blackout). */
  morningMomentumStartCt: string;
  /** Exception window end, local CT "HH:MM". Default: "11:30". */
  morningMomentumEndCt: string;
  /** Do not lift if spot is >= this many bps above VWAP (too extended). Default: 35. */
  morningMomentumMaxVwapExtBps: number;
  /** Do not lift if nearest resistance is closer than this many bps above spot. Default: 15. */
  morningMomentumMinResistanceBps: number;
  /** Per-signal contract cap applied to a lifted exception trade. Default: 2. */
  morningMomentumMaxContracts: number;

  // ── Call-LTF pullback sub-70 relaxation (EXPERIMENTAL, disabled by default) ────
  /**
   * EXPERIMENTAL, OFF BY DEFAULT. Lets a CALL that one of the existing Call-LTF
   * bypasses (CALL_LTF_RELAXED or CALL_LTF_5M_PENDING_RELAXED) already chose to
   * admit ALSO clear the global autoMinConfidence gate when its score is in the
   * sub-70 band — by lowering the bypass confidence floor into that band AND lifting
   * the admitted signal's confidence to exactly autoMinConfidence (70). Targets the
   * conf 56-67 TREND_UP morning Call winners that the LTF gate holds at BLOCKED and
   * that the morning-momentum exception could not reach (they never became
   * ACTIONABLE). Only ever LIFTS a Call already allowed by an LTF bypass and only on
   * a clean TREND_UP read with good location (spot above the daily open, near/not
   * extended above VWAP, not chasing nearby resistance). Runs AFTER the Call
   * VWAP-extension veto, NEVER downgrades, NEVER relaxes a BLOCKED/REQUIRES_REVIEW
   * the bypass declined, NEVER touches Puts. sizeHintMaxContracts caps the trade.
   * With this flag false, behavior is byte-identical to today. Default: false.
   */
  callLtfPullbackRelaxEnabled: boolean;
  /** Lowest BASE confidence the sub-70 LTF-pullback admission accepts. Default: 60. */
  callLtfPullbackMinConfidence: number;
  /** Do not admit if spot is >= this many bps above VWAP (too extended). Default: 35. */
  callLtfPullbackMaxVwapExtBps: number;
  /** Do not admit if nearest resistance is closer than this many bps above spot. Default: 15. */
  callLtfPullbackMinResistanceBps: number;
  /** Per-signal contract cap applied to a lifted LTF-pullback trade. Default: 2. */
  callLtfPullbackMaxContracts: number;
  /**
   * Restrict the LTF-pullback admission to a morning CT window [start, end). Empty
   * either bound ⇒ window disabled (admission allowed all session, the prior
   * behavior). Default: "09:45" / "11:30" CT — the morning trend window, chosen to
   * exclude the choppy midday sessions where the min-60 variant lost money.
   */
  callLtfPullbackWindowStartCt: string;
  callLtfPullbackWindowEndCt: string;
  /**
   * When true, refuse the LTF-pullback admission unless the detected regime is
   * TREND_UP (a CHOP/RANGE regime is vetoed even if the LTF bypass nominally
   * admitted the Call). The admit block already requires TREND_UP, so this is an
   * explicit, separately-loggable chop veto. Default: true.
   */
  callLtfPullbackRequireTrendUp: boolean;

  // ── Experimental timeframe model (2026-06-16; off by default) ─────────────────
  /**
   * Which higher-timeframe gating model the MTF analyzer uses.
   *   "htf_30_15"  — DEFAULT / current behavior: an entry is only ACTIONABLE when
   *                  BOTH 30m and 15m align with the direction. 30m neutral OR a
   *                  30m/15m disagreement hard-blocks (the live mtf-conflict block).
   *   "ltf_1_5_15" — EXPERIMENTAL "safer version B": 15m is the PRIMARY trend
   *                  filter, 5m confirms structure, 1m triggers; 30m is demoted to
   *                  a CONTEXT/SIZING modifier. A neutral or mildly-opposite 30m no
   *                  longer hard-blocks (it caps size + adds caution), but a STRONG
   *                  opposite 30m still blocks. 15m against the trade still blocks.
   * Any unrecognized value falls back to "htf_30_15". Default: "htf_30_15".
   */
  timeframeModel: "htf_30_15" | "ltf_1_5_15";
  /**
   * Under ltf_1_5_15 only: the |30m trend score| AGAINST the trade direction at or
   * above which the 30m is treated as a STRONG opposite and the entry is BLOCKED
   * (rather than merely size-capped). A 30m opposing score weaker than this is a
   * mild/context opposite → allowed with the not-aligned size cap. Default: 45.
   */
  timeframeModelStrong30mOpposeScore: number;
  /**
   * Under ltf_1_5_15 only: per-signal contract cap applied when the 30m is NOT
   * aligned with the trade direction (neutral or mild-opposite). When the 30m DOES
   * agree, normal 4/3/2 sizing applies. Default: 2.
   */
  timeframeModelNotAlignedMaxContracts: number;

  // ── Setup ranking + chop / re-entry / late-entry tuning (2026-06-11 replay) ───
  /**
   * Rank structured setups (PULLBACK_CONTINUATION_*, tagged VWAP reclaim/fade)
   * ABOVE generic single-bar continuation/rejection cards when more than one
   * candidate qualifies, so a weak one-shot card cannot win over a stronger
   * structured setup. The A+ gate and smart selector run unchanged AFTER
   * ranking — this only re-orders the candidate list. Default: true.
   */
  structuredRankEnabled: boolean;
  /**
   * Minimum |trigger − VWAP| separation (in BASIS POINTS of spot) required for a
   * GENERIC continuation / single-bar VWAP entry. Targets hard-stop losers
   * entered inside the VWAP chop band. Structured pullback-continuation with a
   * valid level hold + trigger confirmation is EXEMPT. Default: 0 (disabled).
   */
  minVwapSeparationBps: number;
  /**
   * Minimum 1m trigger-candle range (high − low, in BASIS POINTS of spot) for a
   * GENERIC entry. Filters tiny indecision bars in chop. Structured
   * pullback-continuation is EXEMPT. Default: 0 (disabled).
   */
  minTriggerRangeBps: number;
  /**
   * Additive confidence points granted to a PULLBACK_CONTINUATION_* setup — the
   * cleanest source in the replay. Influences the confidence floor/ranking ONLY;
   * sizing is cash-bound and is never changed by this. Does NOT bypass the A+
   * gate, proximity, or the non-contradicting 30m trend. Clamped so total
   * confidence never exceeds 100. Default: 0 (no boost).
   */
  pullbackConfidenceBoost: number;
  /**
   * After a HARD STOP exit, block fresh SAME-DIRECTION entries for this many
   * seconds. Opposite-direction high-quality reversals stay allowed. ONLY hard
   * stops arm this — breakeven / profit-lock / trail / flatten exits do not.
   * Default: 300 (5 min). Set <= 0 to disable.
   */
  hardStopDirectionCooldownSec: number;
  /**
   * Same-direction post-hard-stop cooldown specifically for the RANGE_CHOP regime
   * (2026-06-12 deep dive: midday hard-stops clustered 5-in-33-min in chop). When
   * the live regime is RANGE_CHOP this longer cooldown is used instead of
   * `hardStopDirectionCooldownSec`; TREND_UP / TREND_DOWN keep the shorter one.
   * Opposite-direction high-quality reversals stay allowed. Default: 420 (7 min).
   */
  hardStopChopCooldownSec: number;
  // ── Midday chop limiter (2026-06-15 replay: morning gains given back in midday churn) ──
  /**
   * Master switch for the midday chop limiter. When OFF (default) every midday
   * limiter rule below is inert and entry behavior is byte-identical to before.
   * The limiter only ever activates inside [middayChopStartCt, middayChopEndCt)
   * CT and only ADDS entry blocks — it never opens a trade or loosens a guard.
   * Default: false.
   */
  middayChopLimiterEnabled: boolean;
  /** Midday-window start, CT "HH:MM". Empty/invalid ⇒ window disabled. Default: "12:00". */
  middayChopStartCt: string;
  /** Midday-window end (exclusive), CT "HH:MM". Empty/invalid ⇒ window disabled. Default: "14:00". */
  middayChopEndCt: string;
  /**
   * Rule 2: after this many SAME-DIRECTION hard stops within the midday window
   * today, pause fresh same-side entries for middayChopCooldownSec. Opposite
   * direction is never affected. Default: 2.
   */
  middayChopSameDirHardStops: number;
  /**
   * Rule 2/4 cooldown seconds, measured from the most recent in-window hard stop
   * (Rule 2) or in-window same-zone entry (Rule 4). Default: 900 (15 min).
   */
  middayChopCooldownSec: number;
  /**
   * Rule 3: when true, a midday candidate sitting near VWAP (within
   * middayChopNearVwapBps) in a RANGE_CHOP/unknown regime is blocked unless the
   * caller marks it as a confirmed breakout. Default: true.
   */
  middayChopRequireBreakoutConfirm: boolean;
  /** Rule 3: "near VWAP" threshold in bps of spot. Default: 8. */
  middayChopNearVwapBps: number;
  /**
   * Rule 4: a fresh midday candidate whose spot is within this many bps of a
   * prior in-window same-side entry (inside the cooldown) is blocked as a
   * repeat-zone re-entry. Default: 10.
   */
  middayChopRepeatZoneBps: number;
  /**
   * Latest CT wall-clock time (HH:MM, 24h) at which a FRESH entry may open.
   * Entries at/after this are blocked so late chop trades do not open right
   * before the 14:30 CT flatten. Existing positions are still managed /
   * flattened — this is an ENTRY-ONLY gate. Empty string disables it.
   * Default: "14:25".
   */
  latestEntryCutoffLocal: string;
  // ── Regime-aware chop filtering (2026-06-09..11 real-week replay) ─────────────
  /**
   * Master auto switch: when true, the chop filters below auto-activate ONLY in a
   * RANGE_CHOP regime and stay OFF during TREND_UP / TREND_DOWN. The real-week
   * replay showed the tight filters hurt trending tape but help chop tape, so the
   * recommended path is to let regime detection decide. The legacy global
   * minVwapSeparationBps / minTriggerRangeBps remain an always-on, regime-
   * independent manual override (they apply in every regime). Default: true.
   */
  regimeFiltersEnabled: boolean;
  /**
   * Min |trigger − VWAP| separation (bps of spot) applied to a GENERIC entry when
   * the regime is RANGE_CHOP (or forced). Equivalent to minVwapSeparationBps but
   * gated by regime. Effective value = max(minVwapSeparationBps, active ? this : 0).
   * Default: 8.
   */
  chopVwapSeparationBps: number;
  /**
   * Min 1m trigger-candle range (bps of spot) applied to a GENERIC entry when the
   * regime is RANGE_CHOP (or forced). Regime-gated counterpart of minTriggerRangeBps.
   * Effective value = max(minTriggerRangeBps, active ? this : 0). Default: 4.
   */
  chopTriggerRangeBps: number;
  /**
   * Force the chop filters to apply in ALL regimes (bypass regime detection). Use
   * to reproduce the always-on tuned variant regardless of trend. Default: false.
   */
  forceChopFilters: boolean;
  /**
   * Composite |30m+15m trend score| at/below which the market is classified
   * RANGE_CHOP. Higher = more tape counts as chop (filters activate more often).
   * Default: 22 (matches the 30m neutral band in scoreTrend).
   */
  chopTrendScoreMax: number;

  // ── Regime chop-microstructure detector (2026-06-16: classifier mislabels
  //    midday chop as TREND because scoreTrend only rewards static position) ──
  /**
   * Master switch for the chop-microstructure overlay in detectMarketRegime.
   * When OFF (default) regime classification is byte-identical to before. When
   * ON, a borderline TREND (|composite| below the trend-confirm ceiling) that
   * also shows chop microstructure on the 5m tape — price hugging VWAP, repeated
   * VWAP crosses, low net directional progress — is DOWNGRADED to RANGE_CHOP.
   * A strong composite (≥ regimeChopTrendConfirmScore) is never downgraded, so
   * genuine trends are preserved. Default: false.
   */
  regimeChopDetectEnabled: boolean;
  /**
   * Number of trailing 5m bars inspected for chop microstructure. Default: 8.
   */
  regimeChopLookbackBars: number;
  /**
   * A 5m bar "hugs VWAP" when |close − vwap| ≤ this many bps of close. The
   * compression signal fires when the fraction of hugging bars over the lookback
   * window is ≥ regimeChopVwapHugFrac. Default: 10 bps (calibrated on the
   * 2026-06-15 drift-up chop day, where midday re-entries sat 6–10 bps above a
   * flat VWAP — 6 bps was too tight to flag them).
   */
  regimeChopVwapHugBps: number;
  /**
   * Fraction of lookback bars that must hug VWAP for the compression signal to
   * fire. Default: 0.6 (60%).
   */
  regimeChopVwapHugFrac: number;
  /**
   * Minimum number of close-vs-VWAP sign flips over the lookback window for the
   * repeated-cross signal to fire. Default: 3.
   */
  regimeChopMinVwapCrosses: number;
  /**
   * Net-progress efficiency = |net close move| / sum(|bar-to-bar move|) over the
   * lookback. At/below this the move is "going nowhere" (choppy). Default: 0.35.
   */
  regimeChopMaxNetProgress: number;
  /**
   * Number of the above chop signals (compression, repeated crosses, low net
   * progress) that must fire together to downgrade a borderline TREND to
   * RANGE_CHOP. Default: 2 (of 3).
   */
  regimeChopMinSignals: number;
  /**
   * |composite| at/above which a TREND is considered strong enough that the chop
   * overlay will NOT downgrade it, regardless of microstructure. Protects real
   * trends. Default: 55.
   */
  regimeChopTrendConfirmScore: number;

  // ── Contract spread/liquidity filter (Phase 1B) ───────────────────────────
  // A post-selection, pre-entry quote-quality gate. Distinct from the baseline
  // 0.30 maxSpreadPct quality filter — these use their OWN env names so the two
  // never collide (BOT_MAX_OPTION_SPREAD_PCT, not BOT_MAX_SPREAD_PCT).
  /** Master switch for the contract liquidity filter. Default: true. */
  contractLiquidityFilterEnabled: boolean;
  /** Max bid/ask spread as a fraction of mid (e.g. 0.12 = 12%). Default: 0.12. */
  maxOptionSpreadPct: number;
  /** Minimum contract volume (skipped in paper when depth absent). Default: 100. */
  minOptionVolume: number;
  /** Minimum open interest (skipped in paper when depth absent). Default: 100. */
  minOptionOpenInterest: number;
  /** Minimum bid price. Default: 0.05. */
  minOptionBid: number;
  /** Max premium (mid) ceiling; 0 disables the ceiling. Default: 0. */
  maxOptionPremium: number;
  /** Quote staleness threshold in seconds (when a quoteTime is available). Default: 30. */
  quoteStaleSec: number;
  /**
   * Liquidity filter mode. "live_strict_paper_warn": strict BLOCK in live-auto
   * (missing/stale quote fails safe), warn (REQUIRES_REVIEW) in paper/backtest
   * and SKIP depth rules when those fields are absent so price-only backtests
   * are not broken. "live_strict_missing_timestamp_warn": identical to the
   * default EXCEPT a quote whose timestamp is MISSING (not stale) WARNS instead
   * of blocking — but only when the quote came from the current request and all
   * other liquidity checks passed; a present-but-stale timestamp still BLOCKS.
   * Any other value is treated as the default. Default: "live_strict_paper_warn".
   */
  liquidityFilterMode: string;
  /**
   * Derived from liquidityFilterMode === "live_strict_missing_timestamp_warn".
   * When true, a missing (not stale) quote timestamp in live-auto warns instead
   * of fail-safe blocking, gated on a current-request quote + all other checks
   * passing. Inert (false) under the default strict mode.
   */
  liquidityWarnMissingTimestamp: boolean;

  // ── Real options quote replay (Phase 2) ───────────────────────────────────
  // Backtest/report-only. When enabled, the replay script aligns each candle to
  // real option quotes (from BOT_OPTIONS_REPLAY_PATH) and computes a model-vs-
  // real fill comparison. Defaults reproduce the modeled baseline exactly.
  // These NEVER affect live trading or P&L — slippage is report-only.
  /** Master switch for real-quote replay (backtest only). Default: false. */
  optionsReplayEnabled: boolean;
  /** Directory holding SPY_<YYYY-MM-DD>.csv|.jsonl option-quote files. */
  optionsReplayPath: string;
  /** Max age (seconds) for a real quote to count as fresh; older → stale. Default: 60. */
  optionsReplayMaxStaleSec: number;
  /** Fill model: "mid" | "bidask" (conservative, default) | "spreadFactor". */
  optionsFillMode: FillMode;
  /** Spread factor used only when optionsFillMode === "spreadFactor". Default: 1.0. */
  optionsFillSpreadFactor: number;
  /** When a real quote is missing/stale: "modeled" (fall back, default) | "skip". */
  optionsReplayOnMissing: "modeled" | "skip";

  // ── Phase 3: entry upgrades (opening range / VWAP bands / structure) ──────────
  // SAFE-ACTIVATED by default (operator request). They add new setup sources and
  // quality scoring; they never blanket-block a strong structured pullback/retest
  // in trend. Failed-breakout reversal (countertrend) stays OFF by default.
  /** Master switch for opening-range break/retest setups. Default: true (activated). */
  openingRangeEnabled: boolean;
  /** OR window minutes evaluated for break/retest (comma list). Default: "5,15,30". */
  openingRangeMinutes: string;
  /** Min confidence for an OR break/retest setup to be actionable. Default: 70. */
  openingRangeMinConfidence: number;
  /** Master switch for failed-breakout reversal setups. Default: false. */
  failedBreakoutReversalEnabled: boolean;
  /** Min confidence for a failed-breakout reversal setup. Default: 72. */
  failedBreakoutMinConfidence: number;
  /** Master switch for retest-continuation setups (cleaner generic continuation). Default: false. */
  retestContinuationEnabled: boolean;
  // ── Double top / double bottom reversal patterns ─────────────────────────────
  // Disabled-by-default new setup source (two-flag safety model). OFF ⇒ no
  // DOUBLE_* card is ever emitted and behavior is byte-identical to before. When
  // detection is ON the card surfaces on the dashboard/scorecard as analysis-only
  // (`Wait`) unless `doublePatternTradeEnabled` is ALSO on AND the pattern is
  // confirmed — only then does it carry a Call/Put bias that can drive an entry.
  /** Master switch: detect + emit DOUBLE_TOP/DOUBLE_BOTTOM cards. Default: false. */
  doublePatternEnabled: boolean;
  /**
   * When detection is on, allow a CONFIRMED pattern to carry a tradable bias
   * (double-bottom → Call, double-top → Put). Off ⇒ card is analysis-only `Wait`
   * and can never auto-enter. Default: false.
   */
  doublePatternTradeEnabled: boolean;
  /** Pivot half-width handed to findSwings for the two tops/bottoms. Default: 2. */
  doublePatternPivotWidth: number;
  /** Max |peak1−peak2| as a fraction of price (bps) for the twin pivots. Default: 15. */
  doublePatternToleranceBps: number;
  /** Min bars between the two pivots (too-close = noise). Default: 3. */
  doublePatternMinSeparationBars: number;
  /** Max bars between the two pivots (too-far = unrelated swings). Default: 40. */
  doublePatternMaxSeparationBars: number;
  /** Require a neckline break (close beyond it) before a pattern is confirmed. Default: true. */
  doublePatternRequireNecklineBreak: boolean;
  /** Confidence floor for a confirmed double pattern. Default: 65. */
  doublePatternMinConfidence: number;
  /**
   * Which pattern sides may carry a tradable bias. Gates trade/actionable
   * eligibility ONLY — detection cards (when doublePatternEnabled) always still
   * surface for analysis. "both" (default) = current behavior; "top" = only
   * double-top → Put is trade-eligible (double-bottom stays analysis-only Wait);
   * "bottom" = only double-bottom → Call; "none" = neither side ever carries a
   * bias. Backtests showed double-top is high-quality while double-bottom is
   * weak, so "top" lets you paper test top-only puts. Default: "both".
   */
  doublePatternSides: "both" | "top" | "bottom" | "none";
  // ── Double-pattern CONFIRMATION boost ───────────────────────────────────────
  // A distinct, additive use of double-pattern detection: instead of emitting the
  // pattern as its OWN setup that competes in the ranking, a confirmed double-TOP
  // can act as extra validation that lifts the confidence of an EXISTING Put-biased
  // setup. This never creates a standalone trade, never relabels a setup, and never
  // changes ranking order beyond the confidence nudge it applies to a put already
  // present. Requires doublePatternEnabled (detection) to be on to have any effect.
  /**
   * Master switch for the confirmation boost. When on AND detection is on, a
   * confirmed double-top aligned with an existing Put setup raises that put's
   * confidence by doubleTopPutConfirmationBoost (capped at 100). Default: false
   * ⇒ no confidence/rationale change (byte-identical to before).
   */
  doublePatternConfirmationBoostEnabled: boolean;
  /**
   * Confidence points added to an existing Put setup when a confirmed double-top
   * confirms it. Clamped to ≥ 0; the boosted confidence is capped at 100. Calls
   * are never boosted; double-bottom never boosts (top-only validation by design).
   * Default: 7.
   */
  doubleTopPutConfirmationBoost: number;
  /** Master switch for VWAP distance-band scoring. Default: false. */
  vwapBandsEnabled: boolean;
  /** Chop band: |dist-to-VWAP| ≤ this (bps) is too-close-to-VWAP chop. Default: 6. */
  vwapChopBandBps: number;
  /** Extended band: |dist-to-VWAP| ≥ this (bps) is extended/chase risk. Default: 45. */
  vwapExtendedBandBps: number;
  /**
   * Regime-aware retune. In a confirmed trend (TREND_UP/TREND_DOWN) the chop band
   * is NARROWED (× this, <1) so only generic entries sitting EXTREMELY close to
   * VWAP are downgraded — a generic continuation riding a trend a healthy distance
   * off VWAP is no longer suppressed. RANGE_CHOP uses the full (un-multiplied) band.
   * Default: 0.5 (chop band halves in trend).
   */
  vwapTrendChopMultiplier: number;
  /**
   * In a confirmed trend the extended band is WIDENED (× this, >1) so only an
   * extreme chase is downgraded, and ONLY when the extension runs AGAINST the
   * trend direction (a Call extended below VWAP / a Put extended above VWAP).
   * An extension that AGREES with the trend (Call stretched above a rising VWAP)
   * is the trend itself and is never downgraded. Default: 1.6.
   */
  vwapTrendExtendedMultiplier: number;
  /** Master switch for higher-low/lower-high structure gating. Default: false. */
  structureGateEnabled: boolean;
  /**
   * When structure gating is on: "require" downgrades a generic entry lacking the
   * supportive structure to REQUIRES_REVIEW; "prefer" only nudges scoring (never
   * blocks). Structured pullback/retest setups are exempt. Default: "prefer".
   */
  structureGateMode: "prefer" | "require";

  // ── Phase 4: exit / risk upgrades ─────────────────────────────────────────────
  // SAFE-ACTIVATED by default (operator request). Protective-only — the highest
  // protective stop always wins (rules only ever RAISE stopPrice, never loosen it).
  // LIVE partial sell-to-close stays OFF until partialExitsLiveEnabled is set true.
  /** Master switch for contract-aware partial-exit PLANNING (paper/report-only). Default: true (activated). */
  partialExitPlanningEnabled: boolean;
  /**
   * Master switch for LIVE partial sell-to-close execution. Default: false (OFF).
   * When false, partial tiers are planned/reported only — NO partial order is ever
   * sent. When true, AND full live autonomy is armed (autoTradeEnabled && liveEnabled
   * && !killSwitch), a reached tier sends a real sell_to_close for the trim quantity
   * exactly once (idempotent per tier/position). Single-contract positions never trim.
   * This is a SEPARATE, additional gate on top of the existing live-order gates.
   */
  partialExitsLiveEnabled: boolean;
  /** Master switch for regime-adaptive trailing giveback. Default: false. */
  adaptiveTrailEnabled: boolean;
  /** Trail giveback fraction in a trending regime (wider). Default: 0.08. */
  adaptiveTrailTrendGiveback: number;
  /** Trail giveback fraction in a chop/range regime (tighter). Default: 0.05. */
  adaptiveTrailChopGiveback: number;
  /** Trail giveback fraction within the near-close window (tightest). Default: 0.03. */
  adaptiveTrailNearCloseGiveback: number;
  /** Minutes before the flatten cutoff at which "near close" tightening applies. Default: 20. */
  adaptiveTrailNearCloseMin: number;
  /** Master switch for the time-in-trade stop/tighten. Default: false. */
  timeInTradeStopEnabled: boolean;
  /** Minutes after entry to evaluate the time-in-trade rule. Default: 5. */
  timeInTradeMinutes: number;
  /** MFE fraction below which a stale trade is tightened/exited at the time check. Default: 0.05. */
  timeInTradeMinMfe: number;
  /**
   * "tighten" raises the stop to breakeven on a stale low-MFE trade; "exit" closes it.
   * Default: "tighten".
   */
  timeInTradeAction: "tighten" | "exit";
  /**
   * Apply the time-in-trade rule to all positions ("all") or only generic /
   * low-confidence ones ("generic"). Default: "generic" (never kills valid
   * structured pullback/retest runners).
   */
  timeInTradeScope: "generic" | "all";
  /** Master switch for runner protection after a big move. Default: false. */
  runnerProtectionEnabled: boolean;
  /** Peak MFE fraction that triggers a runner-protection lock (e.g. +0.75 = +75%). Default: 0.75. */
  runnerLockTriggerFraction: number;
  /** Profit fraction the stop is raised to lock once the trigger is hit (e.g. +0.40 = +40%). Default: 0.40. */
  runnerLockFraction: number;
}

function envInt(name: string, fallback: number): number {
  const raw = process.env[name];
  if (!raw) return fallback;
  const parsed = parseInt(raw, 10);
  return Number.isFinite(parsed) ? parsed : fallback;
}

function envFloat(name: string, fallback: number): number {
  const raw = process.env[name];
  if (!raw) return fallback;
  const parsed = parseFloat(raw);
  return Number.isFinite(parsed) ? parsed : fallback;
}

function envBool(name: string, fallback: boolean): boolean {
  const raw = process.env[name]?.toLowerCase();
  if (raw === "true" || raw === "1") return true;
  if (raw === "false" || raw === "0") return false;
  return fallback;
}

function envStr(name: string, fallback: string): string {
  const raw = process.env[name];
  return raw && raw.trim() ? raw.trim() : fallback;
}

function envFillMode(name: string, fallback: FillMode): FillMode {
  const raw = process.env[name]?.trim().toLowerCase();
  if (raw === "mid" || raw === "bidask" || raw === "spreadfactor") {
    return raw === "spreadfactor" ? "spreadFactor" : raw;
  }
  return fallback;
}

/**
 * Parse BOT_DOUBLE_PATTERN_SIDES. Accepts both/top/bottom/none (case-insensitive)
 * plus the doubletop/doublebottom aliases. Any unrecognized value falls back to
 * "both" — the safe default that preserves current behavior, since side gating
 * only ever narrows (never widens) what is trade-eligible.
 */
function envDoublePatternSides(
  name: string,
): "both" | "top" | "bottom" | "none" {
  const raw = process.env[name]?.trim().toLowerCase();
  if (raw === "both") return "both";
  if (raw === "top" || raw === "doubletop") return "top";
  if (raw === "bottom" || raw === "doublebottom") return "bottom";
  if (raw === "none") return "none";
  return "both";
}

/** Runtime-mutable kill switch. Toggle via POST /api/bot/kill-switch */
let _killSwitchActive = envBool("BOT_KILL_SWITCH", false);

export function setKillSwitch(value: boolean): void {
  _killSwitchActive = value;
}

export function getKillSwitchState(): boolean {
  return _killSwitchActive;
}

export function getBotConfig(): BotConfig {
  const token = process.env.TRADIER_TOKEN ?? null;
  const accountId = process.env.TRADIER_ACCOUNT_ID ?? null;
  const wantsLive = process.env.TRADIER_ENABLE_LIVE_TRADING?.toLowerCase() === "true";
  const liveEnabled = wantsLive && !!token && !!accountId;

  // Default to production Tradier when live is enabled, sandbox otherwise.
  const defaultBase = liveEnabled
    ? "https://api.tradier.com"
    : "https://sandbox.tradier.com";
  const tradierBaseUrl = process.env.TRADIER_BASE_URL ?? defaultBase;

  return {
    liveEnabled,
    accountId,
    tradierToken: token,
    tradierBaseUrl,

    // 0 (or any value <= 0) means NO explicit per-trade cap — sizing is bounded
    // by preferred size, cash, and per-trade risk instead. Default 0 so the
    // preferred (4) can apply unless an operator sets an explicit cap.
    maxContractsPerTrade: envInt("BOT_MAX_CONTRACTS_PER_TRADE", 0),
    preferredContractsPerTrade: envInt("BOT_PREFERRED_CONTRACTS_PER_TRADE", 4),
    minContractsPerTrade: envInt("BOT_MIN_CONTRACTS_PER_TRADE", 2),
    // 0 (or any value <= 0, e.g. -1) means UNLIMITED — see canOpenPosition().
    maxOpenPositions: envInt("BOT_MAX_OPEN_POSITIONS", 0),
    maxTradesPerDay: envInt("BOT_MAX_TRADES_PER_DAY", 0),
    maxDailyLoss: envFloat("BOT_MAX_DAILY_LOSS", 600),
    stopLossFraction: envFloat("BOT_STOP_LOSS_FRACTION", 0.20),
    regimeAwareStopEnabled: envBool("BOT_REGIME_AWARE_STOP_ENABLED", false),
    trendStopLossFraction: envFloat("BOT_TREND_STOP_LOSS_FRACTION", 0.25),
    chopStopLossFraction: envFloat("BOT_CHOP_STOP_LOSS_FRACTION", 0.20),
    trim1Fraction: envFloat("BOT_TRIM1_FRACTION", 0.30),
    trim2Fraction: envFloat("BOT_TRIM2_FRACTION", 0.60),

    takeProfitFraction: envFloat("BOT_TAKE_PROFIT_FRACTION", 0.40),
    trailStartFraction: envFloat("BOT_TRAIL_START_FRACTION", 0.25),
    trailGivebackFraction: envFloat("BOT_TRAIL_GIVEBACK_FRACTION", 0.05),
    breakevenArmFraction: envFloat("BOT_BREAKEVEN_ARM_FRACTION", 0.10),
    profitLockArmFraction: envFloat("BOT_PROFIT_LOCK_ARM_FRACTION", 0.15),
    profitLockProfitFraction: envFloat("BOT_PROFIT_LOCK_PROFIT_FRACTION", 0.05),
    maxLossPerTrade: envFloat("BOT_MAX_LOSS_PER_TRADE", 100),
    accountStartBalance: envFloat("BOT_ACCOUNT_START_BALANCE", 1326.24),
    minOptionPremium: envFloat("BOT_MIN_OPTION_PREMIUM", 0.15),
    maxSpreadPct: envFloat("BOT_MAX_SPREAD_PCT", 0.30),

    flattenHourCT: envInt("BOT_FLATTEN_HOUR_CT", 14),
    flattenMinuteCT: envInt("BOT_FLATTEN_MINUTE_CT", 30),
    minConfidence: envInt("BOT_MIN_CONFIDENCE", 55),
    allowMediumConfidence: envBool("BOT_ALLOW_MEDIUM_CONFIDENCE", true),
    minUnusualScore: envInt("BOT_MIN_UNUSUAL_SCORE", 60),
    otmStrikes: envInt("BOT_OTM_STRIKES", 1),
    contractSelectionMode:
      process.env.BOT_CONTRACT_SELECTION_MODE?.toLowerCase() === "fixed_otm"
        ? "fixed_otm"
        : "best_liquid",
    selectorMaxOtmStrikes: envInt("BOT_SELECTOR_MAX_OTM_STRIKES", 2),
    selectorPreferredMinPremium: envFloat("BOT_SELECTOR_PREFERRED_MIN_PREMIUM", 0.70),
    selectorDeltaMin: envFloat("BOT_SELECTOR_DELTA_MIN", 0.35),
    selectorDeltaMax: envFloat("BOT_SELECTOR_DELTA_MAX", 0.55),
    selectorPreferredMaxSpreadPct: envFloat("BOT_SELECTOR_PREFERRED_MAX_SPREAD_PCT", 0.25),
    killSwitchActive: _killSwitchActive,
    newsBlackoutMinutes: envInt("BOT_NEWS_BLACKOUT_MINUTES", 10),

    entryTimeGuardEnabled: envBool("BOT_ENTRY_TIME_GUARD_ENABLED", true),
    entryBlackoutOpenMin: envInt("BOT_ENTRY_BLACKOUT_OPEN_MIN", 15),
    entryBlackoutCloseMin: envInt("BOT_ENTRY_BLACKOUT_CLOSE_MIN", 15),

    autoTradeEnabled: envBool("TRADIER_AUTO_TRADE", false),
    automationIntervalMs: envInt("BOT_AUTOMATION_INTERVAL_MS", 15_000),
    exitManagementIntervalMs: envInt("BOT_EXIT_MANAGEMENT_INTERVAL_MS", 8_000),
    autoMinConfidence: envInt("BOT_AUTO_MIN_CONFIDENCE", 70),
    autoFlattenHourCT: envInt("BOT_FLATTEN_TIME_CT_HOUR", 14),
    autoFlattenMinuteCT: envInt("BOT_FLATTEN_TIME_CT_MINUTE", 55),
    autoEntryCooldownMs: envInt("BOT_AUTO_ENTRY_COOLDOWN_MS", 300_000),

    requireFreshData: envBool("BOT_REQUIRE_FRESH_DATA", true),
    maxCandleStalenessSec: envInt("BOT_MAX_CANDLE_STALENESS_SEC", 120),

    openOverrideEnabled: envBool("BOT_OPEN_OVERRIDE_ENABLED", true),
    openOverrideStartEtMin: envInt("BOT_OPEN_OVERRIDE_START_ET_MIN", 570),
    openOverrideEndEtMin: envInt("BOT_OPEN_OVERRIDE_END_ET_MIN", 575),
    openOverrideMinOptionScore: envInt("BOT_OPEN_OVERRIDE_MIN_OPTION_SCORE", 90),
    openOverrideMinConfidence: envInt("BOT_OPEN_OVERRIDE_MIN_CONFIDENCE", 80),
    openOverrideMinImpulseCandles: envInt("BOT_OPEN_OVERRIDE_MIN_IMPULSE_CANDLES", 2),
    openOverrideMinVelocityAtr: envFloat("BOT_OPEN_OVERRIDE_MIN_VELOCITY_ATR", 1.5),

    aplusOpeningExceptionEnabled: envBool("BOT_APLUS_OPENING_EXCEPTION_ENABLED", false),
    aplusOpeningExceptionUntilMin: envInt("BOT_APLUS_OPENING_EXCEPTION_UNTIL_MIN", 30),
    aplusOpeningExceptionMinConfidence: envInt("BOT_APLUS_OPENING_EXCEPTION_MIN_CONFIDENCE", 85),
    aplusOpeningExceptionMinImpulseCandles: envInt("BOT_APLUS_OPENING_EXCEPTION_MIN_IMPULSE_CANDLES", 2),
    aplusOpeningExceptionMinVelocityAtr: envFloat("BOT_APLUS_OPENING_EXCEPTION_MIN_VELOCITY_ATR", 1.0),
    aplusOpeningExceptionMaxContracts: envInt("BOT_APLUS_OPENING_EXCEPTION_MAX_CONTRACTS", 0),
    aplusOpeningExceptionCooldownSec: envInt("BOT_APLUS_OPENING_EXCEPTION_COOLDOWN_SEC", 0),

    rearmWindowSec: envInt("BOT_REARM_WINDOW_SEC", 150),

    aplusEntryOnly: envBool("BOT_APLUS_ENTRY_ONLY", false),
    aplusProximityPct: envFloat("BOT_APLUS_PROXIMITY_PCT", 0.0015),
    aplusMinLevelStrength: envInt("BOT_APLUS_MIN_LEVEL_STRENGTH", 50),
    aplusMinConfidence: envInt("BOT_APLUS_MIN_CONFIDENCE", 70),
    vwapReclaimEnabled: envBool("BOT_VWAP_RECLAIM_ENABLED", true),
    vwapFadeEnabled: envBool("BOT_VWAP_FADE_ENABLED", true),
    vwapProximityBps: envFloat("BOT_VWAP_PROXIMITY_BPS", 12),
    vwapMinConfidence: envInt("BOT_VWAP_MIN_CONFIDENCE", 58),

    pullbackContinuationEnabled: envBool("BOT_PULLBACK_CONTINUATION_ENABLED", true),
    pullbackMtfMemoryBypassEnabled: envBool("BOT_PULLBACK_MTF_MEMORY_BYPASS_ENABLED", true),
    pullbackMinConfidence: envInt("BOT_PULLBACK_MIN_CONFIDENCE", 70),
    pullbackTrendOnly: envBool("BOT_PULLBACK_TREND_ONLY", true),
    pullbackAllowChop: envBool("BOT_PULLBACK_ALLOW_CHOP", false),

    // Old 5m-CONFIRMED/1m-pending relax: released LATE on extended candles and lost
    // -$248 in the 2026-06-12 replay. Default OFF now that the smarter 5m-pending
    // bypass below replaces it. Render: BOT_RELAX_CALL_LTF_CONFIRMATION=false.
    relaxCallLtfConfirmation: envBool("BOT_RELAX_CALL_LTF_CONFIRMATION", false),
    callLtfRelaxMinConfidence: envInt("BOT_CALL_LTF_RELAX_MIN_CONFIDENCE", 70),
    callLtfRelaxRequireTrend: envBool("BOT_CALL_LTF_RELAX_REQUIRE_TREND", true),
    callLtfRelaxRequireAplus: envBool("BOT_CALL_LTF_RELAX_REQUIRE_A_PLUS", true),
    callLtfAllow5mPending: envBool("BOT_CALL_LTF_ALLOW_5M_PENDING", true),
    callLtf5mPendingMinConfidence: envInt("BOT_CALL_LTF_5M_PENDING_MIN_CONFIDENCE", 70),
    callLtf5mPendingRequireAplus: envBool("BOT_CALL_LTF_5M_PENDING_REQUIRE_A_PLUS", true),
    callMaxVwapExtBps: envFloat("BOT_CALL_MAX_VWAP_EXT_BPS", 45),
    genericContinuationCallMinConfidence: envInt("BOT_GENERIC_CONTINUATION_CALL_MIN_CONFIDENCE", 80),
    genericContinuationPutMinConfidence: envInt("BOT_GENERIC_CONTINUATION_PUT_MIN_CONFIDENCE", 0),

    morningMomentumExceptionEnabled: envBool("BOT_MORNING_MOMENTUM_EXCEPTION_ENABLED", false),
    morningMomentumMinConfidence: envInt("BOT_MORNING_MOMENTUM_MIN_CONFIDENCE", 62),
    morningMomentumMaxConfidence: envInt("BOT_MORNING_MOMENTUM_MAX_CONFIDENCE", 69),
    morningMomentumStartCt: process.env.BOT_MORNING_MOMENTUM_START_CT ?? "09:45",
    morningMomentumEndCt: process.env.BOT_MORNING_MOMENTUM_END_CT ?? "11:30",
    morningMomentumMaxVwapExtBps: envFloat("BOT_MORNING_MOMENTUM_MAX_VWAP_EXT_BPS", 35),
    morningMomentumMinResistanceBps: envFloat("BOT_MORNING_MOMENTUM_MIN_RESISTANCE_BPS", 15),
    morningMomentumMaxContracts: envInt("BOT_MORNING_MOMENTUM_MAX_CONTRACTS", 2),

    callLtfPullbackRelaxEnabled: envBool("BOT_CALL_LTF_PULLBACK_RELAX_ENABLED", false),
    callLtfPullbackMinConfidence: envInt("BOT_CALL_LTF_PULLBACK_MIN_CONFIDENCE", 65),
    callLtfPullbackMaxVwapExtBps: envFloat("BOT_CALL_LTF_PULLBACK_MAX_VWAP_EXT_BPS", 35),
    callLtfPullbackMinResistanceBps: envFloat("BOT_CALL_LTF_PULLBACK_MIN_RESISTANCE_BPS", 15),
    callLtfPullbackMaxContracts: envInt("BOT_CALL_LTF_PULLBACK_MAX_CONTRACTS", 2),
    callLtfPullbackWindowStartCt: process.env.BOT_CALL_LTF_PULLBACK_WINDOW_START_CT ?? "09:45",
    callLtfPullbackWindowEndCt: process.env.BOT_CALL_LTF_PULLBACK_WINDOW_END_CT ?? "11:30",
    callLtfPullbackRequireTrendUp: envBool("BOT_CALL_LTF_PULLBACK_REQUIRE_TREND_UP", true),

    timeframeModel:
      process.env.BOT_TIMEFRAME_MODEL === "ltf_1_5_15" ? "ltf_1_5_15" : "htf_30_15",
    timeframeModelStrong30mOpposeScore: envFloat("BOT_TIMEFRAME_MODEL_STRONG_30M_OPPOSE_SCORE", 45),
    timeframeModelNotAlignedMaxContracts: envInt("BOT_TIMEFRAME_MODEL_NOT_ALIGNED_MAX_CONTRACTS", 2),

    structuredRankEnabled: envBool("BOT_STRUCTURED_RANK_ENABLED", true),
    minVwapSeparationBps: envFloat("BOT_MIN_VWAP_SEPARATION_BPS", 0),
    minTriggerRangeBps: envFloat("BOT_MIN_TRIGGER_RANGE_BPS", 0),
    pullbackConfidenceBoost: envFloat("BOT_PULLBACK_CONFIDENCE_BOOST", 0),
    hardStopDirectionCooldownSec: envInt("BOT_HARD_STOP_DIRECTION_COOLDOWN_SEC", 300),
    hardStopChopCooldownSec: envInt("BOT_HARD_STOP_CHOP_COOLDOWN_SEC", 420),
    middayChopLimiterEnabled: envBool("BOT_MIDDAY_CHOP_LIMITER_ENABLED", false),
    middayChopStartCt: envStr("BOT_MIDDAY_CHOP_START_CT", "12:00"),
    middayChopEndCt: envStr("BOT_MIDDAY_CHOP_END_CT", "14:00"),
    middayChopSameDirHardStops: envInt("BOT_MIDDAY_CHOP_SAME_DIR_HARD_STOPS", 2),
    middayChopCooldownSec: envInt("BOT_MIDDAY_CHOP_COOLDOWN_SEC", 900),
    middayChopRequireBreakoutConfirm: envBool("BOT_MIDDAY_CHOP_REQUIRE_BREAKOUT_CONFIRM", true),
    middayChopNearVwapBps: envFloat("BOT_MIDDAY_CHOP_NEAR_VWAP_BPS", 8),
    middayChopRepeatZoneBps: envFloat("BOT_MIDDAY_CHOP_REPEAT_ZONE_BPS", 10),
    latestEntryCutoffLocal: process.env.BOT_LATEST_ENTRY_CUTOFF_LOCAL ?? "14:25",

    regimeFiltersEnabled: envBool("BOT_REGIME_FILTERS_ENABLED", true),
    chopVwapSeparationBps: envFloat("BOT_CHOP_VWAP_SEPARATION_BPS", 8),
    chopTriggerRangeBps: envFloat("BOT_CHOP_TRIGGER_RANGE_BPS", 4),
    forceChopFilters: envBool("BOT_FORCE_CHOP_FILTERS", false),
    chopTrendScoreMax: envFloat("BOT_CHOP_TREND_SCORE_MAX", 22),

    regimeChopDetectEnabled: envBool("BOT_REGIME_CHOP_DETECT_ENABLED", false),
    regimeChopLookbackBars: envInt("BOT_REGIME_CHOP_LOOKBACK_BARS", 8),
    regimeChopVwapHugBps: envFloat("BOT_REGIME_CHOP_VWAP_HUG_BPS", 10),
    regimeChopVwapHugFrac: envFloat("BOT_REGIME_CHOP_VWAP_HUG_FRAC", 0.6),
    regimeChopMinVwapCrosses: envInt("BOT_REGIME_CHOP_MIN_VWAP_CROSSES", 3),
    regimeChopMaxNetProgress: envFloat("BOT_REGIME_CHOP_MAX_NET_PROGRESS", 0.35),
    regimeChopMinSignals: envInt("BOT_REGIME_CHOP_MIN_SIGNALS", 2),
    regimeChopTrendConfirmScore: envFloat("BOT_REGIME_CHOP_TREND_CONFIRM_SCORE", 55),

    contractLiquidityFilterEnabled: envBool("BOT_CONTRACT_LIQUIDITY_FILTER_ENABLED", true),
    maxOptionSpreadPct: envFloat("BOT_MAX_OPTION_SPREAD_PCT", 0.12),
    minOptionVolume: envInt("BOT_MIN_OPTION_VOLUME", 100),
    minOptionOpenInterest: envInt("BOT_MIN_OPTION_OPEN_INTEREST", 100),
    minOptionBid: envFloat("BOT_MIN_OPTION_BID", 0.05),
    maxOptionPremium: envFloat("BOT_MAX_OPTION_PREMIUM", 0),
    quoteStaleSec: envInt("BOT_QUOTE_STALE_SEC", 30),
    liquidityFilterMode: envStr("BOT_LIQUIDITY_FILTER_MODE", "live_strict_paper_warn"),
    liquidityWarnMissingTimestamp:
      envStr("BOT_LIQUIDITY_FILTER_MODE", "live_strict_paper_warn") ===
      "live_strict_missing_timestamp_warn",

    optionsReplayEnabled: envBool("BOT_OPTIONS_REPLAY_ENABLED", false),
    optionsReplayPath: envStr("BOT_OPTIONS_REPLAY_PATH", "/home/user/workspace/market_data/options_replay"),
    optionsReplayMaxStaleSec: envInt("BOT_OPTIONS_REPLAY_MAX_STALE_SEC", 60),
    optionsFillMode: envFillMode("BOT_OPTIONS_FILL_MODE", "bidask"),
    optionsFillSpreadFactor: envFloat("BOT_OPTIONS_FILL_SPREAD_FACTOR", 1.0),
    optionsReplayOnMissing: envStr("BOT_OPTIONS_REPLAY_ON_MISSING", "modeled") === "skip" ? "skip" : "modeled",

    // ── Phase 3: entry upgrades (SAFE-ACTIVATION defaults; see notes) ─────────
    // Activated per operator request. Opening-range/retest/VWAP-band/structure
    // are quality/scoring upgrades that never blanket-block a strong structured
    // trend setup. Failed-breakout reversal stays OFF by default (countertrend,
    // more aggressive) — enable explicitly via BOT_FAILED_BREAKOUT_REVERSAL_ENABLED.
    openingRangeEnabled: envBool("BOT_OPENING_RANGE_ENABLED", true),
    openingRangeMinutes: envStr("BOT_OPENING_RANGE_MINUTES", "5,15,30"),
    openingRangeMinConfidence: envInt("BOT_OPENING_RANGE_MIN_CONFIDENCE", 70),
    failedBreakoutReversalEnabled: envBool("BOT_FAILED_BREAKOUT_REVERSAL_ENABLED", false),
    failedBreakoutMinConfidence: envInt("BOT_FAILED_BREAKOUT_MIN_CONFIDENCE", 72),
    retestContinuationEnabled: envBool("BOT_RETEST_CONTINUATION_ENABLED", true),
    // Double top / double bottom reversal patterns — disabled by default (two-flag
    // safety model). Detection OFF ⇒ no DOUBLE_* card emitted; even when detection
    // is ON the card is analysis-only `Wait` unless the trade flag is also ON and
    // the pattern is confirmed.
    doublePatternEnabled: envBool("BOT_DOUBLE_PATTERN_ENABLED", false),
    doublePatternTradeEnabled: envBool("BOT_DOUBLE_PATTERN_TRADE_ENABLED", false),
    doublePatternPivotWidth: envInt("BOT_DOUBLE_PATTERN_PIVOT_WIDTH", 2),
    doublePatternToleranceBps: envFloat("BOT_DOUBLE_PATTERN_TOLERANCE_BPS", 15),
    doublePatternMinSeparationBars: envInt("BOT_DOUBLE_PATTERN_MIN_SEPARATION_BARS", 3),
    doublePatternMaxSeparationBars: envInt("BOT_DOUBLE_PATTERN_MAX_SEPARATION_BARS", 40),
    doublePatternRequireNecklineBreak: envBool("BOT_DOUBLE_PATTERN_REQUIRE_NECKLINE_BREAK", true),
    doublePatternMinConfidence: envInt("BOT_DOUBLE_PATTERN_MIN_CONFIDENCE", 65),
    // Side gating for tradable bias. "both" preserves current behavior; "top"
    // makes only double-top puts trade-eligible (double-bottom stays analysis-
    // only), "bottom" the reverse, "none" suppresses all actionable bias.
    // Invalid values fall back to "both" (safe — gating only narrows).
    doublePatternSides: envDoublePatternSides("BOT_DOUBLE_PATTERN_SIDES"),
    // Confirmation boost — additive validation for existing puts, OFF by default
    // so behavior is unchanged. Boost amount is clamped to ≥ 0 (a negative env
    // value cannot turn the booster into a penalty).
    doublePatternConfirmationBoostEnabled: envBool(
      "BOT_DOUBLE_PATTERN_CONFIRMATION_BOOST_ENABLED",
      false,
    ),
    doubleTopPutConfirmationBoost: Math.max(
      0,
      envFloat("BOT_DOUBLE_TOP_PUT_CONFIRMATION_BOOST", 7),
    ),
    vwapBandsEnabled: envBool("BOT_VWAP_BANDS_ENABLED", true),
    vwapChopBandBps: envFloat("BOT_VWAP_CHOP_BAND_BPS", 6),
    vwapExtendedBandBps: envFloat("BOT_VWAP_EXTENDED_BAND_BPS", 45),
    // Regime-aware retune: in a confirmed trend, narrow the chop band and widen
    // the extended band (and only downgrade an extension that runs against the
    // trend) so strong-trend generic continuations are not suppressed; RANGE_CHOP
    // keeps the full base bands.
    vwapTrendChopMultiplier: envFloat("BOT_VWAP_TREND_CHOP_MULTIPLIER", 0.5),
    vwapTrendExtendedMultiplier: envFloat("BOT_VWAP_TREND_EXTENDED_MULTIPLIER", 1.6),
    structureGateEnabled: envBool("BOT_STRUCTURE_GATE_ENABLED", true),
    // "prefer" = score nudge only (never blocks). Kept as default so the gate is
    // a preference/boost, not an overly-strict block.
    structureGateMode: envStr("BOT_STRUCTURE_GATE_MODE", "prefer") === "require" ? "require" : "prefer",

    // ── Phase 4: exit / risk upgrades (SAFE-ACTIVATION defaults) ──────────────
    // Protective-only: rules only RAISE the stop, never loosen it. Partial-exit
    // PLANNING is on; LIVE partial sell-to-close stays OFF until the operator sets
    // BOT_PARTIAL_EXITS_LIVE_ENABLED=true (and full live autonomy is also armed).
    partialExitPlanningEnabled: envBool("BOT_PARTIAL_EXIT_PLANNING_ENABLED", true),
    partialExitsLiveEnabled: envBool("BOT_PARTIAL_EXITS_LIVE_ENABLED", false),
    adaptiveTrailEnabled: envBool("BOT_ADAPTIVE_TRAIL_ENABLED", true),
    adaptiveTrailTrendGiveback: envFloat("BOT_ADAPTIVE_TRAIL_TREND_GIVEBACK", 0.08),
    adaptiveTrailChopGiveback: envFloat("BOT_ADAPTIVE_TRAIL_CHOP_GIVEBACK", 0.05),
    adaptiveTrailNearCloseGiveback: envFloat("BOT_ADAPTIVE_TRAIL_NEAR_CLOSE_GIVEBACK", 0.03),
    adaptiveTrailNearCloseMin: envInt("BOT_ADAPTIVE_TRAIL_NEAR_CLOSE_MIN", 20),
    timeInTradeStopEnabled: envBool("BOT_TIME_IN_TRADE_STOP_ENABLED", true),
    timeInTradeMinutes: envInt("BOT_TIME_IN_TRADE_MINUTES", 5),
    timeInTradeMinMfe: envFloat("BOT_TIME_IN_TRADE_MIN_MFE", 0.05),
    timeInTradeAction: envStr("BOT_TIME_IN_TRADE_ACTION", "tighten") === "exit" ? "exit" : "tighten",
    // "generic" scope spares structured pullback/retest runners from the stale-trade rule.
    timeInTradeScope: envStr("BOT_TIME_IN_TRADE_SCOPE", "generic") === "all" ? "all" : "generic",
    runnerProtectionEnabled: envBool("BOT_RUNNER_PROTECTION_ENABLED", true),
    runnerLockTriggerFraction: envFloat("BOT_RUNNER_LOCK_TRIGGER_FRACTION", 0.75),
    runnerLockFraction: envFloat("BOT_RUNNER_LOCK_FRACTION", 0.40),
  };
}

/**
 * Build the chop-microstructure overlay thresholds from a BotConfig. Pass the
 * result as `detectMarketRegime`'s `chopDetect` opt (or `MtfInput.chopDetect`).
 * When `regimeChopDetectEnabled` is false the overlay is a no-op.
 */
export function chopDetectOptsFromConfig(cfg: BotConfig): ChopDetectOpts {
  return {
    enabled: cfg.regimeChopDetectEnabled,
    lookbackBars: cfg.regimeChopLookbackBars,
    vwapHugBps: cfg.regimeChopVwapHugBps,
    vwapHugFrac: cfg.regimeChopVwapHugFrac,
    minVwapCrosses: cfg.regimeChopMinVwapCrosses,
    maxNetProgress: cfg.regimeChopMaxNetProgress,
    minSignals: cfg.regimeChopMinSignals,
    trendConfirmScore: cfg.regimeChopTrendConfirmScore,
  };
}

/**
 * Minutes-from-midnight in America/New_York for a given instant. Used by the
 * open-window liquidation override to decide whether `now` falls inside the
 * narrow 09:30–09:35 ET window regardless of the server's own timezone.
 */
export function minutesIntoEtDay(now = new Date()): number {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: "America/New_York",
    hour: "numeric",
    minute: "numeric",
    hour12: false,
  }).formatToParts(now);
  const hour = Number(parts.find((p) => p.type === "hour")?.value ?? 0);
  const minute = Number(parts.find((p) => p.type === "minute")?.value ?? 0);
  return hour * 60 + minute;
}

/** True if `now` is inside the configured open-window override window (ET). */
export function isWithinOpenOverrideWindow(cfg: BotConfig, now = new Date()): boolean {
  const m = minutesIntoEtDay(now);
  return m >= cfg.openOverrideStartEtMin && m <= cfg.openOverrideEndEtMin;
}

/** Regular trading hours boundaries in minutes-from-midnight ET. */
const RTH_OPEN_ET_MIN = 9 * 60 + 30; // 09:30 ET = 570

/**
 * Minutes elapsed since the 09:30 ET regular open for `now`, or null when `now`
 * is before the open. Used by the A+ opening exception to decide whether the
 * first 30m candle has formed yet.
 */
export function minutesSinceRthOpen(now = new Date()): number | null {
  const m = minutesIntoEtDay(now);
  if (m < RTH_OPEN_ET_MIN) return null;
  return m - RTH_OPEN_ET_MIN;
}

/**
 * True when the A+ opening exception is enabled AND `now` falls inside the
 * opening window (0 ≤ minutes-since-open < untilMin). This is the time gate; the
 * A+/momentum/confidence quality gates are enforced separately in the MTF stack.
 */
export function isWithinAplusOpeningWindow(cfg: BotConfig, now = new Date()): boolean {
  if (!cfg.aplusOpeningExceptionEnabled) return false;
  const since = minutesSinceRthOpen(now);
  return since != null && since >= 0 && since < Math.max(0, cfg.aplusOpeningExceptionUntilMin);
}
const RTH_CLOSE_ET_MIN = 16 * 60;    // 16:00 ET = 960

/**
 * Open/close ENTRY-ONLY time guardrail. Returns a human-readable block reason
 * when `now` falls inside the first entryBlackoutOpenMin minutes after the
 * regular open or the last entryBlackoutCloseMin minutes before the regular
 * close (both in ET); returns null when entries are permitted. Disabled (always
 * null) when entryTimeGuardEnabled is false.
 *
 * This gates ENTRIES ONLY. It is consulted by canOpenPosition (the single entry
 * chokepoint) and never by the exit path, so stops, trailing stops, breakeven /
 * profit-lock, and the hard flatten are completely unaffected.
 */
export function entryTimeWindowBlock(
  cfg: BotConfig,
  now = new Date(),
  /**
   * When true, the caller has independently confirmed a qualified A+ opening
   * exception (within the opening window, high confidence, A+/momentum gates
   * passed via the MTF stack). This bypasses ONLY the first-N-minute opening
   * guardrail — the CT latest-entry cutoff and the closing guardrail still apply.
   */
  aplusOpeningException = false,
): string | null {
  // The latest-entry cutoff (CT) is independent of the open/close guardrail and
  // is checked first so it applies even if the open/close guard is disabled.
  const cutoff = parseLocalCutoff(cfg.latestEntryCutoffLocal);
  if (cutoff) {
    const ctMin = minutesIntoCtDay(now);
    if (ctMin >= cutoff.hour * 60 + cutoff.minute) {
      const hh = String(cutoff.hour).padStart(2, "0");
      const mm = String(cutoff.minute).padStart(2, "0");
      return `No new entries at/after the ${hh}:${mm} CT latest-entry cutoff (late-entry guardrail; existing positions still managed)`;
    }
  }

  if (!cfg.entryTimeGuardEnabled) return null;
  const m = minutesIntoEtDay(now);

  const openMin = Math.max(0, cfg.entryBlackoutOpenMin);
  const closeMin = Math.max(0, cfg.entryBlackoutCloseMin);

  // First N minutes after the regular open (09:30 → 09:30+N ET). A confirmed A+
  // opening exception (caller-verified) is permitted past this opening guardrail
  // only; the close guardrail and CT cutoff above are never bypassed.
  if (
    !aplusOpeningException &&
    openMin > 0 &&
    m >= RTH_OPEN_ET_MIN &&
    m < RTH_OPEN_ET_MIN + openMin
  ) {
    return `No new entries in the first ${openMin} min after the 09:30 ET open (opening guardrail)`;
  }
  // Last N minutes before the regular close (16:00−N → 16:00 ET).
  if (closeMin > 0 && m >= RTH_CLOSE_ET_MIN - closeMin && m < RTH_CLOSE_ET_MIN) {
    return `No new entries in the last ${closeMin} min before the 16:00 ET close (closing guardrail)`;
  }
  return null;
}

/** Parse a "HH:MM" CT cutoff string. Returns null when empty/invalid (disabled). */
function parseLocalCutoff(raw: string): { hour: number; minute: number } | null {
  const trimmed = (raw ?? "").trim();
  if (!trimmed) return null;
  const match = /^(\d{1,2}):(\d{2})$/.exec(trimmed);
  if (!match) return null;
  const hour = Number(match[1]);
  const minute = Number(match[2]);
  if (!Number.isFinite(hour) || !Number.isFinite(minute)) return null;
  if (hour < 0 || hour > 23 || minute < 0 || minute > 59) return null;
  return { hour, minute };
}

/** Minutes-from-midnight in America/Chicago for a given instant. */
export function minutesIntoCtDay(now = new Date()): number {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: "America/Chicago",
    hour: "numeric",
    minute: "numeric",
    hour12: false,
  }).formatToParts(now);
  const hour = Number(parts.find((p) => p.type === "hour")?.value ?? 0);
  const minute = Number(parts.find((p) => p.type === "minute")?.value ?? 0);
  return hour * 60 + minute;
}

/**
 * True when `now` falls within the morning-momentum exception CT window
 * [morningMomentumStartCt, morningMomentumEndCt). Returns false if either bound
 * is empty/invalid (window disabled) so the exception can never fire on a bad config.
 */
export function inMorningMomentumWindow(cfg: BotConfig, now = new Date()): boolean {
  const start = parseLocalCutoff(cfg.morningMomentumStartCt);
  const end = parseLocalCutoff(cfg.morningMomentumEndCt);
  if (!start || !end) return false;
  const startMin = start.hour * 60 + start.minute;
  const endMin = end.hour * 60 + end.minute;
  if (endMin <= startMin) return false;
  const m = minutesIntoCtDay(now);
  return m >= startMin && m < endMin;
}

/**
 * True when `now` falls within the midday-chop-limiter CT window
 * [middayChopStartCt, middayChopEndCt). Fails CLOSED: if either bound is
 * empty/invalid or the range is non-positive the window is treated as INACTIVE
 * (returns false), so the limiter can never fire on a bad config.
 */
export function inMiddayChopWindow(cfg: BotConfig, now = new Date()): boolean {
  const start = parseLocalCutoff(cfg.middayChopStartCt);
  const end = parseLocalCutoff(cfg.middayChopEndCt);
  if (!start || !end) return false;
  const startMin = start.hour * 60 + start.minute;
  const endMin = end.hour * 60 + end.minute;
  if (endMin <= startMin) return false;
  const m = minutesIntoCtDay(now);
  return m >= startMin && m < endMin;
}

/** Epoch-ms of the midday window's START on the CT day containing `now`. */
export function middayChopWindowStartMs(cfg: BotConfig, now = new Date()): number | null {
  const start = parseLocalCutoff(cfg.middayChopStartCt);
  if (!start) return null;
  const ctNowMin = minutesIntoCtDay(now);
  const startMin = start.hour * 60 + start.minute;
  return now.getTime() - (ctNowMin - startMin) * 60_000;
}

/**
 * True when `now` falls within the Call-LTF-pullback CT window
 * [callLtfPullbackWindowStartCt, callLtfPullbackWindowEndCt). If EITHER bound is
 * empty/invalid the window is treated as DISABLED, which here means "no time
 * restriction" — the admission may fire any session time (the prior behavior).
 * This differs from the morning-momentum window (which fails closed) because the
 * LTF admission has its own structural guards; the window is an extra filter, not
 * the gate of last resort.
 */
export function inCallLtfPullbackWindow(cfg: BotConfig, now = new Date()): boolean {
  const start = parseLocalCutoff(cfg.callLtfPullbackWindowStartCt);
  const end = parseLocalCutoff(cfg.callLtfPullbackWindowEndCt);
  if (!start || !end) return true; // window disabled ⇒ no time restriction
  const startMin = start.hour * 60 + start.minute;
  const endMin = end.hour * 60 + end.minute;
  if (endMin <= startMin) return true; // invalid range ⇒ no restriction
  const m = minutesIntoCtDay(now);
  return m >= startMin && m < endMin;
}

/**
 * Returns true if it is at or past the AUTONOMOUS hard-flatten cutoff
 * (default 14:55 CT). This is intentionally distinct from isPastCutoff:
 * the autonomous engine flattens slightly earlier than the entry cutoff so
 * positions are closed before the session-end illiquidity window.
 */
export function isPastAutoFlatten(cfg: BotConfig, now = new Date()): boolean {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: "America/Chicago",
    hour: "numeric",
    minute: "numeric",
    hour12: false,
  }).formatToParts(now);
  const hour = Number(parts.find((p) => p.type === "hour")?.value ?? 0);
  const minute = Number(parts.find((p) => p.type === "minute")?.value ?? 0);
  return (
    hour > cfg.autoFlattenHourCT ||
    (hour === cfg.autoFlattenHourCT && minute >= cfg.autoFlattenMinuteCT)
  );
}

/** Returns true if it is at or past the hard-flatten cutoff (default 14:30 CT) */
export function isPastCutoff(cfg: BotConfig, now = new Date()): boolean {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: "America/Chicago",
    hour: "numeric",
    minute: "numeric",
    hour12: false,
  }).formatToParts(now);
  const hour = Number(parts.find((p) => p.type === "hour")?.value ?? 0);
  const minute = Number(parts.find((p) => p.type === "minute")?.value ?? 0);
  return hour > cfg.flattenHourCT || (hour === cfg.flattenHourCT && minute >= cfg.flattenMinuteCT);
}

/** Returns true if now is within blackoutMinutes of any high-impact event */
export function isNearHighImpactEvent(
  calendar: Array<{
    time: string;
    impact: "High" | "Medium" | "Low";
    status: "Upcoming" | "Released" | "Watched";
  }>,
  cfg: BotConfig,
  now = new Date(),
): boolean {
  const blackoutMs = cfg.newsBlackoutMinutes * 60_000;
  for (const event of calendar) {
    if (event.impact !== "High") continue;
    try {
      const eventDate = new Date(`${new Date().toDateString()} ${event.time}`);
      if (Math.abs(now.getTime() - eventDate.getTime()) < blackoutMs) return true;
    } catch {
      // ignore unparseable times
    }
  }
  return false;
}

/**
 * Returns a structured readiness checklist for the UI.
 * Shows exactly what is blocking live mode.
 */
export function getLiveReadiness(): {
  liveEnabled: boolean;
  checks: Array<{ label: string; ok: boolean; detail: string }>;
  blockingCount: number;
} {
  const hasToken = !!process.env.TRADIER_TOKEN;
  const hasAccount = !!process.env.TRADIER_ACCOUNT_ID;
  const hasEnvFlag = process.env.TRADIER_ENABLE_LIVE_TRADING?.toLowerCase() === "true";
  const liveEnabled = hasToken && hasAccount && hasEnvFlag;

  const checks = [
    {
      label: "TRADIER_TOKEN",
      ok: hasToken,
      detail: hasToken ? "API token present" : "Set TRADIER_TOKEN=<your Tradier bearer token>",
    },
    {
      label: "TRADIER_ACCOUNT_ID",
      ok: hasAccount,
      detail: hasAccount ? "Account ID present" : "Set TRADIER_ACCOUNT_ID=<your brokerage account id>",
    },
    {
      label: "TRADIER_ENABLE_LIVE_TRADING",
      ok: hasEnvFlag,
      detail: hasEnvFlag
        ? "Live trading enabled via env"
        : "Set TRADIER_ENABLE_LIVE_TRADING=true to enable real order submission",
    },
    {
      label: "confirmLiveOrder (per-request)",
      ok: false, // always shown as manual — evaluated per request
      detail: "Each live order request body must include { confirmLiveOrder: true }",
    },
  ];

  return {
    liveEnabled,
    checks,
    blockingCount: checks.filter((c) => !c.ok).length,
  };
}

/**
 * Returns a readiness checklist specific to AUTONOMOUS execution.
 *
 * Autonomous live orders require EVERYTHING live mode requires PLUS the
 * explicit TRADIER_AUTO_TRADE=true switch and the kill switch being off.
 * The per-request confirmLiveOrder field is supplied internally by the
 * automation engine (the user explicitly asked for hands-off entry/exit), so
 * it is NOT a manual blocker here — but the engine still passes it through the
 * same guarded adapter, so the live safety design is unchanged.
 */
export function getAutoTradeReadiness(): {
  autoReady: boolean;
  checks: Array<{ label: string; ok: boolean; detail: string }>;
  blockingCount: number;
} {
  const hasToken = !!process.env.TRADIER_TOKEN;
  const hasAccount = !!process.env.TRADIER_ACCOUNT_ID;
  const hasLiveFlag = process.env.TRADIER_ENABLE_LIVE_TRADING?.toLowerCase() === "true";
  const hasAutoFlag = process.env.TRADIER_AUTO_TRADE?.toLowerCase() === "true";
  const killOff = !_killSwitchActive;

  const checks = [
    {
      label: "TRADIER_ENABLE_LIVE_TRADING",
      ok: hasLiveFlag,
      detail: hasLiveFlag ? "Live trading enabled" : "Set TRADIER_ENABLE_LIVE_TRADING=true",
    },
    {
      label: "TRADIER_ACCOUNT_ID",
      ok: hasAccount,
      detail: hasAccount ? "Account ID present" : "Set TRADIER_ACCOUNT_ID",
    },
    {
      label: "TRADIER_TOKEN",
      ok: hasToken,
      detail: hasToken ? "API token present" : "Set TRADIER_TOKEN",
    },
    {
      label: "TRADIER_AUTO_TRADE",
      ok: hasAutoFlag,
      detail: hasAutoFlag
        ? "Autonomous entry/exit ENABLED — bot will place real orders without confirmation"
        : "Set TRADIER_AUTO_TRADE=true to allow the bot to enter/exit on its own (HIGH RISK)",
    },
    {
      label: "Kill switch OFF",
      ok: killOff,
      detail: killOff ? "Kill switch is off" : "Kill switch is ON — autonomous execution suppressed",
    },
  ];

  const autoReady = hasToken && hasAccount && hasLiveFlag && hasAutoFlag && killOff;

  return {
    autoReady,
    checks,
    blockingCount: checks.filter((c) => !c.ok).length,
  };
}
