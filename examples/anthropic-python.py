"""Example: Calling Model garden Claude or Gemini via the Anthropic Python SDK through gpb.

Prerequisites:
    pip install anthropic
    gpb serve --project your-gcp-project-id --location eu --auth impersonate \\
      --impersonate-sa gemini-runner@your-gcp-project-id.iam.gserviceaccount.com \\
      --cache-ttl 1h --tracking-id ml-platform

    export ANTHROPIC_BASE_URL="http://127.0.0.1:8787"
    export ANTHROPIC_AUTH_TOKEN="gpb_<ephemeral_session_token>"
"""

import os
import anthropic

client = anthropic.Anthropic(
    base_url=os.environ.get("ANTHROPIC_BASE_URL", "http://127.0.0.1:8787"),
    api_key=os.environ["ANTHROPIC_AUTH_TOKEN"],
)

# Routes to Anthropic :rawPredict with prompt cache TTL (5m / 1h / off),
# or swap model="gemini-2.5-pro" to translate Anthropic Messages onto Gemini automatically.
message = client.messages.create(
    model="claude-sonnet-4@20250514",
    max_tokens=512,
    system="Follow least-privilege cloud security design principles.",
    messages=[
        {"role": "user", "content": "List three benefits of Service Account Impersonation over JSON keys."}
    ],
)

for block in message.content:
    if block.type == "text":
        print(block.text)
