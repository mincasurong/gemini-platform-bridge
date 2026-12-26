# gemini-platform-bridge — Universal, Security-Hardened Google Cloud Gemini Platform Router for Coding Agent Harnesses

> **Open-source (MIT) clean-room router & native plugin suite** connecting modern AI coding harnesses (**Pi**, **Hermes**, **OpenCode**, **OMO**, **Claude Code**, **Codex**, **Cline**, **Roo**, **Aider**, and any OpenAI / Anthropic / Gemini SDK client) to Google Cloud's **[Gemini platform](https://docs.cloud.google.com/gemini/platform/name-changes)** *(previously **Gemini Enterprise Agent Platform** and **Vertex AI**)* using official, fail-closed Google Cloud authentication.

---

## 1. Official Google Cloud Naming Alignment
Per Google Cloud's [Name changes from previous versions](https://docs.cloud.google.com/gemini/platform/name-changes), this project uses current official **Gemini platform** terminology while keeping backward-compatible search/config references:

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

## 2. Why `gemini-platform-bridge` Exists
Developers and teams using Google Cloud credits or enterprise GCP billing frequently hit **Google AI Studio (Gemini Developer API)** tier spend caps or lack native **Gemini platform API** (`aiplatform.googleapis.com`) authentication in their preferred coding harness.

`gemini-platform-bridge` (`gpb`) solves this cleanly, securely, and in full compliance with Google Cloud Terms of Service via two composable layers:
1. **Native Harness Plugins & Guided Setup**:
   - First-class **`pi` extension** (`pi install npm:gemini-platform-bridge`) with interactive **`/gcp-setup`** command (showing active Project, Location, Auth Method, Prompt Cache TTL, and Usage Attribution Tracking ID, plus flag overrides like `/gcp-setup --auth impersonate --location eu`).
   - One-command CLI setup generators: **`gemini-platform-bridge setup <pi|hermes|opencode|omo|claude-code|cline|codex|roo>`**, **`doctor`**, **`init-sa`**, and **`models`**.
2. **Hardened Local Loopback Router (`gemini-platform-bridge serve`)**:
   - Translates **3 wire protocols** + **Gemini Image Generation** onto the official **Gemini platform API** (`aiplatform.googleapis.com`):
     - **OpenAI-Compatible**: `POST /v1/chat/completions`, `POST /v1/responses`, `POST /v1/images/generations`, `GET /v1/models`
     - **Anthropic Messages-Compatible**: `POST /v1/messages` (with Claude prompt cache TTL controls: `5m`, `1h`, or `off`)
     - **Gemini Developer API-Compatible**: `POST /v1beta/models/:model:generateContent`, `:streamGenerateContent`
3. **Production Reliability & Data Residency Built In**:
   - **Multi-Region & Global Endpoints**: Supports `global`, `us`, `eu` multi-regions, and regional endpoints (`us-central1`, `europe-west4`, `asia-northeast3`, etc.) for GDPR / regional data residency.
   - **Truncated Exponential Backoff + Full Jitter** on transient HTTP `429 RESOURCE_EXHAUSTED` / `503` (per official Google Cloud Pay-as-you-go 429 guidance).
   - **Usage Attribution Tracking ID**: Optional user-defined tracking ID header (`x-goog-api-client` / attribution tag) for team billing & quota visibility.
   - **Gemini Image Generation**: Dedicated image generation adapter alongside Chat / Reasoning / Tool-Calling models.

---

## 3. Non-Negotiable Security Architecture (Day-1 Invariants)

1. **Fail-Closed 3-Mode Explicit Authentication (NO Silent Fallback)**:
   - Supports exactly three explicit modes:
     1. **`adc`** — Application Default Credentials (`gcloud auth application-default login` or GCE/GKE/Cloud Run Workload Identity).
     2. **`impersonate`** *(Recommended for least privilege)* — Service Account Impersonation (`roles/aiplatform.user` scoped to a dedicated runtime SA; zero static private keys on disk).
     3. **`sa-key`** — Explicit Service Account JSON key file path.
   - **Fail-Closed Guarantee**: If the explicitly chosen authentication mode fails or its credential source is missing, requests **stop immediately** with a clear remediation message — never silently falling back to another account or ambient credential!
2. **SSRF & Host-Hijacking Prevention**:
   - Strict validation on every `projectId` (`/^[a-z][a-z0-9.:-]{4,61}[a-z0-9]$/i`), `location` (`/^(global|us|eu|asia|[a-z]+-[a-z]+\d+)$/`), and `modelId` before URL construction.
   - Strict parsed `URL.hostname` allowlist (`aiplatform.googleapis.com` or `*-aiplatform.googleapis.com` only).
3. **Zero Credential Leakage**:
   - **Never mutate `process.env.GOOGLE_APPLICATION_CREDENTIALS`** (child shells spawned by coding agents must never inherit credential paths).
   - **Loopback-only binding (`127.0.0.1`)** by default for the HTTP router, protected by a per-session CSPRNG ephemeral bearer token (`Authorization: Bearer gpb_...`) checked with `crypto.timingSafeEqual`.
   - Strict credential JSON `type` allowlist (`service_account`, `authorized_user`, `external_account`, `impersonated_service_account`).
   - Cached `GoogleAuth` token pool keyed by SHA-256 credential fingerprint (prevents OAuth refresh-token thrashing).
   - Cross-platform ADC discovery: `CLOUDSDK_CONFIG`, Windows `%APPDATA%\gcloud\application_default_credentials.json`, POSIX `~/.config/gcloud/application_default_credentials.json`, and Workload Identity.
