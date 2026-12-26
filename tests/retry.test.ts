import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  computeFullJitterDelayMs,
  fetchWithRetry,
  parseRetryAfterMs,
} from "../src/core/retry.js";

describe("truncated exponential backoff + full jitter", () => {
  it("computes bounded full-jitter delays", () => {
    assert.equal(computeFullJitterDelayMs(0, 500, 4000, () => 1), 500);
    assert.equal(computeFullJitterDelayMs(1, 500, 4000, () => 1), 1000);
    assert.equal(computeFullJitterDelayMs(2, 500, 4000, () => 1), 2000);
    assert.equal(computeFullJitterDelayMs(5, 500, 4000, () => 1), 4000); // truncated at maxDelayMs
    assert.equal(computeFullJitterDelayMs(2, 500, 4000, () => 0.5), 1000);
  });

  it("parses numeric and HTTP-date Retry-After headers", () => {
    assert.equal(parseRetryAfterMs("3"), 3000);
    const future = new Date(1_700_000_010_000).toUTCString();
    assert.equal(parseRetryAfterMs(future, 1_700_000_000_000), 10_000);
    assert.equal(parseRetryAfterMs(null), undefined);
  });

  it("retries HTTP 429 and 503 with backoff and succeeds on recovery", async () => {
    const delays: number[] = [];
    let calls = 0;

    const response = await fetchWithRetry(
      async () => {
        calls += 1;
        if (calls === 1) {
          return new Response("RESOURCE_EXHAUSTED", {
            status: 429,
            headers: { "retry-after": "1" },
          });
        }
        if (calls === 2) {
          return new Response("UNAVAILABLE", { status: 503 });
        }
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      },
      {
        maxRetries: 4,
        baseDelayMs: 200,
        maxDelayMs: 2000,
        random: () => 0.5,
        sleep: async (ms) => {
          delays.push(ms);
        },
      }
    );

    assert.equal(calls, 3);
    assert.equal(response.status, 200);
    assert.deepEqual(delays, [1000, 200]); // Retry-After 1s honored on attempt 0; 0.5 * 400 on attempt 1
  });

  it("does not retry non-retryable 400 errors and respects maxRetries cap", async () => {
    let calls400 = 0;
    const res400 = await fetchWithRetry(
      async () => {
        calls400 += 1;
        return new Response("bad request", { status: 400 });
      },
      { maxRetries: 3, sleep: async () => undefined }
    );
    assert.equal(calls400, 1);
    assert.equal(res400.status, 400);

    let calls429 = 0;
    const res429 = await fetchWithRetry(
      async () => {
        calls429 += 1;
        return new Response("rate limited", { status: 429 });
      },
      { maxRetries: 2, sleep: async () => undefined }
    );
    assert.equal(calls429, 3); // initial + 2 retries
    assert.equal(res429.status, 429);
  });
});
