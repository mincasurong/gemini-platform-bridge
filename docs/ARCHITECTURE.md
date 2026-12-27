# Architecture (Mermaid Source)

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
            E3["Resilience & Hygiene<br/>cachedContents • 429 circuit breaker<br/>Turn merger • Schema sanitizer • DLP"]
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
