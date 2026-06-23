/**
 * Daily data-capture archive — OBSERVABILITY ONLY.
 *
 * Persists, per market date (America/New_York), three artifacts so that a
 * no-trade / chop day can be deep-dived and backtested AFTER the in-memory
 * stores reset at the next day roll:
 *
 *   1. market_data/SPY_<date>_1min.csv     — replayable 1m RTH candle CSV in the
 *      EXACT format the existing backtest/replay scripts read
 *      (`date,open,high,low,close,volume`). RTH-filtered (09:30–16:00 ET).
 *   2. <archiveDir>/<date>/missed-trades.json — the full blocked/missed-setup log
 *      (the same records /api/bot/insights serves, which today vanish at reset).
 *   3. <archiveDir>/<date>/scorecard.json     — the daily + per-source scorecard
 *      and the active strategy settings (the same payload /api/bot/scorecard
 *      serves today).
 *
 * This module NEVER places an order, NEVER contacts a broker, NEVER mutates bot
 * state, and NEVER reads or writes a secret/credential. It only writes derived,
 * already-public-to-the-dashboard data to the local filesystem. Every write is
 * wrapped so a filesystem error can never break a trading tick.
 *
 * Idempotent: each flush REWRITES the day's files from the current in-memory
 * state rather than appending, so repeated ticks do not duplicate rows. The CSV
 * is keyed by candle timestamp (deduped) so a rolling-window snapshot that
 * overlaps a prior flush never double-writes a bar.
 *
 * Render note: the default location is the repo-relative `market_data/` +
 * `market_data/archive/`. On Render's ephemeral filesystem these survive only
 * until the next deploy/restart; mount a persistent disk and point
 * BOT_ARCHIVE_DIR / BOT_MARKET_DATA_DIR at it for long retention. See the PR
 * description for the exact env vars.
 */
import fs from "node:fs";
import path from "node:path";
import { marketDateNY } from "./occSymbol.js";
import { minutesIntoEtDay } from "./config.js";
import type { MtfCandle } from "./marketStructure.js";

const RTH_OPEN_ET_MIN = 9 * 60 + 30; // 09:30 ET
const RTH_CLOSE_ET_MIN = 16 * 60; // 16:00 ET

export interface ArchiveConfig {
  /** Master switch. When false, every entry point is a no-op. */
  enabled: boolean;
  /** Directory for the replayable 1m CSVs (default "market_data"). */
  marketDataDir: string;
  /** Directory for per-date JSON archives (default "market_data/archive"). */
  archiveDir: string;
}

/**
 * Resolve the archive config from env. Defaults are repo-relative and write to
 * the local filesystem only. Reads env directly (no BotConfig dependency) to
 * avoid a circular import with config.ts, from which this module imports
 * `minutesIntoEtDay`.
 *
 *   BOT_ARCHIVE_ENABLED    default true   master switch (observability-only)
 *   BOT_MARKET_DATA_DIR    default "market_data"
 *   BOT_ARCHIVE_DIR        default "market_data/archive"
 */
export function getArchiveConfig(): ArchiveConfig {
  const enabledRaw = process.env.BOT_ARCHIVE_ENABLED?.toLowerCase();
  const enabled = enabledRaw === "false" || enabledRaw === "0" ? false : true;
  const marketDataDirRaw =
    process.env.BOT_MARKET_DATA_DIR?.trim() || "market_data";
  const archiveDirRaw =
    process.env.BOT_ARCHIVE_DIR?.trim() ||
    path.join(marketDataDirRaw, "archive");
  // Resolve to absolute paths up front so the same target is used for both
  // writing and listing regardless of the process CWD, and so the path echoed
  // by /api/bot/archive/days is unambiguous (a repo-relative "market_data"
  // resolves against whatever directory the server happens to be started from,
  // which on a host like Render is easy to mistake for a missing write).
  return {
    enabled,
    marketDataDir: path.resolve(marketDataDirRaw),
    archiveDir: path.resolve(archiveDirRaw),
  };
}

/** A minimal candle row the CSV writer accepts (superset = MtfCandle). */
export interface CandleRow {
  time: string;
  open: number;
  high: number;
  low: number;
  close: number;
  volume: number;
}

