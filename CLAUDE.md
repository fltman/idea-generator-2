# CLAUDE.md – Idea Generator 2

Node 25 runs the TypeScript server directly; the frontend is vanilla ES modules. There is no build step. Port 8300, loopback by default; intentional LAN names require `ALLOWED_HOSTS`. ChatGPT stays loopback-only.

## Commands

- `npm start` – server on http://localhost:8300 (`PORT`, `HOST`, `DB_FILE`, `ALLOWED_HOSTS` override)
- `npm test` – mocked tests (`node --test`), fake LLM and loopback provider servers, no live providers
- `npm run calibrate [-- --model provider:model]` – real judge against weak and strong reference ideas. It costs money. **Re-run it whenever the judge's prompt, schema or model changes.**

## Layout

- `server/providers.ts` – `provider:model` routing.
  - Ollama uses the native `/api/chat` with `think:false` and `format:schema`.
  - Anthropic uses the official SDK with `output_config.format`.
  - ChatGPT plan uses the official OSS OAuth flow and streaming Responses API; see `server/chatgpt.ts`.
  - Claude Code (`claude-code:<model>`) runs `claude -p` with `--json-schema`, prompt on stdin, in an empty temp folder.
  - The remaining providers are OpenAI-compatible.
- `server/llm.ts` – every prompt, including the judge (`JUDGE_SYSTEM`). Each function takes `model`.
- `server/engine.ts` – every operation, the background judge queue (max 3) and the per-board event bus.
- `server/autopilot.ts` – the scheduler and the pure `rateCheck()`.
- `server/leads.ts` – the X and research scouts.
- `server/project.ts` – Claude Code folders.
- `server/db.ts` – SQLite (`node:sqlite`), plus `report()` and `dashboard()` queries.
- `server/app.ts` – HTTP, SSE (`/api/boards/:id/events`), Markdown exports and the printable board page (`boardHtml()`, `/api/boards/:id/export.html`) that the browser saves as PDF. It is built as a string, so every value goes through `esc()`.
- `public/js/score.js` and `public/js/evolve.js` – pure modules shared by the server, browser and tests.
- `public/js/graph.js` – the canvas.
- `public/js/app.js` – the main app.
- `public/js/dashboard.js` and `public/js/report.js` – the trends and report views.

## Rules that matter

