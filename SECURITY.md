# Security Policy

## Security Model
`vertex-bridge` is designed around least-privilege local execution and zero credential leakage:

- **Official GCP Authentication Only**: Uses Google Cloud Application Default Credentials (ADC), Workload Identity, or **Service Account Impersonation** (`roles/aiplatform.user` recommended). No static API keys or long-lived service account JSON keys are required.
- **No Environment Leakage**: Never writes credential paths or tokens into `process.env`, preventing child shells spawned by coding agents from inheriting GCP credentials.
- **SSRF & Host-Redirect Defense**: Strictly validates `projectId` and `location` identifiers and enforces an exact `aiplatform.googleapis.com` / `*-aiplatform.googleapis.com` hostname allowlist.
- **Loopback Isolation**: `vertex-bridge serve` binds strictly to `127.0.0.1` and requires a per-session CSPRNG bearer token verified with constant-time comparison (`crypto.timingSafeEqual`).
- **DLP Redaction**: Error payloads and diagnostic logs redact OAuth access/refresh tokens (`ya29.*`, `1//*`), Google API keys (`AIza*`, `AQ.*`), and PEM private keys.
- **Zero Telemetry**: `vertex-bridge` makes no outbound network requests other than authenticated calls to official Google Cloud OAuth and Vertex AI endpoints.

## Reporting a Vulnerability
Please report security issues privately via GitHub Security Advisories rather than opening a public issue.
