# SpyOnSpy — Shareable Package

This is a clean, source-only snapshot of the **SpyOnSpy** SPY 0DTE monitoring bot
and dashboard (a full-stack React + Express / TypeScript app), packaged from the
`main` branch for sharing.

## What's inside

- `client/`   — React + Vite dashboard (PWA-enabled UI)
- `server/`   — Express backend, bot engine (`server/bot/`), routes, storage
- `shared/`   — Shared types / DB schema (Drizzle)
- `script/`   — Backtest, replay, build, and export utilities (report-only)
- `docs/`     — Documentation (e.g. options replay)
- Config: `package.json`, `tsconfig.json`, `vite.config.ts`, `tailwind.config.ts`,
  `drizzle.config.ts`, `postcss.config.js`, `components.json`
- Deploy templates: `render.yaml`, `railway.json`, `DEPLOYMENT.md`
- `.env.example` — environment variable template (placeholders only)

## What's intentionally excluded

- `.git/`, `node_modules/`, `dist/`, `.vite/` build output
- `.env` / `.env.*` real environment files
- Local SQLite DBs (`data.db*`), logs, and any local market-data / session artifacts
- **No secrets**: no real Tradier token, account ID, Stripe/Gmail credentials, or API keys

## Quick start

```bash
npm install
cp .env.example .env      # then edit .env with your real values
npm run build
npm start                 # serves on PORT (default 5000) -> http://localhost:5000
```

## Environment variables

All secrets are read from the environment — none are baked into the source.
See `.env.example` for the full template. Key variables:

| Variable | Purpose |
|---|---|
| `NODE_ENV` / `PORT` | Runtime config |
| `TRADIER_TOKEN` | Tradier API token (server-side only) |
| `POLYGON_API_KEY`, `FINNHUB_API_KEY`, `MASSIVE_API_KEY` | Alternate market-data providers |
| `TRADIER_BASE_URL` | Tradier sandbox vs production endpoint |
| `TRADIER_ENABLE_LIVE_TRADING`, `TRADIER_ACCOUNT_ID`, `TRADIER_AUTO_TRADE` | Live-trading guard (leave unset for safe paper mode) |

There are many optional `BOT_*` tuning variables; sensible defaults are built in,
so none are required to run. See `server/bot/config.ts` for the full list.

## Safety notes

- The bot ships in **paper/simulation mode** by default. Real orders are blocked
  unless `TRADIER_ENABLE_LIVE_TRADING=true`, `TRADIER_ACCOUNT_ID`, and `TRADIER_TOKEN`
  are all set **and** each order request opts in explicitly.
- Backtest/replay scripts are report-only and never place live orders.
- See `DEPLOYMENT.md` for hosting instructions (Render, Railway, etc.).
