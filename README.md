# gemini-platform-bridge (`gpb`)

Universal, security-hardened **Google Cloud Gemini platform** *(previously Gemini Enterprise Agent Platform / Vertex AI)* protocol router and native plugin suite for modern coding agent harnesses.

Connect **Pi**, **Hermes**, **OpenCode**, **OMO**, **Claude Code**, **Codex**, **Cline**, **Roo**, and any OpenAI, Anthropic, or Gemini SDK client to Google Cloud's official **Gemini platform API** (`*.aiplatform.googleapis.com`) with fail-closed authentication, regional data residency (`global`, `us`, `eu`, or regional), prompt caching controls, usage attribution tracking IDs, and Gemini image generation.

---

## Official Google Cloud Naming Alignment

Following Google Cloud's [Name changes from previous versions](https://docs.cloud.google.com/gemini/platform/name-changes), `gemini-platform-bridge` uses current official **Gemini platform** terminology:

| Previous Vertex AI Name | Intermediate Name | Current Official Name |
| :--- | :--- | :--- |
| Vertex AI Platform | Gemini Enterprise Agent Platform | **Gemini platform** |
| Vertex AI API | Gemini Enterprise Agent Platform API | **Gemini platform API** (`aiplatform.googleapis.com`) |
| Vertex AI Model Garden | Gemini Enterprise Agent Platform Model Garden | **Model garden** |
| Vertex AI MaaS | Model as a Service on Gemini Enterprise Agent Platform | **Model as a Service on the Gemini platform** |
| Vertex AI Studio | Agent Studio on Gemini Enterprise Agent Platform | **Studio** |
| Vertex AI Agent Engine | Agent Runtime on Gemini Enterprise Agent Platform | **Agent runtime** |
| Vertex AI Inference | Gemini Enterprise Agent Platform Inference | **Inference in Gemini** |

---

## Key Features

- **Fail-Closed 3-Mode Explicit Auth (`adc` | `impersonate` | `sa-key`)**: Never silently falls back to another credential source when the configured auth mode fails.
- **Multi-Region & Data Residency**: Supports `global`, `us`, `eu`, `asia`, and regional endpoints (`us-central1`, `europe-west4`, `asia-northeast3`, etc.) with strict parsed `URL.hostname` allowlisting.
- **3 Wire Protocols + Image Generation over Loopback (`127.0.0.1`)**:
  - **OpenAI-Compatible**: `POST /v1/chat/completions`, `POST /v1/responses`, `POST /v1/images/generations`, `GET /v1/models`
  - **Anthropic Messages-Compatible**: `POST /v1/messages` with `5m` / `1h` / `off` prompt cache TTL controls
  - **Gemini Developer API-Compatible**: `POST /v1beta/models/:model:generateContent` & `:streamGenerateContent`
- **Native Pi Extension**: Install via `pi install npm:gemini-platform-bridge` and configure interactively with `/gcp-setup` (alias `/setup-gemini-platform`) or inline flags (`/gcp-setup --auth impersonate --location eu`).
- **One-Command Harness Setup**: `gpb setup <pi|hermes|opencode|omo|claude-code|cline|codex|roo>`.
- **Production Reliability**: Truncated exponential backoff with full jitter on HTTP `429 RESOURCE_EXHAUSTED` and `503` responses, plus optional Usage Attribution Tracking IDs.
- **Hardened by Construction**: Strictly binds to `127.0.0.1`, protects every route with a per-session CSPRNG bearer token checked via `crypto.timingSafeEqual`, never mutates `process.env.GOOGLE_APPLICATION_CREDENTIALS`, and scrubs OAuth tokens / API keys / PEM private keys from logs and error payloads.
- **Public Catalog + User-Local Overrides**: Ships strictly publicly documented GA Gemini platform & Model garden models; add preview or org-specific models locally in `~/.gemini-platform-bridge/models.json`.

---

## Quick Start

### 1. Install

```bash
npm install -g gemini-platform-bridge
# CLI is available as both `gemini-platform-bridge` and `gpb`
```

Or install directly as a Pi package:

```bash
pi install npm:gemini-platform-bridge
```

### 2. Authenticate with Google Cloud

**Option A — Service Account Impersonation (Recommended, least privilege, zero key files on disk):**

```bash
# Print step-by-step gcloud commands for your GCP project
gpb init-sa --project your-gcp-project-id
```

**Option B — Application Default Credentials (ADC):**

```bash
gcloud auth application-default login
gcloud config set project your-gcp-project-id
```

### 3. Verify Environment & Start the Local Loopback Router

```bash
gpb doctor --project your-gcp-project-id --location global --auth adc
gpb serve --project your-gcp-project-id --location global --auth adc
```

On startup, `gpb serve` binds strictly to `127.0.0.1` and prints an ephemeral session token (`gpb_...`) plus ready-to-paste environment variables for OpenAI, Anthropic, and Gemini SDKs.

### 4. Configure Your Coding Harness

```bash
gpb setup pi
gpb setup claude-code
gpb setup codex
gpb setup opencode
gpb setup hermes
gpb setup omo
gpb setup cline
gpb setup roo
```

In **Pi**, run `/gcp-setup` (or `/setup-gemini-platform`) inside your session:

```text
/gcp-setup
/gcp-setup --project your-gcp-project-id --location eu --auth impersonate --impersonate-sa gemini-runner@your-gcp-project-id.iam.gserviceaccount.com --cache-ttl 1h --tracking-id eng-team-alpha
```

---

## Custom / Organization-Specific Models

To register preview, fine-tuned, or organization-specific Model garden endpoints locally without modifying this package, create `~/.gemini-platform-bridge/models.json`:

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
      "contextWindow": 1000000,
      "maxOutputTokens": 65536
    }
  ]
}
```

Inspect the merged catalog at any time:

```bash
gpb models
```

---

## Security & Compliance

- Read [SECURITY.md](./SECURITY.md) for the fail-closed threat model, loopback isolation, SSRF guards, and DLP redaction details.
- Read [COMPLIANCE.md](./COMPLIANCE.md) for Google Cloud Terms of Service alignment and data residency guidance.

---

## Attribution & Inspiration

`gemini-platform-bridge` is a **100% clean-room original MIT-licensed implementation**. Its ergonomics and multi-harness architecture were inspired by community efforts in the Pi and Google Cloud ecosystems to bridge modern coding agents cleanly onto official Google Cloud IAM and Gemini platform endpoints.

*Google Cloud, Gemini, Gemini platform, and Vertex AI are trademarks of Google LLC. This project is independent and not affiliated with or endorsed by Google LLC.*

---

## License

[MIT](./LICENSE)
