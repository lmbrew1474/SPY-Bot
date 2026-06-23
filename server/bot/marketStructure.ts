/**
 * Multi-timeframe market-structure analysis for the SPY 0DTE bot.
 *
 * ─── WHAT THIS DOES ───────────────────────────────────────────────────────────
 * The 1-minute candle stream is the single source of truth. From it we derive
 * higher timeframes server-side and build a layered "stack" the signal engine
 * uses to decide whether an entry is actionable:
 *
 *   30m → higher-timeframe trend / regime (bullish | bearish | neutral/chop)
 *   15m → tactical trend + support/resistance zones (swing H/L, VWAP, EMA,
 *         daily open, premarket H/L)
 *    5m → setup confirmation (continuation/rejection, VWAP reclaim/loss,
 *         pullback hold, break/retest, momentum)
 *    1m → entry trigger / timing (trigger candle, micro pullback, invalidation)
 *
 * The output feeds a gating decision: an entry is only ACTIONABLE when the
 * 15m/30m structure does not contradict the direction. Neutral/chop downgrades
 * confidence; contradiction blocks or flags for review.
 *
 * This module is intentionally self-contained (its own minimal candle shape and
 * indicator math) so it can be imported by both the signal engine and the route
 * layer without creating a circular dependency on server/routes.ts.
 *
 * ⚠ Analysis only — NOT financial advice. Produces trade PLANS, never orders.
 */

// ─── Candle shape (subset of the dashboard candle; only fields we need) ────────

export interface MtfCandle {
  time: string;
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
}

export type Direction = "Call" | "Put";
export type Trend = "bullish" | "bearish" | "neutral";

function round(v: number, dp = 2): number {
  return Math.round(v * 10 ** dp) / 10 ** dp;
}

// ─── Candle aggregation ────────────────────────────────────────────────────────

/**
 * Aggregate 1m candles into N-minute candles by flooring each candle's epoch
 * into fixed N-minute buckets. OHLC is built only from price-domain fields; the
 * derived series then gets indicators recomputed on the higher timeframe.
 */
export function aggregateCandles(candles: MtfCandle[], minutes: number): MtfCandle[] {
  if (!candles.length) return [];
  const bucketMs = minutes * 60_000;
  const buckets = new Map<number, MtfCandle[]>();
  for (const c of candles) {
    const ts = new Date(c.time).getTime();
    if (!Number.isFinite(ts)) continue;
    const key = Math.floor(ts / bucketMs);
    const list = buckets.get(key);
    if (list) list.push(c);
    else buckets.set(key, [c]);
  }

  const out: MtfCandle[] = [];
  for (const key of Array.from(buckets.keys()).sort((a, b) => a - b)) {
    const items = buckets.get(key)!;
    items.sort((a, b) => new Date(a.time).getTime() - new Date(b.time).getTime());
    const open = items[0].open;
    const close = items[items.length - 1].close;
    const high = Math.max(...items.map((i) => i.high), open, close);
    const low = Math.min(...items.map((i) => i.low), open, close);
    const volume = items.reduce((sum, i) => sum + (i.volume || 0), 0);
    out.push({
      time: new Date(key * bucketMs).toISOString(),
      open: round(open),
      high: round(high),
      low: round(low),
      close: round(close),
      volume,
    });
  }

  return addIndicators(out);
}

/** Compute VWAP / EMA200 / MACD on an aggregated series. */
export function addIndicators(candles: MtfCandle[]): MtfCandle[] {
  if (!candles.length) return [];
  let cumPV = 0;
  let cumV = 0;
  let ema12 = candles[0].close;
  let ema26 = candles[0].close;
  let macdSignal = 0;
  let ema200 = candles[0].close;
  const k12 = 2 / 13;
  const k26 = 2 / 27;
  const k9 = 2 / 10;
  const k200 = 2 / 201;

  return candles.map((c) => {
    const typical = (c.high + c.low + c.close) / 3;
    cumPV += typical * c.volume;
    cumV += c.volume;
    ema12 = c.close * k12 + ema12 * (1 - k12);
    ema26 = c.close * k26 + ema26 * (1 - k26);
    const macd = ema12 - ema26;
    macdSignal = macd * k9 + macdSignal * (1 - k9);
    ema200 = c.close * k200 + ema200 * (1 - k200);
    return {
      ...c,
      vwap: cumV > 0 ? round(cumPV / cumV) : c.close,
      ema200: round(ema200),
      macd: round(macd, 3),
      signal: round(macdSignal, 3),
      histogram: round(macd - macdSignal, 3),
    };
  });
}

// ─── Swing structure ───────────────────────────────────────────────────────────

interface SwingPoint {
  index: number;
  price: number;
  kind: "high" | "low";
}

/**
 * Pivot-based swing detection: a swing high is a candle whose high is the
 * maximum within `width` bars on each side (and symmetrically for lows).
 */
function findSwings(candles: MtfCandle[], width = 2): SwingPoint[] {
  const points: SwingPoint[] = [];
  for (let i = width; i < candles.length - width; i += 1) {
    const win = candles.slice(i - width, i + width + 1);
    const c = candles[i];
    if (c.high >= Math.max(...win.map((w) => w.high))) {
      points.push({ index: i, price: c.high, kind: "high" });
    }
    if (c.low <= Math.min(...win.map((w) => w.low))) {
      points.push({ index: i, price: c.low, kind: "low" });
    }
  }
  return points;
}

/** Classify trend from swing structure: higher-highs/higher-lows etc. */
function swingTrend(candles: MtfCandle[]): Trend {
  const swings = findSwings(candles, 2);
  const highs = swings.filter((s) => s.kind === "high").slice(-2);
  const lows = swings.filter((s) => s.kind === "low").slice(-2);
  if (highs.length < 2 || lows.length < 2) return "neutral";
  const higherHighs = highs[1].price > highs[0].price;
  const higherLows = lows[1].price > lows[0].price;
  const lowerHighs = highs[1].price < highs[0].price;
  const lowerLows = lows[1].price < lows[0].price;
  if (higherHighs && higherLows) return "bullish";
  if (lowerHighs && lowerLows) return "bearish";
  return "neutral";
}

// ─── Double top / double bottom reversal patterns ──────────────────────────────

export type DoublePatternKind = "double-top" | "double-bottom" | "none";

/** Tunable thresholds for `detectDoublePattern` (mirrors the BOT_DOUBLE_PATTERN_*
 *  config fields; passed in so this module stays config-free). */
export interface DoublePatternOpts {
  /** Pivot half-width handed to findSwings (bars on each side). */
  pivotWidth: number;
  /** Max |peak1−peak2| as a fraction of price, in bps, for the two tops/bottoms. */
  toleranceBps: number;
  /** Minimum bars between the two pivots (too-close = noise, not a double). */
  minSeparationBars: number;
  /** Maximum bars between the two pivots (too-far = unrelated swings). */
  maxSeparationBars: number;
  /**
   * When true, the pattern is only `confirmed` once the latest close has broken
   * the neckline (below it for a double top / above it for a double bottom).
   */
  requireNecklineBreak: boolean;
  /** Confidence floor; `confirmed` also requires confidence ≥ this. */
  minConfidence: number;
}

export interface DoublePattern {
  /** A valid double-top/bottom SHAPE was found (two equal-ish pivots + neckline). */
  detected: boolean;
  /**
   * Tradable confirmation: detected AND confidence ≥ floor AND (neckline broken
   * when requireNecklineBreak is set). Only a confirmed pattern should ever drive
   * a directional bias.
   */
  confirmed: boolean;
  kind: DoublePatternKind;
  /** Reversal direction: double-bottom → Call (up), double-top → Put (down). */
  direction: Direction | null;
  /** Price of the first / second top (or bottom). */
  peak1: number | null;
  peak2: number | null;
  /** The intervening trough (double top) / peak (double bottom) — the neckline. */
  neckline: number | null;
  /** Structural invalidation: above the second top / below the second bottom. */
  invalidation: number | null;
  /** Measured-move target: neckline ∓ pattern height. */
  target: number | null;
  /** 0..100 composite confidence. */
  confidence: number;
  /** Bars between the two pivots. */
  separationBars: number;
  /** Whether the latest close has broken the neckline in the reversal direction. */
  necklineBroken: boolean;
  detail: string;
}

function noDoublePattern(detail: string): DoublePattern {
  return {
    detected: false,
    confirmed: false,
    kind: "none",
    direction: null,
    peak1: null,
    peak2: null,
    neckline: null,
    invalidation: null,
    target: null,
    confidence: 0,
    separationBars: 0,
    necklineBroken: false,
    detail,
  };
}

/**
 * Detect a double-top (bearish reversal) or double-bottom (bullish reversal) over
 * the supplied candle series. Pure — reuses the pivot-based `findSwings`.
 *
 * Shape requirements (whichever fires on the most-recent two like pivots):
 *   • Double top:    last two swing HIGHs are within `toleranceBps` of each other,
 *                    separated by [min,max] bars, with an intervening swing LOW
 *                    (the neckline) between them, and the second top does not make
 *                    a meaningfully higher high. Confirmed (when required) once the
 *                    latest close breaks BELOW the neckline.
 *   • Double bottom: mirror with swing LOWs + an intervening swing HIGH neckline;
 *                    confirmed once the latest close breaks ABOVE the neckline.
 *
 * `spot` anchors the bps tolerance. Defensive on short series. The bias is a
 * REVERSAL of the move into the pattern; the caller decides tradability.
 */