/**
 * Coerce a possibly-string numeric field to a finite number, or null. Accepts
 * "740.75" as well as 740.75. A blank string or non-numeric value yields null so
 * the caller can decide whether the row is salvageable.
 */
function toFiniteNumber(v: unknown): number | null {
  if (typeof v === "number") return Number.isFinite(v) ? v : null;
  if (typeof v === "string") {
    const t = v.trim();
    if (!t) return null;
    const n = Number(t);
    return Number.isFinite(n) ? n : null;
  }
  return null;
}

/** First defined alias value from a record, or undefined. */
function pick(rec: Record<string, unknown>, keys: string[]): unknown {
  for (const k of keys) {
    const val = rec[k];
    if (val !== undefined && val !== null) return val;
  }
  return undefined;
}

/**
 * Coerce a raw timestamp (string, epoch number, or epoch numeric string) to a
 * normalized ISO-8601 string with a trailing 'Z'. Returns null when the value
 * cannot be parsed into a real instant.
 *
 * Accepts: ISO strings (with or without 'Z'), millisecond epochs (>= 1e11),
 * and second epochs (< 1e11, multiplied to ms). Epoch values may arrive as
 * numbers or numeric strings ("1750167000").
 */
function toIsoTime(v: unknown): string | null {
  if (typeof v === "number" && Number.isFinite(v)) {
    const ms = v < 1e11 ? v * 1000 : v;
    const d = new Date(ms);
    return Number.isNaN(d.getTime()) ? null : d.toISOString();
  }
  if (typeof v === "string") {
    const t = v.trim();
    if (!t) return null;
    // A bare numeric string is an epoch (seconds or ms), not a date string.
    if (/^\d+$/.test(t)) {
      const n = Number(t);
      const ms = n < 1e11 ? n * 1000 : n;
      const d = new Date(ms);
      return Number.isNaN(d.getTime()) ? null : d.toISOString();
    }
    // Already a date-bearing string: keep it verbatim (so a canonical CandleRow
    // round-trips byte-identical) as long as it parses to a real instant. The
    // RTH/date filters and csvTimestamp re-parse it anyway.
    const d = new Date(t);
    return Number.isNaN(d.getTime()) ? null : t;
  }
  return null;
}

/**
 * Normalize a live/snapshot candle of unknown shape into a strict CandleRow, or
 * null when it cannot be salvaged. This is the defense that keeps a valid live
 * candle from being silently dropped when the producer uses a field alias the
 * archive writer did not anticipate (the live symptom: candleInputCount > 0 but
 * barsWritten = 0 / outcome "no-candles").
 *
 * Accepted aliases:
 *   time   ← time | date | timestamp | datetime | t | ts
 *   open   ← open | o
 *   high   ← high | h
 *   low    ← low  | l
 *   close  ← close | c | last
 *   volume ← volume | v | vol
 *
 * Values may be numbers or numeric strings; timestamps may be ISO strings or
 * epoch (s/ms) numbers/strings. STRICTNESS PRESERVED: a row is rejected (null)
 * when its timestamp is unparseable or any of O/H/L/C is missing/non-finite.
 * Volume defaults to 0 when absent (the CSV has always tolerated a 0 volume).
 */
export function normalizeCandle(raw: unknown): CandleRow | null {
  if (!raw || typeof raw !== "object") return null;
  const rec = raw as Record<string, unknown>;

  const time = toIsoTime(pick(rec, ["time", "date", "timestamp", "datetime", "t", "ts"]));
  if (time === null) return null;

  const open = toFiniteNumber(pick(rec, ["open", "o"]));
  const high = toFiniteNumber(pick(rec, ["high", "h"]));
  const low = toFiniteNumber(pick(rec, ["low", "l"]));
  const close = toFiniteNumber(pick(rec, ["close", "c", "last"]));
  if (open === null || high === null || low === null || close === null) return null;

  const volume = toFiniteNumber(pick(rec, ["volume", "v", "vol"]));

  return { time, open, high, low, close, volume: volume ?? 0 };
}

