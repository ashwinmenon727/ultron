# ULTRON — Personal Autonomous AI (Foundation)

A local-first, modular foundation for your personal AI agent. The **visual design** takes inspiration from Ultron's cinematic machine aesthetic; the product capabilities are built around your requirements: personal assistance, job discovery, email workflows, browser automation, voice/text, persistent memory, offline models and installable modules.

## Current status

This is **Phase 1: the application shell and modular API foundation**. It includes:
- React dashboard with responsive Ultron-inspired styling
- Node/Express API
- Module registry with enabled/disabled state
- System overview and task activity endpoints
- Chat interface connected to the local backend and wired to a local Ollama model (`qwen3:4b` by default)
- Persistent local SQLite memory system (personal profile, multi-session conversations, long-term memories, backup/restore)
- Reasoning & task planning engine (Phase 3): Zod-validated Ollama intent parsing and planning, Prisma SQLite persistence, dependency-ordered execution, BullMQ/Redis background queue with direct path for simple tasks, retries, cancellation, and operator approval gates
- Offline Voice Intelligence System (Phase 4): Python FastAPI service (`faster-whisper` STT + Piper CPU TTS), Node.js WebSocket gateway with streaming sentence-level TTS and barge-in interruption, and React Web Audio API interface (VAD, live waveform, unified text/voice thread)
- ULTRON Module Forge (Phase 5): Dynamic module registry, semver + dependency validation, Zod-validated manifests & per-module config, deny-by-default runtime capability enforcement, update + rollback, health monitoring, isolated Docker test sandbox, and Ollama-driven module generation with owner approval gates
- Autonomous Browser Agent (Phase 6): OpenClaw HMAC control layer, isolated Playwright Chromium sessions, AES-256-GCM encrypted `storageState`, `robots.txt` & CAPTCHA guards, live screenshot telemetry over `/ws/browser`
- Job Application & Cold Email Automation (Phase 7): Multi-source `robots.txt`-compliant job discovery, 0–100 profile-matched scoring, strictly grounded cover letter & cold email generation (zero fabricated claims or emails), fail-closed `OutreachPolicyGate` (suppression list, duplicate guard, daily rate caps, CAN-SPAM/GDPR unsubscribe footer, human approval gate), Playwright form prefill/submission, minimal-scope Gmail REST API v1 integration, BullMQ + Redis 6-queue topology with local fallback, and **Job Center** + **Email Center** React tabs
- Windows Desktop Application (Phase 8): Electron 35 + Electron Builder desktop shell (`desktop/`) with `contextIsolation: true`, `nodeIntegration: false`, `sandbox: true`, Zod-allowlisted IPC channels, Windows System Tray & minimize-to-tray, startup toggle, desktop notifications, auto-updater integration, DPAPI/AES-256-GCM local credential vault, live CPU/RAM/NVIDIA GPU telemetry, persistent task scheduler, and all 11 functional React dashboard sections

Not connected yet: Gmail OAuth requires user credentials (configurable in **Settings** or `server/.env`). Electron `dist:win` NSIS/portable generation depends on GitHub `electron-builder-binaries` CDN availability (`pack` builds `desktop/release/win-unpacked/ULTRON.exe` offline).

## Requirements
- Windows 11
- Node.js 20+ (LTS recommended)
- npm

## Run on Windows
1. Extract this folder.
2. Open it in VS Code.
3. Open Terminal in the project root.
4. Run:

```bash
npm install
npm --prefix server install
npm --prefix client install
npm run dev
```

5. Open the Vite URL printed in the terminal (normally `http://localhost:5173`).
6. API health check: `http://localhost:4100/api/health`.
7. AI runtime status: `http://localhost:4100/api/ai/status`.