export function detectDoublePattern(
  candles: MtfCandle[],
  spot: number,
  opts: DoublePatternOpts,
): DoublePattern {
  const width = Math.max(1, Math.floor(opts.pivotWidth));
  if (!candles || candles.length < width * 2 + 3) {
    return noDoublePattern("Insufficient candles for double-pattern detection");
  }
  if (!(spot > 0)) {
    return noDoublePattern("No valid spot to anchor the bps tolerance");
  }

  const swings = findSwings(candles, width);
  if (swings.length < 3) {
    return noDoublePattern("Too few swing pivots for a double pattern");
  }

  const tolerance = (opts.toleranceBps / 10_000) * spot;
  const lastClose = candles[candles.length - 1].close;

  // Evaluate the most-recent two like pivots for each kind and keep whichever is a
  // valid, more-recent pattern (prefer the one whose second pivot is latest).
  const highs = swings.filter((s) => s.kind === "high");
  const lows = swings.filter((s) => s.kind === "low");

  const tryPattern = (
    pivots: SwingPoint[],
    kind: "double-top" | "double-bottom",
  ): DoublePattern | null => {
    if (pivots.length < 2) return null;
    const isTop = kind === "double-top";

    // Anchor the second pivot at the most recent like-pivot, then scan earlier
    // pivots for the best matching first pivot: separation within [min,max] bars
    // and within `tolerance` of the second (no breakout beyond it). Among valid
    // candidates prefer the closest in price (the cleanest twin). Scanning rather
    // than blindly taking the last two pivots makes detection robust to the minor
    // noise pivots a flat baseline can produce.
    const p2 = pivots[pivots.length - 1];
    let p1: SwingPoint | null = null;
    let bestDiff = Infinity;
    for (let k = pivots.length - 2; k >= 0; k -= 1) {
      const cand = pivots[k];
      const sep = p2.index - cand.index;
      if (sep < opts.minSeparationBars) continue;
      if (sep > opts.maxSeparationBars) break; // older pivots only get farther
      const d = Math.abs(p2.price - cand.price);
      if (d > tolerance) continue;
      // No breakout: the second pivot may not exceed the first beyond tolerance
      // (a higher-high is a breakout, not a double top; mirror for bottoms).
      if (isTop && p2.price > cand.price + tolerance) continue;
      if (!isTop && p2.price < cand.price - tolerance) continue;
      if (d < bestDiff) {
        bestDiff = d;
        p1 = cand;
      }
    }
    if (!p1) return null;

    const separationBars = p2.index - p1.index;
    const diff = Math.abs(p2.price - p1.price);

    // Neckline = the most extreme opposing swing strictly between the two pivots.
    const between = candles.slice(p1.index + 1, p2.index);
    if (!between.length) return null;
    const neckline = isTop
      ? Math.min(...between.map((c) => c.low))
      : Math.max(...between.map((c) => c.high));

    // The pattern needs a meaningful pullback to the neckline (height > 0).
    const height = isTop
      ? Math.max(p1.price, p2.price) - neckline
      : neckline - Math.min(p1.price, p2.price);
    if (!(height > 0)) return null;

    const necklineBroken = isTop ? lastClose < neckline : lastClose > neckline;

    // ── Confidence composite ──────────────────────────────────────────────────
    let confidence = 55;
    // Tighter twin pivots → stronger pattern (full bonus at exact equality).
    const tightnessFrac = tolerance > 0 ? 1 - Math.min(1, diff / tolerance) : 1;
    confidence += Math.round(15 * tightnessFrac);
    // Neckline break is the confirmation event.
    if (necklineBroken) confidence += 12;
    // Volume confirmation (optional; skipped gracefully when volume is absent/0):
    // a weaker second peak / stronger break bar corroborates the reversal.
    const p1Vol = candles[p1.index]?.volume ?? 0;
    const p2Vol = candles[p2.index]?.volume ?? 0;
    const breakVol = candles[candles.length - 1]?.volume ?? 0;
    if (p1Vol > 0 && p2Vol > 0 && p2Vol < p1Vol) confidence += 6;
    if (breakVol > 0 && p2Vol > 0 && breakVol > p2Vol && necklineBroken) confidence += 6;
    confidence = Math.max(0, Math.min(100, confidence));

    const invalidation = isTop
      ? round(Math.max(p1.price, p2.price) + tolerance * 0.5)
      : round(Math.min(p1.price, p2.price) - tolerance * 0.5);
    const target = isTop ? round(neckline - height) : round(neckline + height);

    const confirmed =
      confidence >= opts.minConfidence &&
      (!opts.requireNecklineBreak || necklineBroken);

    return {
      detected: true,
      confirmed,
      kind,
      direction: isTop ? "Put" : "Call",
      peak1: round(p1.price),
      peak2: round(p2.price),
      neckline: round(neckline),
      invalidation,
      target,
      confidence,
      separationBars,
      necklineBroken,
      detail:
        `${isTop ? "DOUBLE TOP" : "DOUBLE BOTTOM"}: ${isTop ? "tops" : "bottoms"} ` +
        `${round(p1.price)} / ${round(p2.price)} (Δ ${round(diff)}, ≤ ${opts.toleranceBps}bps), ` +
        `${separationBars} bars apart, neckline ${round(neckline)} ` +
        `${necklineBroken ? "BROKEN" : "intact"}; target ${target}, invalidation ${invalidation}. ` +
        `Confidence ${confidence}${confirmed ? " (confirmed)" : ""}.`,
    };
  };

  const top = tryPattern(highs, "double-top");
  const bottom = tryPattern(lows, "double-bottom");

  // Prefer the pattern whose second pivot is the more recent (latest signal wins).
  const topIdx = highs.length ? highs[highs.length - 1].index : -1;
  const botIdx = lows.length ? lows[lows.length - 1].index : -1;
  let chosen: DoublePattern | null;
  if (top && bottom) chosen = topIdx >= botIdx ? top : bottom;
  else chosen = top ?? bottom;

  return chosen ?? noDoublePattern("No double top/bottom within the configured tolerances");
}

// ─── Per-timeframe trend scoring ────────────────────────────────────────────────

export interface TimeframeTrend {
  timeframe: "30m" | "15m" | "5m" | "1m";
  trend: Trend;
  /** -100..100 composite; sign = direction, magnitude = conviction */
  score: number;
  close: number;
  vwap: number | null;
  ema200: number | null;
  histogram: number | null;
  /** Human-readable drivers behind the classification. */
  drivers: string[];
}

/**
 * Score a timeframe's trend from EMA/VWAP position, the slope of close & EMA,
 * MACD histogram, and (for higher TFs) swing structure. Returns a signed
 * composite score; |score| < `neutralBand` is treated as neutral/chop.
 */
function scoreTrend(
  candles: MtfCandle[],
  timeframe: TimeframeTrend["timeframe"],
  opts: { useSwing: boolean; neutralBand: number },
): TimeframeTrend {
  const last = candles[candles.length - 1];
  if (!last) {
    return {
      timeframe,
      trend: "neutral",
      score: 0,
      close: 0,
      vwap: null,
      ema200: null,
      histogram: null,
      drivers: ["No candles available"],
    };
  }

  const prev = candles[Math.max(0, candles.length - 4)] ?? last;
  const vwap = last.vwap ?? last.close;
  const ema = last.ema200 ?? last.close;
  const prevEma = prev.ema200 ?? prev.close;
  const hist = last.histogram ?? 0;
  const drivers: string[] = [];
  let score = 0;

  if (last.close > vwap) {
    score += 22;
    drivers.push(`close ${round(last.close)} above VWAP ${round(vwap)}`);
  } else if (last.close < vwap) {
    score -= 22;
    drivers.push(`close ${round(last.close)} below VWAP ${round(vwap)}`);
  }

  if (last.close > ema) {
    score += 16;
    drivers.push(`close above ${timeframe} EMA`);
  } else if (last.close < ema) {
    score -= 16;
    drivers.push(`close below ${timeframe} EMA`);
  }

  // EMA slope (regime)
  if (ema > prevEma) {
    score += 12;
    drivers.push("EMA sloping up");
  } else if (ema < prevEma) {
    score -= 12;
    drivers.push("EMA sloping down");
  }

  // Close slope (momentum of price itself)
  if (last.close > prev.close) score += 10;
  else if (last.close < prev.close) score -= 10;

  // MACD histogram
  if (hist > 0) {
    score += 16;
    drivers.push(`MACD histogram positive (${hist.toFixed(2)})`);
  } else if (hist < 0) {
    score -= 16;
    drivers.push(`MACD histogram negative (${hist.toFixed(2)})`);
  }

  if (opts.useSwing) {
    const st = swingTrend(candles);
    if (st === "bullish") {
      score += 18;
      drivers.push("swing structure: higher highs / higher lows");
    } else if (st === "bearish") {
      score -= 18;
      drivers.push("swing structure: lower highs / lower lows");
    } else {
      drivers.push("swing structure: mixed / ranging");
    }
  }

  const bounded = Math.max(-100, Math.min(100, score));
  const trend: Trend =
    bounded > opts.neutralBand ? "bullish" : bounded < -opts.neutralBand ? "bearish" : "neutral";

  return {
    timeframe,
    trend,
    score: Math.round(bounded),
    close: round(last.close),
    vwap: round(vwap),
    ema200: round(ema),
    histogram: round(hist, 3),
    drivers: drivers.slice(0, 4),
  };
}

// ─── Support / Resistance ───────────────────────────────────────────────────────

export interface SrLevel {
  price: number;
  type: "support" | "resistance";
  source: string;
  timeframe: "30m" | "15m" | "daily" | "premarket";
  /** 1..100 — how strongly this level is corroborated. */
  strength: number;
}

export interface SrContext {
  dailyOpen?: number | null;
  premarketHigh?: number | null;
  premarketLow?: number | null;
}

/**
 * Build S/R zones from 15m/30m swing highs/lows plus VWAP/EMA and, when
 * available, daily open and premarket high/low. Levels near the same price are
 * merged and their strength increased (more corroboration = stronger zone).
 */
export function buildSupportResistance(
  candles15m: MtfCandle[],
  candles30m: MtfCandle[],
  spot: number,
  ctx: SrContext = {},
): SrLevel[] {
  const raw: SrLevel[] = [];

  const addSwings = (candles: MtfCandle[], tf: "15m" | "30m") => {
    for (const s of findSwings(candles, 2)) {
      raw.push({
        price: round(s.price),
        type: s.price >= spot ? "resistance" : "support",
        source: `${tf} swing ${s.kind}`,
        timeframe: tf,
        strength: tf === "30m" ? 55 : 45,
      });
    }
  };
  addSwings(candles15m, "15m");
  addSwings(candles30m, "30m");

  const last15 = candles15m[candles15m.length - 1];
  if (last15?.vwap != null) {
    raw.push({
      price: round(last15.vwap),
      type: last15.vwap >= spot ? "resistance" : "support",
      source: "15m VWAP",
      timeframe: "15m",
      strength: 50,
    });
  }
  const last30 = candles30m[candles30m.length - 1];
  if (last30?.ema200 != null) {
    raw.push({
      price: round(last30.ema200),
      type: last30.ema200 >= spot ? "resistance" : "support",
      source: "30m EMA200",
      timeframe: "30m",
      strength: 48,
    });
  }
  if (ctx.dailyOpen != null) {
    raw.push({
      price: round(ctx.dailyOpen),
      type: ctx.dailyOpen >= spot ? "resistance" : "support",
      source: "daily open",
      timeframe: "daily",
      strength: 52,
    });
  }
  if (ctx.premarketHigh != null) {
    raw.push({
      price: round(ctx.premarketHigh),
      type: "resistance",
      source: "premarket high",
      timeframe: "premarket",
      strength: 50,
    });
  }
  if (ctx.premarketLow != null) {
    raw.push({
      price: round(ctx.premarketLow),
      type: "support",
      source: "premarket low",
      timeframe: "premarket",
      strength: 50,
    });
  }

  // Merge levels within a tight band (0.1% of spot) — corroboration stacks.
  const band = Math.max(0.15, spot * 0.001);
  const merged: SrLevel[] = [];
  for (const lvl of raw.sort((a, b) => a.price - b.price)) {
    const near = merged.find((m) => Math.abs(m.price - lvl.price) <= band && m.type === lvl.type);
    if (near) {
      near.strength = Math.min(100, near.strength + Math.round(lvl.strength * 0.35));
      near.source = near.source.includes(lvl.source) ? near.source : `${near.source} + ${lvl.source}`;
    } else {
      merged.push({ ...lvl });
    }
  }

  return merged.sort((a, b) => Math.abs(a.price - spot) - Math.abs(b.price - spot));
}

/** Nearest support below spot and nearest resistance above spot. */
export function nearestLevels(levels: SrLevel[], spot: number): {
  support: SrLevel | null;
  resistance: SrLevel | null;
} {
  const supports = levels.filter((l) => l.type === "support" && l.price <= spot);
  const resistances = levels.filter((l) => l.type === "resistance" && l.price >= spot);
  const support = supports.sort((a, b) => b.price - a.price)[0] ?? null;
  const resistance = resistances.sort((a, b) => a.price - b.price)[0] ?? null;
  return { support, resistance };
}

// ─── A+ entry proximity (supply/demand · S/R · buyer/seller step-in) ───────────

export interface AplusProximity {
  /** True when the trigger price is near a relevant structure level for the side. */
  qualifies: boolean;
  /** The level the entry is anchored to (nearest qualifying), or null. */
  level: SrLevel | null;
  /** Signed distance trigger→level in dollars (absolute used for the band check). */
  distance: number;
  /** Distance as a fraction of spot. */
  distancePct: number;
  /** Human-readable explanation for status/diagnostics. */
  reason: string;
}

/**
 * A+ entry proximity check. An A+ entry is one whose trigger price sits NEAR a
 * relevant structure level rather than mid-range. The S/R levels built by
 * buildSupportResistance encode the same information a trader reads as
 * supply/demand zones and buyer/seller step-in levels: swing highs/lows
 * (where price previously stepped in), VWAP, EMA, daily open, and premarket
 * high/low.
 *
 *   • Call (long): qualifies when the trigger price is within the proximity
 *     band of a SUPPORT/DEMAND level (buyers step in) at or below price, OR of a
 *     RESISTANCE level it is reclaiming (within band from below/at) — i.e. a
 *     break/retest of broken supply. A chase far above support is rejected.
 *   • Put (short): qualifies when the trigger price is within the band of a
 *     RESISTANCE/SUPPLY level (sellers step in) at or above price, OR of a
 *     SUPPORT level it is losing — a break/retest of lost demand. A chase far
 *     below resistance is rejected.
 *
 * Pure function. `triggerPrice` is the price the entry triggers at (the latest
 * 1m close); `spot` anchors the proximity band width.
 */