/** True when the candle's timestamp falls inside RTH (09:30–16:00 ET). */
export function isRthCandle(time: string): boolean {
  const t = new Date(time);
  if (Number.isNaN(t.getTime())) return false;
  const m = minutesIntoEtDay(t);
  return m >= RTH_OPEN_ET_MIN && m < RTH_CLOSE_ET_MIN;
}

// ─── Normalization diagnostics (observability only) ──────────────────────────
// Why every candle can be dropped is otherwise invisible: the live symptom is
// `candleInputCount > 0` but `barsWritten = 0` / outcome "no-candles", with no
// way to tell whether normalization rejected the rows (a field-shape mismatch),
// or whether they normalized fine but fell outside RTH or the target NY date.
// These helpers expose that breakdown WITHOUT emitting any price value, raw
// candle, secret, account id, or token — only candle KEY NAMES, value TYPES, and
// rejection REASON COUNTS, which are safe to surface on a read-only endpoint.

/** Stage at which a row was dropped, or "ok" when it survived every filter. */
export type RejectStage =
  | "ok"
  | "not-object"
  | "missing-timestamp"
  | "invalid-ohlc"
  | "non-rth"
  | "wrong-date";

/**
 * Safe, structural description of an input item's TYPE — never its value. Lets
 * a diagnostic distinguish "rows are arrays of arrays" or "rows are strings"
 * from "rows are objects with the wrong keys" without leaking any price data.
 */
export function inputItemType(v: unknown): string {
  if (v === null) return "null";
  if (Array.isArray(v)) return "array";
  const t = typeof v;
  if (t === "object") return "object";
  return t; // "string" | "number" | "boolean" | "undefined" | ...
}

/** Why a single raw row was (or was not) accepted — pure, no price values. */
export function classifyCandle(raw: unknown, date: string): RejectStage {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return "not-object";
  const rec = raw as Record<string, unknown>;
  const time = toIsoTime(pick(rec, ["time", "date", "timestamp", "datetime", "t", "ts"]));
  if (time === null) return "missing-timestamp";
  const open = toFiniteNumber(pick(rec, ["open", "o"]));
  const high = toFiniteNumber(pick(rec, ["high", "h"]));
  const low = toFiniteNumber(pick(rec, ["low", "l"]));
  const close = toFiniteNumber(pick(rec, ["close", "c", "last"]));
  if (open === null || high === null || low === null || close === null) return "invalid-ohlc";
  if (!isRthCandle(time)) return "non-rth";
  if (marketDateNY(new Date(time)) !== date) return "wrong-date";
  return "ok";
}

export interface NormalizationDiag {
  /** Count of raw items handed to the flush before any filtering. */
  inputCount: number;
  /** Structural type summary of the input items, e.g. {object:86}. */
  inputTypeSummary: Record<string, number>;
  /** Up to 3 distinct sorted key-name lists from the first object items. KEYS ONLY — never values. */
  sampleInputKeys: string[][];
  /** Count of rows dropped at each stage (and "ok" = survivors). */
  rejectedCounts: Record<RejectStage, number>;
  /** Rows that survived normalize + RTH + date filters (pre-dedupe). */
  normalizedCount: number;
  /** Sorted key names of a normalized CandleRow, for shape confirmation. KEYS ONLY. */
  sampleNormalizedKeys: string[];
}

/** Empty/zeroed diagnostics (no flush yet, or empty input). */
function emptyNormalizationDiag(): NormalizationDiag {
  return {
    inputCount: 0,
    inputTypeSummary: {},
    sampleInputKeys: [],
    rejectedCounts: {
      ok: 0,
      "not-object": 0,
      "missing-timestamp": 0,
      "invalid-ohlc": 0,
      "non-rth": 0,
      "wrong-date": 0,
    },
    normalizedCount: 0,
    sampleNormalizedKeys: [],
  };
}

/**
 * Build the safe normalization diagnostics for a raw candle window. Pure and
 * side-effect-free. Emits only key names, value types, and per-stage rejection
 * counts — NEVER a price, timestamp value, raw row, or any credential.
 */
