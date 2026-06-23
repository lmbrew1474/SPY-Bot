/**
 * Sanity backtest for double-top / double-bottom detection (BOT_DOUBLE_PATTERN_*).
 *
 * ─── WHAT THIS RUNS ─────────────────────────────────────────────────────────
 * Loads the local SPY 1m CSVs under /home/user/workspace/market_data/, aggregates
 * each session to 2m bars (the dashboard timeframe), then slides a rolling window
 * across the day calling the REAL pure detector `detectDoublePattern` from
 * marketStructure.ts. For every CONFIRMED signal it measures the forward N-bar
 * move to see whether the reversal followed through (down after a double top, up
 * after a double bottom).
 *
 * Pure + offline: reads local CSVs only, never contacts a broker or network, and
 * never places an order. Output is a printed summary — illustrative of detection
 * behavior on real bars, NOT a profitability claim.
 *
 * Run: npx tsx script/backtest-double-pattern.ts
 */

import fs from "node:fs";
import nodePath from "node:path";
import {
  aggregateCandles,
  detectDoublePattern,
  type MtfCandle,
  type DoublePattern,
  type DoublePatternOpts,
} from "../server/bot/marketStructure.js";

const DATA_DIR = "/home/user/workspace/market_data";

// Detector thresholds mirror the config defaults (BOT_DOUBLE_PATTERN_* fields).
const OPTS: DoublePatternOpts = {
  pivotWidth: 2,
  toleranceBps: 15,
  minSeparationBars: 3,
  maxSeparationBars: 40,
  requireNecklineBreak: true,
  minConfidence: 65,
};

// Bars of look-ahead used to score follow-through after a confirmed signal.
const FORWARD_BARS = 5;
// Minimum 2m bars before we start evaluating (need pivots on both sides + slack).
const MIN_WINDOW = OPTS.pivotWidth * 2 + 6;

/** Parse a `date,open,high,low,close,volume` CSV into 1m MtfCandle[]. */
function loadCsv(file: string): MtfCandle[] {
  const text = fs.readFileSync(file, "utf8");
  const lines = text.split(/\r?\n/).filter((l) => l.trim().length > 0);
  const header = lines[0].split(",").map((h) => h.trim().toLowerCase());
  const idx = (name: string) => header.indexOf(name);
  const di = idx("date");
  const oi = idx("open");
  const hi = idx("high");
  const li = idx("low");
  const ci = idx("close");
  const vi = idx("volume");
  const out: MtfCandle[] = [];
  for (let r = 1; r < lines.length; r += 1) {
    const cols = lines[r].split(",");
    const time = cols[di]?.trim();
    const open = Number(cols[oi]);
    const high = Number(cols[hi]);
    const low = Number(cols[li]);
    const close = Number(cols[ci]);
    const volume = Number(cols[vi]);
    if (!time || ![open, high, low, close].every(Number.isFinite)) continue;
    // Normalize to an ISO instant (the CSV uses "YYYY-MM-DDTHH:MM:SS", UTC-ish).
    const iso = new Date(time).toISOString();
    out.push({
      time: iso,
      open,
      high,
      low,
      close,
      volume: Number.isFinite(volume) ? volume : 0,
    });
  }
  return out;
}

/** Group 1m candles by calendar date (UTC slice) into per-session arrays. */
function byDay(candles: MtfCandle[]): Map<string, MtfCandle[]> {
  const days = new Map<string, MtfCandle[]>();
  for (const c of candles) {
    const day = c.time.slice(0, 10);
    const list = days.get(day);
    if (list) list.push(c);
    else days.set(day, [c]);
  }
  return days;
}

interface DayStat {
  day: string;
  bars2m: number;
  tops: number;
  bottoms: number;
  confirmedTops: number;
  confirmedBottoms: number;
  followThrough: number; // confirmed signals whose forward move went the predicted way
  confirmedScored: number; // confirmed signals that had FORWARD_BARS of look-ahead
}

