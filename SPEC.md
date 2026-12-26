# vertex-bridge — Universal, Security-Hardened Vertex AI Router for Coding Agent Harnesses

> **Open-source (MIT) clean-room bridge & native plugin suite** enabling developers and teams to connect any modern AI coding harness (**Pi**, **Hermes**, **OpenCode**, **OMO**, **Claude Code**, **Codex**, **Cline**, **Roo**, **Aider**, and any OpenAI / Anthropic / Gemini SDK client) directly to **Google Cloud Vertex AI** using official **Application Default Credentials (ADC)** and **Service Account Impersonation**.

---

## 1. Why `vertex-bridge` Exists
Developers using Google Cloud credits or enterprise GCP billing frequently hit **Google AI Studio (Gemini Developer API)** tier spend caps or lack native Vertex AI ADC support in their preferred coding harness.

`vertex-bridge` solves this cleanly, securely, and in full compliance with Google Cloud Terms of Service by providing:
1. **Native Harness Plugins** (first-class `pi` extension entry point + zero-friction setup generators for `hermes`, `opencode`, `omo`, Claude Code, Cline, Codex, and Roo).
2. **Hardened Local Loopback Router (`vertex-bridge serve`)** translating **3 wire protocols** onto official Vertex AI (`aiplatform.googleapis.com`):
   - **OpenAI-Compatible**: `POST /v1/chat/completions`, `POST /v1/responses`, `GET /v1/models`
   - **Anthropic Messages-Compatible**: `POST /v1/messages`
   - **Gemini Developer API-Compatible**: `POST /v1beta/models/:model:generateContent`, `:streamGenerateContent`
3. **Production Reliability Built In**:
   - Default **`locations/global`** routing (with opt-in regional pinning for data residency)
   - **Truncated Exponential Backoff + Full Jitter** on transient HTTP `429 RESOURCE_EXHAUSTED` (per official Google Cloud Pay-as-you-go 429 guidance)
   - **Multi-Model Quota Pool Sharding** & streaming SSE normalization with tool-calling + thinking/reasoning preservation

---

## 2. Non-Negotiable Security Architecture (Day-1 Invariants)

1. **SSRF & Host-Hijacking Prevention**:
   - Strict regex validation on every `projectId` (`/^[a-z][a-z0-9.:-]{4,61}[a-z0-9]$/i`) and `location` (`/^(global|us|eu|asia|[a-z]+-[a-z]+\d+)$/`) before URL construction.
   - Strict parsed `URL.hostname` allowlist (`aiplatform.googleapis.com` or `*-aiplatform.googleapis.com` only).
2. **Zero Credential Leakage**:
   - **Never mutate `process.env.GOOGLE_APPLICATION_CREDENTIALS`** (child shells spawned by coding agents must never inherit credential paths).
   - **Loopback-only binding (`127.0.0.1`)** by default for the HTTP router, protected by a per-session CSPRNG ephemeral bearer token (`Authorization: Bearer vb_...`) with constant-time comparison (`crypto.timingSafeEqual`).
   - Strict credential JSON `type` allowlist (`service_account`, `authorized_user`, `external_account`, `impersonated_service_account`).
   - Cached `GoogleAuth` token pool keyed by SHA-256 credential fingerprint (prevents OAuth refresh token thrashing).
   - Cross-platform ADC discovery: `CLOUDSDK_CONFIG`, Windows `%APPDATA%\gcloud\application_default_credentials.json`, POSIX `~/.config/gcloud/application_default_credentials.json`, and GCE/GKE/Cloud Run Workload Identity.
   - First-class documentation & CLI helper (`vertex-bridge init-sa`) for **Least-Privilege Service Account Impersonation** (`roles/aiplatform.user` only — no static SA JSON keys).
3. **Output & Error DLP Redaction**:
   - All logs, error responses, and SSE error frames scrub `ya29.*`, `1//*`, `AIza*`, `AQ.*`, `"refresh_token"`, `"client_secret"`, and PEM `PRIVATE KEY` blocks.
4. **Supply-Chain Hygiene & Zero Telemetry**:
   - Zero telemetry, zero analytics, zero phone-home network calls.
   - Minimal, modern dependency tree (`google-auth-library@^10`, `@google/genai`, zero deprecated `uuid@9` / `node-fetch@2` advisories, `npm audit` = 0 vulnerabilities).
   - Provenance-ready npm publishing (`npm publish --provenance --access public`) with `files` allowlist in `package.json`.

---

## 3. Confidentiality & Public-Catalog Firewall (CRITICAL)

Because developers and contributors may have access to private, Trusted Tester, preview, or NDA-covered models on their personal GCP projects:
1. **Public-Only Built-In Catalog (`src/catalog/public-models.ts`)**:
   - Ships **exclusively publicly documented, GA / publicly announced Vertex AI Model Garden IDs** (e.g., `gemini-2.5-pro`, `gemini-2.5-flash`, `gemini-2.5-flash-lite`, `gemini-2.0-flash`, and publicly documented Vertex AI Model Garden partner models).
   - **ZERO unreleased, private, internal codename, or NDA model identifiers** may ever appear anywhere in source code, tests, docs, git history, or npm tarballs.