export function buildNormalizationDiag(
  candles: readonly unknown[],
  date: string,
): NormalizationDiag {
  const diag = emptyNormalizationDiag();
  diag.inputCount = candles.length;

  let firstNormalized: CandleRow | null = null;
  for (const raw of candles) {
    const t = inputItemType(raw);
    diag.inputTypeSummary[t] = (diag.inputTypeSummary[t] ?? 0) + 1;

    // Collect up to 3 DISTINCT key-name shapes from object rows (keys only).
    if (
      diag.sampleInputKeys.length < 3 &&
      raw &&
      typeof raw === "object" &&
      !Array.isArray(raw)
    ) {
      const keys = Object.keys(raw as Record<string, unknown>).sort();
      const sig = keys.join(",");
      if (!diag.sampleInputKeys.some((k) => k.join(",") === sig)) {
        diag.sampleInputKeys.push(keys);
      }
    }

    const stage = classifyCandle(raw, date);
    diag.rejectedCounts[stage] += 1;
    if (stage === "ok") {
      diag.normalizedCount += 1;
      if (!firstNormalized) firstNormalized = normalizeCandle(raw);
    }
  }

  if (firstNormalized) {
    diag.sampleNormalizedKeys = Object.keys(firstNormalized).sort();
  }
  return diag;
}

/**
 * Normalize candles of any accepted live/snapshot shape (see normalizeCandle),
 * filter to RTH, drop rows whose NY market date != `date`, dedupe by timestamp
 * (last write wins), and sort ascending. Pure — safe to unit-test directly.
 *
 * Accepts `unknown[]` so a live candle window whose field names differ from the
 * strict CandleRow (aliases like t/o/h/l/c/v, epoch timestamps) is normalized
 * rather than silently dropped. Truly invalid rows are still skipped.
 */
export function prepareCandles(candles: readonly unknown[], date: string): CandleRow[] {
  const byTime = new Map<string, CandleRow>();
  for (const raw of candles) {
    const c = normalizeCandle(raw);
    if (!c) continue;
    if (!isRthCandle(c.time)) continue;
    if (marketDateNY(new Date(c.time)) !== date) continue;
    byTime.set(c.time, c);
  }
  return Array.from(byTime.values()).sort(
    (a, b) => new Date(a.time).getTime() - new Date(b.time).getTime(),
  );
}

/** Format an ISO timestamp as the CSV's `YYYY-MM-DDTHH:MM:SS` (UTC, no Z). */
function csvTimestamp(iso: string): string {
  // Existing market_data files use UTC wall-clock with a 'T' separator and no
  // timezone suffix (e.g. 2026-06-12T13:30:00). Slice the ISO string to match.
  return new Date(iso).toISOString().slice(0, 19);
}

/** Render RTH candles to the existing `date,open,high,low,close,volume` CSV. */
export function candlesToCsv(candles: CandleRow[]): string {
  const header = "date,open,high,low,close,volume";
  const rows = candles.map((c) =>
    [
      csvTimestamp(c.time),
      c.open,
      c.high,
      c.low,
      c.close,
      Number.isFinite(c.volume) ? c.volume : 0,
    ].join(","),
  );
  return [header, ...rows].join("\n") + "\n";
}

function ensureDir(dir: string): void {
  fs.mkdirSync(dir, { recursive: true });
}

function csvPath(cfg: ArchiveConfig, date: string): string {
  return path.join(cfg.marketDataDir, `SPY_${date}_1min.csv`);
}

function dayDir(cfg: ArchiveConfig, date: string): string {
  return path.join(cfg.archiveDir, date);
}

/** Normalize a caught value to a short message string for diagnostics. */
function errMessage(e: unknown): string {
  if (e instanceof Error) return e.message;
  try {
    return String(e);
  } catch {
    return "unknown error";
  }
}

/**
 * Diagnostics for the most recent CSV flush attempt. Observability only — never
 * affects a decision. Lets a read-only endpoint explain WHY the archive may be
 * empty (disabled, no qualifying candles, or a captured filesystem error such as
 * EACCES/EROFS on a host whose persistent disk is not mounted) instead of the
 * write failing silently.
 */
