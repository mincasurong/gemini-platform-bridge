# Security Policy

## Security Model
`gemini-platform-bridge` is designed around fail-closed least-privilege execution and zero credential leakage:

- **Fail-Closed Explicit Authentication**: Supports three explicit modes — **Application Default Credentials (`adc`)**, **Service Account Impersonation (`impersonate`, recommended)**, and **Service Account JSON key (`sa-key`)**. If the configured mode fails, requests terminate immediately instead of silently falling back to an unintended account or credential.
- **No Environment Leakage**: Never writes credential paths or tokens into `process.env`, preventing child shells spawned by coding agents from inheriting GCP credentials.
- **SSRF & Host-Redirect Defense**: Strictly validates `projectId`, `location`, `modelId`, and `trackingId` identifiers and enforces an exact `aiplatform.googleapis.com` / `*-aiplatform.googleapis.com` hostname allowlist.
- **Regional Data Residency**: First-class support for `eu`, `us`, `global`, and regional Gemini platform endpoints.
- **Loopback Isolation**: `gemini-platform-bridge serve` binds strictly to `127.0.0.1` and requires a per-session CSPRNG bearer token verified with constant-time comparison (`crypto.timingSafeEqual`).
- **DLP Redaction**: Error payloads and diagnostic logs redact OAuth access/refresh tokens (`ya29.*`, `1//*`), Google API keys (`AIza*`, `AQ.*`), and PEM private keys.
- **Zero Telemetry**: Makes no outbound network requests other than authenticated calls to official Google Cloud OAuth and Gemini platform API endpoints.

## Reporting a Vulnerability
Please report security issues privately via GitHub Security Advisories rather than opening a public issue.
