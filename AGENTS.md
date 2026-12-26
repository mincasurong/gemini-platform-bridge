# AGENTS.md — `gemini-platform-bridge`

## Mission
Build **`gemini-platform-bridge`** (CLI alias **`gpb`**), a clean-room, open-source (MIT), security-hardened universal **Google Cloud Gemini platform** *(previously Gemini Enterprise Agent Platform / Vertex AI)* router & native plugin suite for modern coding agent harnesses (`pi`, `hermes`, `opencode`, `omo`, Claude Code, Codex, Cline, Roo, and any OpenAI / Anthropic / Gemini SDK client), ready for public GitHub + npm release.

## Hard Non-Negotiable Rules (NEVER VIOLATE)
1. **OFFICIAL GOOGLE CLOUD NAMING**:
   - Follow https://docs.cloud.google.com/gemini/platform/name-changes: use **Gemini platform**, **Gemini platform API**, **Model garden**, **Model as a Service on the Gemini platform**, **Studio**, **Agent runtime**, and **Inference in Gemini** as primary terminology (noting *previously Gemini Enterprise Agent Platform / Vertex AI* where helpful for discoverability).
2. **CONFIDENTIALITY FIREWALL (ZERO TOLERANCE)**:
   - **NEVER write, commit, test-hardcode, or document any private, unreleased, Trusted Tester, or internal codename model IDs** anywhere inside this repository!
   - Built-in catalog (`src/catalog/public-models.ts`) MUST contain **ONLY publicly documented, publicly GA Gemini platform models** (`gemini-2.5-pro`, `gemini-2.5-flash`, `gemini-2.5-flash-lite`, `gemini-2.0-flash`, public GA Gemini image generation models, and publicly documented GA Model garden partner models).
   - Support arbitrary private/preview/org-specific models strictly via **user-local runtime config** (`~/.gemini-platform-bridge/models.json` or dynamic pass-through), never hardcoded in the repo.
   - **NEVER commit personal GCP project IDs**, API keys, OAuth tokens, `.env` files, personal paths (`C:\Users\<username>`), or internal URLs. Use generic placeholders (`your-gcp-project-id`) everywhere.
   - Run `npm run check:confidentiality` before every commit.
3. **GOOGLE CLOUD ToS & CLEAN-ROOM COMPLIANCE**:
   - Use **ONLY official Google Cloud authentication & APIs** (`google-auth-library` -> `*.aiplatform.googleapis.com`).
   - Write **100% clean-room original code** under MIT License (do NOT copy source files from `@ssweens/pi-vertex`, `@nilskluewer/pi-gcp-agent-platform`, or any third-party repo).
4. **SECURITY BY CONSTRUCTION**:
   - **Fail-Closed 3-Mode Auth (`adc` | `impersonate` | `sa-key`)**: Never silently fall back to another credential source when the configured auth mode fails.
   - Support `global`, `us`, `eu` multi-regions + regional endpoints (`us-central1`, `europe-west4`, `asia-northeast3`, etc.) with strict regex validation on `projectId`, `location`, `modelId`, and `trackingId`.
   - Enforce parsed `URL.hostname` allowlist (`aiplatform.googleapis.com` / `*-aiplatform.googleapis.com`).
   - Never mutate `process.env.GOOGLE_APPLICATION_CREDENTIALS`.
   - Bind local router strictly to `127.0.0.1` with a CSPRNG ephemeral bearer token checked via `crypto.timingSafeEqual`.
   - Scrub OAuth tokens (`ya29.*`, `1//*`), API keys (`AIza*`, `AQ.*`), and PEM private keys from all logs and error payloads.
   - Keep `npm audit` at **0 vulnerabilities**.
5. **PUBLICATION GATE**:
   - **Do NOT run `gh repo create`, `git push`, or `npm publish` automatically!** Stop after Phase 2 local verification + `npm pack --dry-run` audit so the user can review and explicitly approve public GitHub + npm release.
6. **ENGINEERING & GIT HYGIENE**:
   - Follow `pstack` (`poteto-mode`), `superpowers` TDD/verification workflows, and `google-cloud-solution-multi-agent-security` principles.
   - Never kill `node.exe` by image name; always terminate only your specific child PID.
   - Never add `Co-authored-by:` or AI trailers to git commits.
