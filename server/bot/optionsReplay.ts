/**
 * Phase 2 — real options quote replay engine (pure, tsc-checked, unit-testable).
 *
 * Loads real 0DTE option quotes from a documented CSV/JSONL format, aligns each
 * SPY candle timestamp + selected contract to the nearest valid quote at-or-before
 * (respecting a max staleness threshold), models a conservative bid/ask fill, and
 * aggregates a model-vs-real fill comparison.
 *
 * Design rules:
 *   • The ONLY fs call site is `loadOptionQuotes` — every parser takes a string so
 *     tests exercise pure functions with in-memory data (no fs, no network).
 *   • Optional numeric fields default to `null`, never 0, so "unknown" is never
 *     reported as a real zero.
 *   • Quotes strictly after the candle timestamp are never used (no look-ahead).
 *
 * Nothing here places an order or calls any live Tradier order endpoint.
 */

import fs from "node:fs";

export interface OptionQuote {
  timestamp: number;
  optionSymbol: string;
  underlying: string;
  expiration: string;
  strike: number;
  type: "call" | "put";
  bid: number;
  ask: number;
  mid: number;
  last: number | null;
  volume: number | null;
  openInterest: number | null;
  impliedVolatility: number | null;
  delta: number | null;
  gamma: number | null;
  theta: number | null;
  vega: number | null;
  quoteTime: number | null;
  source: string | null;
}

export type FillMode = "mid" | "bidask" | "spreadFactor";

export interface FillModel {
  mode: FillMode;
  spreadFactor: number;
}

export type AlignStatus = "real" | "stale" | "unavailable";

export interface AlignResult {
  quote: OptionQuote | null;
  status: AlignStatus;
}

export type QuoteIndex = Map<string, OptionQuote[]>;

export type FillSource = "real_bid_ask" | "modeled" | "unavailable";

export interface FillComparisonInput {
  modeledPnl: number;
  realPnl: number | null;
  entrySlippage: number | null;
  exitSlippage: number | null;
  source: string;
  contractSymbol: string;
  fillSource: FillSource;
}

export type Verdict = "model-understates" | "model-overstates" | "even" | "n/a";

export interface FillComparisonRow {
  key: string;
  trades: number;
  modeledPnl: number;
  realPnl: number | null;
  delta: number | null;
  verdict: Verdict;
}

export interface FillComparisonReport {
  trades: number;
  modeledPnl: number;
  realPnl: number | null;
  delta: number | null;
  avgEntrySlippage: number | null;
  avgExitSlippage: number | null;
  spreadCostEstimate: number | null;
  quoteCoveragePct: number;
  realFillCount: number;
  missingQuoteCount: number;
  staleQuoteCount: number;
  bySource: FillComparisonRow[];
  byContract: FillComparisonRow[];
}

// ── helpers ──────────────────────────────────────────────────────────────────

function round(value: number, decimals = 2): number {
  const f = 10 ** decimals;
  return Math.round(value * f) / f;
}

function toFiniteNumber(raw: string | number | null | undefined): number | null {
  if (raw === null || raw === undefined || raw === "") return null;
  const n = typeof raw === "number" ? raw : Number(String(raw).trim());
  return Number.isFinite(n) ? n : null;
}

function toOptString(raw: string | number | null | undefined): string | null {
  if (raw === null || raw === undefined) return null;
  const s = String(raw).trim();
  return s ? s : null;
}

/**
 * Parse a timestamp into epoch ms. Accepts:
 *   • a numeric epoch-ms value (number or numeric string)
 *   • an ISO 8601 string; when it has no timezone designator a trailing `Z` is
 *     appended so it is interpreted as UTC (matching the SPY CSV convention).
 * Returns `null` if unparseable.
 */
export function parseTimestamp(raw: string | number | null | undefined): number | null {
  if (raw === null || raw === undefined || raw === "") return null;
  if (typeof raw === "number") return Number.isFinite(raw) ? raw : null;
  const s = String(raw).trim();
  if (!s) return null;
  // Pure integer (epoch ms).
  if (/^-?\d+$/.test(s)) {
    const n = Number(s);
    return Number.isFinite(n) ? n : null;
  }
  const hasTz = /[zZ]$|[+-]\d{2}:?\d{2}$/.test(s);
  const iso = hasTz ? s : `${s}Z`;
  const ms = new Date(iso).getTime();
  return Number.isFinite(ms) ? ms : null;
}

function normalizeType(raw: string | null | undefined): "call" | "put" | null {
  if (!raw) return null;
  const t = String(raw).trim().toLowerCase();
  if (t === "call" || t === "c") return "call";
  if (t === "put" || t === "p") return "put";
  return null;
}

/**
 * Build a normalized OptionQuote from a raw key/value record. Returns `null`
 * (row skipped) when any required field is missing or non-numeric. Required:
 * timestamp, option_symbol, strike, bid, ask, type. `mid` is computed from
 * (bid+ask)/2 when absent. Optional numerics default to `null`.
 */
