# Contributing to `gemini-platform-bridge`

Thank you for contributing to `gemini-platform-bridge` (`gpb`). This project is built for software engineers, ML engineers, and AI infrastructure teams operating on Google Cloud's **Gemini platform** (`*.aiplatform.googleapis.com`).

## Development Setup

```bash
git clone https://github.com/mincasurong/gemini-platform-bridge.git
cd gemini-platform-bridge
npm ci
npm run verify
```

### Verification Commands

| Command | Purpose |
| :--- | :--- |
| `npm run check:confidentiality` | Enforces public-GA model allowlist, zero secrets/keys, zero personal paths, and clean git trailers |
| `npm run typecheck` | Strict TypeScript check across `src/` and `tests/` |
| `npm test` | Clean build + Node built-in test runner (`node --test`) |
| `npm run verify` | Runs confidentiality gate, typecheck, build, and all tests |
| `npm audit --audit-level=low` | Must remain at **0 vulnerabilities** |
| `npm pack --dry-run` | Audits exact npm tarball file allowlist |

## Non-Negotiable Engineering Invariants

1. **Official Google Cloud Naming**: Follow https://docs.cloud.google.com/gemini/platform/name-changes (`Gemini platform`, `Gemini platform API`, `Model garden`, `Model as a Service on the Gemini platform`, `Studio`, `Agent runtime`, `Inference in Gemini`).
2. **Public-Only Built-In Catalog**: `src/catalog/public-models.ts` may only contain publicly documented, GA models. Private, preview, or org-specific models belong exclusively in user-local `~/.gemini-platform-bridge/models.json`.
3. **Fail-Closed Security**:
   - Never add silent fallbacks between `adc`, `impersonate`, and `sa-key`.
   - Never mutate `process.env.GOOGLE_APPLICATION_CREDENTIALS`.
   - Never relax `URL.hostname` allowlisting (`aiplatform.googleapis.com` / `<region>-aiplatform.googleapis.com`) or `127.0.0.1` loopback enforcement.
   - Never log prompts, completions, OAuth tokens, API keys, or PEM private keys.
4. **Minimal Dependencies**: Prefer Node.js built-ins (`node:http`, `node:crypto`, `node:test`, native `fetch`) to keep the runtime supply chain minimal and vulnerability-free.
5. **Clean-Room MIT Code**: Submit only original code you have the right to license under MIT.

## Pull Request Checklist

- [ ] `npm run verify` passes locally with 0 errors and 0 confidentiality findings.
- [ ] `npm audit --audit-level=low` reports 0 vulnerabilities.
- [ ] Unit tests cover observable behavior and edge cases for any new code or bug fix.
- [ ] No personal GCP project IDs, tokens, or local user paths appear in code, tests, or docs.