2. **User-Local Custom Model Registry (`~/.vertex-bridge/models.json`)**:
   - Users can declare any additional Vertex AI publisher model IDs, custom endpoints, pricing, or thinking-level mappings locally on their own machine (`~/.vertex-bridge/models.json`) or via explicit pass-through config — keeping all private/org-specific models strictly off GitHub and npm.
3. **Automated Confidentiality Gate (`npm run check:confidentiality`)**:
   - Runs locally and in GitHub Actions CI before any push, PR merge, or npm publish.
   - Fails hard if any file contains:
     - GCP API keys, OAuth tokens, private keys, or personal/hardcoded GCP project IDs
     - Non-public / internal / unreleased model codenames
     - AI commit trailers (`Co-authored-by:`, etc.)

---

## 4. Google Cloud Terms of Service & Regulatory Compliance

- **Official Auth Only**: Exclusively uses official Google Cloud IAM, ADC, Workload Identity, and Vertex AI REST/SDK APIs (`aiplatform.googleapis.com`). Never scrapes web UIs, never extracts browser cookies, and never impersonates first-party Google CLI OAuth client IDs.
- **Bring Your Own GCP Project & Billing**: Every user authenticates against their own GCP project and Cloud Billing account under their own Google Cloud ToS.
- **Data Residency & Enterprise Governance**: Supports explicit regional endpoints (`us-central1`, `europe-west4`, `asia-northeast3`, etc.) alongside `global`, and supports optional **Google Cloud Model Armor** template headers/integration for enterprise prompt-injection & DLP inspection.
- **Clean-Room Open Source**: 100% original TypeScript implementation under the MIT License; no code copied from third-party extensions.

---

## 5. Planned Package Layout (`vertex-bridge`)

```text
vertex-bridge/
├── src/
│   ├── core/
│   │   ├── auth.ts               # Validated ADC / Impersonated SA resolver + cached GoogleAuth pool
│   │   ├── config.ts             # ~/.vertex-bridge/config.json & user-local models.json loader
│   │   ├── retry.ts              # Truncated exponential backoff + full jitter on 429/503
│   │   ├── dlp.ts                # Secret/token redaction for errors & logs
│   │   └── validation.ts         # Strict GCP project/location/model/URL allowlist guards
│   ├── catalog/
│   │   └── public-models.ts      # Strictly public GA Vertex AI models + user-local override merge
│   ├── protocols/
│   │   ├── vertex-client.ts      # Official Vertex AI Gemini + Model Garden streaming client
│   │   ├── openai-adapter.ts     # /v1/chat/completions & /v1/responses <-> Vertex AI
│   │   ├── anthropic-adapter.ts  # /v1/messages <-> Vertex AI
│   │   └── gemini-adapter.ts     # /v1beta/models/:model:generateContent <-> Vertex AI
│   ├── server/
│   │   └── router.ts             # Hardened 127.0.0.1 HTTP/SSE server + ephemeral bearer auth
│   ├── harnesses/
│   │   ├── pi-extension.ts       # Native Pi extension entry point (`pi install npm:vertex-bridge`)
│   │   └── config-generators.ts  # `vertex-bridge setup <hermes|opencode|omo|claude-code|cline|codex>`
│   └── cli.ts                    # `vertex-bridge serve|doctor|setup|init-sa|models`
├── scripts/
│   └── check-confidentiality.mjs # Automated confidentiality, secret, & public-catalog CI gate
├── tests/
│   ├── security.test.ts          # SSRF, auth precedence, DLP redaction, bearer timing-safe tests
│   ├── retry.test.ts             # 429 truncated exponential backoff tests
│   ├── protocols.test.ts         # OpenAI / Anthropic / Gemini wire translation tests
│   └── confidentiality.test.ts   # Enforces zero leaked keys, project IDs, or private model names
├── .github/workflows/ci.yml      # Typecheck + tests + npm audit + confidentiality gate
├── SPEC.md
├── SECURITY.md
├── COMPLIANCE.md
├── AGENTS.md
└── LICENSE (MIT)
```

---

## 6. Milestone Roadmap
- **Phase 1 (MVP v0.1.0)**: Core hardened Vertex AI auth/validation/DLP/retry engine + strictly public model catalog + user-local `models.json` registry + OpenAI/Gemini/Anthropic protocol translators + hardened `127.0.0.1` loopback router + `pi` native extension entry point + `setup` generators for `hermes`, `opencode`, `omo`, `pi` + full unit/security/confidentiality test suite.
- **Phase 2 (Local Real-Surface Verification)**: End-to-end live verification against real Vertex AI ADC (using local env/config outside git) across all 3 wire protocols + `pi` extension + `npm pack --dry-run` tarball audit.
- **Phase 3 (Human Sign-Off → Public Release)**: User reviews confidentiality report, README, and `npm pack` contents → publish to GitHub (`produsoup/vertex-bridge`) and npm (`vertex-bridge`) with provenance.