4. **Output & Error DLP Redaction**:
   - All logs, error responses, and SSE error frames scrub `ya29.*`, `1//*`, `AIza*`, `AQ.*`, `"refresh_token"`, `"client_secret"`, and PEM `PRIVATE KEY` blocks.
5. **Supply-Chain Hygiene & Zero Telemetry**:
   - Zero telemetry, zero analytics, zero phone-home requests.
   - Minimal modern dependency tree (`google-auth-library@^10`, `@google/genai`, `npm audit` = **0 vulnerabilities**).
   - Provenance-ready npm publishing (`npm publish --provenance --access public`) with strict `files` allowlist.

---

## 4. Confidentiality & Public-Catalog Firewall (CRITICAL)

1. **Public-Only Built-In Catalog (`src/catalog/public-models.ts`)**:
   - Ships **exclusively publicly documented, GA Gemini platform & Model garden identifiers** (e.g., `gemini-2.5-pro`, `gemini-2.5-flash`, `gemini-2.5-flash-lite`, `gemini-2.0-flash`, public GA Imagen / Gemini image models, and publicly documented GA Model garden partner models).
   - **ZERO unreleased, private, internal codename, or NDA model identifiers** may ever appear in source code, tests, docs, git history, or npm tarballs.
2. **User-Local Custom Model Registry (`~/.gemini-platform-bridge/models.json`)**:
   - Users with Trusted Tester, preview, or organization-specific Model garden access configure custom model IDs strictly in their own local `~/.gemini-platform-bridge/models.json` file (never committed or published).
3. **Automated Confidentiality Gate (`npm run check:confidentiality`)**:
   - Runs locally and in GitHub Actions CI before any commit, PR merge, or npm publish; fails hard on any API key, OAuth token, private key, personal/hardcoded GCP project ID, non-public model codename, or AI commit trailer.

---

## 5. Google Cloud Terms of Service & Regulatory Compliance

- **Official Auth & APIs Only**: Uses exclusively official Google Cloud IAM, ADC, Service Account Impersonation, Workload Identity, and the official **Gemini platform API** (`aiplatform.googleapis.com`). Never scrapes web UIs, extracts browser cookies, or impersonates first-party Google CLI OAuth client IDs.
- **Bring Your Own GCP Project & Billing**: Every user authenticates against their own GCP project and Cloud Billing account under Google Cloud Terms of Service and applicable Model garden publisher terms.
- **Data Residency & Enterprise Governance**: First-class `eu` / `us` multi-region and regional endpoint support, plus compatibility with **Google Cloud Model Armor** and VPC Service Controls.
- **Clean-Room Open Source**: 100% original TypeScript implementation under the MIT License.

---

## 6. Planned Package Layout (`gemini-platform-bridge`)

```text
gemini-platform-bridge/
├── src/
│   ├── core/
│   │   ├── validation.ts         # Strict GCP project/location/model/tracking-id/URL allowlist guards
│   │   ├── config.ts             # ~/.gemini-platform-bridge/{config,models}.json loader & writer
│   │   ├── auth.ts               # Fail-closed 3-mode auth (adc|impersonate|sa-key) + SHA-256 GoogleAuth cache
│   │   ├── retry.ts              # Truncated exponential backoff + full jitter on 429/503
│   │   └── dlp.ts                # Secret/token redaction for logs, errors, and SSE frames
│   ├── catalog/
│   │   └── public-models.ts      # Strictly public GA Gemini platform models + user-local override merge
│   ├── protocols/
│   │   ├── platform-client.ts    # Official Gemini platform streaming + image generation client
│   │   ├── openai-adapter.ts     # /v1/chat/completions, /v1/responses, /v1/images/generations
│   │   ├── anthropic-adapter.ts  # /v1/messages (with 5m/1h/off prompt caching)
│   │   └── gemini-adapter.ts     # /v1beta/models/:model:generateContent & :streamGenerateContent
│   ├── server/
│   │   └── router.ts             # Hardened 127.0.0.1 loopback HTTP/SSE server + timing-safe bearer auth
│   ├── harnesses/
│   │   ├── pi-extension.ts       # Native Pi extension + interactive `/gcp-setup` command
│   │   └── config-generators.ts  # Setup generators for hermes, opencode, omo, claude-code, cline, codex, roo
│   └── cli.ts                    # `gemini-platform-bridge` (`gpb`) serve|setup|doctor|init-sa|models
├── scripts/
│   └── check-confidentiality.mjs # Automated confidentiality, secret, & public-catalog CI gate
├── tests/
│   ├── security.test.ts          # SSRF, fail-closed auth modes, DLP redaction, timing-safe bearer tests
│   ├── retry.test.ts             # 429 truncated exponential backoff tests
│   ├── protocols.test.ts         # OpenAI / Anthropic / Gemini / Image wire translation tests
│   └── confidentiality.test.ts   # Enforces zero leaked keys, project IDs, or private model names
├── .github/workflows/ci.yml      # Typecheck + tests + npm audit + confidentiality gate
├── SPEC.md
├── SECURITY.md
├── COMPLIANCE.md
├── AGENTS.md
└── LICENSE (MIT)
```
