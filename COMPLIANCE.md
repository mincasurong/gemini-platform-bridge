# Google Cloud Terms of Service & Compliance Notice

`gemini-platform-bridge` is an independent, open-source protocol router and harness plugin for Google Cloud's **[Gemini platform](https://docs.cloud.google.com/gemini/platform/name-changes)** *(previously Gemini Enterprise Agent Platform and Vertex AI)*.

## Compliance Commitments
1. **Official APIs & Authentication**: All traffic uses official Google Cloud IAM authentication (Application Default Credentials, Service Account Impersonation, or Workload Identity) against official `*.aiplatform.googleapis.com` endpoints.
2. **Bring Your Own GCP Project & Billing**: Each user authenticates with their own Google Cloud project, IAM permissions, and Cloud Billing account and remains solely responsible for complying with the [Google Cloud Terms of Service](https://cloud.google.com/terms), [Generative AI Prohibited Use Policy](https://policies.google.com/terms/generative-ai/use-policy), and third-party Model garden publisher terms (Anthropic, Meta, Mistral, etc.).
3. **No Unauthorized Access or Scraping**: Does not scrape web sessions, extract browser cookies, reverse-engineer private consumer endpoints, or impersonate first-party Google OAuth client IDs.
4. **Data Residency & Enterprise Governance**: Supports `eu` and `us` multi-region endpoints plus explicit regional endpoints (`GOOGLE_CLOUD_LOCATION`) alongside `global`, optional usage attribution tracking IDs, and compatibility with Google Cloud Model Armor and VPC Service Controls.
5. **Confidentiality**: This public repository ships only publicly documented Gemini platform model identifiers. Users with private, organization-specific, or preview Model garden access configure those model IDs strictly inside their own local `~/.gemini-platform-bridge/models.json` file, which is never transmitted or published.

*Google Cloud, Gemini, Gemini platform, and Vertex AI are trademarks of Google LLC. This project is not affiliated with or endorsed by Google LLC.*