## Environment variables (server)
| Variable | Default | Description |
| --- | --- | --- |
| `PORT` | `4100` | Port for the Express API server |
| `CLIENT_ORIGIN` | `http://localhost:5173,http://127.0.0.1:5173` | Comma-separated allowed CORS origins |
| `OLLAMA_BASE_URL` | `http://127.0.0.1:11434` | Base URL for the local Ollama HTTP API |
| `OLLAMA_MODEL` | `qwen3:4b` | Default Ollama model used by `/api/chat` and `/api/ai/status` |
| `OLLAMA_TIMEOUT_MS` | `120000` | Timeout in milliseconds for Ollama `/api/chat` requests |
| `OLLAMA_STATUS_TIMEOUT_MS` | `5000` | Timeout in milliseconds for Ollama status checks (`/api/tags`, `/api/ps`) |
| `MEMORY_DB_PATH` | `server/data/ultron-memory.db` | Local SQLite database file path for persistent memory |
| `DATABASE_URL` | `file:../data/ultron-planner.db` | SQLite database URL for Prisma ORM (Phase 3 plans, steps, attempts, approvals, history) |
| `REDIS_URL` | `redis://127.0.0.1:6379` | Redis URL for BullMQ background task queue |
| `DISABLE_REDIS` | `false` | Set `true` to disable Redis probing and use direct/local fallback execution |
| `VOICE_SERVICE_URL` | `http://127.0.0.1:4200` | Base URL for the Python FastAPI offline voice service |
| `OPENCLAW_AGENT_SECRET` | Ephemeral CSPRNG | Shared HMAC-SHA256 secret for `/api/browser/openclaw/dispatch` |
| `OPENCLAW_GATEWAY_URL` | `(empty)` | Optional external OpenClaw gateway URL (uses built-in Ollama adapter if unset) |
| `BROWSER_AUTH_SECRET` | Ephemeral CSPRNG | Passphrase used to derive AES-256-GCM key for encrypted browser `storageState` |
| `BROWSER_ALLOWED_DOMAINS` | `(empty)` | Comma-separated domain allowlist; unlisted domains require explicit approval |
| `BROWSER_MAX_AUTO_DOWNLOAD_BYTES` | `1048576` | Max auto-download file size (1 MB); larger files require approval |
| `GMAIL_CLIENT_ID` | `(empty)` | Google OAuth 2.0 Client ID (`gmail.send` + `gmail.readonly` scopes only) |
| `GMAIL_CLIENT_SECRET` | `(empty)` | Google OAuth 2.0 Client Secret |
| `GMAIL_REFRESH_TOKEN` | `(empty)` | Offline refresh token obtained via Google OAuth consent flow |
| `GMAIL_SENDER_EMAIL` | `(empty)` | Verified Gmail sender email address |
| `OUTREACH_POSTAL_ADDRESS` | `Operator Local Instance...` | Physical postal/notice line included in CAN-SPAM/GDPR email footer |
| `MAX_DAILY_APPLICATIONS` | `5` | Daily outbound job submission safety cap |
| `MAX_DAILY_EMAILS` | `15` | Daily outbound cold email safety cap |

## Phase 7: Job Application & Cold Email Automation
Safety & compliance architecture:
- **Strict Grounding Guard:** Cover letters and cold emails only cite skills, experience, projects, education, and facts verified in SQLite memory/selected resume. Missing facts are flagged explicitly rather than invented; invented skills or unverified emails fail with `422 GROUNDING_VIOLATION`.
- **Outreach Policy Gate:** Every `JOB_SUBMIT` and `EMAIL_SEND` passes through `OutreachPolicyGate` checking duplicates, suppression list (`email` + `domain`), daily rate limits, CAN-SPAM/GDPR unsubscribe footer, and explicit human `OutreachApproval` (or enabled `AuthorizationRule` meeting score/company/contact requirements).
- **Queue Topology:** Six BullMQ queues (`outreach-discovery`, `outreach-scoring`, `outreach-generation`, `outreach-submission`, `outreach-sending`, `outreach-replies`) automatically degrade cleanly to `LOCAL_FALLBACK` when Redis is offline.
- **Database Seeding:** Run `npx --prefix server prisma db seed` (or `npx prisma db seed` inside `server/`) to populate starter resumes, rules, and example job/company records.

