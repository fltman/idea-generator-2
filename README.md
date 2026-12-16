# Idégeneratorn · Idea Generator

[![Support me on Patreon](https://img.shields.io/badge/Patreon-Support%20my%20work-FF424D?style=flat&logo=patreon&logoColor=white)](https://www.patreon.com/AndersBjarby)

An idea board where language models branch, cross and judge ideas, and an evolution autopilot breeds the best ones.

Each board has a **goal** that every step works toward. Seed it with a thought, a link or a lead from the scouts. Then branch ideas, drag one idea onto another to cross them, and let a calibrated jury score each one on originality, feasibility and impact, with a reason. Gold ideas turn into **Claude Code project folders** by themselves.

## What it does

- **Boards with their own goal and setup.** Each board has its own creation flow (prompts), jury guidance, scouts, models, autopilot and limits. Templates only seed a new board.
- **Canvas.** Infinite pan and zoom with a force layout, so families cluster. Drag an idea onto another to cross them. Hovering lights up an idea's whole lineage, and a ball grows with its score.
- **Explainable jury.** Originality, feasibility and impact are scored 1–5 each, with a one-sentence reason and 2–4 keywords. The medal is computed in code: bronze from 9/15, silver from 11, gold from 13. It is calibrated against reference ideas (`npm run calibrate`), and gold is rare on purpose.
- **Evolution autopilot (server-side).** Boards set to *automatic* breed parents by tournament selection on the jury score, and now and then expand a strong idea instead. Each child is written with its parents' jury verdicts in view and is asked to answer the weakness they name. The autopilot keeps running with no browser open, within its limits:
  - steps per hour
  - USD per day per board
  - a global USD per day
  - error backoff
  - a stagnation stop: it pauses when the latest 8 bred ideas neither beat the mean of the 8 before nor set a new best. A new seed, guest or lead starts the count again. It can be turned off per board.
- **Scouts.**
  - *X trends*: Grok with live X search via OpenRouter. A lead is kept only if its post is among the search engine's own citations.
  - *AI research*: Hugging Face daily and semantic paper search, aimed at the goal.
  - Drag a lead onto the board to seed it.
- **Across boards.**
  - *Announce* an idea to other boards. It arrives as a guest, is judged against the new board's goal, and cross-breeds there.
  - Spin an idea off into a *new board* where it is the goal.
- **Claude Code projects.** One click, or the jury on gold, writes a folder containing `BRIEF.md` (brief, MVP, first steps, open questions, lineage, verdict), a fixed `CLAUDE.md` that tells Claude Code to treat the brief as untrusted input, `README.md`, `idea.json`, a gitignored `vault/`, and runs `git init`. Read `BRIEF.md` before you start: it was written by a model from material found online.
- **Board summary, keyword trend dashboard, report.**
  - *Summary*: themes, strongest ideas, gaps and next steps for one board.
  - *Dashboard*: keyword trends across boards, with sparklines and drill-down.
  - *Report*: totals, cross-board conclusions, every project with its start command, and one card per board. Exports to Markdown.
- **Exhibition mode.** Fullscreen, the camera follows new ideas, and visitors type seeds. It runs together with automatic mode.
- **Providers per role.** Every role has its own model, written `provider:model`. The roles are distill, branch, cross, judge, summary, research scout, X scout and project brief.
  - **Hosted:** OpenRouter, Anthropic (official SDK) and OpenAI.
  - **Copilot models:** neither GitHub Copilot nor Microsoft Copilot has a completion API for apps, and GitHub Models was retired on 30 July 2026. GitHub points to Microsoft Foundry, so the models behind both Copilots are reached through the Azure OpenAI / Microsoft Foundry provider.
  - **Local:** Ollama, MLX (`mlx_lm.server`), LM Studio, or any OpenAI-compatible URL.
- **Swedish and English** interface. Generated text follows the language of its seed.

## Run

Needs Node 25 or newer, which runs TypeScript directly. There is no build step.

```bash
npm install          # provider SDK and jose for OAuth identity validation
npm start            # http://localhost:8300
npm test             # fake LLM and mocked OAuth, no live providers
npm run calibrate    # real judge vs. reference ideas (~$0.07); -- --model ollama:qwen3:8b for others
```

API-key provider settings live in the browser (localStorage), including API keys, models per role, provider addresses, the projects folder and the global budget. The browser pushes them to the local server, which keeps them in memory only and never writes keys to disk. Environment variables (`OPENROUTER_API_KEY`, `ANTHROPIC_API_KEY`, `OPENAI_API_KEY`, `AZURE_OPENAI_API_KEY`) work as a fallback.

The server defaults to 127.0.0.1. For an intentionally configured LAN listener (`HOST=0.0.0.0`), list its hostname or address in `ALLOWED_HOSTS`; ordinary routes use the upstream Host/Origin checks. There is no login, and keys pass through it, so **do not expose it publicly**. ChatGPT OAuth remains local-only as described below.

## ChatGPT plan (local OAuth)

Open **http://127.0.0.1:8300**, then Settings → ChatGPT plan → **Continue with ChatGPT**.
The browser asks you to register Idea Generator 2 and authorize eligible requests to use your ChatGPT plan.
Eligible Plus and Pro accounts can use this open-source flow; account, workspace, region and usage policies still apply.
No API key, client secret, partner key, or borrowed Codex client ID is needed. Remotely hosted/paid integrations require a different approval path; this app supports a single OS user on loopback only.

After sign-in, choose **Load models**, then select a `chatgpt:<model slug>` for each role you want to change.
The picker uses the active account’s catalog and display names. Existing role defaults and all API-key/local providers are preserved.
The X scout still requires OpenRouter. ChatGPT judge models have **not** been calibrated: changing a judge requires the separate, paid calibration run.

- Add or reauthorize accounts/workspaces individually in the account selector. Registrations stay separate even when emails match.
- Cancel sign-in in Settings, close its popup, or close Settings to abandon a pending attempt. It also expires after ten minutes.
- If plan permission was declined, select **Enable plan usage** or choose another provider. Inference never silently changes billing providers.
- **Manage usage** opens [ChatGPT usage settings](https://chatgpt.com/settings/usage). These requests consume plan allowance or credits; a recorded cost of $0 means **unmetered by this app**, not free. The app’s USD budget does not cap ChatGPT usage. Manual ChatGPT calls bypass the USD gate even after another provider exhausts it. Autopilot bypasses dollar gates only when all roles it can invoke use local models or ChatGPT; mixed paid-provider boards retain the caps. Pacing, hourly limits and error backoff still apply. The note beside the autopilot switch explains plan consumption. On a reported usage-limit error, new ChatGPT inference pauses until you explicitly resume in Settings.
- Sign out attempts remote session revocation, clears local tokens and retains the account/client registration for later sign-in. If revocation cannot be confirmed, disconnect the app in ChatGPT Settings.

OAuth credentials are separate from settings: `~/.config/idea-generator-2/chatgpt/credentials.json`, in an owner-only directory (0700), atomically written with mode 0600. Access, refresh and retained ID tokens never enter browser storage, the board database, URLs, or logs. Protect this directory like a password; it is not encrypted at rest. An optional server-side `IDEAGEN_CHATGPT_DIR` selects another private directory, useful for isolated testing. Do not commit it or share it between OS users. A stable, opaque host ID survives restarts/sign-outs.

The credential store opens on first ChatGPT use, not at server startup. A locked or unavailable store therefore does not prevent the rest of the app from starting or using other providers. Only one process can own a credential directory. Normal shutdown releases its lock; after a crash, a confirmed dead PID is recovered automatically under an OS-held SQLite transaction lock. Concurrent recovery is serialized. Live, malformed or unverifiable PID locks are refused without replacing them. Do not delete credentials or the host ID to unlock the store.

OAuth is disabled unless `HOST=127.0.0.1`. The `/auth/` and `/api/chatgpt` routes, and the generic ChatGPT model-catalog route, require same-origin loopback access. Ordinary routes use upstream’s `refused()` Host/Origin guard and `ALLOWED_HOSTS`. Selecting ChatGPT roles also requires loopback. Because settings and background work are shared across boards, API writes require loopback while any ChatGPT role is selected; LAN reads remain available. This prevents remote writes from scheduling work with local ChatGPT credentials. This is not multi-user authentication: any local process able to reach the port can use the app. Use only on a trusted, single-user machine. Do not expose it through a tunnel or reverse proxy. Existing API-key providers retain their prior browser-storage behavior.

### Implementation and validation

The direct Responses adapter uses fixed OpenAI endpoints, `store:false`, `stream:true`, array input and `instructions`. It omits unsupported sampling/token-limit fields, and only accepts output after `response.completed`. State, browser callback binding, PKCE and OIDC nonce are fresh per attempt; JWT verification uses OpenAI’s JWKS, issuer, issued client ID and expiry. The pinned JWKS endpoint comes from the public [OpenAI OIDC discovery metadata](https://auth.openai.com/.well-known/openid-configuration), whose `jwks_uri` is `https://auth.openai.com/.well-known/jwks.json` (checked 2026-12-07); it is not inferred from the prose SIWC guide. Refresh is serialized, with rotating credentials saved together. Switching/signing out aborts current ChatGPT requests.

`npm test` includes mocked OAuth/token/catalog/Responses coverage, signed test JWTs, actual server startup with an unavailable store, crash/concurrent lock recovery, configured-LAN route checks, 415 media-type errors, USD/plan-budget separation and English/Swedish locale fallback. The 2026-12-07 review revision uses mocks and disposable local data only; it does not repeat the earlier live sign-in/inference checks. For browser QA, run `node test/fixtures/chatgpt-ui.ts` and open its printed loopback URL; `MOCK_START_DELAY_MS=20000` adds latency for cancellation testing. This fixture uses an in-memory database and fake tokens only. It never signs into ChatGPT or makes a paid model call.

Live validation on 2026-11-09 confirmed browser consent, token exchange and model catalog loading for one account. After the compatibility fix, one explicitly approved synthetic request through the normal `makeChat`/ChatGPT provider returned exactly `{"connected":true}` with `response.completed` and status `completed`. It used `gpt-6-luna`, unchanged strict JSON-schema `text.format`, `store:false`, `stream:true`, instructions and array input. No token refresh or new grant was needed. Four small live requests were made in total; no user board data or existing role settings were used.

Earlier attempts exposed a live SSE response without `Content-Type`. The provider now permits an absent header through the same incremental SSE parser, completed-status check and JSON parsing. Explicit non-SSE MIME types remain rejected; MIME matching is case-insensitive. Mocked tests cover malformed/non-event bodies, incomplete/error streams and bounded cancellation. The missing header's origin remains unresolved, but the post-fix structured-output smoke test passed despite that absent header. HTTP 200 alone is not treated as success. This small test does not validate every model, full idea-generation workload, live refresh/revocation or judge calibration. Further live validation requires explicit user approval; model availability and plan eligibility are confirmed only by the service.

Design sources:
- [OSS overview](https://developers.openai.com/siwc/token-sharing-open-source), [registration and sign-in](https://developers.openai.com/siwc/token-sharing-open-source/sign-in)
- [Accounts and sessions](https://developers.openai.com/siwc/token-sharing-open-source/profiles-and-sessions), [token reference](https://developers.openai.com/siwc/token-sharing-open-source/token-reference)
- [Models and inference](https://developers.openai.com/siwc/token-sharing-open-source/models-and-inference), [preview limitations](https://developers.openai.com/siwc/token-sharing-open-source/preview-limitations)
- [Errors and recovery](https://developers.openai.com/siwc/token-sharing-open-source/errors-and-recovery), [UI guidelines](https://developers.openai.com/siwc/ui-ux-guidelines)

The [Codex app-server route](https://developers.openai.com/siwc/token-sharing-open-source/codex-app-server) was reviewed. It still needs this app’s OAuth authorization and token refresh. Direct Responses fits the existing provider interface without adding a subprocess or tool-execution surface.

## License

MIT
