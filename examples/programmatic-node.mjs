/**
 * Example: Embedding the hardened gemini-platform-bridge loopback router programmatically
 * inside an evaluation harness, benchmark runner, or internal AI tool.
 *
 * Run:
 *   GOOGLE_CLOUD_PROJECT=your-gcp-project-id node examples/programmatic-node.mjs
 */

import {
  createLogger,
  loadConfig,
  startBridgeServer,
} from "gemini-platform-bridge";

const config = loadConfig({
  overrides: {
    location: process.env.GOOGLE_CLOUD_LOCATION || "global",
    authMode: "adc",
    trackingId: "eval-harness",
    port: 0, // Bind to an ephemeral port on 127.0.0.1
  },
});

const server = await startBridgeServer({
  config,
  host: "127.0.0.1",
  port: 0,
  logger: createLogger({ level: "info" }),
});

try {
  const res = await fetch(`${server.baseUrl}/v1/chat/completions`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${server.bearerToken}`,
      "Content-Type": "application/json",
      "X-Request-Id": "prog-smoke-001",
    },
    body: JSON.stringify({
      model: "gemini-2.5-flash",
      max_tokens: 128,
      messages: [{ role: "user", content: "Reply with OK." }],
    }),
  });

  const data = await res.json();
  console.log("X-Request-Id:", res.headers.get("x-request-id"));
  console.log("Reply:", data.choices?.[0]?.message?.content);
} finally {
  await server.close();
}