## Phase 6: Autonomous Browser Agent (OpenClaw + Playwright)
Conservative security defaults:
- **Empty domain allowlist by default:** any navigation or download on an unlisted domain pauses for explicit operator approval (add domains via the **Browser Operator** tab or `BROWSER_ALLOWED_DOMAINS`).
- **Isolated Chromium profiles:** each session creates a fresh directory under `server/data/browser-profiles/<sessionId>/` and never accesses personal browser profiles.
- **Encrypted session state:** Playwright `storageState` is encrypted with AES-256-GCM in SQLite and never returned by APIs or sent to Ollama.
- **`robots.txt` & CAPTCHA enforcement:** disallowed paths are refused (`BLOCKED`), and CAPTCHAs pause the task (`PAUSED_CAPTCHA`) with a screenshot rather than attempting bypasses.

## Phase 4: Offline Voice Service Setup (Windows)

1. Create the Python 3.11+ virtual environment and install dependencies:
```bash
cd voice-service
python -m venv .venv
.venv\Scripts\pip install -r requirements.txt
```

2. Pre-download offline models (once, while connected; runtime uses local files only):
```bash
# Piper English voice (CPU)
.venv\Scripts\python -m piper.download_voices en_US-lessac-medium --download-dir models\piper

# faster-whisper lightweight base model (int8)
.venv\Scripts\python -c "from faster_whisper import WhisperModel; WhisperModel('base', device='cpu', compute_type='int8', download_root='models/whisper')"
```

3. Run the services (three terminals, or `npm run dev:all` from root):
```bash
# Terminal 1: Python FastAPI voice service (port 4200)
voice-service\.venv\Scripts\python -m uvicorn app.main:app --app-dir voice-service --host 127.0.0.1 --port 4200

# Terminal 2: Node.js + Express + WebSocket gateway (port 4100)
npm --prefix server run dev

# Terminal 3: React + Vite UI (port 5173)
npm --prefix client run dev
```

## WebSocket Voice Protocol (`/ws/voice`)
- Browser -> Gateway:
  - `config`: `{ type: "config", sessionId, whisperModel, voiceModel, speechRate, volume }`
  - `audio_start`: `{ type: "audio_start", sampleRate: 16000, channels: 1, format: "pcm_s16le" }`
  - `audio_chunk`: `{ type: "audio_chunk", data: "<base64 pcm_s16le>" }` (or binary PCM frame)
  - `audio_end`: `{ type: "audio_end" }`
  - `text_input`: `{ type: "text_input", message, sessionId, speakReply }`
  - `interrupt`: `{ type: "interrupt", nextState }`
- Gateway -> Browser:
  - `state`: `{ type: "state", state: "IDLE" | "LISTENING" | "PROCESSING" | "SPEAKING" }`
  - `transcript`: `{ type: "transcript", text, language, sessionId }`
  - `assistant_token`: `{ type: "assistant_token", token, sessionId }`
  - `assistant_message`: `{ type: "assistant_message", text, sessionId, source }`
  - `tts_chunk`: `{ type: "tts_chunk", data: "<base64 pcm_s16le>", sampleRate, channels }`
  - `tts_end`: `{ type: "tts_end", interrupted }`
  - `history_sync`: `{ type: "history_sync", sessionId, messages }`

## Phase 5: Module Forge & Adding a Module Manually

Each module declares a Zod-validated `manifest.json` (`id`, `name`, `description`, `version`, `dependencies`, `permissions`, `entryPoint`, `configSchema`, `healthCheck`) and exports `healthCheck(ctx)` and `execute(ctx, input)` in JavaScript ESM.