export interface ArchiveFlushDiag {
  /** ISO timestamp of the last flush attempt, or null if none yet. */
  at: string | null;
  /** NY market date the flush targeted. */
  date: string | null;
  /** Absolute CSV path the flush targeted. */
  csvPath: string | null;
  /** Candles handed to the flush before RTH/date filtering. */
  candleInputCount: number;
  /** Bars actually written (after prepareCandles). 0 = nothing qualified. */
  barsWritten: number;
  /** "disabled" | "no-candles" | "ok" | "error". */
  outcome: "disabled" | "no-candles" | "ok" | "error" | "none";
  /** Captured filesystem error message when outcome === "error", else null. */
  error: string | null;
  /**
   * Safe per-stage normalization breakdown for the candle window the flush saw:
   * input type summary, sample candle KEY NAMES (no values), and the count of
   * rows dropped at each stage (normalize / RTH / date). Null only before the
   * first flush. This is what explains a `barsWritten: 0` / "no-candles" outcome
   * that survived an earlier normalization fix — it shows whether the rows were
   * rejected by normalization or simply fell outside RTH / the target date.
   */
  normalization: NormalizationDiag | null;
}

let lastFlush: ArchiveFlushDiag = {
  at: null,
  date: null,
  csvPath: null,
  candleInputCount: 0,
  barsWritten: 0,
  outcome: "none",
  error: null,
  normalization: null,
};

/** Read-only snapshot of the most recent CSV flush attempt. */
export function getLastFlushDiag(): ArchiveFlushDiag {
  return { ...lastFlush };
}

/**
 * Write/overwrite the replayable 1m CSV for `date` from the given candle stream.
 * Idempotent (full rewrite, deduped). Returns the bars written, or -1 when the
 * archive is disabled or nothing qualified. Never throws — a filesystem error is
 * captured into the flush diagnostics (see getLastFlushDiag) rather than swallowed.
 */
export function flushCandlesCsv(
  cfg: ArchiveConfig,
  candles: readonly unknown[],
  date: string,
): number {
  if (!cfg.enabled) {
    lastFlush = {
      at: new Date().toISOString(),
      date,
      csvPath: null,
      candleInputCount: candles.length,
      barsWritten: 0,
      outcome: "disabled",
      error: null,
      normalization: buildNormalizationDiag(candles, date),
    };
    return -1;
  }
  const target = csvPath(cfg, date);
  // Built up front (pure, no FS, no values) so every outcome carries the
  // per-stage rejection breakdown — especially "no-candles".
  const normalization = buildNormalizationDiag(candles, date);
  try {
    const prepared = prepareCandles(candles, date);
    if (!prepared.length) {
      lastFlush = {
        at: new Date().toISOString(),
        date,
        csvPath: target,
        candleInputCount: candles.length,
        barsWritten: 0,
        outcome: "no-candles",
        error: null,
        normalization,
      };
      return 0;
    }
    ensureDir(cfg.marketDataDir);
    fs.writeFileSync(target, candlesToCsv(prepared));
    lastFlush = {
      at: new Date().toISOString(),
      date,
      csvPath: target,
      candleInputCount: candles.length,
      barsWritten: prepared.length,
      outcome: "ok",
      error: null,
      normalization,
    };
    return prepared.length;
  } catch (e) {
    // never break a trading tick on a filesystem error — capture it instead
    lastFlush = {
      at: new Date().toISOString(),
      date,
      csvPath: target,
      candleInputCount: candles.length,
      barsWritten: 0,
      outcome: "error",
      error: errMessage(e),
      normalization,
    };
    return -1;
  }
}

/** Write/overwrite a JSON artifact under <archiveDir>/<date>/. Never throws. */
function writeJson(cfg: ArchiveConfig, date: string, name: string, data: unknown): boolean {
  if (!cfg.enabled) return false;
  try {
    ensureDir(dayDir(cfg, date));
    fs.writeFileSync(
      path.join(dayDir(cfg, date), name),
      JSON.stringify(data, null, 2) + "\n",
    );
    return true;
  } catch {
    return false;
  }
}

export function flushMissedTrades(
  cfg: ArchiveConfig,
  date: string,
  payload: unknown,
): boolean {
  return writeJson(cfg, date, "missed-trades.json", {
    date,
    archivedAt: new Date().toISOString(),
    ...(typeof payload === "object" && payload !== null ? payload : { payload }),
  });
}