export function aplusProximity(
  levels: SrLevel[],
  direction: Direction,
  triggerPrice: number,
  spot: number,
  proximityPct: number,
  minStrength: number,
): AplusProximity {
  const band = proximityPct > 0 ? Math.max(0.01, spot * proximityPct) : Infinity;
  const wantBull = direction === "Call";

  // Relevant level types for the side: a Call leans on support/demand (and a
  // reclaimed resistance); a Put leans on resistance/supply (and a lost support).
  // We accept BOTH types within the band so a break/retest of the opposite
  // level (the classic step-in) also qualifies, while a mid-range chase — far
  // from every level — does not.
  const candidates = levels
    .filter((l) => minStrength <= 0 || l.strength >= minStrength)
    .map((l) => ({ level: l, distance: Math.abs(l.price - triggerPrice) }))
    .sort((a, b) => a.distance - b.distance);

  const near = candidates.find((c) => c.distance <= band);

  if (!near) {
    const nearest = candidates[0];
    return {
      qualifies: false,
      level: nearest?.level ?? null,
      distance: nearest?.distance ?? Infinity,
      distancePct: nearest ? round(nearest.distance / spot, 4) : Infinity,
      reason: nearest
        ? `Mid-range chase: trigger ${round(triggerPrice)} is ${round(nearest.distance)} ` +
          `(${round((nearest.distance / spot) * 100, 2)}%) from the nearest qualifying ` +
          `${nearest.level.type} ${round(nearest.level.price)} (${nearest.level.source}); ` +
          `outside the ${round(proximityPct * 100, 2)}% A+ proximity band.`
        : `No structure level (≥ strength ${minStrength}) found to anchor an A+ ${direction} entry.`,
    };
  }

  const lvl = near.level;
  // Confirm the level makes directional sense (supply/demand & step-in logic):
  //   Call → support at/below price (demand) OR resistance being reclaimed.
  //   Put  → resistance at/above price (supply) OR support being lost.
  const directionalOk = wantBull
    ? lvl.type === "support" || triggerPrice >= lvl.price - band
    : lvl.type === "resistance" || triggerPrice <= lvl.price + band;

  if (!directionalOk) {
    return {
      qualifies: false,
      level: lvl,
      distance: near.distance,
      distancePct: round(near.distance / spot, 4),
      reason:
        `Nearby ${lvl.type} ${round(lvl.price)} (${lvl.source}) does not support an A+ ` +
        `${direction} step-in at trigger ${round(triggerPrice)}.`,
    };
  }

  const role = wantBull
    ? lvl.type === "support"
      ? "demand/support (buyers step in)"
      : "reclaimed supply/resistance (break-retest)"
    : lvl.type === "resistance"
      ? "supply/resistance (sellers step in)"
      : "lost demand/support (break-retest)";

  return {
    qualifies: true,
    level: lvl,
    distance: near.distance,
    distancePct: round(near.distance / spot, 4),
    reason:
      `A+ ${direction}: trigger ${round(triggerPrice)} is within ${round(near.distance)} ` +
      `($, ${round((near.distance / spot) * 100, 2)}%) of ${role} ` +
      `${round(lvl.price)} [${lvl.source}, strength ${lvl.strength}].`,
  };
}

// ─── Setup confirmation (5m) & entry trigger (1m) ──────────────────────────────

export interface SetupConfirmation {
  confirmed: boolean;
  kind: "continuation" | "rejection" | "vwap-reclaim" | "vwap-loss" | "pullback-hold" | "none";
  detail: string;
}

/** 5m setup confirmation for a given direction. */
export function confirm5m(candles5m: MtfCandle[], direction: Direction): SetupConfirmation {
  const last = candles5m[candles5m.length - 1];
  const prev = candles5m[candles5m.length - 2] ?? last;
  if (!last) return { confirmed: false, kind: "none", detail: "No 5m data" };
  const vwap = last.vwap ?? last.close;
  const hist = last.histogram ?? 0;
  const priorHist = prev.histogram ?? 0;

  if (direction === "Call") {
    if (last.close > vwap && prev.close <= (prev.vwap ?? prev.close)) {
      return { confirmed: true, kind: "vwap-reclaim", detail: `5m reclaimed VWAP ${round(vwap)}` };
    }
    if (last.close > vwap && hist > 0 && hist >= priorHist) {
      return { confirmed: true, kind: "continuation", detail: `5m holding above VWAP with rising MACD` };
    }
    if (last.close > vwap && last.low <= vwap) {
      return { confirmed: true, kind: "pullback-hold", detail: `5m pullback to VWAP held and closed above` };
    }
    return { confirmed: false, kind: "none", detail: "5m has not confirmed bullish continuation" };
  }

  if (last.close < vwap && prev.close >= (prev.vwap ?? prev.close)) {
    return { confirmed: true, kind: "vwap-loss", detail: `5m lost VWAP ${round(vwap)}` };
  }
  if (last.close < vwap && hist < 0 && hist <= priorHist) {
    return { confirmed: true, kind: "continuation", detail: `5m holding below VWAP with falling MACD` };
  }
  if (last.close < vwap && last.high >= vwap) {
    return { confirmed: true, kind: "rejection", detail: `5m rejected VWAP and closed below` };
  }
  return { confirmed: false, kind: "none", detail: "5m has not confirmed bearish continuation" };
}

export interface EntryTrigger {
  triggered: boolean;
  detail: string;
  /** Suggested price-level invalidation derived from the last 1m candle. */
  invalidationPrice: number | null;
}

/** 1m entry trigger / timing for a given direction. */
export function trigger1m(candles1m: MtfCandle[], direction: Direction): EntryTrigger {
  const last = candles1m[candles1m.length - 1];
  const prev = candles1m[candles1m.length - 2] ?? last;
  if (!last) return { triggered: false, detail: "No 1m data", invalidationPrice: null };

  if (direction === "Call") {
    const triggered = last.close > last.open && last.close >= prev.high;
    return {
      triggered,
      detail: triggered
        ? `1m trigger candle closed up through prior high ${round(prev.high)}`
        : `Awaiting 1m close above prior high ${round(prev.high)}`,
      invalidationPrice: round(Math.min(last.low, prev.low)),
    };
  }
  const triggered = last.close < last.open && last.close <= prev.low;
  return {
    triggered,
    detail: triggered
      ? `1m trigger candle closed down through prior low ${round(prev.low)}`
      : `Awaiting 1m close below prior low ${round(prev.low)}`,
    invalidationPrice: round(Math.max(last.high, prev.high)),
  };
}

// ─── Session-trend memory ───────────────────────────────────────────────────────

export interface SessionTrendMemory {
  /** Established intraday bias from the longer 30m window, or "neutral". */
  bias: Trend;
  /** -100..100 conviction of the session bias (sign = direction). */
  score: number;
  /** Human-readable basis for the memory. */
  reason: string;
}

/**
 * Establish a SESSION-TREND MEMORY from the 30m series over a longer window than
 * the instantaneous `scoreTrend`. A single pullback bar de-aligns the snapshot
 * 5m/15m trend into the neutral band, but the intraday regime usually persists —
 * this memory captures that persistence so a pullback-continuation entry is not
 * blocked by the transient neutrality. It is deliberately built from the 30m tape
 * (the regime timeframe) and requires a consistent EMA slope + VWAP side across
 * the window, so it never invents a bias on a genuinely choppy day.
 */
export function sessionTrendMemory(candles30m: MtfCandle[]): SessionTrendMemory {
  const n = candles30m.length;
  if (n < 3) {
    return { bias: "neutral", score: 0, reason: "Insufficient 30m history for session memory" };
  }
  const last = candles30m[n - 1];
  // Window: up to the last ~8 30m bars (≈ 4h) — the established-trend lookback.
  const lookback = Math.min(8, n);
  const first = candles30m[n - lookback];
  const vwap = last.vwap ?? last.close;
  const ema = last.ema200 ?? last.close;
  const firstEma = first.ema200 ?? first.close;

  let score = 0;
  const drivers: string[] = [];
  // Net price drift across the window (regime direction).
  if (last.close > first.close) {
    score += 30;
    drivers.push("30m net higher over window");
  } else if (last.close < first.close) {
    score -= 30;
    drivers.push("30m net lower over window");
  }
  // EMA slope across the window (trend persistence).
  if (ema > firstEma) {
    score += 25;
    drivers.push("30m EMA rising");
  } else if (ema < firstEma) {
    score -= 25;
    drivers.push("30m EMA falling");
  }
  // Current side of VWAP (who is in control now).
  if (last.close > vwap) {
    score += 20;
    drivers.push("30m close above VWAP");
  } else if (last.close < vwap) {
    score -= 20;
    drivers.push("30m close below VWAP");
  }
  // Swing structure on the 30m tape.
  const st = swingTrend(candles30m);
  if (st === "bullish") {
    score += 25;
    drivers.push("30m higher highs / higher lows");
  } else if (st === "bearish") {
    score -= 25;
    drivers.push("30m lower highs / lower lows");
  }

  const bounded = Math.max(-100, Math.min(100, score));
  // Require a clear majority of the window's signals to agree before claiming a
  // session bias (|score| > 40 ≈ at least two of the four components aligned).
  const bias: Trend = bounded > 40 ? "bullish" : bounded < -40 ? "bearish" : "neutral";
  return {
    bias,
    score: Math.round(bounded),
    reason: drivers.length ? drivers.join("; ") : "30m window shows no persistent bias",
  };
}

// ─── Pullback-continuation detection ───────────────────────────────────────────

export interface PullbackContinuation {
  detected: boolean;
  /** The confluence zone the pullback held, or null. */
  zone: SrLevel | null;
  /** The pullback extreme (low for a Call, high for a Put) used for invalidation. */
  pullbackExtreme: number | null;
  /** Suggested structural invalidation price (below pullback low / above high). */
  invalidationPrice: number | null;
  detail: string;
}

/**
 * Detect a pullback-continuation entry on the lower timeframes for a direction,
 * given an established session bias. The pattern:
 *
 *   Call (bullish): price pulled back toward a confluence zone (VWAP / 200 EMA /
 *     support·demand), the 5m HELD the level (confirm5m → pullback-hold or
 *     vwap-reclaim), and the latest 1m RESUMED higher (close > open and breaks
 *     the prior 1m high). Invalidation = below the recent pullback low / zone.
 *   Put (bearish): mirror — rally into VWAP / 200 EMA / resistance·supply, 5m
 *     REJECTED it (confirm5m → rejection or vwap-loss), 1m resumed lower.
 *     Invalidation = above the recent pullback high / zone.
 *
 * Pure function. Does NOT itself decide tradability — it only reports the pattern
 * plus the confluence zone and invalidation; the gate combines this with the
 * session-trend memory and the A+ proximity check.
 */
