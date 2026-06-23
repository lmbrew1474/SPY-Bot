/**
 * Phase 2 — read-only option-quote export helper.
 *
 * Fetches CURRENT marks for a list of option symbols via the read-only Tradier
 * quotes endpoint (`fetchOptionMark`) and writes them as rows in the documented
 * options-replay CSV format (see docs/OPTIONS_REPLAY.md).
 *
 * SAFETY: This script is strictly read-only. It only calls `fetchOptionMark`,
 * which hits `/v1/markets/quotes` (a read endpoint). It NEVER builds an order
 * payload, never calls `assertZeroDteOpen`, and never touches any order endpoint.
 * Without a Tradier token `fetchOptionMark` returns null, so this degrades
 * gracefully to empty/degraded rows. It is standalone (its own `main()`) and is
 * never imported by the test suite.
 *
 * LIMITATION: Tradier's live quotes endpoint returns only a single current mark
 * (no bid/ask depth history). The emitted rows are therefore DEGRADED snapshots:
 * bid = ask = mid, greeks null, source "tradier-mark". For a true backtest you
 * must supply a full historical chain dataset from your own provider; the loader
 * (server/bot/optionsReplay.ts) is ready to consume it.
 *
 * Usage:
 *   tsx script/export-option-quotes.ts SPY260611C00735000 SPY260611P00735000 > out.csv
 *   # or via env:
 *   OPTION_SYMBOLS="SPY260611C00735000,SPY260611P00735000" tsx script/export-option-quotes.ts
 */

import { getBotConfig } from "../server/bot/config.js";
import { fetchOptionMark } from "../server/bot/tradierAdapter.js";

const HEADER =
  "timestamp,option_symbol,underlying,expiration,strike,type,bid,ask,mid,last,volume,open_interest,source";

/**
 * Parse an OCC-style symbol (e.g. SPY260611C00735000) into expiration/type/strike.
 * Returns nulls for fields that cannot be parsed (export still emits the row).
 */
function parseOcc(symbol: string): { underlying: string; expiration: string; type: "call" | "put" | ""; strike: number | null } {
  const m = /^([A-Z]+)(\d{6})([CP])(\d{8})$/.exec(symbol.trim().toUpperCase());
  if (!m) return { underlying: "", expiration: "", type: "", strike: null };
  const [, root, yymmdd, cp, strikeRaw] = m;
  const expiration = `20${yymmdd.slice(0, 2)}-${yymmdd.slice(2, 4)}-${yymmdd.slice(4, 6)}`;
  const strike = Number(strikeRaw) / 1000;
  return { underlying: root, expiration, type: cp === "C" ? "call" : "put", strike };
}

async function main(): Promise<void> {
  const cfg = getBotConfig();
  const fromArgs = process.argv.slice(2);
  const fromEnv = (process.env.OPTION_SYMBOLS ?? "").split(",").map((s) => s.trim()).filter(Boolean);
  const symbols = (fromArgs.length ? fromArgs : fromEnv).map((s) => s.trim()).filter(Boolean);

  if (symbols.length === 0) {
    console.error("No option symbols supplied. Pass as args or set OPTION_SYMBOLS=sym1,sym2.");
    console.error("Read-only export — never places orders. Without a Tradier token, marks are null.");
    console.log(HEADER);
    return;
  }

  const now = new Date().toISOString();
  const rows: string[] = [HEADER];
  for (const symbol of symbols) {
    const mark = await fetchOptionMark(symbol, cfg); // read-only; null without token
    const occ = parseOcc(symbol);
    const mid = mark ?? "";
    // Degraded snapshot: bid = ask = mid (no depth history from live quotes).
    rows.push([
      now,
      symbol,
      occ.underlying || "SPY",
      occ.expiration,
      occ.strike ?? "",
      occ.type,
      mid, // bid
      mid, // ask
      mid, // mid
      mid, // last
      "",  // volume (unknown)
      "",  // open_interest (unknown)
      "tradier-mark",
    ].join(","));
  }

  console.log(rows.join("\n"));
}

main().catch((err) => {
  console.error("export-option-quotes failed:", err instanceof Error ? err.message : String(err));
  process.exitCode = 1;
});