- **The medal comes from code, not the model:** a sum of three 1–5 scores, bronze from 9, silver from 11, gold from 13 (`score.js`). Left uncalibrated, an LLM jury gave 3/3 to the bare word "fire"; the calibration test keeps that from happening here.
- **Never put integer `minimum`/`maximum` in a JSON schema.** Anthropic rejects them. Put the range in the description and clamp in code.
- **Anthropic native: send no `temperature`.** API version 2026-10-21 rejects it. Use effort `low`. The SDK sends the key as a Bearer token.
- **OpenRouter: send `reasoning:{enabled:false}`** and retry without it on a 400 that mentions reasoning (some models insist on reasoning).
- **X scout:** a lead is kept only if its URL is in the search engine's `url_citation` annotations. Never trust a URL the model wrote. Only OpenRouter (Grok) can search X.
- **ChatGPT OAuth credentials stay server-side.** Never put them in app settings, browser storage, logs, or configurable provider URLs. The protected credential store is separate from the board DB. Open the credential store lazily on first ChatGPT use. The OS-held SQLite transaction is the sole exclusive lock; it releases on process death and must prevent simultaneous owners. In-flight refreshes must survive account switching/sign-out and hand rotated tokens to the correct session. Tests must use mocks unless live authorization is explicitly requested.
- **Every request is checked for `Host` and `Origin`** (`refused()` in `app.ts`). There is no login, so this is what keeps other web pages out: a `Host` that is not a loopback name (DNS rebinding) or an `Origin` that is not the server itself (cross-site) gets 403. Reached by another name, such as a LAN address with `HOST=0.0.0.0`, the server needs that name in `ALLOWED_HOSTS` (comma-separated).
- **ChatGPT HTTP routes require loopback**, including the generic ChatGPT catalog route. When OAuth is enabled, selecting ChatGPT roles requires loopback, as do writes while any ChatGPT role is configured: writes can schedule background work with local credentials. When OAuth is disabled, ordinary LAN writes can change stale ChatGPT roles. Normal LAN use follows `refused()`; do not restore a global peer-address restriction. After access checks, empty bodies are accepted as {}; nonempty requests require JSON Content-Type.
- **App settings live in the browser's localStorage.** The server holds them in memory, and the SSE `hello` tells the browser to push them again after a restart. Board configuration lives in the DB.
- **Dollar limits only see providers that report cost** (OpenRouter `usage.cost`, Anthropic via the price table). ChatGPT plan allowance is not USD spend; $0 accounting does not mean free. Keep the plan-usage note beside the autopilot switch.
- **Claude Code runs with nothing switched on** (`claudeCodeArgs()` in `providers.ts`): `--tools ""`, `--strict-mcp-config`, `--disable-slash-commands`, `--setting-sources ""`, hooks off. Idea text comes from models and visitors, so the CLI must never be able to read files or run commands. `ANTHROPIC_API_KEY` is removed from its environment so it uses the signed-in account. `--bare` cannot be used: it skips the keychain, so the CLI is not signed in. `CLAUDE_CODE_BIN` points tests at a fake.
- **The autopilot pauses on stagnation** (`stagnation()` in `evolve.js`, board setting `stopWhenStagnant`, on by default): the latest 8 bred ideas since the last seed or guest score no higher on average than the 8 before and set no new best. It reads the jury's own scores, so it means the jury sees no progress. A paused step calls no model.
- **Expand and combine see their parents' jury verdicts** (`fmtParent()` in `llm.ts`) and are told to answer the named weakness. This changes generation only; the judge's prompt is untouched, so it needs no new calibration run.
- **The daily dollar limit (`maxUsdPerDay`) applies to every model call** (the `chat` wrapper in `engine.ts`), manual ones included, not only the autopilot. Local providers (Ollama, MLX, LM Studio) and ChatGPT plan calls pass the USD gate. ChatGPT still enforces its own permissions and usage-limit pause. Autopilot bypasses dollar gates only if every automatic role (including an enabled gold-project brief) is local or ChatGPT; mixed paid roles retain the gates. It is checked, not reserved: calls already in flight can overshoot it a little.
- **Text goes into the DOM as text nodes, never `innerHTML`** (`dom.js`). Ideas are written by models and by visitors.
- **A project's `CLAUDE.md` is fixed text** (`renderClaudeMd()` in `project.ts`). Claude Code loads it as trusted instructions, so nothing a model or a visitor wrote may go in, not even the slug. Ideas, goals, briefs and lineage go to `BRIEF.md`, which `CLAUDE.md` labels as untrusted.
- **Project folders never overwrite.** They are created with a non-recursive `mkdir`, and a taken name gets `-2`.

## Measured

- **Sonnet 5.5 judge** (2026-11-02):
  - weak ideas: mean 4.7, max 5
  - strong ideas: mean 9.8
  - run-to-run spread 0
  - about $0.003 per judgement
- **`claude-code:sonnet` judge** (2026-12-15, Max plan) passes:
  - weak ideas: mean 5.5, max 8 ("Solpaneler på taken", one point under bronze)
  - strong ideas: mean 9.7
  - run-to-run spread 1
  - about 2–3 s per call; reported cost about $0.004 per judgement, drawn from the plan's limits, not billed
- **`claude-code:claude-opus-5-5` judge** (2026-12-15, Max plan) passes, with a wider gap than Sonnet:
  - weak ideas: mean 4.8, max 5
  - strong ideas: mean 9.8, none gold
  - run-to-run spread 1
  - about 4 s per call; reported cost about $0.012–0.018 per judgement, so a $1 board limit stops the autopilot after roughly 15–20 steps
- **`ollama:qwen3:8b` as judge FAILS calibration:**
  - gave bronze to "Solpaneler på taken"
  - gave gold to 5 of 10 strong runs
  - spread 4 between runs
  - long reasons and Swedish errors

  Use local models to generate ideas, not to judge them.
- **X scout:** about 48 s and $0.04 per refresh; 5 of 6 leads were cited.
- **Providers tested live:** OpenRouter, OpenAI and Ollama (generation and model listing). Not yet tested against the live services: Azure / Microsoft Foundry, MLX, LM Studio, and Anthropic direct (only against a fake server). GitHub Models was removed: GitHub retired it on 30 July 2026 (every endpoint now answers a bare `200 OK`). Use the Test button in Settings.