function evaluateDay(day: string, oneMin: MtfCandle[]): DayStat {
  const bars = aggregateCandles(oneMin, 2);
  const stat: DayStat = {
    day,
    bars2m: bars.length,
    tops: 0,
    bottoms: 0,
    confirmedTops: 0,
    confirmedBottoms: 0,
    followThrough: 0,
    confirmedScored: 0,
  };
  if (bars.length < MIN_WINDOW) return stat;

  // Slide the window: at each bar i, detect over bars[0..i] (causal — only past
  // data). Count a fresh detection when the chosen second pivot is the latest
  // confirmable structure; to avoid double-counting the same pattern across
  // consecutive bars we only tally on the bar where a CONFIRMED pattern first
  // appears (necklineBroken transitions false→true) or, for shape counts, when
  // the (kind, peak2) signature changes.
  let lastSig = "";
  let lastConfirmedSig = "";
  for (let i = MIN_WINDOW - 1; i < bars.length; i += 1) {
    const window = bars.slice(0, i + 1);
    const spot = window[window.length - 1].close;
    const dp: DoublePattern = detectDoublePattern(window, spot, OPTS);
    if (!dp.detected || dp.kind === "none") continue;

    const sig = `${dp.kind}:${dp.peak1}:${dp.peak2}`;
    if (sig !== lastSig) {
      if (dp.kind === "double-top") stat.tops += 1;
      else stat.bottoms += 1;
      lastSig = sig;
    }

    if (dp.confirmed && sig !== lastConfirmedSig) {
      lastConfirmedSig = sig;
      if (dp.kind === "double-top") stat.confirmedTops += 1;
      else stat.confirmedBottoms += 1;

      // Forward follow-through: compare close FORWARD_BARS later to the signal bar.
      const fwdIdx = i + FORWARD_BARS;
      if (fwdIdx < bars.length) {
        stat.confirmedScored += 1;
        const here = bars[i].close;
        const later = bars[fwdIdx].close;
        const movedDown = later < here;
        const movedUp = later > here;
        if (
          (dp.kind === "double-top" && movedDown) ||
          (dp.kind === "double-bottom" && movedUp)
        ) {
          stat.followThrough += 1;
        }
      }
    }
  }
  return stat;
}

function main(): void {
  if (!fs.existsSync(DATA_DIR)) {
    console.error(`No market_data directory at ${DATA_DIR}; nothing to backtest.`);
    process.exit(1);
  }
  const files = fs
    .readdirSync(DATA_DIR)
    .filter((f) => f.endsWith(".csv"))
    .map((f) => nodePath.join(DATA_DIR, f));
  if (!files.length) {
    console.error(`No CSV files under ${DATA_DIR}.`);
    process.exit(1);
  }

  console.log("Double top / bottom detection sanity backtest (local 2m bars)");
  console.log(
    `Opts: pivotWidth=${OPTS.pivotWidth} tolBps=${OPTS.toleranceBps} sep=[${OPTS.minSeparationBars},${OPTS.maxSeparationBars}] ` +
      `necklineBreak=${OPTS.requireNecklineBreak} minConf=${OPTS.minConfidence} | forward=${FORWARD_BARS} bars\n`,
  );

  const all = new Map<string, MtfCandle[]>();
  for (const file of files) {
    const oneMin = loadCsv(file);
    for (const [day, list] of byDay(oneMin)) {
      const merged = all.get(day);
      if (merged) merged.push(...list);
      else all.set(day, list.slice());
    }
  }

  const days = [...all.keys()].sort();
  const stats: DayStat[] = [];
  for (const day of days) {
    const list = all.get(day)!;
    list.sort((a, b) => new Date(a.time).getTime() - new Date(b.time).getTime());
    stats.push(evaluateDay(day, list));
  }

  console.log(
    "day         2m_bars  tops  bottoms  conf_top  conf_bot  followThru/scored",
  );
  let tTop = 0;
  let tBot = 0;
  let tCT = 0;
  let tCB = 0;
  let tFT = 0;
  let tScored = 0;
  for (const s of stats) {
    tTop += s.tops;
    tBot += s.bottoms;
    tCT += s.confirmedTops;
    tCB += s.confirmedBottoms;
    tFT += s.followThrough;
    tScored += s.confirmedScored;
    console.log(
      `${s.day}   ${String(s.bars2m).padStart(6)}  ${String(s.tops).padStart(4)}  ${String(s.bottoms).padStart(7)}  ` +
        `${String(s.confirmedTops).padStart(8)}  ${String(s.confirmedBottoms).padStart(8)}  ` +
        `${String(s.followThrough).padStart(7)}/${s.confirmedScored}`,
    );
  }

  const rate = tScored > 0 ? ((tFT / tScored) * 100).toFixed(1) : "n/a";
  console.log(
    `\nTotals: tops=${tTop} bottoms=${tBot} | confirmed tops=${tCT} bottoms=${tCB} | ` +
      `follow-through ${tFT}/${tScored} (${rate}%)`,
  );
  console.log(
    "\nNote: detection-quality sanity check only. Follow-through is a raw close-to-close",
  );
  console.log(
    "move over the next few bars, not a traded P&L. Small local sample — illustrative only.",
  );
}

main();
