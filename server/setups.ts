import { getBotConfig } from "./bot/config.js";
import { detectDoublePattern, type MtfCandle } from "./bot/marketStructure.js";

export type Candle = {
  time: string;
  label: string;
  open: number;
  high: number;
  low: number;
  close: number;
  volume: number;
  vwap?: number;
  ema200?: number;
  macd?: number;
  signal?: number;
  histogram?: number;
  williamsR?: number;
  liquidityIn?: number;
  liquidityOut?: number;
};

export type SetupSentiment = {
  label: "Bullish" | "Bearish" | "Neutral";
  score: number;
  drivers: string[];
};

export type SetupLiquidity = {
  netFlow: number;
  callWall: number;
  putWall: number;
  supportZones: number[];
  resistanceZones: number[];
};

export type Setup = {
  title: string;
  bias: "Call" | "Put" | "Wait";
  confidence: number;
  trigger: string;
  invalidation: string;
  rationale: string;
};

function round(value: number, decimals = 2) {
  const factor = 10 ** decimals;
  return Math.round(value * factor) / factor;
}

function clamp(value: number, min: number, max: number) {
  return Math.max(min, Math.min(max, value));
}

export function inferSetups(
  candles2m: Candle[],
  sentiment: SetupSentiment,
  liquidity: SetupLiquidity,
): Setup[] {
  const last = candles2m[candles2m.length - 1];
  const prior = candles2m[candles2m.length - 2] ?? last;
  const vwap = last.vwap ?? last.close;
  const ema200 = last.ema200 ?? last.close;
  const histogram = last.histogram ?? 0;
  const priorHistogram = prior.histogram ?? 0;
  const williams = last.williamsR ?? -50;
  const support = liquidity.supportZones[0] ?? last.close - 1;
  const resistance = liquidity.resistanceZones[0] ?? last.close + 1;

  const closeAboveVwap = last.close > vwap;
  const closeBelowVwap = last.close < vwap;
  const histogramRising = histogram > priorHistogram;
  const histogramFalling = histogram < priorHistogram;
  const aboveEma = last.close > ema200;
  const belowEma = last.close < ema200;

  // ── VWAP reclaim (Call) / VWAP fade (Put) detection ───────────────────────────
  // Reclaim: a prior 2m bar closed BELOW VWAP and the current bar closes BACK
  //   ABOVE VWAP near the line (within the proximity band) with confirming
  //   momentum — a genuine cross-up, not a mid-range chase already extended above.
  // Fade:   the current 2m bar TESTED VWAP from below (its high reached at/above
  //   VWAP, within the band) but FAILED to hold, closing back BELOW VWAP with
  //   confirming downside momentum — a rejection of the line.
  const cfg = getBotConfig();
  const priorClose = prior.close;
  const proximityBand = (cfg.vwapProximityBps / 10_000) * last.close;
  const distanceAboveVwap = last.close - vwap;
  const reclaimMomentumOk = histogram >= 0 || histogramRising;
  const fadeMomentumOk = histogram <= 0 || histogramFalling;
  // Proximity passes when disabled (<= 0) or the close sits within the band of VWAP.
  const reclaimNearVwap = proximityBand <= 0 || distanceAboveVwap <= proximityBand;
  const fadeTestedVwap = proximityBand <= 0 || last.high >= vwap - proximityBand;
  const vwapReclaim =
    cfg.vwapReclaimEnabled &&
    priorClose < vwap &&
    last.close > vwap &&
    reclaimNearVwap &&
    reclaimMomentumOk;
  const vwapFade =
    cfg.vwapFadeEnabled &&
    last.high >= vwap &&
    fadeTestedVwap &&
    last.close < vwap &&
    fadeMomentumOk;
  const vwapReclaimConfidence = clamp(
    60 + sentiment.score / 5 + (aboveEma ? 6 : 0) + (histogram > 0 ? 5 : 0) + (williams > -50 ? 4 : 0),
    50,
    90,
  );
  const vwapFadeConfidence = clamp(
    60 - sentiment.score / 5 + (belowEma ? 6 : 0) + (histogram < 0 ? 5 : 0) + (williams < -50 ? 4 : 0),
    50,
    90,
  );
  const reclaimActionable = vwapReclaim && vwapReclaimConfidence >= cfg.vwapMinConfidence;
  const fadeActionable = vwapFade && vwapFadeConfidence >= cfg.vwapMinConfidence;

  // ── Pullback-continuation (2m) detection ───────────────────────────────────────
  // Bullish: established up-bias (above VWAP & EMA, bullish sentiment) where the
  //   current 2m bar PULLED BACK INTO VWAP (its low pierced VWAP) but HELD, closing
  //   back above with non-negative momentum — a continuation-higher after a dip.
  // Bearish: established down-bias where the 2m bar RALLIED INTO VWAP (high reached
  //   VWAP) but was REJECTED, closing back below — a continuation-lower after a pop.
  // These mirror the bot's MTF pullback logic at the dashboard timeframe. Gated by
  // the same proximity band and emitted only when pullbackContinuationEnabled.
  const pullbackHeldVwapUp = last.low <= vwap && last.close > vwap;
  const pullbackRejectedVwapDown = last.high >= vwap && last.close < vwap;
  const pullbackCall =
    cfg.pullbackContinuationEnabled &&
    sentiment.score > 0 &&
    aboveEma &&
    pullbackHeldVwapUp &&
    (reclaimNearVwap || proximityBand <= 0) &&
    (histogram >= 0 || histogramRising);
  const pullbackPut =
    cfg.pullbackContinuationEnabled &&
    sentiment.score < 0 &&
    belowEma &&
    pullbackRejectedVwapDown &&
    fadeTestedVwap &&
    (histogram <= 0 || histogramFalling);
  const pullbackCallConfidence = clamp(
    62 + sentiment.score / 4 + (aboveEma ? 6 : 0) + (histogram > 0 ? 5 : 0),
    52,
    90,
  );
  const pullbackPutConfidence = clamp(
    62 - sentiment.score / 4 + (belowEma ? 6 : 0) + (histogram < 0 ? 5 : 0),
    52,
    90,
  );

  const longSetup = closeAboveVwap && histogram > 0 && histogramRising;
  const longConfirming = closeAboveVwap && histogram > 0;
  const putSetup = closeBelowVwap && histogram < 0 && histogramFalling;
  const putConfirming = closeBelowVwap && histogram < 0;

  const longConfidence = longSetup
    ? clamp(
        62 +
          sentiment.score / 4 +
          (aboveEma ? 6 : 0) +
          (williams > -35 ? 5 : 0),
        52,
        90,
      )
    : longConfirming
      ? clamp(54 + sentiment.score / 6, 45, 70)
      : clamp(40 + sentiment.score / 8, 18, 55);

  const putConfidence = putSetup
    ? clamp(
        62 -
          sentiment.score / 4 +
          (belowEma ? 6 : 0) +
          (williams < -65 ? 5 : 0),
        52,
        90,
      )
    : putConfirming
      ? clamp(54 - sentiment.score / 6, 45, 70)
      : clamp(40 - sentiment.score / 8, 18, 55);

  const setups: Setup[] = [];

  if (cfg.vwapReclaimEnabled && vwapReclaim) {
    setups.push({
      title: "VWAP reclaim (2m) [vwap-reclaim]",
      bias: reclaimActionable ? "Call" : "Wait",
      confidence: vwapReclaimConfidence,
      trigger: `2m closes back above VWAP ${round(vwap)} from below (prior close ${round(priorClose)}) within ${cfg.vwapProximityBps}bps, momentum confirming`,
      invalidation: `2m close back below VWAP ${round(vwap)} or MACD histogram turns negative`,
      rationale: reclaimActionable
        ? `VWAP RECLAIM: price reclaimed VWAP ${round(vwap)} from below with confirming momentum (hist ${histogram.toFixed(2)}).${aboveEma ? " Above the 2m 200 EMA." : ""} Tagged source: vwap-reclaim.`
        : `VWAP reclaim crossed above VWAP ${round(vwap)} but confidence is below the ${cfg.vwapMinConfidence} floor; wait for a stronger confirmation.`,
    });
  }

  if (cfg.vwapFadeEnabled && vwapFade) {
    setups.push({
      title: "VWAP fade (2m) [vwap-fade]",
      bias: fadeActionable ? "Put" : "Wait",
      confidence: vwapFadeConfidence,
      trigger: `2m tests VWAP ${round(vwap)} from below and closes back below (close ${round(last.close)}) within ${cfg.vwapProximityBps}bps, momentum confirming`,
      invalidation: `2m close reclaims and holds above VWAP ${round(vwap)} or MACD histogram turns positive`,
      rationale: fadeActionable
        ? `VWAP FADE: price tested VWAP ${round(vwap)} from below and was rejected, closing back below with confirming downside momentum (hist ${histogram.toFixed(2)}).${belowEma ? " Below the 2m 200 EMA." : ""} Tagged source: vwap-fade.`
        : `VWAP fade rejected the line at ${round(vwap)} but confidence is below the ${cfg.vwapMinConfidence} floor; wait for a stronger confirmation.`,
    });
  }

  if (cfg.pullbackContinuationEnabled && pullbackCall) {
    setups.push({
      title: "Pullback continuation (2m) [PULLBACK_CONTINUATION_CALL]",
      bias: pullbackCallConfidence >= cfg.pullbackMinConfidence ? "Call" : "Wait",
      confidence: pullbackCallConfidence,
      trigger: `2m pulled back into VWAP ${round(vwap)} and held, closing back above with momentum; resume higher`,
      invalidation: `2m close back below the pullback low ${round(last.low)} or VWAP ${round(vwap)}`,
      rationale:
        `PULLBACK CONTINUATION (CALL): uptrend pulled back to VWAP ${round(vwap)} and held (low ${round(last.low)} ≤ VWAP, close ${round(last.close)} above).` +
        `${aboveEma ? " Above the 200 EMA." : ""} Tagged source: PULLBACK_CONTINUATION_CALL.`,
    });
  }

  if (cfg.pullbackContinuationEnabled && pullbackPut) {
    setups.push({
      title: "Pullback continuation (2m) [PULLBACK_CONTINUATION_PUT]",
      bias: pullbackPutConfidence >= cfg.pullbackMinConfidence ? "Put" : "Wait",
      confidence: pullbackPutConfidence,
      trigger: `2m rallied into VWAP ${round(vwap)} and was rejected, closing back below; resume lower`,
      invalidation: `2m close back above the pullback high ${round(last.high)} or VWAP ${round(vwap)}`,
      rationale:
        `PULLBACK CONTINUATION (PUT): downtrend rallied to VWAP ${round(vwap)} and was rejected (high ${round(last.high)} ≥ VWAP, close ${round(last.close)} below).` +
        `${belowEma ? " Below the 200 EMA." : ""} Tagged source: PULLBACK_CONTINUATION_PUT.`,
    });
  }

  // ── Phase 3: opening-range break/retest (CALL/PUT) ──────────────────────────
  // Bullish: price broke above the session opening-range high, then retested and
  // held the level (or VWAP), and the current bar resumes higher. Bearish mirror.
  // Gated by openingRangeEnabled; emitted as Wait until confidence clears the
  // floor. The OR is computed from the supplied candle window (first `orMinutes`).
  if (cfg.openingRangeEnabled && candles2m.length >= 3) {
    const orMins = (cfg.openingRangeMinutes.split(",")[0] || "5").trim();
    const orMinutes = Number.isFinite(Number(orMins)) ? Number(orMins) : 5;
    const startMs = new Date(candles2m[0].time).getTime();
    const endMs = startMs + orMinutes * 60_000;
    let orHigh = -Infinity;
    let orLow = Infinity;
    let orBars = 0;
    for (const c of candles2m) {
      const t = new Date(c.time).getTime();
      if (Number.isFinite(t) && t >= startMs && t < endMs) {
        if (c.high > orHigh) orHigh = c.high;
        if (c.low < orLow) orLow = c.low;
        orBars += 1;
      }
    }
    if (orBars > 0 && Number.isFinite(orHigh) && Number.isFinite(orLow) && orHigh > orLow) {
      const brokeAboveOr = prior.high >= orHigh || prior.close >= orHigh;
      const retestHeldOrHigh = last.low <= orHigh + proximityBand && last.close > orHigh;
      const resumeHigher = last.close >= prior.close && (histogram >= 0 || histogramRising);
      const orBreakRetestCall =
        brokeAboveOr && retestHeldOrHigh && resumeHigher && (closeAboveVwap || last.close >= vwap);
      const brokeBelowOr = prior.low <= orLow || prior.close <= orLow;
      const retestHeldOrLow = last.high >= orLow - proximityBand && last.close < orLow;
      const resumeLower = last.close <= prior.close && (histogram <= 0 || histogramFalling);
      const orBreakRetestPut =
        brokeBelowOr && retestHeldOrLow && resumeLower && (closeBelowVwap || last.close <= vwap);
      const orCallConf = clamp(
        66 + sentiment.score / 5 + (aboveEma ? 5 : 0) + (histogram > 0 ? 5 : 0),
        52,
        92,
      );
      const orPutConf = clamp(
        66 - sentiment.score / 5 + (belowEma ? 5 : 0) + (histogram < 0 ? 5 : 0),
        52,
        92,
      );
      if (orBreakRetestCall) {
        setups.push({
          title: "Opening-range break/retest (2m) [OPENING_RANGE_BREAK_RETEST_CALL]",
          bias: orCallConf >= cfg.openingRangeMinConfidence ? "Call" : "Wait",
          confidence: orCallConf,
          trigger: `Broke above ${orMinutes}m opening-range high ${round(orHigh)}, retested/held the level, resumes higher`,
          invalidation: `2m close back below the opening-range high ${round(orHigh)} or VWAP ${round(vwap)}`,
          rationale: `OPENING RANGE BREAK/RETEST (CALL): broke ${orMinutes}m OR high ${round(orHigh)}, held the retest and resumed higher. Tagged source: OPENING_RANGE_BREAK_RETEST_CALL.`,
        });
      }
      if (orBreakRetestPut) {
        setups.push({
          title: "Opening-range break/retest (2m) [OPENING_RANGE_BREAK_RETEST_PUT]",
          bias: orPutConf >= cfg.openingRangeMinConfidence ? "Put" : "Wait",
          confidence: orPutConf,
          trigger: `Broke below ${orMinutes}m opening-range low ${round(orLow)}, retested/held the level, resumes lower`,
          invalidation: `2m close back above the opening-range low ${round(orLow)} or VWAP ${round(vwap)}`,
          rationale: `OPENING RANGE BREAK/RETEST (PUT): broke ${orMinutes}m OR low ${round(orLow)}, held the retest and resumed lower. Tagged source: OPENING_RANGE_BREAK_RETEST_PUT.`,
        });
      }

      // ── Failed-breakout reversal (CALL/PUT) ────────────────────────────────
      // Call reversal: broke BELOW the OR low, failed, reclaimed back ABOVE with
      // confirmation. Put reversal: broke above OR high, failed, lost it again.
      if (cfg.failedBreakoutReversalEnabled) {
        const failedBelowReclaim =
          prior.low < orLow && last.close > orLow && (histogram >= 0 || histogramRising);
        const failedAboveReject =
          prior.high > orHigh && last.close < orHigh && (histogram <= 0 || histogramFalling);
        const revCallConf = clamp(64 + sentiment.score / 6 + (histogram > 0 ? 6 : 0), 52, 90);
        const revPutConf = clamp(64 - sentiment.score / 6 + (histogram < 0 ? 6 : 0), 52, 90);
        if (failedBelowReclaim) {
          setups.push({
            title: "Failed-breakout reversal (2m) [FAILED_BREAKOUT_REVERSAL_CALL]",
            bias: revCallConf >= cfg.failedBreakoutMinConfidence ? "Call" : "Wait",
            confidence: revCallConf,
            trigger: `Broke below OR low ${round(orLow)}, failed, reclaimed above with confirmation`,
            invalidation: `2m close back below ${round(orLow)} (reclaim fails)`,
            rationale: `FAILED BREAKOUT REVERSAL (CALL): downside break of OR low ${round(orLow)} failed and reclaimed. Tagged source: FAILED_BREAKOUT_REVERSAL_CALL.`,
          });
        }
        if (failedAboveReject) {
          setups.push({
            title: "Failed-breakout reversal (2m) [FAILED_BREAKOUT_REVERSAL_PUT]",
            bias: revPutConf >= cfg.failedBreakoutMinConfidence ? "Put" : "Wait",
            confidence: revPutConf,
            trigger: `Broke above OR high ${round(orHigh)}, failed, lost the level with confirmation`,
            invalidation: `2m close back above ${round(orHigh)} (rejection fails)`,
            rationale: `FAILED BREAKOUT REVERSAL (PUT): upside break of OR high ${round(orHigh)} failed and lost the level. Tagged source: FAILED_BREAKOUT_REVERSAL_PUT.`,
          });
        }
      }
    }
  }

  // ── Phase 3: retest continuation (cleaner generic continuation) ─────────────
  // A continuation that broke a key level (support/resistance from liquidity) and
  // CONFIRMS on the retest, rather than a raw single-bar continuation. Gated by
  // retestContinuationEnabled.
  if (cfg.retestContinuationEnabled) {
    const retestCallOk =
      closeAboveVwap && prior.high >= resistance && last.low <= resistance + proximityBand && last.close > resistance && (histogram >= 0 || histogramRising);
    const retestPutOk =
      closeBelowVwap && prior.low <= support && last.high >= support - proximityBand && last.close < support && (histogram <= 0 || histogramFalling);
    if (retestCallOk) {
      setups.push({
        title: "Retest continuation (2m) [RETEST_CONTINUATION_CALL]",
        bias: longConfidence >= cfg.vwapMinConfidence ? "Call" : "Wait",
        confidence: clamp(longConfidence + 4, 52, 92),
        trigger: `Broke resistance ${round(resistance)}, retested and held, continues higher`,
        invalidation: `2m close back below ${round(resistance)}`,
        rationale: `RETEST CONTINUATION (CALL): broke and retested ${round(resistance)}. Tagged source: RETEST_CONTINUATION_CALL.`,
      });
    }
    if (retestPutOk) {
      setups.push({
        title: "Retest continuation (2m) [RETEST_CONTINUATION_PUT]",
        bias: putConfidence >= cfg.vwapMinConfidence ? "Put" : "Wait",
        confidence: clamp(putConfidence + 4, 52, 92),
        trigger: `Broke support ${round(support)}, retested and rejected, continues lower`,
        invalidation: `2m close back above ${round(support)}`,
        rationale: `RETEST CONTINUATION (PUT): broke and retested ${round(support)}. Tagged source: RETEST_CONTINUATION_PUT.`,
      });
    }
  }

  // ── Double top / double bottom reversal patterns ───────────────────────────
  // Disabled-by-default new setup source. When detection is off, NO card is
  // emitted (behavior unchanged). When on, the card surfaces on the dashboard as
  // analysis-only `Wait` unless doublePatternTradeEnabled is ALSO on AND the
  // pattern is confirmed — only then does it carry a Call/Put bias that can drive
  // an entry. Double bottom → Call (bullish reversal), double top → Put (bearish).
  // `dp` is hoisted so the confirmation-boost step below can reuse the same
  // detection result without recomputing it.
  let dp: ReturnType<typeof detectDoublePattern> | null = null;
  if (
    cfg.doublePatternEnabled &&
    candles2m.length >= cfg.doublePatternPivotWidth * 2 + 3
  ) {
    const mt: MtfCandle[] = candles2m.map((c) => ({
      time: c.time,
      open: c.open,
      high: c.high,
      low: c.low,
      close: c.close,
      volume: c.volume,
      vwap: c.vwap,
      ema200: c.ema200,
      macd: c.macd,
      signal: c.signal,
      histogram: c.histogram,
    }));
    dp = detectDoublePattern(mt, last.close, {
      pivotWidth: cfg.doublePatternPivotWidth,
      toleranceBps: cfg.doublePatternToleranceBps,
      minSeparationBars: cfg.doublePatternMinSeparationBars,
      maxSeparationBars: cfg.doublePatternMaxSeparationBars,
      requireNecklineBreak: cfg.doublePatternRequireNecklineBreak,
      minConfidence: cfg.doublePatternMinConfidence,
    });
    // Side gating: a confirmed pattern only carries a tradable bias when its side
    // is allowed by doublePatternSides. The detection card always still surfaces
    // (analysis-only Wait) so the dashboard shows the detection regardless — only
    // trade/actionable eligibility is gated, so e.g. sides="top" lets you paper
    // test double-top puts while a detected double bottom remains a Wait.
    const sides = cfg.doublePatternSides;
    const topSideAllowed = sides === "both" || sides === "top";
    const bottomSideAllowed = sides === "both" || sides === "bottom";
    if (dp.detected && dp.kind === "double-top") {
      const tradable = cfg.doublePatternTradeEnabled && dp.confirmed && topSideAllowed;
      const gated = cfg.doublePatternTradeEnabled && dp.confirmed && !topSideAllowed;
      setups.push({
        title: "Double top reversal (2m) [DOUBLE_TOP]",
        bias: tradable ? "Put" : "Wait",
        confidence: dp.confidence,
        trigger: `Double top at ~${round(dp.peak1 ?? last.close)}/${round(dp.peak2 ?? last.close)}; break of neckline ${round(dp.neckline ?? last.close)} to confirm downside`,
        invalidation: `2m close back above ${round(dp.invalidation ?? last.high)} (above the second top)`,
        rationale: `${dp.detail}${tradable ? " Tradable Put bias." : gated ? ` Analysis-only (Wait) — top side disabled by BOT_DOUBLE_PATTERN_SIDES=${sides}.` : " Analysis-only (Wait)."} Tagged source: DOUBLE_TOP.`,
      });
    }
    if (dp.detected && dp.kind === "double-bottom") {
      const tradable = cfg.doublePatternTradeEnabled && dp.confirmed && bottomSideAllowed;
      const gated = cfg.doublePatternTradeEnabled && dp.confirmed && !bottomSideAllowed;
      setups.push({
        title: "Double bottom reversal (2m) [DOUBLE_BOTTOM]",
        bias: tradable ? "Call" : "Wait",
        confidence: dp.confidence,
        trigger: `Double bottom at ~${round(dp.peak1 ?? last.close)}/${round(dp.peak2 ?? last.close)}; break of neckline ${round(dp.neckline ?? last.close)} to confirm upside`,
        invalidation: `2m close back below ${round(dp.invalidation ?? last.low)} (below the second bottom)`,
        rationale: `${dp.detail}${tradable ? " Tradable Call bias." : gated ? ` Analysis-only (Wait) — bottom side disabled by BOT_DOUBLE_PATTERN_SIDES=${sides}.` : " Analysis-only (Wait)."} Tagged source: DOUBLE_BOTTOM.`,
      });
    }
  }

  setups.push(
    {
      title: "VWAP reclaim continuation (2m)",
      bias: longSetup ? "Call" : "Wait",
      confidence: longConfidence,
      trigger: `2m close above VWAP ${round(vwap)} with rising MACD histogram, break of ${round(resistance)}`,
      invalidation: `2m close back below VWAP ${round(vwap)} or MACD histogram flips negative`,
      rationale: longSetup
        ? `2m candle is holding above VWAP with momentum building (hist ${histogram.toFixed(2)}).${
            aboveEma ? " Price is above the 200 EMA on the 2m series." : ""
          }`
        : longConfirming
          ? "2m price is above VWAP but momentum has not yet expanded; wait for an impulse 2m close."
          : "Wait for a 2m close back above VWAP with positive momentum before chasing upside.",
    },
    {
      title: "Liquidity rejection fade (2m)",
      bias: putSetup ? "Put" : "Wait",
      confidence: putConfidence,
      trigger: `2m rejection of ${round(resistance)} or close below ${round(support)} with falling MACD`,
      invalidation: `2m close reclaims VWAP ${round(vwap)} or MACD histogram turns positive`,
      rationale: putSetup
        ? `2m candle is rejecting from VWAP with negative momentum (hist ${histogram.toFixed(2)}).${
            belowEma ? " Price is below the 200 EMA on the 2m series." : ""
          }`
        : putConfirming
          ? "2m price is below VWAP but downside momentum has not extended; wait for an impulse 2m close."
          : "No clean downside trigger until a 2m close fails VWAP and a liquidity shelf gives way.",
    },
    {
      title: "0DTE risk filter (2m confirmation)",
      bias: Math.abs(sentiment.score) < 18 ? "Wait" : sentiment.score > 0 ? "Call" : "Put",
      confidence: clamp(50 + Math.abs(sentiment.score) / 3, 45, 80),
      trigger: "Only take the first pullback after a confirmed 2m trend candle",
      invalidation: "Skip if a 2m candle closes back inside the prior 2m range or spreads widen",
      rationale:
        "0DTE contracts decay quickly, so the dashboard requires a 2m close in trend direction before counting a signal as live.",
    },
  );

  // ── Double-top CONFIRMATION boost ───────────────────────────────────────────
  // When enabled (and detection found a CONFIRMED double-top), use the pattern as
  // EXTRA VALIDATION for any existing Put-biased setup rather than as a competing
  // setup of its own. We raise the confidence of every actionable Put setup by the
  // configured boost (capped at 100) and append a rationale tag so the trade record
  // / dashboard can show the double-top contributed. This never:
  //   • creates a standalone trade (the DOUBLE_TOP card's own bias is still gated
  //     by doublePatternTradeEnabled + doublePatternSides, unchanged above),
  //   • boosts Calls or boosts off an UNCONFIRMED pattern,
  //   • boosts off a double-BOTTOM (top-only validation by design),
  //   • relabels a setup or reorders ranking beyond the put's own confidence lift.
  // The DOUBLE_TOP analysis card itself is left untouched (no self-boost).
  if (
    cfg.doublePatternConfirmationBoostEnabled &&
    cfg.doublePatternEnabled &&
    cfg.doubleTopPutConfirmationBoost > 0 &&
    dp !== null &&
    dp.detected &&
    dp.kind === "double-top" &&
    dp.confirmed
  ) {
    const boost = cfg.doubleTopPutConfirmationBoost;
    for (const setup of setups) {
      if (setup.bias !== "Put") continue;
      // Skip the double-top detection card itself — boosting the pattern with
      // itself would be circular; only EXISTING (non-pattern) puts are confirmed.
      if (setup.title.includes("[DOUBLE_TOP]")) continue;
      const boosted = clamp(setup.confidence + boost, 0, 100);
      if (boosted === setup.confidence) continue;
      const applied = round(boosted - setup.confidence, 2);
      setup.confidence = boosted;
      setup.rationale =
        `${setup.rationale} Double-top confirmation boost +${applied} ` +
        `(neckline ${round(dp.neckline ?? last.close)} broken, confirmed bearish reversal). ` +
        `Tagged: doubleTopConfirmationBoost.`;
    }
  }

  return setups.map((setup) => ({
    ...setup,
    confidence: Math.round(setup.confidence),
  }));
}