export function normalizeQuoteRow(row: Record<string, string | number | null | undefined>): OptionQuote | null {
  const get = (...keys: string[]): string | number | null | undefined => {
    for (const k of keys) {
      if (row[k] !== undefined && row[k] !== null && row[k] !== "") return row[k];
    }
    return undefined;
  };

  const timestamp = parseTimestamp(get("timestamp", "time", "ts"));
  const optionSymbol = toOptString(get("option_symbol", "optionSymbol", "symbol"));
  const strike = toFiniteNumber(get("strike"));
  const bid = toFiniteNumber(get("bid"));
  const ask = toFiniteNumber(get("ask"));
  const type = normalizeType(toOptString(get("type", "side", "option_type", "optionType")));

  if (timestamp === null || !optionSymbol || strike === null || bid === null || ask === null || !type) {
    return null;
  }

  const midRaw = toFiniteNumber(get("mid"));
  const mid = midRaw !== null ? midRaw : round((bid + ask) / 2);

  return {
    timestamp,
    optionSymbol,
    underlying: toOptString(get("underlying", "root")) ?? "SPY",
    expiration: toOptString(get("expiration", "expiry", "exp")) ?? "",
    strike,
    type,
    bid,
    ask,
    mid,
    last: toFiniteNumber(get("last")),
    volume: toFiniteNumber(get("volume", "vol")),
    openInterest: toFiniteNumber(get("open_interest", "openInterest", "oi")),
    impliedVolatility: toFiniteNumber(get("implied_volatility", "impliedVolatility", "iv")),
    delta: toFiniteNumber(get("delta")),
    gamma: toFiniteNumber(get("gamma")),
    theta: toFiniteNumber(get("theta")),
    vega: toFiniteNumber(get("vega")),
    quoteTime: parseTimestamp(get("quote_time", "quoteTime")),
    source: toOptString(get("source")),
  };
}

/** Parse a header-driven options-quote CSV (not positional). Bad rows skipped. */
export function parseOptionQuotesCsv(text: string): OptionQuote[] {
  const lines = text.split(/\r?\n/);
  let headers: string[] | null = null;
  const out: OptionQuote[] = [];
  for (const line of lines) {
    if (!line.trim()) continue;
    const cells = line.split(",").map((c) => c.trim());
    if (!headers) {
      headers = cells.map((h) => h.toLowerCase());
      continue;
    }
    const row: Record<string, string> = {};
    for (let i = 0; i < headers.length; i += 1) {
      row[headers[i]] = cells[i] ?? "";
    }
    const q = normalizeQuoteRow(row);
    if (q) out.push(q);
  }
  return out;
}

/** Parse JSONL (one JSON object per line). camelCase & snake_case both accepted. */
export function parseOptionQuotesJsonl(text: string): OptionQuote[] {
  const out: OptionQuote[] = [];
  for (const line of text.split(/\r?\n/)) {
    if (!line.trim()) continue;
    let obj: Record<string, string | number | null | undefined>;
    try {
      obj = JSON.parse(line) as Record<string, string | number | null | undefined>;
    } catch {
      continue;
    }
    if (!obj || typeof obj !== "object") continue;
    const q = normalizeQuoteRow(obj);
    if (q) out.push(q);
  }
  return out;
}

/** fs wrapper — the only fs call site. `.jsonl` → JSONL, otherwise CSV. */
export function loadOptionQuotes(filePath: string): OptionQuote[] {
  const text = fs.readFileSync(filePath, "utf8");
  return filePath.toLowerCase().endsWith(".jsonl")
    ? parseOptionQuotesJsonl(text)
    : parseOptionQuotesCsv(text);
}

/** Group quotes by optionSymbol, each list sorted ascending by timestamp. */
export function buildQuoteIndex(quotes: OptionQuote[]): QuoteIndex {
  const index: QuoteIndex = new Map();
  for (const q of quotes) {
    const list = index.get(q.optionSymbol);
    if (list) list.push(q);
    else index.set(q.optionSymbol, [q]);
  }
  for (const list of Array.from(index.values())) {
    list.sort((a: OptionQuote, b: OptionQuote) => a.timestamp - b.timestamp);
  }
  return index;
}

/**
 * Find the most recent quote for `optionSymbol` whose effective time
 * (`quoteTime ?? timestamp`) is at-or-before `atEpochMs`. Quotes strictly after
 * the candle timestamp are never used. If none exist → `unavailable`. If the
 * matched quote's age ≤ `maxStaleSec` → `real`, else → `stale` (the quote is
 * still returned so the caller can decide).
 */
export function alignQuote(
  index: QuoteIndex,
  optionSymbol: string,
  atEpochMs: number,
  maxStaleSec: number,
): AlignResult {
  const list = index.get(optionSymbol);
  if (!list || list.length === 0) return { quote: null, status: "unavailable" };
  const effTime = (q: OptionQuote): number => (q.quoteTime ?? q.timestamp);
  let match: OptionQuote | null = null;
  for (const q of list) {
    if (effTime(q) <= atEpochMs) match = q;
    else break;
  }
  if (!match) return { quote: null, status: "unavailable" };
  const ageSec = (atEpochMs - effTime(match)) / 1000;
  return { quote: match, status: ageSec <= maxStaleSec ? "real" : "stale" };
}