export function detectPullbackContinuation(
  candles1m: MtfCandle[],
  candles5m: MtfCandle[],
  levels: SrLevel[],
  direction: Direction,
  spot: number,
  proximityPct: number,
): PullbackContinuation {
  const fail = (detail: string): PullbackContinuation => ({
    detected: false,
    zone: null,
    pullbackExtreme: null,
    invalidationPrice: null,
    detail,
  });

  const last1m = candles1m[candles1m.length - 1];
  const last5m = candles5m[candles5m.length - 1];
  if (!last1m || !last5m) return fail("Insufficient lower-timeframe data for pullback");

  const wantBull = direction === "Call";
  const band = proximityPct > 0 ? Math.max(0.01, spot * proximityPct) : Math.max(0.01, spot * 0.0015);

  // 1) 5m must HOLD (Call) / REJECT (Put) the level — reuse confirm5m.
  const setup = confirm5m(candles5m, direction);
  const holdKinds = wantBull
    ? ["pullback-hold", "vwap-reclaim", "continuation"]
    : ["rejection", "vwap-loss", "continuation"];
  if (!setup.confirmed || !holdKinds.includes(setup.kind)) {
    return fail(`5m has not held/rejected the pullback zone (kind: ${setup.kind})`);
  }

  // 2) The recent swing into the zone — pullback extreme over the last ~6 1m bars.
  const recent = candles1m.slice(-6);
  const pullbackExtreme = wantBull
    ? Math.min(...recent.map((c) => c.low))
    : Math.max(...recent.map((c) => c.high));

  // 3) A confluence zone (VWAP / EMA via S/R levels) near the pullback extreme.
  const vwap5 = last5m.vwap ?? last5m.close;
  const ema5 = last5m.ema200 ?? last5m.close;
  const zoneCandidates: SrLevel[] = [
    ...levels.filter((l) =>
      wantBull ? l.type === "support" : l.type === "resistance",
    ),
    { price: round(vwap5), type: wantBull ? "support" : "resistance", source: "5m VWAP", timeframe: "15m", strength: 50 },
    { price: round(ema5), type: wantBull ? "support" : "resistance", source: "5m 200 EMA", timeframe: "15m", strength: 48 },
  ];
  const zone =
    zoneCandidates
      .map((l) => ({ l, d: Math.abs(l.price - pullbackExtreme) }))
      .filter((x) => x.d <= band)
      .sort((a, b) => a.d - b.d)[0]?.l ?? null;
  if (!zone) {
    return fail(`No confluence zone within band of the pullback extreme ${round(pullbackExtreme)}`);
  }

  // 4) 1m RESUME trigger in the trend direction.
  const trig = trigger1m(candles1m, direction);
  if (!trig.triggered) {
    return fail(`1m has not yet resumed (${trig.detail})`);
  }

  const invalidationPrice = wantBull
    ? round(Math.min(pullbackExtreme, zone.price) - band * 0.5)
    : round(Math.max(pullbackExtreme, zone.price) + band * 0.5);

  return {
    detected: true,
    zone,
    pullbackExtreme: round(pullbackExtreme),
    invalidationPrice,
    detail:
      `Pullback-continuation ${direction}: 5m ${setup.kind} held ${zone.source} ` +
      `${round(zone.price)}; 1m resumed (${trig.detail}). Invalidation ` +
      `${wantBull ? "below" : "above"} ${invalidationPrice}.`,
  };
}

// ─── Top-level multi-timeframe analysis ─────────────────────────────────────────

export type AlignmentStatus = "aligned" | "neutral" | "contradicts";

export interface HigherTimeframeTrend {
  trend30m: TimeframeTrend;
  trend15m: TimeframeTrend;
  trend5m: TimeframeTrend;
  alignment: AlignmentStatus;
  alignmentReason: string;
}

export interface EntryTimeframe {
  setup5m: SetupConfirmation;
  trigger1m: EntryTrigger;
}

export interface EntryPlan {
  trigger: string;
  invalidation: string;
  /** Target = nearest opposing S/R level aligned to direction. */
  target: number | null;
  runnerTarget: number | null;
}

export interface MtfAnalysis {
  direction: Direction;
  higherTimeframeTrend: HigherTimeframeTrend;
  supportResistance: SrLevel[];
  nearestSupport: SrLevel | null;
  nearestResistance: SrLevel | null;
  entryTimeframe: EntryTimeframe;
  entryPlan: EntryPlan;
  /**
   * Gating verdict for the signal engine:
   *   allow      — HTF aligned, may proceed at full confidence
   *   downgrade  — HTF neutral/chop, proceed only with extra confirmation
   *   block      — HTF contradicts the direction; do not enter
   */
  gate: "allow" | "downgrade" | "block";
  gateReason: string;
  /** Confidence adjustment to apply to the base setup confidence (additive). */
  confidenceDelta: number;
  /** Open-window liquidation override diagnostics (null when not evaluated). */
  openOverride: OpenOverrideResult | null;
  /** A+ opening exception diagnostics (null when not evaluated). */
  aplusOpening: AplusOpeningResult | null;
  /**
   * A+ entry proximity diagnostics (supply/demand · S/R · step-in). Present only
   * when the caller supplied aplus params; null otherwise. When the A+ gate is
   * enforced and this does not qualify, the gate is downgraded from "allow" so
   * mid-range chases are not auto-entered.
   */
  aplus: AplusProximity | null;
  /**
   * Epoch ms of the most recent confirmed 1m trigger observed this evaluation
   * (carries forward the caller's lastTriggerAtMs when this bar did not retrigger
   * but is still inside the re-arm window). Callers persist this so the re-arm
   * survives across evaluations. Null when no trigger has been seen.
   */
  lastTriggerAtMs: number | null;
  /**
   * Session-trend memory (longer-window 30m bias). Present only when the pullback
   * detector was enabled; null otherwise. Used to forgive transient 5m/15m
   * neutrality on a pullback (never a contradicting 30m trend).
   */
  sessionTrend: SessionTrendMemory | null;
  /**
   * Pullback-continuation pattern diagnostics. Present only when the detector was
   * enabled; null otherwise.
   */
  pullback: PullbackContinuation | null;
  /**
   * Setup source tag when this evaluation qualified as a pullback continuation via
   * the session-trend-memory bypass: "PULLBACK_CONTINUATION_CALL"/"_PUT". Null
   * when the entry came through the normal aligned-HTF path or did not qualify.
   */
  pullbackSource:
    | "PULLBACK_CONTINUATION_CALL"
    | "PULLBACK_CONTINUATION_PUT"
    | "CALL_LTF_RELAXED"
    | "CALL_LTF_5M_PENDING_RELAXED"
    | "TIMEFRAME_MODEL_1_5_15"
    | null;
  /**
   * Direction-agnostic market regime (trend up/down vs range/chop) derived from
   * the higher-timeframe trend scores. Drives whether the tight chop filters
   * auto-activate. Always present.
   */
  regime: RegimeInfo;
  /**
   * EXPERIMENTAL timeframe-model diagnostics. Present (non-null) ONLY when the
   * ltf_1_5_15 model was active for this evaluation; null under the default
   * htf_30_15 model. `thirtyAligned` tells the caller whether the 30m agreed with
   * the trade (full size) or was neutral/mild-opposite (apply the reduced-size
   * cap). `applied` is true when the 15m-primary path actually drove the gate.
   */
  timeframeModel: {
    model: "ltf_1_5_15";
    applied: boolean;
    thirtyAligned: boolean;
    thirty30mScore: number;
    fifteen15mScore: number;
    reason: string;
  } | null;
}

/**
 * Optional inputs that enable the narrow open-window liquidation override. When
 * provided AND `active` is true (caller already confirmed the 09:30–09:35 ET
 * window + same-side options score + confidence floor), the gate may flip a
 * NEUTRAL-HTF block to "allow" for a genuine high-velocity downside liquidation.
 * The override NEVER fires when the HTF CONTRADICTS the direction (e.g. bullish
 * HTF against a Put). All other (non-time) safety gates are unaffected.
 */
export interface OpenOverrideInput {
  /** Caller already verified time-window + options score + confidence. */
  active: boolean;
  /** Premarket low (for a Put liquidation) / high (for a Call) break check. */
  premarketLow?: number | null;
  premarketHigh?: number | null;
  /** Min consecutive same-direction 1m closes required for an impulse. */
  minImpulseCandles: number;
  /** Min impulse range as a multiple of the trailing 1m ATR. */
  minVelocityAtr: number;
}

/** Diagnostic detail about why the open-window override did/didn't apply. */
export interface OpenOverrideResult {
  applied: boolean;
  reason: string;
  impulseCandles: number;
  velocityAtrMultiple: number;
  brokeKeyLevel: boolean;
}

/**
 * Optional inputs that enable the A+ opening exception. When provided AND
 * `active` is true (caller already confirmed the opening window + confidence
 * floor), the gate may flip a NEUTRAL-HTF block to "allow" for a TRULY A+
 * opening entry — bidirectional (Call or Put). It requires that the A+ proximity
 * gate qualifies (so it is never a mid-range chase) AND a genuine opening-range
 * impulse (consecutive same-direction 1m closes at the configured velocity). It
 * NEVER fires when the HTF CONTRADICTS, and never relaxes any non-time gate.
 * Distinct from the narrow Put-only open-window liquidation override.
 */
export interface AplusOpeningInput {
  /** Caller already verified the opening time-window + confidence floor. */
  active: boolean;
  /** Min consecutive same-direction 1m closes required for an opening impulse. */
  minImpulseCandles: number;
  /** Min impulse range as a multiple of the trailing 1m ATR. */
  minVelocityAtr: number;
}

/** Diagnostic detail about why the A+ opening exception did/didn't apply. */
export interface AplusOpeningResult {
  applied: boolean;
  reason: string;
  impulseCandles: number;
  velocityAtrMultiple: number;
  aplusQualified: boolean;
}

export interface MtfInput {
  candles1m: MtfCandle[];
  candles5m: MtfCandle[];
  candles15m: MtfCandle[];
  candles30m: MtfCandle[];
  spot: number;
  sr?: SrContext;
  /** When present, enables the narrow open-window liquidation override. */
  openOverride?: OpenOverrideInput;
  /**
   * When present, enables the bidirectional A+ opening exception (off by
   * default). Flips a NEUTRAL-HTF block to "allow" for a TRULY A+ opening entry
   * inside the opening window (before the 30m candle forms). Never relaxes a
   * contradicting HTF, never bypasses the A+ proximity gate, and requires a real
   * opening-range impulse.
   */
  aplusOpening?: AplusOpeningInput;
  /**
   * Seconds to remain "armed" after a confirmed 1m trigger so a single bounce
   * candle does not immediately re-block a valid continuation. The caller may
   * also report the timestamp of the most recent confirmed trigger via
   * `lastTriggerAtMs` so the re-arm survives across evaluations.
   */
  rearmWindowSec?: number;
  /** Epoch ms of the most recent confirmed 1m trigger (for the re-arm window). */
  lastTriggerAtMs?: number | null;
  /** Current evaluation time (epoch ms) — defaults to Date.now() at call site. */
  nowMs?: number;
  /**
   * When present, enables the A+ entry proximity gate (supply/demand · S/R ·
   * step-in). The gate only ever TIGHTENS: it can downgrade an otherwise-allow
   * verdict to "downgrade" (mid-range chase), never relax a block.
   */
  aplus?: {
    enabled: boolean;
    proximityPct: number;
    minLevelStrength: number;
  };
  /**
   * When present and enabled, runs pullback-continuation detection. When
   * memoryBypass is also true, a detected pullback whose session-trend memory
   * backs the direction may forgive a TRANSIENT neutral 5m/15m reading (the dip
   * flattened the snapshot trend) and flip a neutral block to "allow". It NEVER
   * forgives a contradicting 30m trend, and the A+ proximity gate still applies.
   */
  pullback?: {
    enabled: boolean;
    memoryBypass: boolean;
    /**
     * When true, the pullback-continuation bypass is restricted to TRENDING regimes
     * and is BLOCKED when the regime is RANGE_CHOP (pullback continuation is a
     * trend-continuation setup). When false, the bypass is regime-agnostic (prior
     * behavior). Defaults to false when omitted.
     */
    trendOnly?: boolean;
    /**
     * Escape hatch for trendOnly: when true the bypass may still fire in RANGE_CHOP.
     * Only consulted when trendOnly is true. Defaults to false when omitted.
     */
    allowChop?: boolean;
  };
  /**
   * When present and enabled, relaxes ONLY the Call-side "lower-timeframe
   * confirmation incomplete" block: a Call with an ALIGNED bullish HTF and a
   * CONFIRMED 5m setup but a still-pending 1m trigger may flip from block to allow,
   * provided the quality requirements are met. Never applies to Puts, never relaxes
   * a contradicting/neutral HTF, and never opens without the 5m setup confirmed.
   * `baseConfidence` is the candidate's pre-MTF setup confidence (the relaxation
   * floor is checked against it, not the MTF-adjusted value).
   */
  callLtfRelax?: {
    enabled: boolean;
    minConfidence: number;
    requireTrend: boolean;
    requireAplus: boolean;
    baseConfidence: number;
  };
  /**
   * Smarter Call-only bypass for the 5m-PENDING case (2026-06-12 deep dive). Unlike
   * callLtfRelax (which needs the 5m already CONFIRMED), this allows a Call when the
   * 30m AND 15m are genuinely bullish/aligned, the 1m trigger has fired, but the 5m
   * confirmation is still PENDING and NOT bearish/contradicting — the population that
   * drove ~120 missed-winner Call blocks. Never applies to Puts, never relaxes a
   * contradicting/neutral 30m, requires the 1m trigger, and is floored by minConfidence
   * + optional A+. `baseConfidence` is the candidate's pre-MTF setup confidence.
   */
  callLtf5mPending?: {
    enabled: boolean;
    minConfidence: number;
    requireAplus: boolean;
    baseConfidence: number;
  };
  /**
   * Composite |30m+15m trend score| at/below which the regime is classified
   * RANGE_CHOP. Defaults to 22 when omitted.
   */
  chopTrendScoreMax?: number;
  /** Chop-microstructure overlay thresholds; when omitted the overlay is off. */
  chopDetect?: ChopDetectOpts;
  /**
   * EXPERIMENTAL (off by default): when present and `model === "ltf_1_5_15"`,
   * 15m becomes the PRIMARY higher-timeframe trend filter and 30m is demoted to a
   * context/sizing modifier instead of a co-equal hard blocker. 5m setup + 1m
   * trigger confirmation are unchanged. Specifically:
   *   • alignment is computed from the 15m trend alone (15m supports → "aligned",
   *     15m opposes → "contradicts" / block, 15m neutral → "neutral" / block until
   *     LTF confirms — same downstream gate machinery, just 15m-driven);
   *   • a 30m that opposes the direction with |score| ≥ strong30mOpposeScore still
   *     forces a hard block (strong-opposite veto);
   *   • a 30m that is neutral or only mildly opposite no longer blocks — it sets
   *     `thirtyAligned=false` so the caller applies a reduced-size cap.
   * Omitted or `model === "htf_30_15"` ⇒ byte-identical to the legacy behavior.
   */
  timeframeModel?: {
    model: "htf_30_15" | "ltf_1_5_15";
    strong30mOpposeScore: number;
  };
}

