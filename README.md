# gemini-platform-bridge (`gpb`)

[![npm version](https://img.shields.io/npm/v/gemini-platform-bridge?style=for-the-badge)](https://www.npmjs.com/package/gemini-platform-bridge)
[![CI](https://img.shields.io/github/actions/workflow/status/mincasurong/gemini-platform-bridge/ci.yml?branch=main&style=for-the-badge&label=CI)](https://github.com/mincasurong/gemini-platform-bridge/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg?style=for-the-badge)](https://opensource.org/licenses/MIT)
[![Node.js >= 20](https://img.shields.io/badge/node-%3E%3D20-brightgreen?style=for-the-badge)](https://nodejs.org/)

![gemini-platform-bridge: Connect Every Open Harness to Vertex AI & Gemini Platform](https://raw.githubusercontent.com/mincasurong/gemini-platform-bridge/main/docs/social-card.png)

> **Independent Open-Source Project (BYO Google Cloud):** `gemini-platform-bridge` (`gpb`) is an independent, community-maintained MIT router for Google Cloud's **[Gemini platform](https://docs.cloud.google.com/gemini/platform/name-changes)** *(previously Gemini Enterprise Agent Platform and Vertex AI)*. Every user authenticates strictly to their own Google Cloud project and billing account via official Google Cloud IAM (`*.aiplatform.googleapis.com`). Not affiliated with or endorsed by Google LLC, Anthropic, OpenAI, or Meta.

```bash
# Install globally as CLI (`gemini-platform-bridge` / `gpb`)
npm install -g gemini-platform-bridge
gpb serve --project your-gcp-project-id --location global --auth adc

# Or install directly as a native Pi package
pi install npm:gemini-platform-bridge
```

Connect **Pi**, **Claude Code**, **Codex**, **OpenCode**, **OMO**, **Hermes**, **Cline**, **Roo**, and any **OpenAI**, **Anthropic**, or **Gemini** SDK (Python / TypeScript / Go / Rust) to your own **Google Cloud Gemini platform** project with fail-closed IAM authentication (`adc` | `impersonate` | `sa-key`), regional data residency (`global`, `us`, `eu`, or regional), prompt cache TTL controls, request correlation (`X-Request-Id`), usage attribution tracking IDs, live Model garden discovery, and Gemini / Imagen image generation.

---

## Architecture

![gemini-platform-bridge local loopback architecture](https://raw.githubusercontent.com/mincasurong/gemini-platform-bridge/main/docs/architecture.svg)

<details>
<summary>Interactive Mermaid.js Architecture Diagram (GitHub)</summary>

```mermaid
flowchart TB
    subgraph Clients["Coding Harnesses & SDKs"]
        direction LR
        C1["Pi Native Extension<br/>(/gcp-setup • refreshModels)"]
        C2["Claude Code<br/>Anthropic SDK"]
        C3["Codex / OpenCode / OMO<br/>Hermes / Cline / Roo"]
        C4["OpenAI / Gemini SDKs<br/>(Python, TS, Go, Rust)"]
    end

    subgraph Bridge["gemini-platform-bridge (127.0.0.1 Loopback Router)"]
        direction TB
        AuthGate["Loopback Auth & Correlation Gate<br/>CSPRNG gpb_* token (crypto.timingSafeEqual) • X-Request-Id • 25 MB cap"]

        subgraph Adapters["Wire Protocol Adapters"]
            direction LR
            A1["OpenAI Adapter<br/>/v1/chat/completions<br/>/v1/responses<br/>/v1/images/generations<br/>/v1/models"]
            A2["Anthropic Adapter<br/>/v1/messages<br/>5m / 1h / off cache TTL<br/>Claude & Gemini SSE"]
            A3["Gemini Developer Adapter<br/>/v1 & /v1beta/models/*<br/>:generateContent<br/>:streamGenerateContent"]
        end

        subgraph Core["Core Fail-Closed Security & Reliability Engine"]
            direction LR
            E1["Strict Validation & SSRF Guard<br/>URL.hostname allowlist<br/>(*.aiplatform.googleapis.com)"]
            E2["Fail-Closed 3-Mode IAM Auth<br/>adc | impersonate | sa-key<br/>SHA-256 pool • Zero env mutation"]
            E3["Resilience & Hygiene<br/>429/503 full-jitter backoff<br/>Turn merger • Schema sanitizer<br/>DLP secret redaction"]
        end

        AuthGate --> A1 & A2 & A3
        A1 & A2 & A3 --> E1 & E2 & E3
    end

    subgraph GCP["Google Cloud Gemini Platform (BYO GCP Project & Billing)"]
        direction LR
        G1["Gemini platform API<br/>aiplatform.googleapis.com<br/>(global | us | eu | regional)"]
        G2["Model garden & Live Discovery<br/>Gemini • Imagen • Claude • Llama<br/>+ ~/.gemini-platform-bridge/models.json"]
        G3["Enterprise Governance<br/>IAM • x-goog-user-project<br/>VPC Service Controls • Model Armor"]
    end

    Clients -->|"http://127.0.0.1:<port><br/>Bearer / x-api-key / x-goog-api-key"| AuthGate
    Core -->|"HTTPS + OAuth2 Bearer<br/>x-goog-user-project • x-goog-api-client"| G1
    G1 --- G2
    G1 --- G3
```

</details>

---

## Why Engineers Choose `gemini-platform-bridge`

- **Built for Google Cloud Pay-as-you-go & 90% Context-Cache Savings**: Start immediately on standard **Pay-as-you-go** GCP billing with zero upfront Provisioned Throughput commitment. Automatically caches large repeated system instructions and tool schemas (`>= 2,048` tokens) via official Gemini platform **`cachedContents`** (up to **90% input token savings**), implements **truncated exponential backoff with full jitter** + **adaptive multi-pool circuit breaking** (`--fallback-models`) on transient `429 RESOURCE_EXHAUSTED` / `503` bursts, and exposes live token/cost-savings & `RSI-Galaxy` `Fixed Main Loop` telemetry on **`GET /v1/usage`** and **`gpb doctor`**.
- **Automatic Model Cards & Frontier Model Support (Zero Hardcoding)**: Ships curated **public GA** model cards out of the box and automatically discovers every additional GA, preview, or frontier multimodal Model garden model enabled on your own GCP project via **`gpb models --discover`**, **`gpb serve --discover-models`**, Pi's native **`refreshModels`**, and user-local **`~/.gemini-platform-bridge/models.json`**.
- **Fail-Closed 3-Mode Explicit Auth (`adc` | `impersonate` | `sa-key`)**: Choose your exact credential strategy. If the selected mode fails or its credential source is missing, requests stop immediately with a remediation hint — never silently falling back to an unintended Google account.
- **Zero Credential Env Leakage**: Credentials are loaded in memory via `google-auth-library` with a SHA-256 cached token pool. `process.env.GOOGLE_APPLICATION_CREDENTIALS` is never mutated, so child shells spawned by coding agents never inherit credential paths.
- **Multi-Agent Protocol Fidelity**:
  - Merges consecutive same-role tool turns (`role: "tool"`) to satisfy Gemini's strict `user`/`model` alternation on parallel tool calls.
  - Sanitizes JSON Schema meta-keywords (`$schema`, `$id`, `$defs`, `additionalProperties`, nullable type arrays) for Gemini `v1` `functionDeclarations`.
  - Streams OpenAI deltas (with initial `role: "assistant"` + sticky `tool_calls` finish reason) and Anthropic SSE events (`thinking_delta`, `text_delta`, `input_json_delta`, accurate `stop_reason`).
- **Observability Without Data Leakage**: Every request carries an `X-Request-Id` correlation header, and optional structured stderr JSON logging (`--log-level info`) records latency, status, route, and retry attempts without ever logging prompts, completions, or credentials.
- **Minimal Supply Chain**: Single runtime dependency (`google-auth-library`), zero telemetry, `npm audit` = **0 vulnerabilities**.

---

## Official Google Cloud Naming Alignment

Per Google Cloud's [Name changes from previous versions](https://docs.cloud.google.com/gemini/platform/name-changes), this project follows current official **Gemini platform** terminology:

| Previous Vertex AI Name | Intermediate Name | Current Official Name |
| :--- | :--- | :--- |
| Vertex AI Platform | Gemini Enterprise Agent Platform | **Gemini platform** |
| Generative AI on Vertex AI | Generative AI on Gemini Enterprise Agent Platform | **Generative AI on the Gemini platform** |
| Vertex AI API | Gemini Enterprise Agent Platform API | **Gemini platform API** (`aiplatform.googleapis.com`) |
| Vertex AI Model Garden | Gemini Enterprise Agent Platform Model Garden | **Model garden** |
| Vertex AI MaaS (Model as a Service) | Model as a Service on Gemini Enterprise Agent Platform | **Model as a Service on the Gemini platform** |
| Vertex AI Studio | Agent Studio on Gemini Enterprise Agent Platform | **Studio** |
| Vertex AI Agent Engine | Agent Runtime on Gemini Enterprise Agent Platform | **Agent runtime** |
| Vertex AI Inference | Gemini Enterprise Agent Platform Inference | **Inference in Gemini** |
| Gemini / Imagen on Vertex AI | [Model Name] on Gemini Enterprise Agent Platform | **[Model Name] on the Gemini platform** |
| Claude / Llama on Vertex AI | [Model Name], available on Gemini Enterprise Agent Platform | **[Model Name], available on the Gemini platform** |

---

## Supported Protocols & Loopback Routes

All API routes require the per-session ephemeral token (`gpb_...`) via `Authorization: Bearer`, `x-api-key`, or `x-goog-api-key`:

| Local Loopback Route (`127.0.0.1`) | Wire Protocol | Target Harnesses / SDKs | Official Gemini Platform Upstream |
| :--- | :--- | :--- | :--- |
| `POST /v1/chat/completions` | OpenAI Chat Completions (SSE + JSON) | Pi, OpenCode, OMO, Hermes, Cline, Roo, OpenAI SDK | `:generateContent`, `:streamGenerateContent`, or OpenAI MaaS |
| `POST /v1/responses` | OpenAI Responses API (SSE + JSON, tool calls) | OpenAI Codex CLI, modern OpenAI SDKs | `:generateContent`, `:streamGenerateContent` |
| `POST /v1/images/generations` | OpenAI Images API | Any OpenAI image client | Imagen `:predict` & Gemini native image `:generateContent` |
| `GET /v1/models` | OpenAI Models List | All OpenAI-compatible harnesses | Merged public GA + user-local catalog |
| `POST /v1/messages` | Anthropic Messages API (SSE + JSON, `5m`/`1h`/`off` cache TTL) | Claude Code, Anthropic SDK | Anthropic `:rawPredict` / `:streamRawPredict` or Gemini translation |
| `POST /v1/models/:model:generateContent`<br>`POST /v1beta/models/:model:generateContent`<br>`POST /v1/models/:model:streamGenerateContent`<br>`POST /v1beta/models/:model:streamGenerateContent` | Gemini Developer API | `@google/genai`, `google-genai`, Gemini SDKs | `:generateContent` / `:streamGenerateContent?alt=sse` |
| `GET /v1/usage` | Token, 90% Cache-Savings & Circuit-Breaker Telemetry | SWE / MLE / FinOps dashboards & `gpb doctor` | Local `cachedContents` + multi-pool circuit state |
| `GET /health` | Liveness probe (zero secrets exposed) | Local scripts & health checks | Local loopback health status |

---

## Model Cards: Public GA Catalog + Live Frontier Discovery

`gemini-platform-bridge` keeps your model cards clean, accurate, and future-proof across three layered sources (**user-local > public GA > live discovered**):

1. **Built-In Public GA Model Cards**: Verified context windows, modalities, and reasoning metadata for publicly documented GA models on the **Gemini platform** and **Model garden**.
2. **Live Model Garden Auto-Discovery (`gpb models --discover` / Pi `refreshModels`)**: Queries your own GCP project's official `v1beta1/publishers/{publisher}/models` endpoint at runtime so any newly released, frontier, multimodal (text, image, audio, video), or organization-enabled preview models appear automatically as model cards without waiting for a package update.
3. **User-Local Registry & Dynamic Pass-Through (`~/.gemini-platform-bridge/models.json`)**: Pin custom, preview, or fine-tuned model IDs strictly on your local machine — never committed to git or published.

| Model ID | Publisher | Upstream Protocol | Modalities | Reasoning | Context Window |
| :--- | :--- | :--- | :--- | :---: | ---: |
| `gemini-2.5-pro` | `google` | Gemini | Text, Image, Audio, Video | Yes | 1,048,576 |
| `gemini-2.5-flash` | `google` | Gemini | Text, Image, Audio, Video | Yes | 1,048,576 |
| `gemini-2.5-flash-lite` | `google` | Gemini | Text, Image, Audio, Video | Yes | 1,048,576 |
| `gemini-2.0-flash` | `google` | Gemini | Text, Image, Audio, Video | No | 1,048,576 |
| `gemini-2.5-flash-image` | `google` | Gemini (Image + Text) | Text, Image -> Image | No | 32,768 |
| `imagen-3.0-generate-002` | `google` | Imagen `:predict` | Text -> Image | No | 4,096 |
| `imagen-3.0-fast-generate-001` | `google` | Imagen `:predict` | Text -> Image | No | 4,096 |
| `claude-sonnet-4@20250514` | `anthropic` | Anthropic `:rawPredict` | Text, Image | Yes | 200,000 |
| `claude-3-7-sonnet@20250219` | `anthropic` | Anthropic `:rawPredict` | Text, Image | Yes | 200,000 |
| `claude-3-5-haiku@20241022` | `anthropic` | Anthropic `:rawPredict` | Text, Image | No | 200,000 |
| `meta/llama-3.3-70b-instruct-maas` | `meta` | OpenAI MaaS | Text | No | 128,000 |

### Live Model Garden Auto-Discovery & Custom Local Models

Every user's GCP project can discover all Model garden models enabled on their project dynamically at runtime (via the official `v1beta1/publishers/{publisher}/models` API) without hardcoding private or preview identifiers in this repository:

```bash
# Discover live Model garden models accessible to your GCP project
gpb models --discover --project your-gcp-project-id --location global

# Pre-populate GET /v1/models on the loopback router with live discovered models
gpb serve --project your-gcp-project-id --discover-models
```

In **Pi**, the native extension implements Pi's `refreshModels` hook and also supports on-demand discovery via `/gcp-setup --discover`.

You can also pin or override custom, preview, or fine-tuned models locally in `~/.gemini-platform-bridge/models.json` (precedence: **user-local > public GA > live discovered**):

```json
{
  "models": [
    {
      "id": "custom-org-model",
      "name": "Custom Org Model",
      "publisher": "google",
      "protocol": "gemini",
      "modalities": ["text", "image"],
      "reasoning": true,
      "contextWindow": 1048576,
      "maxOutputTokens": 65536
    }
  ]
}
```

Inspect the merged catalog at any time with `gpb models`.

---

## Setup & Authentication

### Requirements

- Node.js `>= 20.0.0`
- A Google Cloud project with the **Gemini platform API** (`aiplatform.googleapis.com`) enabled
- Target models enabled in **Model garden** for your selected location (`global`, `us`, `eu`, or regional)
- `gcloud` CLI installed when using `adc` or `impersonate`

### 1. Choose an Authentication Mode (Fail-Closed)

1. **`impersonate` — Service Account Impersonation *(Recommended for SWE/MLE workstations: least privilege, zero static private keys on disk)***
   ```bash
   # Print step-by-step gcloud IAM setup commands for your project
   gpb init-sa --project your-gcp-project-id
   ```
   Grants `roles/aiplatform.user` to a dedicated runtime Service Account and `roles/iam.serviceAccountTokenCreator` to your developer identity.

2. **`adc` — Application Default Credentials (or GCE/GKE/Cloud Run Workload Identity)**
   ```bash
   gcloud auth application-default login
   gcloud config set project your-gcp-project-id
   ```

3. **`sa-key` — Explicit Service Account JSON Key**
   ```bash
   gpb serve --project your-gcp-project-id --auth sa-key --sa-key /path/to/service-account.json
   ```
   Strictly validates `type === "service_account"` and loads credentials in memory without setting `GOOGLE_APPLICATION_CREDENTIALS`.

### 2. Verify & Start the Router

```bash
# Check project, endpoint host, and live OAuth token acquisition
gpb doctor --project your-gcp-project-id --location global --auth adc

# Start the hardened 127.0.0.1 loopback router with structured stderr logs
gpb serve \
  --project your-gcp-project-id \
  --location eu \
  --auth impersonate \
  --impersonate-sa gemini-runner@your-gcp-project-id.iam.gserviceaccount.com \
  --cache-ttl 1h \
  --tracking-id team-ml-platform \
  --log-level info
```

---

## Using with Pi (`/gcp-setup`)

Install as a native Pi package:

```bash
pi install npm:gemini-platform-bridge
```

Inside Pi, run `/gcp-setup` (or `/setup-gemini-platform`) to view and update active settings interactively:

```text
Google Cloud Gemini platform configuration:
  Project:     your-gcp-project-id
  Location:    eu (global | us | eu | regional)
  Auth Mode:   impersonate (fail-closed)
  Target SA:   gemini-runner@your-gcp-project-id.iam.gserviceaccount.com
  Cache TTL:   1h
  Tracking ID: eng-team-alpha
```

Or pass flags directly to skip the interactive menu:

```text
/gcp-setup --project your-gcp-project-id --location eu --auth impersonate --impersonate-sa gemini-runner@your-gcp-project-id.iam.gserviceaccount.com --cache-ttl 1h --tracking-id eng-team-alpha
/gcp-setup --discover
/gcp-setup --location global --cache-ttl off --tracking-id off
/gcp-setup --reset
```

Settings persist to `~/.gemini-platform-bridge/config.json` (`0600` permissions on POSIX).

---

## Harness Setup & Copy-Paste Quickstarts

Start the hardened loopback router once (or let the native Pi extension start it automatically):

```bash
gpb serve \
  --project your-gcp-project-id \
  --location global \
  --auth impersonate \
  --impersonate-sa gemini-runner@your-gcp-project-id.iam.gserviceaccount.com \
  --cache-ttl 1h \
  --fallback-models gemini-2.5-flash,gemini-2.5-flash-lite \
  --tracking-id team-eng
```

You can also print any config dynamically via `gpb setup <pi|hermes|opencode|omo|claude-code|cline|codex|roo>`.

### 1. Pi (Native Extension)

```bash
pi install npm:gemini-platform-bridge
```

Inside Pi, configure interactively with `/gcp-setup` or pass flags directly:

```text
/gcp-setup --project your-gcp-project-id --location eu --auth impersonate --impersonate-sa gemini-runner@your-gcp-project-id.iam.gserviceaccount.com --cache-ttl 1h --fallback-models gemini-2.5-flash,gemini-2.5-flash-lite --tracking-id eng-team-alpha
/gcp-setup --discover
```

### 2. Hermes Agent

Add to `~/.hermes/config.yaml`:

```yaml
model:
  provider: openai-compatible
  base_url: "http://127.0.0.1:8787/v1"
  api_key_env: GPB_API_KEY
  default: gemini-2.5-pro
  fast: gemini-2.5-flash
```

```bash
export GPB_API_KEY="<GPB_SESSION_TOKEN>"
```

### 3. OpenCode

Add to `~/.config/opencode/opencode.json`:

```json
{
  "provider": {
    "gemini-platform": {
      "npm": "@ai-sdk/openai-compatible",
      "name": "Gemini platform (gpb)",
      "options": {
        "baseURL": "http://127.0.0.1:8787/v1",
        "apiKey": "{env:GPB_API_KEY}"
      },
      "models": {
        "gemini-2.5-pro": { "name": "Gemini 2.5 Pro" },
        "gemini-2.5-flash": { "name": "Gemini 2.5 Flash" },
        "gemini-2.5-flash-lite": { "name": "Gemini 2.5 Flash-Lite" }
      }
    }
  }
}
```

```bash
export GPB_API_KEY="<GPB_SESSION_TOKEN>"
```

### 4. OMO (Oh-My-OpenCode)

Add to `~/.config/opencode/oh-my-opencode.json`:

```json
{
  "providers": {
    "gemini-platform": {
      "baseURL": "http://127.0.0.1:8787/v1",
      "apiKeyEnv": "GPB_API_KEY"
    }
  },
  "agents": {
    "orchestrator": { "model": "gemini-platform/gemini-2.5-pro" },
    "worker": { "model": "gemini-platform/gemini-2.5-flash" },
    "fast": { "model": "gemini-platform/gemini-2.5-flash-lite" }
  }
}
```

```bash
export GPB_API_KEY="<GPB_SESSION_TOKEN>"
```

### 5. Claude Code

Export environment variables (or add them under `env` in `~/.claude/settings.json`):

```bash
export ANTHROPIC_BASE_URL="http://127.0.0.1:8787"
export ANTHROPIC_AUTH_TOKEN="<GPB_SESSION_TOKEN>"
export ANTHROPIC_MODEL="claude-sonnet-4@20250514"
```

*(Set `ANTHROPIC_MODEL="gemini-2.5-pro"` to translate Claude Code Messages traffic onto Gemini automatically.)*

### 6. OpenAI Codex CLI

Add to `~/.codex/config.toml`:

```toml
model = "gemini-2.5-pro"
model_provider = "gemini-platform"

[model_providers.gemini-platform]
name = "Google Cloud Gemini platform (via gpb)"
base_url = "http://127.0.0.1:8787/v1"
env_key = "GPB_API_KEY"
wire_api = "responses"
```

```bash
export GPB_API_KEY="<GPB_SESSION_TOKEN>"
```

### 7. Cline (VS Code)

Open **Cline Settings -> API Configuration**, select **OpenAI Compatible**, and paste:

```json
{
  "apiProvider": "openai",
  "openAiBaseUrl": "http://127.0.0.1:8787/v1",
  "openAiApiKey": "<GPB_SESSION_TOKEN>",
  "openAiModelId": "gemini-2.5-pro"
}
```

### 8. Roo Code (VS Code)

Open **Roo Code -> Provider Profile**, select **OpenAI Compatible**, and paste:

```json
{
  "apiProvider": "openai",
  "openAiBaseUrl": "http://127.0.0.1:8787/v1",
  "openAiApiKey": "<GPB_SESSION_TOKEN>",
  "openAiModelId": "gemini-2.5-pro"
}
```

### Python & Programmatic Node.js Examples

Ready-to-run examples for ML evaluation loops, agent frameworks, and internal tools live in [`examples/`](./examples/):

- [`examples/openai-python.py`](./examples/openai-python.py) — Calling `gemini-2.5-flash` via the official `openai` Python SDK with `x-request-id` correlation.
- [`examples/anthropic-python.py`](./examples/anthropic-python.py) — Calling Model garden Claude or Gemini via the official `anthropic` Python SDK with EU residency & `1h` prompt caching.
- [`examples/programmatic-node.mjs`](./examples/programmatic-node.mjs) — Embedding `startBridgeServer` + `createLogger` inside Node.js/TypeScript evaluation harnesses on an ephemeral `127.0.0.1` port.

---

## Benchmarks & Cross-Protocol Conformance

Reproduce locally anytime with `npm run benchmark` (zero network calls, deterministic mocked upstream):

### Local Adapter Translation Overhead (1,000 iterations)

| Adapter Path | P50 | P95 | P99 | Gate (`< 2ms`) |
| :--- | ---: | ---: | ---: | :---: |
| `openAiRoundTrip` (Chat Req + Res) | `0.015 ms` | `0.032 ms` | `0.062 ms` | PASS |
| `openAiStreamDelta` (3 SSE chunks) | `0.006 ms` | `0.013 ms` | `0.043 ms` | PASS |
| `responsesRoundTrip` (Responses API) | `0.025 ms` | `0.047 ms` | `0.134 ms` | PASS |
| `anthropicToGemini` (cache TTL + translate) | `0.018 ms` | `0.024 ms` | `0.056 ms` | PASS |
| `anthropicStreamSse` (`thinking` + `text` + `tool_use`) | `0.026 ms` | `0.043 ms` | `0.126 ms` | PASS |

### Streaming SSE Tool-Call Conformance (`127.0.0.1` Loopback)

- **`/v1/chat/completions`**: `delta.role: "assistant"`, `reasoning_content`, `delta.tool_calls`, sticky `finish_reason: "tool_calls"`, and `[DONE]` — **PASS**
- **`/v1/responses`**: `response.created`, `response.output_text.delta`, and `response.completed` with `function_call` output item — **PASS**
- **`/v1/messages`**: `message_start`, `thinking_delta`, `text_delta`, `input_json_delta`, `stop_reason: "tool_use"`, and `message_stop` — **PASS**
- **`/v1beta/models/:model:streamGenerateContent`**: Raw SSE chunk forwarding preserving `functionCall` and `finishReason: "STOP"` — **PASS**

### `cachedContents` Hit-Rate Cost Curve (`gemini-2.5-pro`, 20 turns, 10k prefix + 500 dynamic tok/turn)

| Cache Hit Rate | Unoptimized Input | Actual Input | Saved USD | Effective Input Savings |
| :---: | ---: | ---: | ---: | ---: |
| `0%` | `$0.2625` | `$0.2625` | `$0.0000` | `0.0%` |
| `25%` | `$0.2625` | `$0.2062` | `$0.0563` | `21.4%` |
| `50%` | `$0.2625` | `$0.1500` | `$0.1125` | `42.9%` |
| `75%` | `$0.2625` | `$0.0938` | `$0.1688` | `64.3%` |
| `90%` | `$0.2625` | `$0.0600` | `$0.2025` | `77.1%` |
| `95%` | `$0.2625` | `$0.0488` | `$0.2137` | `81.4%` |
| `100%` | `$0.2625` | `$0.0375` | `$0.2250` | `85.7%` |

---

## Enterprise & ML Engineering Patterns

- **Google Cloud Pay-as-you-go Ready**: Run coding agents and batch ML evaluations on standard **Pay-as-you-go** billing without Provisioned Throughput lock-in. Built-in truncated exponential backoff + full jitter handles transient Pay-as-you-go `429 RESOURCE_EXHAUSTED` spikes automatically while honoring `Retry-After`.
- **Data Residency & Compliance**: Set `--location eu` or a specific region (`europe-west4`, `us-central1`, `asia-northeast3`) to pin inference traffic to `<location>-aiplatform.googleapis.com`. Compatible with **Google Cloud VPC Service Controls** and **Model Armor** policies attached to your GCP project.
- **Cost & Quota Attribution**: Requests automatically send `x-goog-user-project` for quota/billing project attribution and `x-goog-api-client: gemini-platform-bridge/<ver> gpb-track/<trackingId>` when `--tracking-id` is set.
- **Prompt Caching**: Control Anthropic prompt caching across teams via `--cache-ttl 5m | 1h | off` without rewriting client prompts.
- **CI / Automated Benchmarking**: Use `gpb serve --port 0 --json` to spin up an isolated loopback router on an OS-assigned port and parse `{ baseUrl, bearerToken }` cleanly from stdout while structured diagnostics flow to stderr (`--log-level info`).

---

## Configuration & Environment Variables

Configuration precedence is strictly: **CLI / `/gcp-setup` flags > Environment variables > `~/.gemini-platform-bridge/config.json` > Safe defaults**. See [`.env.example`](./.env.example).

| Environment Variable | CLI Flag | Description | Default |
| :--- | :--- | :--- | :--- |
| `GOOGLE_CLOUD_PROJECT` *(or `GCP_PROJECT`, `GPB_PROJECT_ID`)* | `--project` | Target Google Cloud project ID | Saved config |
| `GOOGLE_CLOUD_LOCATION` *(or `GPB_LOCATION`)* | `--location` | `global`, `us`, `eu`, `asia`, or regional (e.g. `us-central1`, `europe-west4`) | `global` |
| `GPB_AUTH_MODE` | `--auth` | Fail-closed auth mode: `adc`, `impersonate`, or `sa-key` | `adc` |
| `GPB_IMPERSONATE_SA` | `--impersonate-sa` | Target `*.gserviceaccount.com` principal for `impersonate` mode | None |
| `GPB_SA_KEY_PATH` | `--sa-key` | Path to Service Account JSON key for `sa-key` mode | None |
| `GPB_CACHE_TTL` | `--cache-ttl` | Anthropic prompt cache TTL: `5m`, `1h`, or `off` | `5m` |
| `GPB_TRACKING_ID` | `--tracking-id` | Optional Usage Attribution Tracking ID (`x-goog-api-client`) | None |
| `GPB_PORT` | `--port` | Local loopback port on `127.0.0.1` | `8787` |
| `GPB_LOG_LEVEL` | `--log-level` | Structured DLP-safe stderr logs: `silent`, `error`, `info`, `debug` | `error` |
| `GPB_CONFIG_DIR` | — | Override directory for `config.json` and `models.json` | `~/.gemini-platform-bridge` |

---

## CLI Reference

```bash
gpb serve [--discover-models] [options]   # Start hardened 127.0.0.1 loopback router
gpb setup <harness> [options]             # Print setup config for pi, claude-code, codex, opencode, omo, hermes, cline, roo
gpb doctor [options]                      # Verify GCP project, endpoint host, and fail-closed OAuth token acquisition
gpb init-sa --project <id>                # Print least-privilege Service Account Impersonation gcloud commands
gpb models [--discover] [--json]          # List merged public GA + live discovered + user-local catalog
```

---

## Troubleshooting

- **HTTP `404 NOT_FOUND` on a model**: Ensure `aiplatform.googleapis.com` is enabled on your target `--project`, the model is enabled in **Model garden**, and `--location` supports that model (e.g. `global` vs `us-central1` vs `eu`).
- **`[auth:impersonate]` fails with permission denied**: Verify your source ADC identity has `roles/iam.serviceAccountTokenCreator` on the target Service Account (`gpb init-sa --project your-gcp-project-id`). By design, `impersonate` mode never falls back to un-impersonated ADC.
- **HTTP `429 RESOURCE_EXHAUSTED` / `503`**: `gemini-platform-bridge` automatically retries transient 429/503 responses using truncated exponential backoff with full jitter and honors upstream `Retry-After` headers. Enable `--log-level info` to inspect retry timings and `X-Request-Id` correlation.

---

## Security, Compliance & Contributing

- [SECURITY.md](./SECURITY.md) — Fail-closed threat model, loopback isolation, SSRF hostname allowlisting, and DLP redaction.
- [COMPLIANCE.md](./COMPLIANCE.md) — Google Cloud Terms of Service alignment and regional data residency.
- [CONTRIBUTING.md](./CONTRIBUTING.md) — Development workflow, confidentiality firewall, and PR checklist.
- [CHANGELOG.md](./CHANGELOG.md) — Release history.

---

## Attribution & Inspiration

`gemini-platform-bridge` is a **100% clean-room original MIT-licensed implementation**. Its Pi `/gcp-setup` ergonomics, explicit fail-closed auth UX, and multi-model Gemini platform support were inspired by community projects in the Pi and Google Cloud ecosystems — including [`@nilskluewer/pi-gcp-agent-platform`](https://github.com/nilskluewer/pi-gcp-agent-platform) and [`@ssweens/pi-vertex`](https://www.npmjs.com/package/@ssweens/pi-vertex) — extended into a universal loopback router for Pi, Claude Code, Codex, OpenCode, OMO, Hermes, Cline, and Roo.

*Google Cloud, Gemini, Gemini platform, and Vertex AI are trademarks of Google LLC. This project is independent and not affiliated with or endorsed by Google LLC.*

---

## License

[MIT](./LICENSE)