/**
 * Conservative fill premium for a given side.
 *   • mid:         always mid
 *   • bidask:      entry → ask, exit → bid (default; most conservative)
 *   • spreadFactor: entry → mid + f·half, exit → mid − f·half, half=(ask−bid)/2
 * Always entry ≥ mid ≥ exit; result clamped to ≥ 0.01.
 */
export function fillPremium(quote: OptionQuote, side: "entry" | "exit", model: FillModel): number {
  let px: number;
  if (model.mode === "mid") {
    px = quote.mid;
  } else if (model.mode === "spreadFactor") {
    const half = (quote.ask - quote.bid) / 2;
    px = side === "entry" ? quote.mid + model.spreadFactor * half : quote.mid - model.spreadFactor * half;
  } else {
    // bidask
    px = side === "entry" ? quote.ask : quote.bid;
  }
  return round(Math.max(0.01, px));
}

function verdictFor(delta: number | null): Verdict {
  if (delta === null) return "n/a";
  if (delta > 0) return "model-understates";
  if (delta < 0) return "model-overstates";
  return "even";
}

function avgOrNull(values: number[]): number | null {
  if (values.length === 0) return null;
  return round(values.reduce((s, v) => s + v, 0) / values.length, 4);
}

function buildRows(inputs: FillComparisonInput[], keyOf: (i: FillComparisonInput) => string): FillComparisonRow[] {
  const groups = new Map<string, FillComparisonInput[]>();
  for (const i of inputs) {
    const k = keyOf(i);
    const list = groups.get(k);
    if (list) list.push(i);
    else groups.set(k, [i]);
  }
  const rows: FillComparisonRow[] = [];
  for (const [key, list] of Array.from(groups.entries())) {
    const modeledPnl = round(list.reduce((s, i) => s + i.modeledPnl, 0));
    const realLegs = list.filter((i) => i.realPnl !== null);
    const realPnl = realLegs.length ? round(realLegs.reduce((s, i) => s + (i.realPnl ?? 0), 0)) : null;
    const modeledForReal = realLegs.length ? round(realLegs.reduce((s, i) => s + i.modeledPnl, 0)) : null;
    const delta = realPnl !== null && modeledForReal !== null ? round(realPnl - modeledForReal) : null;
    rows.push({ key, trades: list.length, modeledPnl, realPnl, delta, verdict: verdictFor(delta) });
  }
  rows.sort((a, b) => b.trades - a.trades || a.key.localeCompare(b.key));
  return rows;
}

/**
 * Null-safe aggregation of model-vs-real fill comparison. `delta` compares real
 * P&L against the modeled P&L of the SAME (real-filled) legs only, so a partial
 * real coverage never mixes modeled-only legs into the delta. `staleQuoteCount`
 * is supplied by the caller (the replay loop tallies stale aligns).
 */
export function aggregateFillComparison(
  inputs: FillComparisonInput[],
  staleQuoteCount = 0,
): FillComparisonReport {
  const trades = inputs.length;
  const modeledPnl = round(inputs.reduce((s, i) => s + i.modeledPnl, 0));

  const realLegs = inputs.filter((i) => i.realPnl !== null);
  const realFillCount = inputs.filter((i) => i.fillSource === "real_bid_ask").length;
  const missingQuoteCount = inputs.filter((i) => i.fillSource === "unavailable").length;

  const realPnl = realLegs.length ? round(realLegs.reduce((s, i) => s + (i.realPnl ?? 0), 0)) : null;
  const modeledForReal = realLegs.length ? round(realLegs.reduce((s, i) => s + i.modeledPnl, 0)) : null;
  const delta = realPnl !== null && modeledForReal !== null ? round(realPnl - modeledForReal) : null;

  const entrySlips = inputs.map((i) => i.entrySlippage).filter((v): v is number => v !== null);
  const exitSlips = inputs.map((i) => i.exitSlippage).filter((v): v is number => v !== null);
  const avgEntrySlippage = avgOrNull(entrySlips);
  const avgExitSlippage = avgOrNull(exitSlips);

  const spreadLegs = inputs.filter((i) => i.entrySlippage !== null || i.exitSlippage !== null);
  const spreadCostEstimate = spreadLegs.length
    ? round(spreadLegs.reduce((s, i) => s + Math.abs(i.entrySlippage ?? 0) + Math.abs(i.exitSlippage ?? 0), 0), 4)
    : null;

  const quoteCoveragePct = trades ? round((realFillCount / trades) * 100) : 0;

  return {
    trades,
    modeledPnl,
    realPnl,
    delta,
    avgEntrySlippage,
    avgExitSlippage,
    spreadCostEstimate,
    quoteCoveragePct,
    realFillCount,
    missingQuoteCount,
    staleQuoteCount,
    bySource: buildRows(inputs, (i) => i.source),
    byContract: buildRows(inputs, (i) => i.contractSymbol),
  };
}
