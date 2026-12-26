"""Example: Calling Google Cloud Gemini platform via the OpenAI Python SDK through gpb.

Prerequisites:
    pip install openai
    gpb serve --project your-gcp-project-id --location global --auth impersonate \\
      --impersonate-sa gemini-runner@your-gcp-project-id.iam.gserviceaccount.com

    export OPENAI_BASE_URL="http://127.0.0.1:8787/v1"
    export OPENAI_API_KEY="gpb_<ephemeral_session_token>"
"""

import os
from openai import OpenAI

client = OpenAI(
    base_url=os.environ.get("OPENAI_BASE_URL", "http://127.0.0.1:8787/v1"),
    api_key=os.environ["OPENAI_API_KEY"],
)

response = client.chat.completions.create(
    model="gemini-2.5-flash",
    messages=[
        {"role": "system", "content": "You are a concise distributed systems engineer."},
        {"role": "user", "content": "Explain full-jitter exponential backoff in two sentences."},
    ],
    extra_headers={"x-request-id": "ml-eval-run-001"},
)

print(response.choices[0].message.content)
