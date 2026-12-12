<h1 align="center">InterviewWebapp (<code>interviewAI</code>)</h1>

<p align="center">
  An AI mock interviewer you actually talk to — upload a resume or paste a job description to generate a tailored interview plan, practice out loud over real-time voice with follow-up cross-questions, solve coding rounds in an in-browser editor, and review scored reports with actionable feedback and PDF export.
</p>

<p align="center">
  <a href="https://interview-webapp-six.vercel.app"><img alt="Live App" src="https://img.shields.io/badge/Live_App-interview--webapp--six.vercel.app-0a0f1c?style=flat&logo=vercel&logoColor=white"></a>
  <a href="LICENSE"><img alt="License: MIT" src="https://img.shields.io/badge/license-MIT-3b82f6?style=flat"></a>
  <img alt="Node.js 22 LTS" src="https://img.shields.io/badge/node-22_LTS-339933?style=flat&logo=nodedotjs&logoColor=white">
  <img alt="TypeScript strict" src="https://img.shields.io/badge/TypeScript-strict-3178c6?style=flat&logo=typescript&logoColor=white">
  <img alt="Next.js 15" src="https://img.shields.io/badge/Next.js-15-000000?style=flat&logo=nextdotjs&logoColor=white">
  <img alt="PostgreSQL 16" src="https://img.shields.io/badge/PostgreSQL-16-4169e1?style=flat&logo=postgresql&logoColor=white">
  <img alt="Redis" src="https://img.shields.io/badge/Redis-BullMQ-dc382d?style=flat&logo=redis&logoColor=white">
  <img alt="Google Gemini" src="https://img.shields.io/badge/AI-Google_Gemini-4285f4?style=flat&logo=googlegemini&logoColor=white">
  <img alt="Vercel + Render + Neon" src="https://img.shields.io/badge/Deploy-Vercel_%2B_Render_%2B_Neon-6d52f0?style=flat">
</p>

<p align="center">
  <a href="https://github.com/Ayush11221/InterviewWebapp/stargazers"><img alt="Stars" src="https://img.shields.io/github/stars/Ayush11221/InterviewWebapp?style=social"></a>
  <a href="https://github.com/Ayush11221/InterviewWebapp/fork"><img alt="Forks" src="https://img.shields.io/github/forks/Ayush11221/InterviewWebapp?style=social"></a>
  <a href="https://github.com/Ayush11221/InterviewWebapp/issues"><img alt="Issues" src="https://img.shields.io/github/issues/Ayush11221/InterviewWebapp?style=flat&color=6d52f0"></a>
  <a href="https://github.com/Ayush11221/InterviewWebapp/commits/main"><img alt="Last commit" src="https://img.shields.io/github/last-commit/Ayush11221/InterviewWebapp?style=flat&color=8b95a8"></a>
</p>

<p align="center">
  <b><a href="#live-deployment-0month-stack">Live App</a></b> ·
  <b><a href="#what-we-customized">Customizations</a></b> ·
  <b><a href="#screenshots">Screenshots</a></b> ·
  <b><a href="#architecture">Architecture</a></b> ·
  <b><a href="#deploy-your-own-vercel-render-neon">Cloud Deploy</a></b> ·
  <b><a href="#run-locally-docker-compose">Local Quickstart</a></b> ·
  <b><a href="#testing">Testing</a></b> ·
  <b><a href="#documentation">Docs</a></b>
</p>

Built on top of the MIT-licensed **[Euron Open Conversation](LICENSE)** open-source architecture, **InterviewWebapp** adapts and extends the platform for practical day-to-day mock interviews powered by Google Gemini on a **$0/month cloud stack** (Vercel Hobby + Render Free + Neon Free Postgres), while remaining fully runnable locally via Docker Compose (with optional offline stub providers) or on AWS via Terraform.

<p align="center">
  <img src="docs/assets/tour.gif" alt="Product tour: a plan written from a job description, the live room with Avani and the transcript, a coding question in the editor, and the scored report" width="100%">
