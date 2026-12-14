# BriefReady — Proof-Carrying Project Briefs

BriefReady turns vague client messages into verified, quote-backed project briefs with:
- **Proof Intelligence Engine**: Per-requirement confidence scoring (0–100%), contradiction detection, and weighted Project Readiness Score.
- **Predictive Scope Impact Engine**: Interactive SVG dependency graph, configurable effort/cost/deadline estimation (`data/estimates_config.json`), What-If simulator, and client negotiation drafts.
- **Smart Client Agreement System**: Shareable Client Collaboration Portal (`/?client=<token>`), digital sign-off, immutable version snapshots, activity log, webhooks, and a 5-user testing feedback tracker.

## Requirements
- **Node.js `22.12.0+`** (`node:sqlite` built-in, zero external npm dependencies). See `.nvmrc`.

## Quick Start

```bash
# 1. Start the server
npm start

# 2. Run the automated test suite
npm test
```

Open `http://127.0.0.1:3030` in your browser.

## Environment Variables
Copy `.env.example` to `.env` or export variables in your shell:

| Variable | Default | Description |
| :--- | :--- | :--- |
| `HOST` | `0.0.0.0` | Network interface to bind (`0.0.0.0` for external hosting, works locally too). |
| `PORT` | `3030` | HTTP port (automatically tries next port if busy). |
| `BRIEFREADY_DB` | `data/briefready.db` | SQLite database file path. |
| `BRIEFREADY_PASSCODE` | *(empty)* | Optional passcode to lock PM workspace routes. |
| `BRIEFREADY_REQUIRE_PASSCODE` | `false` | Set `true` (or `NODE_ENV=production`) to refuse startup if `BRIEFREADY_PASSCODE` is unset. |
| `GEMINI_API_KEY` | *(empty)* | Optional Gemini API key for AI extraction (uses offline rules when unset). |

## Security Controls
- **Content-Security-Policy (CSP)**, `X-Content-Type-Options: nosniff`, `X-Frame-Options: SAMEORIGIN`, and `Referrer-Policy: no-referrer` on all responses.
- **CSRF Protection**: State-changing requests (`POST`, `PATCH`, `DELETE`) verify same-origin headers (`Origin`/`Referer` vs `Host` and `Sec-Fetch-Site`).
- **1 MB Request Cap**: JSON bodies exceeding 1 MB are rejected with `413 Payload Too Large`.
- **SSRF Protection**: Outgoing webhooks require `https://`, fail closed on DNS failures, block `localhost` and private/link-local/multicast IPv4 & IPv6 ranges (`127.0.0.0/8`, `10.0.0.0/8`, `172.16.0.0/12`, `192.168.0.0/16`, `169.254.0.0/16`, `::1`, `fc00::/7`, `fe80::/10`, `ff00::/8`), disable automatic redirects (`redirect: 'manual'`), and enforce a 3.5s timeout.
- **Client Share Security**: 256-bit tokens with automatic expiration (default 7 days), manual revocation & regeneration, and version-specific duplicate sign-off prevention (`409 Conflict`).
- **Login Rate Limiting**: 5 failed passcode attempts trigger a 60-second `429` cooldown.

## Project Structure
- `server.js` — Server startup, passcode guard, graceful SQLite WAL checkpointing.
- `src/app.js` — HTTP router composition and static file serving.
- `src/http.js` — Security headers, CSP, CSRF check, 1 MB JSON body parser, SSRF URL validator.
- `src/routes/` — Modular API routes (`auth.js`, `projects.js`, `client.js`, `feedback.js`, `settings.js`).
- `src/db.js` — SQLite schema, migrations, and queries.
- `src/extractor.js` & `src/verifier.js` — AI/rule extraction and quote proof verification.
- `src/intelligence.js` & `src/impact.js` — Confidence, contradictions, readiness score, dependency graph, and estimates.
- `data/estimates_config.json` — Configurable effort hours, timeline shifts, and default hourly rate.
- `public/` — Zero-build frontend (`index.html`, `app.js`, `styles.css`).
