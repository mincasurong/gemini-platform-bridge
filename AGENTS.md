# AGENTS.md — `vertex-bridge`

## Mission
Build **`vertex-bridge`**, a clean-room, open-source (MIT), security-hardened universal **Google Cloud Vertex AI router & native plugin suite** for modern coding agent harnesses (`pi`, `hermes`, `opencode`, `omo`, Claude Code, Codex, Cline, Roo, and any OpenAI / Anthropic / Gemini SDK client), ready for public GitHub + npm release.

## Hard Non-Negotiable Rules (NEVER VIOLATE)
1. **CONFIDENTIALITY FIREWALL (ZERO TOLERANCE)**:
   - **NEVER write, commit, test-hardcode, or document any private, unreleased, Trusted Tester, or internal codename model IDs** anywhere inside this repository!
   - Built-in catalog (`src/catalog/public-models.ts`) MUST contain **ONLY publicly documented, publicly GA Vertex AI models** (e.g., `gemini-2.5-pro`, `gemini-2.5-flash`, `gemini-2.5-flash-lite`, `gemini-2.0-flash`, and publicly documented GA partner models on Vertex AI Model Garden).
   - Support arbitrary private/preview/org-specific models strictly via **user-local runtime config** (`~/.vertex-bridge/models.json` or dynamic pass-through), never hardcoded in the repo.
   - **NEVER commit personal GCP project IDs**, API keys, OAuth tokens, `.env` files, personal paths (`C:\Users\USER1`), or internal URLs. Use generic placeholders (`your-gcp-project-id`) in all docs, tests, and fixtures.
   - Run `npm run check:confidentiality` before every commit.
2. **GOOGLE CLOUD ToS & COMPLIANCE**:
   - Use **ONLY official Google Cloud authentication & APIs** (`google-auth-library` ADC / Workload Identity / Service Account Impersonation → `aiplatform.googleapis.com`).
   - Frame documentation accurately as official Vertex AI Enterprise / Pay-as-you-go protocol routing — NEVER as a "free quota hack" or "ToS bypass".
   - Write **100% clean-room original code** under MIT License (do NOT copy source files from `@ssweens/pi-vertex` or any third-party repo).
3. **SECURITY BY CONSTRUCTION**:
   - Validate `projectId` and `location` with strict regex before building any URL (`SSRF` / host-redirect prevention).
   - Strictly validate outbound `URL.hostname` against `aiplatform.googleapis.com` / `*-aiplatform.googleapis.com`.
   - Never mutate `process.env.GOOGLE_APPLICATION_CREDENTIALS`.
   - Bind local router strictly to `127.0.0.1` with a CSPRNG ephemeral bearer token checked via `crypto.timingSafeEqual`.
   - Scrub OAuth tokens (`ya29.*`, `1//*`), API keys (`AIza*`, `AQ.*`), and PEM private keys from all logs and error payloads.
   - Keep `npm audit` at **0 vulnerabilities**.
4. **PUBLICATION GATE**:
   - **Do NOT run `gh repo create`, `git push`, or `npm publish` automatically!** Stop after Phase 2 local verification + `npm pack --dry-run` audit so the user can review and explicitly approve public GitHub + npm release.
5. **ENGINEERING & GIT HYGIENE**:
   - Follow `pstack` (`poteto-mode`) and `superpowers` TDD/verification workflows, and apply `google-cloud-solution-multi-agent-security` principles.
   - Never kill `node.exe` by image name; always terminate only your specific child PID.
   - Never add `Co-authored-by:` or AI trailers to git commits.