</p>

> [!NOTE]
> Our hosted deployment runs live on **Google Gemini** (`https://interview-webapp-six.vercel.app`), while local Docker development also supports deterministic offline stub providers (`make up && make demo`) with zero API keys required.

---

## Table of contents

- [Live deployment ($0/month stack)](#live-deployment-0month-stack)
- [What we customized](#what-we-customized)
- [At a glance](#at-a-glance)
- [Screenshots](#screenshots)
- [Architecture](#architecture)
- [Tech stack](#tech-stack)
- [Explore the repository](#explore-the-repository)
- [Deploy your own (Vercel, Render, Neon)](#deploy-your-own-vercel-render-neon)
- [Run locally (Docker Compose)](#run-locally-docker-compose)
- [Deploy to AWS (Terraform)](#deploy-to-aws-terraform)
- [API and configuration](#api-and-configuration)
- [Testing](#testing)
- [Documentation](#documentation)
- [Credits, security, and license](#credits-security-and-license)

---

## Live deployment (`$0/month` stack)

**Web App:** **https://interview-webapp-six.vercel.app**

| Component | Platform (Free Tier) | How it is configured |
|---|---|---|
| **Web Frontend** (`apps/web`) | **Vercel Hobby** | Next.js 15 App Router configured via [`vercel.json`](vercel.json) (`rootDirectory: apps/web`, `outputDirectory: .next`); proxies `/api/*` to the backend via `API_INTERNAL_URL` so auth cookies stay first-party. |
| **API + Worker** (`apps/api`) | **Render Free** (Docker) | Deployed via [`render.yaml`](render.yaml) (`interview-api`) with `MIGRATE_ON_BOOT=true` and `EMBED_WORKER=true` so Express and the BullMQ worker run together in one container. |
| **Queue & Live State** | **Render Key Value Free** | Managed Redis-compatible store (`interview-redis` in [`render.yaml`](render.yaml)) backing BullMQ queues, rate limits, and Gemini multi-turn conversation state. |
| **Database** | **Neon Free Postgres** | Managed PostgreSQL 16 connected via direct URI with `DB_SSL=require`. |
| **AI Voice & Scoring** | **Google Gemini Free Tier** | Plans, scoring, turn transcription/dialogue, and streaming TTS using `GEMINI_API_KEY`. |

> [!TIP]
> **Cold-start note:** Render's free web tier sleeps after ~15 minutes of inactivity. The very first request after idle (such as **Sign in** or **Create account**) takes ~30–60 seconds while the API container wakes up; subsequent requests are fast.

---

## What we customized

Compared to the base repository, this fork includes several reliability, UX, quota, and deployment improvements:

1. **Deterministic Server-Mediated Gemini Voice + Streaming TTS Pipeline**
   - [`apps/api/src/integrations/realtime/gemini-turn.ts`](apps/api/src/integrations/realtime/gemini-turn.ts), [`apps/web/src/lib/realtime/gemini.ts`](apps/web/src/lib/realtime/gemini.ts), [`apps/web/src/lib/realtime/voice.ts`](apps/web/src/lib/realtime/voice.ts), [`apps/web/src/components/room/room-view.tsx`](apps/web/src/components/room/room-view.tsx)
   - Replaced fragile bidirectional Live WebSocket VAD drops with a turn-based audio endpoint (`POST /api/interviews/:id/live/:sid/turn`): captures `16kHz` mono RIFF WAV via a phase-continuous resampler (`makeResampler`), `MediaStreamTrackProcessor` with automatic `ScriptProcessorNode` fallback, and adaptive ambient noise-floor VAD (`550ms` pre-roll, `1600ms` post-speech commit, **Done speaking**, and **Interrupt** controls).
   - Evaluates turns across a multi-model fallback chain (`gemini-3.5-flash-lite` → `gemini-flash-lite-latest` → `gemini-3-flash-preview` with `thinkingBudget: 0`) inside an `8.5s` per-call / `22s` total deadline (safely below Next.js rewrite timeouts), and streams `24kHz` PCM16 TTS over SSE (`gemini-3.8-flash-lite-tts`, `gemini-3.8-flash-tts`, `gemini-3.1-flash-tts-preview`) with rate-limit cooldown tracking and female-voice browser `speechSynthesis` fallback.

2. **Natural Interview Flow & Grounded Scoring**
   - [`apps/api/src/services/interview/prompts.ts`](apps/api/src/services/interview/prompts.ts), [`apps/api/src/jobs/interview.jobs.ts`](apps/api/src/jobs/interview.jobs.ts), [`apps/web/src/components/report/report-body.tsx`](apps/web/src/components/report/report-body.tsx)
   - Uses local time-of-day greetings, carries conversational context across questions, short-circuits silent/empty answers (`scoreAnswer` assigns floor ratings without wasting LLM calls), and adds a prioritized **Improvement checklist** (`Action` / `Gap` items sorted lowest-scoring first) to reports and PDF exports.

3. **Unlimited Personal Quotas & Friend-Group Access Control**
   - [`db/migrations/0002_unlimited_default.sql`](db/migrations/0002_unlimited_default.sql), [`apps/api/src/security/passwords.ts`](apps/api/src/security/passwords.ts), [`apps/api/src/services/auth.service.ts`](apps/api/src/services/auth.service.ts), [`apps/web/src/components/admin/pages/settings.tsx`](apps/web/src/components/admin/pages/settings.tsx)
   - Default tier sets `monthly_interviews = NULL` (unlimited), `monthly_voice_minutes = NULL` (unlimited), and `max_session_minutes = 120` per live question.
   - Streamlined passwords to `6`–`128` characters, supports `REQUIRE_EMAIL_VERIFICATION=false` for instant sign-up without SMTP, adds `BOOTSTRAP_ADMIN_EMAIL` to auto-promote the owner's account to `ADMIN` on registration, and expands `INVITE_ONLY` mode to support **exact email addresses** alongside email domains.

4. **One-Container Worker & Boot-Time Catalog Seeding**
   - [`apps/api/src/index.ts`](apps/api/src/index.ts), [`apps/api/src/demo/catalog.ts`](apps/api/src/demo/catalog.ts), [`render.yaml`](render.yaml), [`vercel.json`](vercel.json), [`apps/web/next.config.ts`](apps/web/next.config.ts)
   - Supports `EMBED_WORKER=true` and `MIGRATE_ON_BOOT=true` for single-service free-tier hosting, and automatically seeds Google Gemini defaults (`gemini-3.5-flash-lite` + `gemini-2.5-flash-native-audio-preview-12-2025`) on a fresh database when `GEMINI_API_KEY` is configured.

---

## At a glance

| | |
|---|---|
| **Apps** | Next.js 15 web app (`apps/web`), Express 5 API + BullMQ worker (`apps/api`), local provider stubs (`apps/stubs`) |
| **Interviews** | Plans generated from a resume (`PDF` / `DOCX`, parsed in memory and never stored) or job description; editable rounds & questions before starting |
| **Voice & Code** | Gemini turn-based voice + streaming TTS (or OpenAI Realtime WebRTC, or local stub), typed answer mode, and CodeMirror 6 editor (`Python`, `JS`, `TS`, `Java`, `C++`, `Go`, `SQL`) |
| **Reports** | Overall, domain, and communication scores per round & question, improvement checklist, feedback, corrected code snippets, transcripts, PDF export, and revocable share links |
| **Proctoring** | Browser-only MediaPipe face presence & tab-switch checks (video never leaves the device); events recorded on the candidate's report |
| **Control Plane (`/admin`)** | Users & roles, quota tiers & overrides, text/realtime models with live test calls, feature flags, registration allowlist (`OPEN` / `INVITE_ONLY` / `CLOSED`), shared links, usage overview, and audit log |
| **License** | MIT |

---

## Screenshots

<table>
  <tr>
    <td width="50%"><img src="docs/assets/screenshots/01-home.png" alt="Home: two ways to start and recent interviews with scores"><br><sub><b>Home.</b> Start from a resume or a job description; review recent interviews and scores.</sub></td>
    <td width="50%"><img src="docs/assets/screenshots/02-new-interview.png" alt="New interview from a job description or resume with proctoring switch"><br><sub><b>New interview.</b> Paste a job description, or drop a resume that is read once and never stored.</sub></td>
  </tr>
  <tr>
    <td><img src="docs/assets/screenshots/03-plan.png" alt="Interview plan with editable rounds and questions"><br><sub><b>The plan.</b> Tailored rounds, with every question editable before you begin.</sub></td>
    <td><img src="docs/assets/screenshots/04-room.png" alt="Live interview room with Avani orb, prompt and live transcript"><br><sub><b>The live room.</b> Avani asks and follows up while the live transcript updates.</sub></td>
  </tr>
  <tr>
    <td><img src="docs/assets/screenshots/05-code.png" alt="Coding question beside CodeMirror editor"><br><sub><b>Coding questions.</b> Prompt on the left, CodeMirror editor in the target language on the right.</sub></td>
    <td><img src="docs/assets/screenshots/06-report.png" alt="Scored report with overall, domain and communication ratings"><br><sub><b>The report.</b> Overall, domain, and communication scores by round and question.</sub></td>
  </tr>
  <tr>
    <td><img src="docs/assets/screenshots/07-feedback.png" alt="Question feedback with strengths, gaps, suggestions and corrected snippet"><br><sub><b>Feedback.</b> Analysis, strengths, improvement checklist items, and corrected code.</sub></td>
    <td><img src="docs/assets/screenshots/08-shared.png" alt="Read-only shared report"><br><sub><b>Shared report.</b> Revocable read-only link with optional transcript visibility.</sub></td>
  </tr>
  <tr>
    <td><img src="docs/assets/screenshots/09-settings.png" alt="User settings for voice model, voice, language and proctoring"><br><sub><b>Settings.</b> Voice model, voice selection, transcription language, and proctoring defaults.</sub></td>
    <td><img src="docs/assets/screenshots/10-admin-overview.png" alt="Admin overview metrics"><br><sub><b>Admin overview.</b> Users, interviews, voice minutes, estimated cost, and usage charts.</sub></td>
  </tr>
  <tr>
    <td><img src="docs/assets/screenshots/11-admin-interviews.png" alt="Admin interviews metadata table"><br><sub><b>Admin interviews.</b> Metadata only — candidate transcripts and answers stay private.</sub></td>
    <td><img src="docs/assets/screenshots/12-admin-models.png" alt="Admin models configuration"><br><sub><b>Admin models.</b> Text models plan/score; realtime models hold the live interview.</sub></td>
  </tr>
  <tr>
    <td><img src="docs/assets/screenshots/13-admin-quotas.png" alt="Admin quota tiers"><br><sub><b>Admin quotas.</b> Tiers and per-user overrides.</sub></td>
    <td><img src="docs/assets/screenshots/14-dark.png" alt="Dark mode view"><br><sub><b>Dark mode.</b> Supported across every screen.</sub></td>
  </tr>
</table>

---

## Architecture

<p align="center">
  <img src="docs/assets/diagrams/context.svg" alt="Context diagram: browser, Next.js web app, Express API, BullMQ worker, PostgreSQL and Redis" width="100%">
</p>

The browser only talks to the web origin (`https://interview-webapp-six.vercel.app`), which rewrites `/api/:path*` to the API backend so refresh cookies stay first-party (`httpOnly`, scoped to `/api/auth`). Provider API keys never leave the server.

### Data model

```mermaid
erDiagram
  users ||--o{ interviews : owns
  users ||--o{ live_sessions : opens
  users ||--o{ usage_daily : "is counted in"
  users }o--|| quota_tiers : "is on"
  users ||--o| user_quota_overrides : "may have"
  interviews ||--o{ answers : "has one per question"
  interviews ||--o{ live_sessions : "is held in"
  interviews ||--o{ proctor_events : records
  interviews ||--o{ shares : "is shared by"
  providers ||--o{ models : offers
  models ||--o{ usage_daily : meters
```

### Key security & privacy guarantees

- **Server-owned interviewer instructions:** Prompts and round context are constructed on the server from the stored plan and stored in Redis / provider constraints; the browser cannot inject custom instructions.
- **Server-side scoring:** Scoring runs asynchronously in BullMQ jobs (`interview.jobs.ts`); client requests cannot submit scores or ratings.
- **No stored resumes:** Uploaded `PDF`/`DOCX` resumes are extracted in memory (`unpdf` / `mammoth`), converted into the plan and short candidate summary, and discarded.
- **Owner-scoped isolation:** Unowned interview/report/share IDs return `404`, and `/admin` views display counts and metadata only — never candidate transcripts or answers.
- **Strict security headers:** Per-request CSP nonces ([`apps/web/src/middleware.ts`](apps/web/src/middleware.ts)), `X-Frame-Options: DENY`, `Permissions-Policy` scoped to `(self)`, and sanitized untrusted-input fencing.

Details: [`docs/architecture/security.md`](docs/architecture/security.md) and [`docs/architecture/threat-model.md`](docs/architecture/threat-model.md).

---

## Tech stack

| Layer | Technology |
|---|---|
| **Frontend** | Next.js 15 (App Router), React 19, TanStack Query, React Hook Form, Radix UI, Tailwind CSS, CodeMirror 6 |
| **Voice & Speech** | Gemini multi-turn audio + `24kHz` streaming TTS (with browser `speechSynthesis` fallback), OpenAI Realtime (WebRTC), Local Stub |
| **Proctoring** | MediaPipe Tasks Vision (WebAssembly self-hosted in `apps/web/public`) |
| **Backend** | Node.js 22, Express 5, Kysely + PostgreSQL 16, `zod`, `pdfkit`, `bcryptjs`, `unpdf`, `mammoth` |
| **Background Jobs** | BullMQ on Redis 7 / Render Key Value (separately or embedded via `EMBED_WORKER=true`) |
| **LLM Support** | Google Gemini, OpenAI, Anthropic, and OpenAI-compatible endpoints |
| **Cloud & Infra** | Vercel + Render Blueprint ([`render.yaml`](render.yaml)) + Neon Postgres, Docker Compose, Terraform for AWS |
| **Tooling** | pnpm 9 workspaces, Turborepo, TypeScript strict, Vitest, Playwright, ESLint |

---

## Explore the repository

```text
apps/
  api/          Express 5 API + BullMQ workers (supports embedded worker mode)
    src/
      routes/                 REST routes with OpenAPI doc metadata
      services/interview/     Planning, prompts, live sessions, answers, PDF reports
      integrations/realtime/  Gemini turn/TTS pipeline, OpenAI client secrets, stub
      integrations/llm/       Gemini, OpenAI, Anthropic, OpenAI-compatible adapters
      jobs/                   plan, score, hangup, sweep, upkeep
  web/          Next.js 15 frontend, live room, reports, /admin control plane
    src/lib/realtime/         Gemini WAV/VAD + SSE client, OpenAI WebRTC, female TTS voice selector
  stubs/        Zero-dependency local stand-ins for offline development and tests
packages/
  types/        Shared TypeScript DTO contracts
  api-client/   DOM-free typed API client
  ui/           Design tokens and shared UI components
db/migrations/  Forward-only PostgreSQL migrations (0001_init, 0002_unlimited_default)
deploy/compose/ Local Docker Compose stack (Floci AWS emulator, Mailpit, stubs)
infra/          Dockerfiles + Terraform modules and AWS environments
render.yaml     Render Blueprint (interview-redis + interview-api)
vercel.json     Vercel build configuration for apps/web
docs/           Architecture docs, ADRs, API specs, and guides
e2e/            Playwright end-to-end suite
```

---

## Deploy your own (Vercel, Render, Neon)

You can deploy an identical `$0/month` instance from this repository:

### 1. Database (Neon Free)
1. Create a free PostgreSQL database in **Neon**.
2. Copy the **Direct** connection string (`postgresql://...` — avoid the pooled `-pooler` host so DDL migrations & advisory locks work reliably).

### 2. Backend + Redis (Render Blueprint)
1. In Render, choose **New → Blueprint** and connect your fork of this repository (uses [`render.yaml`](render.yaml)).
2. Render creates `interview-redis` (Free Key Value) and `interview-api` (Free Docker web service), auto-generates `JWT_SECRET` and `REFRESH_SECRET`, and prompts for:
   - `DATABASE_URL` — your Neon direct Postgres URL (`DB_SSL=require` is pre-set in `render.yaml`)
   - `TOTP_ENCRYPTION_KEY` — 64-char random hex string (`openssl rand -hex 32`)
   - `GEMINI_API_KEY` — from [Google AI Studio](https://aistudio.google.com/)
   - `APP_WEB_URL`, `PUBLIC_API_URL`, `CORS_ORIGINS` — set to your Vercel URL once created (e.g. `https://your-app.vercel.app`)
   - `BOOTSTRAP_ADMIN_EMAIL` — your personal email so signing up automatically promotes you to `ADMIN`
   - Optional SMTP vars (`MAIL_FROM`, `SMTP_HOST`, `SMTP_USER`, `SMTP_PASS`) if you enable `REQUIRE_EMAIL_VERIFICATION=true` or password-reset emails.

### 3. Frontend (Vercel Hobby)
1. Import the repo into Vercel and set:
   - **Root Directory:** `apps/web` (with **Include files outside the root directory** enabled so pnpm workspace packages resolve)
   - **Framework Preset:** Next.js (uses [`vercel.json`](vercel.json))
2. Add environment variables on **Production** (and **Preview**):
   - `API_INTERNAL_URL` = `https://<your-render-service>.onrender.com`
   - `PUBLIC_API_URL` = `/api`
   - `REALTIME_ORIGINS` = `wss://generativelanguage.googleapis.com`
3. After Vercel assigns your production domain (for example `https://your-app.vercel.app`), update `APP_WEB_URL`, `PUBLIC_API_URL`, and `CORS_ORIGINS` on Render to match it.

### 4. First-time admin & invite-only lock
1. Visit `/signup` on your deployed app and register using your `BOOTSTRAP_ADMIN_EMAIL`.
2. Open `/admin/settings` → **Sign-up** ([`settings.tsx`](apps/web/src/components/admin/pages/settings.tsx)):
   - Change **Who can create an account** to **Only people with an allowed email or domain**.
   - Add your friends' exact emails (e.g. `alex@example.org`) or approved domains, then click **Save changes**.

---

## Run locally (Docker Compose)

### Prerequisites
- Docker with Compose v2 (~4 GB RAM)
- Node.js 22 and pnpm 9 (only needed if running host-side lint/typecheck/unit tests)
- Optional: `GEMINI_API_KEY` (or `OPENAI_API_KEY`) for real voice interviews; no keys needed for offline stub mode

### macOS / Linux / WSL (`make`)
```bash
git clone https://github.com/Ayush11221/InterviewWebapp.git
cd InterviewWebapp
make up      # generates deploy/compose/.env and starts web, api, worker, postgres, redis, mailpit, stubs
make demo    # seeds demo accounts and sample interviews (prints the generated password)
```

### Windows PowerShell (Docker Compose)
Generate secrets in `deploy/compose/.env` (for example via Git Bash `./scripts/gen-local-env.sh`), optionally set `GEMINI_API_KEY=...` and `REQUIRE_EMAIL_VERIFICATION=false` in `deploy/compose/.env`, and start the stack:

```powershell
docker compose --env-file deploy/compose/.env -f deploy/compose/compose.yaml up -d --build --wait
```

| Service | Local URL |
|---|---|
| Web App & `/admin` | http://localhost:3550 |
| API Health / Readiness | http://localhost:5046/api/ready |
| Mailpit (captured local emails) | http://localhost:8066 |
| Local Model/Voice Stubs | http://localhost:5139 |

---

## Deploy to AWS (Terraform)

Full AWS ECS Fargate + RDS + ElastiCache + CloudFront + KMS + SES + Secrets Manager Terraform configs are preserved under `infra/terraform`:

```bash
make aws-plan ENV=aws-dev
make aws-deploy ENV=aws-dev
```

See [`docs/guides/deploy-aws.md`](docs/guides/deploy-aws.md) and [`docs/guides/operations.md`](docs/guides/operations.md).

---

## API and configuration

- [REST Contract](docs/api/rest-contract.md) — auth cookies vs `X-Client: native` tokens, pagination, error envelopes, and rate limits.
- [Realtime Protocol](docs/api/realtime.md) — voice transports, turn endpoints, and OpenAI SDP relay.
- [OpenAPI 3.1 Spec](docs/api/openapi.yaml) — generated directly from the Express route files (`pnpm openapi`, checked via `pnpm openapi --check`).
- [Configuration Guide](docs/guides/configuration.md) — environment variables declared in [`apps/api/src/core/config.ts`](apps/api/src/core/config.ts).

---

## Testing

```bash
pnpm lint                   # ESLint across apps and packages
pnpm typecheck              # TypeScript strict checks across workspaces
pnpm test                   # Unit & component tests (API, Web, api-client, UI, Stubs)
make test-integration       # API integration tests against real PostgreSQL + Redis
make e2e                    # Playwright end-to-end + axe accessibility tests
bash scripts/check-sanitization.sh   # Secret, email, and IP leak guard
```

See [`docs/guides/testing.md`](docs/guides/testing.md) for details.

---

## Documentation

| Area | Links |
|---|---|
| **Architecture** | [HLD](docs/architecture/HLD.md) · [LLD](docs/architecture/LLD.md) · [Interview Engine](docs/architecture/interview-engine.md) · [Realtime & Providers](docs/architecture/realtime-and-providers.md) · [Data Model](docs/architecture/data-model.md) · [Quotas](docs/architecture/quotas.md) |
| **Security & ADRs** | [Security Architecture](docs/architecture/security.md) · [Threat Model](docs/architecture/threat-model.md) · [ADRs](docs/architecture/adr) |
| **Guides** | [Quickstart](docs/guides/quickstart-local.md) · [Configuration](docs/guides/configuration.md) · [Providers](docs/guides/providers.md) · [Deploy AWS](docs/guides/deploy-aws.md) · [Operations](docs/guides/operations.md) · [Testing](docs/guides/testing.md) · [Troubleshooting](docs/guides/troubleshooting.md) · [Walkthrough](docs/guides/walkthrough.md) · [Mobile Clients](docs/guides/mobile-clients.md) |

---

## Credits, security, and license

- Based on the open-source **[Euron Open Conversation](LICENSE)** foundation (`Copyright (c) 2026 ENGAGESPHERE TECHNOLOGY PRIVATE LIMITED and the Euron Open Conversation contributors`).
- **Contributing:** [CONTRIBUTING.md](CONTRIBUTING.md) · [CODE_OF_CONDUCT.md](CODE_OF_CONDUCT.md)
- **Security Disclosures:** [SECURITY.md](SECURITY.md)
- **License:** [MIT License](LICENSE)