To add a module manually without rebuilding ULTRON:
1. Create `server/modules-store/<module-id>/` containing `manifest.json` and `index.js` (or POST `{ manifest, sourceCode }` to `/api/forge/modules/install`).
2. Trigger discovery via `POST /api/forge/modules/discover` (or restart the server).
3. Review and grant permissions via the **Module Forge** tab (permissions are **deny-by-default** and enforced at runtime by `createScopedRuntimeContext`), configure settings, and activate.

**Sandbox choice:** Forge Step 5 defaults to `MODULE_SANDBOX_MODE=docker` using `server/src/modules/sandbox/Dockerfile.module-sandbox` (`--network=none --read-only --cap-drop=ALL --security-opt=no-new-privileges`). When Docker Desktop is not running locally, set `MODULE_SANDBOX_MODE=node-restricted` to run isolated module tests under Node.js `--permission` with stripped environment variables and scoped filesystem paths.

## Running tests
```bash
# Python voice service tests (Pytest)
voice-service\.venv\Scripts\python -m pytest voice-service\tests -v

# Node.js Phase 2, Phase 3, Phase 5 & Phase 6 tests
cd server
npm test                  # runs Vitest (Phases 3, 5, 6) and node:test (Phase 2 memory)
npm run test:phase3       # runs Vitest suites only
npm run test:browser:pw   # runs Playwright Test browser flows & React UI E2E
npm run test:e2e:phase3   # live Ollama Qwen3 4B worked-example E2E
```
From the project root:
```bash
npm --prefix client run build
```

## Project structure

```text
ultron-personal-ai/
├── client/                 # React + Vite dashboard
│   └── src/
│       ├── components/
│       ├── styles/
│       ├── App.jsx
│       └── main.jsx
├── server/                 # Express API, WebSocket gateway, AI client, SQLite memory, Prisma planner
│   └── src/
│       ├── ai/
│       ├── memory/
│       ├── modules/
│       ├── planning/
│       ├── routes/
│       ├── voice/
│       ├── app.js
│       └── index.js
├── voice-service/          # Python FastAPI offline voice service (faster-whisper + Piper)
│   ├── app/
│   ├── models/
│   └── tests/
└── README.md
```

## Safety model (planned and intentional)
- Read-only research can be automated within configured limits.
- Sending emails, submitting job applications, account changes, purchases and other consequential external actions require explicit approval unless a narrowly scoped standing authorization is configured.
- Credentials belong in environment variables or an OS credential store, never source code or browser-visible frontend code.
- New modules must declare permissions and be tested in isolation before activation.

## Phase 8: Windows Electron Desktop Shell

### Development Launch
```powershell
npm install
npm --prefix server install
npm --prefix client install
npm --prefix desktop install
npm run build
npm run dev:desktop
```

### Custom `"Ultron"` Wake Word
- **Default Runtime:** `voice-service/app/wakeword.py` uses `openwakeword` ONNX speech embeddings (`melspectrogram.onnx` + `embedding_model.onnx`, CPU-only, zero continuous Whisper transcription) matched against Piper-synthesized and user-enrolled `"Ultron"` / `"Hey Ultron"` templates (`models/wakeword/ultron_templates.npz`). You can enroll your own voice via `POST /api/voice/wakeword/enroll` with PCM16 audio.
- **Optional Custom `.onnx` Classifier Training:** To train a dedicated binary `ultron.onnx` classifier with `openwakeword.train`, generate synthetic positive/negative clips via `python -m openwakeword.train --training_config ultron.yml`, export `ultron.onnx`, and drop it into `voice-service/models/wakeword/ultron.onnx` (detected automatically on startup).

### Packaged Windows Build
```powershell
# Build unpacked runnable Windows app (desktop/release/win-unpacked/ULTRON.exe)
npm --prefix desktop run pack

# Build NSIS installer & portable executable (requires internet access to electron-builder binaries CDN)
npm run dist:win
```

Do not put API keys, passwords, cookies or session exports in this repository.