/**
 * Measure a downside (Put) or upside (Call) liquidation impulse on the 1m tape:
 * count of trailing consecutive same-direction closes and the impulse range as a
 * multiple of the trailing 1m ATR. Used only by the open-window override.
 */
function measureImpulse(
  candles1m: MtfCandle[],
  direction: Direction,
): { consecutive: number; velocityAtr: number } {
  if (candles1m.length < 3) return { consecutive: 0, velocityAtr: 0 };
  const want = direction === "Put" ? -1 : 1;

  // Trailing consecutive same-direction closes (close vs prior close).
  let consecutive = 0;
  for (let i = candles1m.length - 1; i > 0; i -= 1) {
    const dir = Math.sign(candles1m[i].close - candles1m[i - 1].close);
    if (dir === want) consecutive += 1;
    else break;
  }

  // Trailing 1m ATR over the last ~14 bars (true range).
  const lookback = Math.min(14, candles1m.length - 1);
  let trSum = 0;
  for (let i = candles1m.length - lookback; i < candles1m.length; i += 1) {
    const c = candles1m[i];
    const prevClose = candles1m[i - 1].close;
    const tr = Math.max(
      c.high - c.low,
      Math.abs(c.high - prevClose),
      Math.abs(c.low - prevClose),
    );
    trSum += tr;
  }
  const atr = lookback > 0 ? trSum / lookback : 0;

  // Impulse range = move over the trailing consecutive run (at least 1 bar).
  const span = Math.max(1, consecutive);
  const startIdx = Math.max(0, candles1m.length - 1 - span);
  const impulseRange = Math.abs(
    candles1m[candles1m.length - 1].close - candles1m[startIdx].close,
  );
  const velocityAtr = atr > 0 ? impulseRange / atr : 0;

  return { consecutive, velocityAtr: round(velocityAtr, 2) };
}

/**
 * Direction-agnostic market regime: a clean directional trend up or down, or a
 * range/chop tape with no decisive higher-timeframe direction. Used to gate the
 * tight chop filters so they only bite in RANGE_CHOP and stay off in trend.
 */
export type MarketRegime = "TREND_UP" | "TREND_DOWN" | "RANGE_CHOP";

/** Tunable thresholds for the chop-microstructure overlay (mirrors the
 *  BOT_REGIME_CHOP_* config fields; passed in so this module stays config-free). */
export interface ChopDetectOpts {
  enabled: boolean;
  lookbackBars: number;
  vwapHugBps: number;
  vwapHugFrac: number;
  minVwapCrosses: number;
  maxNetProgress: number;
  minSignals: number;
  trendConfirmScore: number;
}

export interface ChopSignals {
  /** True when enough bars hugged VWAP (compression). */
  compression: boolean;
  /** True when close crossed VWAP ≥ minVwapCrosses times. */
  repeatedCrosses: boolean;
  /** True when net directional progress is low (price went nowhere). */
  lowNetProgress: boolean;
  /** Count of the three signals that fired. */
  signalCount: number;
  /** Number of 5m bars actually evaluated (0 ⇒ insufficient data, no opinion). */
  bars: number;
  vwapHugFrac: number;
  vwapCrosses: number;
  netProgress: number;
  reason: string;
}

/**
 * Microstructure chop detector over the trailing `lookbackBars` of the 5m tape.
 * Pure. Distinguishes a genuine trend (price making net progress away from VWAP)
 * from chop (price hugging / repeatedly crossing VWAP, going nowhere) — signals
 * the static-position `scoreTrend` cannot see.
 *
 * Returns signalCount=0 / bars=0 (no opinion) when there are too few bars or no
 * VWAP data, so the caller never downgrades a trend on missing data.
 */
export function detectChopSignals(candles5m: MtfCandle[], opts: ChopDetectOpts): ChopSignals {
  const none: ChopSignals = {
    compression: false,
    repeatedCrosses: false,
    lowNetProgress: false,
    signalCount: 0,
    bars: 0,
    vwapHugFrac: 0,
    vwapCrosses: 0,
    netProgress: 1,
    reason: "insufficient data — no chop opinion",
  };
  const lookback = Math.max(2, Math.floor(opts.lookbackBars));
  if (!candles5m || candles5m.length < lookback) return none;

  const window = candles5m.slice(-lookback);
  // Require VWAP on the window; without it we have no compression/cross opinion.
  if (window.some((c) => c.vwap == null || !(c.vwap > 0))) return none;

  let hugs = 0;
  let crosses = 0;
  let prevSign = 0;
  let sumAbsMove = 0;
  for (let i = 0; i < window.length; i++) {
    const c = window[i];
    const vwap = c.vwap as number;
    const distBps = (Math.abs(c.close - vwap) / c.close) * 10_000;
    if (distBps <= opts.vwapHugBps) hugs += 1;
    const sign = Math.sign(c.close - vwap);
    if (sign !== 0) {
      if (prevSign !== 0 && sign !== prevSign) crosses += 1;
      prevSign = sign;
    }
    if (i > 0) sumAbsMove += Math.abs(c.close - window[i - 1].close);
  }
  const netMove = Math.abs(window[window.length - 1].close - window[0].close);
  const netProgress = sumAbsMove > 0 ? netMove / sumAbsMove : 0;
  const vwapHugFrac = hugs / window.length;

  const compression = vwapHugFrac >= opts.vwapHugFrac;
  const repeatedCrosses = crosses >= opts.minVwapCrosses;
  const lowNetProgress = netProgress <= opts.maxNetProgress;
  const signalCount = (compression ? 1 : 0) + (repeatedCrosses ? 1 : 0) + (lowNetProgress ? 1 : 0);

  return {
    compression,
    repeatedCrosses,
    lowNetProgress,
    signalCount,
    bars: window.length,
    vwapHugFrac: round(vwapHugFrac, 2),
    vwapCrosses: crosses,
    netProgress: round(netProgress, 2),
    reason:
      `${signalCount}/3 chop signals over ${window.length}×5m ` +
      `(hug ${round(vwapHugFrac * 100)}%${compression ? "✓" : ""}, ` +
      `crosses ${crosses}${repeatedCrosses ? "✓" : ""}, ` +
      `netProg ${round(netProgress, 2)}${lowNetProgress ? "✓" : ""})`,
  };
}

export interface RegimeInfo {
  regime: MarketRegime;
  /** Composite 30m/15m trend score (signed; ~−100..100). */
  score: number;
  trend30mScore: number;
  trend15mScore: number;
  /** "aligned" when 30m & 15m agree in sign, "mixed" when they disagree, "neutral" when 30m is neutral. */
  alignment: "aligned" | "mixed" | "neutral";
  reason: string;
  /** Chop-microstructure diagnostics when the overlay ran; null when disabled. */
  chop?: ChopSignals | null;
  /** True when the chop overlay downgraded a borderline TREND to RANGE_CHOP. */
  chopDowngraded?: boolean;
}

/**
 * Classify the market regime from the higher-timeframe trend scores alone,
 * independent of any candidate trade direction. Reuses the same `scoreTrend`
 * machinery (and neutral bands) as `analyzeMultiTimeframe` so the regime view is
 * consistent with the gating logic.
 *
 * RANGE_CHOP when ANY of:
 *   - the 30m trend is neutral (no decisive primary direction), OR
 *   - the composite |0.6·score30 + 0.4·score15| ≤ chopTrendScoreMax, OR
 *   - the 30m and 15m disagree in sign (one bull, one bear → no clean trend).
 * Otherwise TREND_UP (composite > 0) / TREND_DOWN (composite < 0).
 *
 * Robust to short/empty arrays: scoreTrend returns a neutral score on no candles,
 * which classifies as RANGE_CHOP.
 */
export function detectMarketRegime(
  input: { candles5m: MtfCandle[]; candles15m: MtfCandle[]; candles30m: MtfCandle[] },
  opts: { chopTrendScoreMax: number; chopDetect?: ChopDetectOpts },
): RegimeInfo {
  const trend30m = scoreTrend(input.candles30m, "30m", { useSwing: true, neutralBand: 22 });
  const trend15m = scoreTrend(input.candles15m, "15m", { useSwing: true, neutralBand: 18 });

  const composite = Math.round(0.6 * trend30m.score + 0.4 * trend15m.score);
  const sign30 = Math.sign(trend30m.score);
  const sign15 = Math.sign(trend15m.score);
  const mixedSign = sign30 !== 0 && sign15 !== 0 && sign30 !== sign15;

  const alignment: RegimeInfo["alignment"] =
    trend30m.trend === "neutral" ? "neutral" : mixedSign ? "mixed" : "aligned";

  let regime: MarketRegime;
  let reason: string;
  if (trend30m.trend === "neutral") {
    regime = "RANGE_CHOP";
    reason = `30m neutral (score ${trend30m.score}), 15m ${trend15m.trend} (${trend15m.score}) → RANGE_CHOP`;
  } else if (mixedSign) {
    regime = "RANGE_CHOP";
    reason = `30m ${trend30m.trend} (${trend30m.score}) vs 15m ${trend15m.trend} (${trend15m.score}) disagree → RANGE_CHOP`;
  } else if (Math.abs(composite) <= opts.chopTrendScoreMax) {
    regime = "RANGE_CHOP";
    reason = `composite |${composite}| ≤ ${opts.chopTrendScoreMax} → RANGE_CHOP (30m ${trend30m.score}, 15m ${trend15m.score})`;
  } else if (composite > 0) {
    regime = "TREND_UP";
    reason = `composite ${composite} > ${opts.chopTrendScoreMax} → TREND_UP (30m ${trend30m.score}, 15m ${trend15m.score})`;
  } else {
    regime = "TREND_DOWN";
    reason = `composite ${composite} < −${opts.chopTrendScoreMax} → TREND_DOWN (30m ${trend30m.score}, 15m ${trend15m.score})`;
  }

  // ── Chop-microstructure overlay (disabled by default) ──────────────────────
  // Only ever DOWNGRADES a borderline TREND → RANGE_CHOP; never upgrades chop to
  // trend, and never touches an already-chop classification. A strong composite
  // (|score| ≥ trendConfirmScore) is immune, so genuine trends are preserved.
  let chop: ChopSignals | null = null;
  let chopDowngraded = false;
  const cd = opts.chopDetect;
  if (cd?.enabled && (regime === "TREND_UP" || regime === "TREND_DOWN")) {
    chop = detectChopSignals(input.candles5m, cd);
    const borderline = Math.abs(composite) < cd.trendConfirmScore;
    if (chop.bars > 0 && borderline && chop.signalCount >= cd.minSignals) {
      reason =
        `chop overlay downgraded ${regime} (composite ${composite}, ` +
        `|${composite}| < confirm ${cd.trendConfirmScore}): ${chop.reason} → RANGE_CHOP`;
      regime = "RANGE_CHOP";
      chopDowngraded = true;
    }
  }

  return {
    regime,
    score: composite,
    trend30mScore: trend30m.score,
    trend15mScore: trend15m.score,
    alignment,
    reason,
    chop,
    chopDowngraded,
  };
}