export function flushScorecard(
  cfg: ArchiveConfig,
  date: string,
  payload: unknown,
): boolean {
  return writeJson(cfg, date, "scorecard.json", {
    date,
    archivedAt: new Date().toISOString(),
    ...(typeof payload === "object" && payload !== null ? payload : { payload }),
  });
}

export interface ArchivedDay {
  date: string;
  hasCsv: boolean;
  hasMissed: boolean;
  hasScorecard: boolean;
  csvBars: number;
}

/** List archived dates (read-only) by scanning both directories. Never throws. */
export function listArchivedDays(cfg: ArchiveConfig): ArchivedDay[] {
  const dates = new Set<string>();
  try {
    for (const f of fs.readdirSync(cfg.marketDataDir)) {
      const m = /^SPY_(\d{4}-\d{2}-\d{2})_1min\.csv$/.exec(f);
      if (m) dates.add(m[1]);
    }
  } catch {
    /* dir may not exist yet */
  }
  try {
    for (const d of fs.readdirSync(cfg.archiveDir)) {
      if (/^\d{4}-\d{2}-\d{2}$/.test(d)) dates.add(d);
    }
  } catch {
    /* dir may not exist yet */
  }
  return Array.from(dates)
    .sort()
    .reverse()
    .map((date) => {
      const csv = csvPath(cfg, date);
      let hasCsv = false;
      let csvBars = 0;
      try {
        const raw = fs.readFileSync(csv, "utf8").trim();
        hasCsv = raw.length > 0;
        // bar count = lines minus the header
        csvBars = hasCsv ? Math.max(0, raw.split("\n").length - 1) : 0;
      } catch {
        /* no csv */
      }
      const dir = dayDir(cfg, date);
      const hasMissed = (() => {
        try {
          return fs.statSync(path.join(dir, "missed-trades.json")).isFile();
        } catch {
          return false;
        }
      })();
      const hasScorecard = (() => {
        try {
          return fs.statSync(path.join(dir, "scorecard.json")).isFile();
        } catch {
          return false;
        }
      })();
      return { date, hasCsv, hasMissed, hasScorecard, csvBars };
    });
}

export type ArchiveArtifact = "missed-trades" | "scorecard" | "candles";

/**
 * Read one archived artifact for a date (read-only). Returns the parsed JSON for
 * the json artifacts, the raw CSV string for "candles", or null when absent.
 * `date` is validated to a strict YYYY-MM-DD shape to prevent path traversal.
 */
export function readArchivedArtifact(
  cfg: ArchiveConfig,
  date: string,
  artifact: ArchiveArtifact,
): unknown {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return null;
  try {
    if (artifact === "candles") {
      return fs.readFileSync(csvPath(cfg, date), "utf8");
    }
    const file = artifact === "missed-trades" ? "missed-trades.json" : "scorecard.json";
    const raw = fs.readFileSync(path.join(dayDir(cfg, date), file), "utf8");
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

export interface ArchiveWritability {
  /** True when the marketDataDir could be created and a temp file written. */
  writable: boolean;
  /** The absolute directory the probe targeted. */
  dir: string;
  /** Captured error message when not writable, else null. */
  error: string | null;
}

/**
 * Check whether the archive's marketDataDir is actually writable, the way the
 * real flush would create it. Writes (and immediately deletes) a tiny temp file
 * — it never touches a broker, a secret, or any real archive artifact, and never
 * throws. This is the diagnostic that distinguishes "archive empty because the
 * persistent disk is not mounted / dir is read-only (EACCES/EROFS)" from
 * "archive empty because no candles qualified yet today".
 */
export function probeArchiveWritability(cfg: ArchiveConfig): ArchiveWritability {
  const dir = cfg.marketDataDir;
  try {
    ensureDir(dir);
    const probe = path.join(dir, `.archive-write-probe-${process.pid}-${Date.now()}`);
    fs.writeFileSync(probe, "ok");
    try {
      fs.unlinkSync(probe);
    } catch {
      /* leftover probe file is harmless; ignore unlink failure */
    }
    return { writable: true, dir, error: null };
  } catch (e) {
    return { writable: false, dir, error: errMessage(e) };
  }
}