// ─── Phase 3: opening range, VWAP distance bands, swing structure ───────────────

export interface OpeningRange {
  /** Window length in minutes (5, 15, or 30). */
  minutes: number;
  high: number;
  low: number;
  /** True once at least one full window of bars contributed (range is meaningful). */
  complete: boolean;
  /** Number of 1m bars that fell inside the opening window. */
  barCount: number;
}

/**
 * Compute the opening-range high/low over the first `minutes` of the session
 * from the 1m stream. The session start is taken as the timestamp of the first
 * candle; bars whose time is within [start, start + minutes) define the range.
 *
 * Pure. Returns high=low=0, complete=false when no bars qualify (caller treats
 * an incomplete range as "no OR context" and never gates on it).
 */
export function computeOpeningRange(candles1m: MtfCandle[], minutes: number): OpeningRange {
  if (!candles1m.length || minutes <= 0) {
    return { minutes, high: 0, low: 0, complete: false, barCount: 0 };
  }
  const startMs = new Date(candles1m[0].time).getTime();
  if (!Number.isFinite(startMs)) {
    return { minutes, high: 0, low: 0, complete: false, barCount: 0 };
  }
  const endMs = startMs + minutes * 60_000;
  let high = -Infinity;
  let low = Infinity;
  let barCount = 0;
  let sawAfter = false;
  for (const c of candles1m) {
    const t = new Date(c.time).getTime();
    if (!Number.isFinite(t)) continue;
    if (t >= startMs && t < endMs) {
      if (c.high > high) high = c.high;
      if (c.low < low) low = c.low;
      barCount += 1;
    } else if (t >= endMs) {
      sawAfter = true;
    }
  }
  if (barCount === 0) return { minutes, high: 0, low: 0, complete: false, barCount: 0 };
  // The range is "complete" once the session has advanced past the window (so it
  // will not keep widening) — i.e. at least one bar exists at/after end.
  return { minutes, high: round(high), low: round(low), complete: sawAfter, barCount };
}

export type VwapBand = "chop" | "normal" | "extended";

export interface VwapBandResult {
  band: VwapBand;
  /** Absolute distance from VWAP in basis points of spot. */
  distanceBps: number;
  /** Signed distance (price − vwap) in dollars. */
  distance: number;
  reason: string;
}

/**
 * Classify how far price sits from VWAP into three bands:
 *   • "chop"     — within chopBandBps of VWAP (too close; whippy mean-reversion zone)
 *   • "normal"   — between chop and extended (healthy retest/continuation area)
 *   • "extended" — beyond extendedBandBps (chase risk; price stretched from VWAP)
 *
 * Pure. When vwap is null/0 or spot ≤ 0, returns "normal" (no opinion) so callers
 * never gate on missing data. chopBandBps ≤ 0 disables the chop band; an
 * extendedBandBps ≤ 0 disables the extended band.
 */
export function classifyVwapBand(
  spot: number,
  vwap: number | null | undefined,
  chopBandBps: number,
  extendedBandBps: number,
): VwapBandResult {
  if (vwap == null || !(vwap > 0) || !(spot > 0)) {
    return { band: "normal", distanceBps: 0, distance: 0, reason: "no VWAP/spot — band unavailable" };
  }
  const distance = round(spot - vwap);
  const distanceBps = round((Math.abs(spot - vwap) / spot) * 10_000, 1);
  if (chopBandBps > 0 && distanceBps <= chopBandBps) {
    return { band: "chop", distanceBps, distance, reason: `${distanceBps}bps ≤ ${chopBandBps}bps chop band (too close to VWAP)` };
  }
  if (extendedBandBps > 0 && distanceBps >= extendedBandBps) {
    return { band: "extended", distanceBps, distance, reason: `${distanceBps}bps ≥ ${extendedBandBps}bps extended band (stretched from VWAP)` };
  }
  return { band: "normal", distanceBps, distance, reason: `${distanceBps}bps in normal retest band` };
}

export type VwapBandRegime = "TREND_UP" | "TREND_DOWN" | "RANGE_CHOP" | null;

export interface RegimeVwapBandResult extends VwapBandResult {
  /** Whether a GENERIC entry in this band should be downgraded to REQUIRES_REVIEW. */
  downgrade: boolean;
  /** Effective (regime-adjusted) chop-band width used, in bps. */
  effChopBandBps: number;
  /** Effective (regime-adjusted) extended-band width used, in bps. */
  effExtendedBandBps: number;
}

/**
 * Regime-aware VWAP-band decision for a GENERIC continuation entry.
 *
 * The base chop/extended bands are calibrated for RANGE_CHOP. In a confirmed
 * trend (TREND_UP/TREND_DOWN) we:
 *   • NARROW the chop band (× trendChopMultiplier, <1) so only a generic entry
 *     sitting EXTREMELY close to VWAP is downgraded — a continuation riding the
 *     trend a healthy distance off VWAP is no longer suppressed;
 *   • WIDEN the extended band (× trendExtendedMultiplier, >1) so only an extreme
 *     stretch is downgraded, AND only when that stretch runs AGAINST the trade's
 *     direction (a Call extended BELOW VWAP / a Put extended ABOVE VWAP). An
 *     extension that AGREES with direction in a trend IS the trend itself and is
 *     never a chase to downgrade.
 *
 * RANGE_CHOP (and null/unknown regime) uses the full base bands and downgrades
 * either band. Pure — mirrors the signalEngine consumption site exactly.
 */
export function classifyVwapBandForRegime(
  spot: number,
  vwap: number | null | undefined,
  bias: "Call" | "Put",
  regime: VwapBandRegime,
  chopBandBps: number,
  extendedBandBps: number,
  trendChopMultiplier: number,
  trendExtendedMultiplier: number,
): RegimeVwapBandResult {
  const isTrend = regime === "TREND_UP" || regime === "TREND_DOWN";
  const effChopBandBps = isTrend ? chopBandBps * trendChopMultiplier : chopBandBps;
  const effExtendedBandBps = isTrend
    ? extendedBandBps * trendExtendedMultiplier
    : extendedBandBps;

  const base = classifyVwapBand(spot, vwap, effChopBandBps, effExtendedBandBps);

  let downgrade = base.band === "chop" || base.band === "extended";
  if (isTrend && base.band === "extended") {
    const extendedAgreesWithTrend =
      (bias === "Call" && base.distance > 0) ||
      (bias === "Put" && base.distance < 0);
    if (extendedAgreesWithTrend) downgrade = false;
  }

  return { ...base, downgrade, effChopBandBps, effExtendedBandBps };
}

/**
 * Swing-structure verdict for a direction: a Call entry "prefers" a higher low
 * (bullish structure), a Put entry "prefers" a lower high (bearish structure).
 * Reuses the existing pivot-based swingTrend. Pure.
 *
 * Returns:
 *   ok        — structure supports the direction (bullish for Call / bearish for Put)
 *   trend     — the raw swing trend ("bullish" | "bearish" | "neutral")
 *   detail    — human-readable note
 */
export function structureSupports(
  candles: MtfCandle[],
  direction: Direction,
): { ok: boolean; trend: Trend; detail: string } {
  const trend = swingTrend(candles);
  if (direction === "Call") {
    const ok = trend === "bullish";
    return { ok, trend, detail: ok ? "higher-high / higher-low structure supports Call" : `swing structure ${trend} — no confirmed higher low` };
  }
  const ok = trend === "bearish";
  return { ok, trend, detail: ok ? "lower-high / lower-low structure supports Put" : `swing structure ${trend} — no confirmed lower high` };
}

/** Exported swing-trend classifier (pivot-based higher-high/lower-low detection). */
export function classifySwingTrend(candles: MtfCandle[]): Trend {
  return swingTrend(candles);
}

/**
 * Run the full multi-timeframe stack for a candidate direction and return the
 * structured analysis plus a gating verdict. Pure function — no side effects.
 */
export function analyzeMultiTimeframe(direction: Direction, input: MtfInput): MtfAnalysis {
  const { candles1m, candles5m, candles15m, candles30m, spot } = input;

  const trend30m = scoreTrend(candles30m, "30m", { useSwing: true, neutralBand: 22 });
  const trend15m = scoreTrend(candles15m, "15m", { useSwing: true, neutralBand: 18 });
  const trend5m = scoreTrend(candles5m, "5m", { useSwing: false, neutralBand: 14 });

  const regime = detectMarketRegime(
    { candles5m, candles15m, candles30m },
    { chopTrendScoreMax: input.chopTrendScoreMax ?? 22, chopDetect: input.chopDetect },
  );

  const wantBull = direction === "Call";
  const wantTrend: Trend = wantBull ? "bullish" : "bearish";
  const oppTrend: Trend = wantBull ? "bearish" : "bullish";

  // Alignment across the higher timeframes. Default model (htf_30_15) requires
  // BOTH 30m + 15m to align. The experimental ltf_1_5_15 model makes 15m the
  // PRIMARY filter and demotes 30m to a context/sizing modifier (see below).
  const ltfModel = input.timeframeModel?.model === "ltf_1_5_15";
  const strong30mOpposeScore = input.timeframeModel?.strong30mOpposeScore ?? Infinity;

  let alignment: AlignmentStatus;
  let alignmentReason: string;
  // ltf_1_5_15 diagnostics (populated only when that model drives the gate).
  let tfModelOut: MtfAnalysis["timeframeModel"] = null;

  if (ltfModel) {
    // 15m is the PRIMARY trend filter. 30m no longer participates in the hard
    // alignment verdict — it only (a) hard-blocks when STRONGLY opposite, and
    // (b) caps size when not aligned. A 15m that opposes still contradicts; a
    // 15m that supports is "aligned"; a neutral 15m is "neutral".
    const opp30 = trend30m.trend === oppTrend;
    const strong30mOpposite = opp30 && Math.abs(trend30m.score) >= strong30mOpposeScore;
    const thirtyAligned = trend30m.trend === wantTrend;

    if (trend15m.trend === oppTrend) {
      alignment = "contradicts";
      alignmentReason = `15m trend is ${trend15m.trend}, opposing a ${direction} entry (ltf_1_5_15: 15m is the primary filter)`;
    } else if (strong30mOpposite) {
      // 15m not opposing, but a STRONG opposite 30m still vetoes (treated as a
      // contradiction so the gate hard-blocks).
      alignment = "contradicts";
      alignmentReason =
        `30m strongly opposite (${trend30m.trend} ${trend30m.score}, |score| ≥ ${strong30mOpposeScore}) ` +
        `against a ${direction} entry — blocked even though 15m is ${trend15m.trend} (ltf_1_5_15 strong-opposite veto)`;
    } else if (trend15m.trend === wantTrend) {
      alignment = "aligned";
      alignmentReason =
        `15m ${wantTrend} supports ${direction} (ltf_1_5_15 primary filter); ` +
        `30m ${trend30m.trend} (${trend30m.score}) is ${thirtyAligned ? "aligned (full size)" : "context-only (reduced size)"}`;
    } else {
      alignment = "neutral";
      alignmentReason =
        `15m neutral (ltf_1_5_15 primary filter) — entry pends until 5m setup + 1m trigger confirm; ` +
        `30m ${trend30m.trend} (${trend30m.score}) context-only`;
    }
    tfModelOut = {
      model: "ltf_1_5_15",
      applied: true,
      thirtyAligned,
      thirty30mScore: trend30m.score,
      fifteen15mScore: trend15m.score,
      reason: alignmentReason,
    };
  } else {
    const htf = [trend30m, trend15m];
    const contradicts = htf.some((t) => t.trend === oppTrend);
    const supports = htf.filter((t) => t.trend === wantTrend).length;

    if (contradicts) {
      alignment = "contradicts";
      const bad = htf.find((t) => t.trend === oppTrend)!;
      alignmentReason = `${bad.timeframe} trend is ${bad.trend}, opposing a ${direction} entry`;
    } else if (supports === htf.length) {
      alignment = "aligned";
      alignmentReason = `30m and 15m both ${wantTrend} — higher timeframe supports ${direction}`;
    } else {
      alignment = "neutral";
      alignmentReason = `Higher timeframe is mixed/neutral (30m ${trend30m.trend}, 15m ${trend15m.trend})`;
    }
  }

  const sr = buildSupportResistance(candles15m, candles30m, spot, input.sr);
  const { support, resistance } = nearestLevels(sr, spot);

  const setup5m = confirm5m(candles5m, direction);
  const entryTrigger = trigger1m(candles1m, direction);

  // ── Continuation re-arm window ──────────────────────────────────────────────
  // Once a 1m trigger has fired, stay "armed" for rearmWindowSec so that a single
  // green bounce 1m candle does not immediately cancel a valid continuation. We
  // treat the 1m as effectively triggered while inside the window, even if THIS
  // bar's raw trigger is pending. Invalidation/risk gates still apply elsewhere.
  const nowMs = input.nowMs ?? Date.now();
  const lastBar1m = candles1m[candles1m.length - 1];
  const lastBarMs = lastBar1m ? new Date(lastBar1m.time).getTime() : nowMs;
  const rearmWindowSec = input.rearmWindowSec ?? 0;
  let lastTriggerAtMs: number | null = input.lastTriggerAtMs ?? null;
  if (entryTrigger.triggered) {
    lastTriggerAtMs = Number.isFinite(lastBarMs) ? lastBarMs : nowMs;
  }
  const withinRearm =
    rearmWindowSec > 0 &&
    lastTriggerAtMs != null &&
    nowMs - lastTriggerAtMs <= rearmWindowSec * 1000;
  // Effective trigger: a fresh trigger OR still inside the re-arm window.
  const triggerEffective = entryTrigger.triggered || withinRearm;

  // Gate decision.
  let gate: MtfAnalysis["gate"];
  let gateReason: string;
  let confidenceDelta = 0;

  // Small-account profile: be strict. An entry is only ACTIONABLE when BOTH
  // higher timeframes (30m + 15m) align with the direction AND the 5m setup and
  // 1m trigger have both confirmed. Anything weaker blocks rather than merely
  // downgrading — neutral/chop is treated as a hard no-trade, not a softer flag.
  if (alignment === "contradicts") {
    gate = "block";
    gateReason = `Higher timeframe contradicts ${direction}: ${alignmentReason}. Entry blocked.`;
    confidenceDelta = -40;
  } else if (alignment === "neutral") {
    // Neutral/chop now BLOCKS (previously downgraded). Require clean trend.
    gate = "block";
    confidenceDelta = -20;
    gateReason =
      `Higher timeframe is neutral/choppy: ${alignmentReason}. ` +
      `Entry blocked — small-account profile requires 30m + 15m trend alignment.`;
  } else {
    // 30m + 15m aligned. Now demand BOTH lower-timeframe confirmations (with the
    // re-arm window applied to the 1m so bounce candles do not re-block).
    if (!setup5m.confirmed || !triggerEffective) {
      gate = "block";
      confidenceDelta = -8;
      gateReason =
        `Higher timeframe aligned with ${direction}, but lower-timeframe confirmation ` +
        `incomplete (5m ${setup5m.confirmed ? "ok" : "pending"}, 1m ${triggerEffective ? "ok" : "pending"}). ` +
        `Entry blocked until 5m setup + 1m trigger both confirm.`;
    } else {
      gate = "allow";
      confidenceDelta = 8 + Math.round(Math.abs(trend30m.score) / 20);
      const rearmNote =
        !entryTrigger.triggered && withinRearm
          ? ` (1m held via ${rearmWindowSec}s re-arm continuation window)`
          : "";
      gateReason =
        `Higher timeframe aligned with ${direction}: ${alignmentReason}. ` +
        `5m setup (${setup5m.kind}) and 1m trigger both confirmed${rearmNote}.`;
    }
  }

  // ── Call-side lower-timeframe confirmation relaxation ───────────────────────
  // Narrow, Call-only bypass for the "lower-timeframe confirmation incomplete"
  // block. When the HTF is ALIGNED bullish and the 5m setup HAS CONFIRMED but only
  // the 1m trigger is still pending, a high-quality Call may proceed instead of
  // waiting for the 1m. Per the 2026-06-11 diagnostic this was the only blocked
  // bucket with a positive forward bias. It NEVER fires for Puts, NEVER relaxes a
  // contradicting/neutral HTF, and NEVER opens without the 5m structure confirmed
  // (so a no-confirmation chase still blocks). Quality is gated by a base-confidence
  // floor, an optional genuinely-bullish 30m requirement, and optional A+ proximity.
  let callLtfRelaxed = false;
  const relax = input.callLtfRelax;
  if (
    relax?.enabled &&
    wantBull &&
    gate === "block" &&
    alignment === "aligned" &&
    setup5m.confirmed &&
    !triggerEffective &&
    relax.baseConfidence >= relax.minConfidence &&
    (!relax.requireTrend || trend30m.trend === "bullish")
  ) {
    let aplusOk = true;
    let aplusNote = "";
    if (relax.requireAplus && input.aplus?.enabled) {
      const triggerPrice = lastBar1m?.close ?? spot;
      const ap = aplusProximity(
        sr,
        direction,
        triggerPrice,
        spot,
        input.aplus.proximityPct,
        input.aplus.minLevelStrength,
      );
      aplusOk = ap.qualifies;
      aplusNote = ap.reason;
    }
    if (aplusOk) {
      gate = "allow";
      callLtfRelaxed = true;
      // Modest positive bump (below a fully-confirmed entry's +8) since the 1m has
      // not yet triggered; the caller's confidence floor still applies downstream.
      confidenceDelta = Math.max(confidenceDelta, 4 + Math.round(Math.abs(trend30m.score) / 30));
      gateReason =
        `CALL_LTF_RELAXED: higher timeframe aligned bullish (${alignmentReason}) with 5m setup ` +
        `(${setup5m.kind}) confirmed; 1m trigger pending forgiven for a high-quality Call ` +
        `(base confidence ${relax.baseConfidence} ≥ ${relax.minConfidence}` +
        `${relax.requireTrend ? `, 30m ${trend30m.trend}` : ""}` +
        `${relax.requireAplus && aplusNote ? `, ${aplusNote}` : ""}). ` +
        `All other safety gates remain in force.`;
    }
  }

  // ── Call-side 5m-PENDING lower-timeframe bypass (2026-06-12 deep dive) ──────
  // The single biggest leak: ~120 missed-winner Call blocks where the HTF was
  // ALREADY aligned bullish and the 1m had triggered, but the 5m confirmation was
  // still PENDING — by the time the strict gate waited for 5m, the move had largely
  // happened. This bypass allows that case for Calls ONLY when: 30m AND 15m support
  // the Call (alignment "aligned" → 30m not neutral/contradicting, 15m bullish), the
  // 5m is PENDING but NOT a confirmed opposing setup, the 1m trigger has fired, and
  // base confidence + optional A+ clear. It does NOT touch Puts, neutral/contradicting
  // HTFs, or no-1m-trigger chases. The Call VWAP-extension veto (signalEngine) runs
  // downstream so this never re-creates the chase losses. Distinct from callLtfRelax,
  // which covers the inverse (5m-confirmed / 1m-pending) case.
  let callLtf5mPendingRelaxed = false;
  const relax5m = input.callLtf5mPending;
  if (
    relax5m?.enabled &&
    !callLtfRelaxed &&
    wantBull &&
    gate === "block" &&
    alignment === "aligned" &&
    trend30m.trend === "bullish" &&
    trend15m.trend === "bullish" &&
    !setup5m.confirmed &&
    triggerEffective &&
    relax5m.baseConfidence >= relax5m.minConfidence
  ) {
    let aplusOk = true;
    let aplusNote = "";
    if (relax5m.requireAplus && input.aplus?.enabled) {
      const triggerPrice = lastBar1m?.close ?? spot;
      const ap = aplusProximity(
        sr,
        direction,
        triggerPrice,
        spot,
        input.aplus.proximityPct,
        input.aplus.minLevelStrength,
      );
      aplusOk = ap.qualifies;
      aplusNote = ap.reason;
    }
    if (aplusOk) {
      gate = "allow";
      callLtf5mPendingRelaxed = true;
      // Smaller bump than a fully-confirmed entry's +8 (5m not yet confirmed).
      confidenceDelta = Math.max(confidenceDelta, 4 + Math.round(Math.abs(trend30m.score) / 30));
      gateReason =
        `CALL_LTF_5M_PENDING_RELAXED: 30m + 15m aligned bullish (${alignmentReason}); 1m trigger ` +
        `confirmed; 5m confirmation pending (${setup5m.kind}) forgiven for a high-quality Call ` +
        `(base confidence ${relax5m.baseConfidence} ≥ ${relax5m.minConfidence}` +
        `${relax5m.requireAplus && aplusNote ? `, ${aplusNote}` : ""}). ` +
        `Subject to the Call VWAP-extension entry veto; all other safety gates remain in force.`;
    }
  }

  // ── Pullback-continuation + session-trend-memory bypass ─────────────────────
  // When a pullback into a confluence zone HOLDS and the 1m resumes, the dip has
  // usually flattened the snapshot 5m/15m trend into the neutral band — so the
  // strict gate above has BLOCKED it as "neutral". If the longer-window 30m
  // session memory still backs the direction (and the 30m does NOT contradict),
  // forgive that transient neutrality and allow the entry. We NEVER bypass a
  // contradicting HTF, and the A+ gate below still applies. This only rescues a
  // block that came from NEUTRAL alignment — never one from CONTRADICTION.
  let sessionTrend: SessionTrendMemory | null = null;
  let pullback: PullbackContinuation | null = null;
  let pullbackSource: MtfAnalysis["pullbackSource"] = null;
  if (input.pullback?.enabled) {
    sessionTrend = sessionTrendMemory(candles30m);
    const proximityPct = input.aplus?.proximityPct ?? 0.0015;
    pullback = detectPullbackContinuation(
      candles1m,
      candles5m,
      sr,
      direction,
      spot,
      proximityPct,
    );
    const memoryBias: Trend = wantBull ? "bullish" : "bearish";
    const memoryBacks = sessionTrend.bias === memoryBias;
    const bypassEligible =
      input.pullback.memoryBypass &&
      pullback.detected &&
      memoryBacks &&
      alignment === "neutral" && // only forgive a NEUTRAL block, never contradiction
      trend30m.trend !== oppTrend && // 30m must not contradict
      setup5m.confirmed && // never open a no-confirmation trade
      triggerEffective;
    // Trend-only regime guard: pullback continuation is a TREND-continuation setup,
    // so firing it while the regime is RANGE_CHOP produces the low-quality 0-for-N
    // days seen on 2026-06-11. When trendOnly is set (and allowChop is not), suppress
    // the bypass in RANGE_CHOP and record a pullback-continuation gate block so the
    // missed-trade log classifies it (and auto-trade never enters during chop).
    const trendOnly = input.pullback.trendOnly === true;
    const allowChop = input.pullback.allowChop === true;
    const choppedOut = trendOnly && !allowChop && regime.regime === "RANGE_CHOP";
    if (bypassEligible && gate === "block" && choppedOut) {
      // Leave gate === "block"; only annotate the reason for the log/dashboard.
      gateReason =
        `pullback-continuation gate: ${wantBull ? "PULLBACK_CONTINUATION_CALL" : "PULLBACK_CONTINUATION_PUT"} ` +
        `BLOCKED in RANGE_CHOP (regime: ${regime.reason}). Trend-continuation setups are ` +
        `trend-only; set BOT_PULLBACK_ALLOW_CHOP=true to permit chop entries. ` +
        `(30m memory ${sessionTrend.bias} ${sessionTrend.score}; ${pullback.detail})`;
    } else if (bypassEligible && gate === "block") {
      gate = "allow";
      pullbackSource = wantBull ? "PULLBACK_CONTINUATION_CALL" : "PULLBACK_CONTINUATION_PUT";
      confidenceDelta = Math.max(confidenceDelta, 6 + Math.round(Math.abs(sessionTrend.score) / 25));
      gateReason =
        `PULLBACK-CONTINUATION (${pullbackSource}): session-trend memory backs ${direction} ` +
        `(30m memory ${sessionTrend.bias}, score ${sessionTrend.score}: ${sessionTrend.reason}). ` +
        `Transient 5m/15m neutrality from the pullback forgiven — 30m not contradicting` +
        `${trendOnly ? `, regime ${regime.regime}` : ""}. ` +
        `${pullback.detail}`;
    }
  }

  // Tag a Call-LTF-relaxed entry as its own source (the pullback bypass only fires
  // on NEUTRAL alignment, so it never claims an ALIGNED relaxed Call).
  if (callLtfRelaxed && pullbackSource === null) {
    pullbackSource = "CALL_LTF_RELAXED";
  } else if (callLtf5mPendingRelaxed && pullbackSource === null) {
    pullbackSource = "CALL_LTF_5M_PENDING_RELAXED";
  } else if (ltfModel && gate === "allow" && pullbackSource === null) {
    // ltf_1_5_15: an entry that reached "allow" via the 15m-primary path (15m
    // supporting + 5m setup + 1m trigger confirmed). Tag it so the caller can
    // size-cap a not-30m-aligned trade and the backtest can attribute it.
    pullbackSource = "TIMEFRAME_MODEL_1_5_15";
  }

  // ── Open-window liquidation override (narrow, neutral-HTF only) ─────────────
  // ONLY when the caller activated it (already verified 09:30–09:35 ET window +
  // same-side options score + confidence floor) and the HTF is NEUTRAL (never
  // when it CONTRADICTS). Requires a genuine high-velocity impulse that broke the
  // key open level (premarket low for a Put). Flips the neutral block to "allow".
  let openOverride: OpenOverrideResult | null = null;
  const ov = input.openOverride;
  if (ov && ov.active) {
    const { consecutive, velocityAtr } = measureImpulse(candles1m, direction);
    const keyLevel = direction === "Put" ? ov.premarketLow : ov.premarketHigh;
    const brokeKeyLevel =
      keyLevel != null && Number.isFinite(keyLevel)
        ? direction === "Put"
          ? spot < keyLevel
          : spot > keyLevel
        : false;
    const enoughImpulse = consecutive >= ov.minImpulseCandles;
    const enoughVelocity = velocityAtr >= ov.minVelocityAtr;
    const directionOk = direction === "Put"; // override is liquidation-down only
    const htfNotAgainst = alignment !== "contradicts";

    const qualifies =
      directionOk &&
      htfNotAgainst &&
      alignment === "neutral" &&
      enoughImpulse &&
      enoughVelocity &&
      brokeKeyLevel;

    if (qualifies && gate !== "allow") {
      gate = "allow";
      // Modest positive bump; the strict caller floor already gated confidence.
      confidenceDelta = Math.max(confidenceDelta, 4);
      gateReason =
        `OPEN-WINDOW LIQUIDATION OVERRIDE: ${direction} allowed despite neutral HTF — ` +
        `high-velocity impulse (${consecutive} consec 1m closes, ${velocityAtr}× ATR) ` +
        `broke key open level ${round(keyLevel as number)}. HTF not contradicting. ` +
        `All non-time safety gates remain in force.`;
    }
    openOverride = {
      applied: qualifies && gate === "allow",
      reason: qualifies
        ? "Override conditions met"
        : `Override not applied: ${
            !directionOk
              ? "direction not a downside liquidation"
              : alignment === "contradicts"
                ? "HTF contradicts the trade (bullish against a put)"
                : alignment !== "neutral"
                  ? `HTF is ${alignment}, override only relaxes neutral`
                  : !enoughImpulse
                    ? `impulse ${consecutive} < ${ov.minImpulseCandles} candles`
                    : !enoughVelocity
                      ? `velocity ${velocityAtr} < ${ov.minVelocityAtr}× ATR`
                      : !brokeKeyLevel
                        ? "did not break premarket low / key open level"
                        : "unknown"
          }`,
      impulseCandles: consecutive,
      velocityAtrMultiple: velocityAtr,
      brokeKeyLevel,
    };
  }

  // ── A+ entry proximity gate (supply/demand · S/R · buyer/seller step-in) ────
  // An A+ entry must trigger NEAR a relevant structure level, not mid-range. The
  // gate only ever TIGHTENS: it can turn an "allow" into a "downgrade" when the
  // trigger price is a mid-range chase, but it never relaxes a block. The trigger
  // price is the latest 1m close (where the entry fires).
  let aplus: AplusProximity | null = null;
  if (input.aplus?.enabled) {
    const triggerPrice = lastBar1m?.close ?? spot;
    aplus = aplusProximity(
      sr,
      direction,
      triggerPrice,
      spot,
      input.aplus.proximityPct,
      input.aplus.minLevelStrength,
    );
    if (gate === "allow" && !aplus.qualifies) {
      gate = "downgrade";
      confidenceDelta = Math.min(confidenceDelta, 0) - 6;
      gateReason =
        `A+ gate: not an A+ entry — ${aplus.reason} ` +
        `Higher/lower timeframes aligned, but the entry is not near a supply/demand · ` +
        `support/resistance · step-in level, so it is downgraded from auto-entry.`;
    } else if (gate === "allow" && aplus.qualifies) {
      gateReason = `${gateReason} ${aplus.reason}`;
    }
  }

  // ── A+ opening exception (bidirectional, until the 30m candle forms) ────────
  // Before the first 30m candle has formed the aggregated 30m is a single partial
  // bar scoring NEUTRAL, so the strict neutral-HTF block rejects every early
  // entry. This exception flips that NEUTRAL block to "allow" for a TRULY A+
  // opening entry — but ONLY when ALL of the following hold (otherwise the block
  // stands): the caller armed it (opening window + confidence floor verified),
  // the HTF is NEUTRAL (never contradicting — a contradicting HTF still hard
  // blocks), the A+ proximity gate QUALIFIES (never a mid-range chase), and there
  // is a genuine opening-range impulse (consecutive same-direction 1m closes at
  // the configured velocity — a push-up for a Call, a liquidation/flush for a
  // Put). It never relaxes a contradicting HTF and never touches any non-time
  // safety gate (premium/spread/sizing/0DTE/exit). Disabled ⇒ inert.
  let aplusOpening: AplusOpeningResult | null = null;
  const aoi = input.aplusOpening;
  if (aoi && aoi.active) {
    const { consecutive, velocityAtr } = measureImpulse(candles1m, direction);
    const enoughImpulse = consecutive >= aoi.minImpulseCandles;
    const enoughVelocity = velocityAtr >= aoi.minVelocityAtr;
    // A+ proximity must be ENABLED and qualify. If the caller did not arm the A+
    // proximity gate, the exception cannot certify the entry as A+ and stands down.
    const aplusQualified = aplus?.qualifies === true;
    const htfNeutral = alignment === "neutral";

    const qualifies =
      htfNeutral && aplusQualified && enoughImpulse && enoughVelocity;

    if (qualifies && gate === "block") {
      gate = "allow";
      // Modest positive bump; the strict caller confidence floor already gated
      // the entry, and the A+ proximity gate confirmed structure proximity.
      confidenceDelta = Math.max(confidenceDelta, 4);
      gateReason =
        `A+ OPENING EXCEPTION: ${direction} allowed despite neutral/forming HTF — ` +
        `A+ entry near structure (${aplus?.reason ?? "A+ qualified"}) with an opening-range ` +
        `impulse (${consecutive} consec 1m closes, ${velocityAtr}× ATR) inside the opening ` +
        `window before the 30m candle formed. HTF not contradicting; all non-time safety gates remain in force.`;
    }
    aplusOpening = {
      applied: qualifies && gate === "allow",
      reason: qualifies
        ? "A+ opening exception conditions met"
        : `Exception not applied: ${
            !htfNeutral
              ? alignment === "contradicts"
                ? "HTF contradicts the trade (exception only relaxes a neutral/forming HTF)"
                : `HTF is ${alignment} (exception only relaxes a neutral/forming HTF)`
              : !aplusQualified
                ? "not an A+ entry near structure (mid-range chase rejected)"
                : !enoughImpulse
                  ? `opening impulse ${consecutive} < ${aoi.minImpulseCandles} candles`
                  : !enoughVelocity
                    ? `opening velocity ${velocityAtr} < ${aoi.minVelocityAtr}× ATR`
                    : "unknown"
          }`,
      impulseCandles: consecutive,
      velocityAtrMultiple: velocityAtr,
      aplusQualified,
    };
  }

  // Entry plan anchored to S/R levels. For a pullback continuation, prefer the
  // structural invalidation below the pullback low (Call) / above the high (Put).
  const target = wantBull ? resistance?.price ?? null : support?.price ?? null;
  const stopLevel = wantBull ? support?.price ?? null : resistance?.price ?? null;
  const invalidationText =
    pullbackSource && pullback?.invalidationPrice != null
      ? `${wantBull ? "Below" : "Above"} pullback ${wantBull ? "low" : "high"} ${pullback.invalidationPrice}` +
        (pullback.zone ? ` (${pullback.zone.source} ${pullback.zone.price})` : "")
      : entryTrigger.invalidationPrice != null
        ? `${direction === "Call" ? "Below" : "Above"} ${entryTrigger.invalidationPrice}` +
          (stopLevel != null ? ` (structure ${wantBull ? "support" : "resistance"} ${stopLevel})` : "")
        : `${setup5m.detail}`;
  const entryPlan: EntryPlan = {
    trigger: entryTrigger.detail,
    invalidation: invalidationText,
    target,
    runnerTarget: target,
  };

  return {
    direction,
    higherTimeframeTrend: {
      trend30m,
      trend15m,
      trend5m,
      alignment,
      alignmentReason,
    },
    supportResistance: sr.slice(0, 8),
    nearestSupport: support,
    nearestResistance: resistance,
    entryTimeframe: { setup5m, trigger1m: entryTrigger },
    entryPlan,
    gate,
    gateReason,
    confidenceDelta,
    openOverride,
    aplusOpening,
    aplus,
    lastTriggerAtMs: withinRearm || entryTrigger.triggered ? lastTriggerAtMs : null,
    sessionTrend,
    pullback,
    pullbackSource,
    regime,
    timeframeModel: tfModelOut,
  };
}
