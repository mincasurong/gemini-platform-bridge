import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, it } from "node:test";
import {
  AuthConfigurationError,
  AuthExecutionError,
  clearAuthCache,
  discoverAdcCredentialCandidates,
  getAuthPoolSize,
  readAndValidateCredentialFile,
  resolveAuthClient,
} from "../src/core/auth.js";
import { formatSafeError, redactObject, redactSecrets } from "../src/core/dlp.js";
import { createLogger, parseLogLevel } from "../src/core/logger.js";
import {
  assertLoopbackHost,
  buildOpenAiMaasUrl,
  buildPublisherModelUrl,
  getPlatformHost,
  validateLocation,
  validateModelId,
  validatePlatformUrl,
  validateProjectId,
  validatePromptCacheTtl,
  validateServiceAccountEmail,
  validateTrackingId,
  ValidationError,
} from "../src/core/validation.js";
import {
  generateEphemeralToken,
  verifyBearerTokenConstantTime,
} from "../src/server/router.js";

function makeTempDir(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), "gpb-sec-test-"));
}

describe("validation & SSRF guards", () => {
  it("constructs official Gemini platform URLs for global, us, eu, and regional endpoints", () => {
    assert.equal(getPlatformHost("global"), "aiplatform.googleapis.com");
    assert.equal(getPlatformHost("us"), "us-aiplatform.googleapis.com");
    assert.equal(getPlatformHost("eu"), "eu-aiplatform.googleapis.com");
    assert.equal(getPlatformHost("us-central1"), "us-central1-aiplatform.googleapis.com");
    assert.equal(getPlatformHost("europe-west4"), "europe-west4-aiplatform.googleapis.com");

    const globalUrl = buildPublisherModelUrl({
      projectId: "your-gcp-project-id",
      location: "global",
      publisher: "google",
      modelId: "gemini-2.5-flash",
      action: "generateContent",
    });
    assert.equal(
      globalUrl,
      "https://aiplatform.googleapis.com/v1/projects/your-gcp-project-id/locations/global/publishers/google/models/gemini-2.5-flash:generateContent"
    );

    const euUrl = buildPublisherModelUrl({
      projectId: "your-gcp-project-id",
      location: "eu",
      publisher: "anthropic",
      modelId: "claude-sonnet-4@20250514",
      action: "streamRawPredict",
    });
    assert.equal(
      euUrl,
      "https://eu-aiplatform.googleapis.com/v1/projects/your-gcp-project-id/locations/eu/publishers/anthropic/models/claude-sonnet-4%4020250514:streamRawPredict"
    );

    const maasUrl = buildOpenAiMaasUrl({
      projectId: "your-gcp-project-id",
      location: "us-central1",
      path: "chat/completions",
    });
    assert.equal(
      maasUrl,
      "https://us-central1-aiplatform.googleapis.com/v1beta1/projects/your-gcp-project-id/locations/us-central1/endpoints/openapi/chat/completions"
    );
  });

  it("blocks SSRF, host hijacking, path traversal, and invalid identifiers", () => {
    assert.throws(() => validateProjectId("../evil"), ValidationError);
    assert.throws(() => validateProjectId("proj/with/slash"), ValidationError);
    assert.throws(() => validateProjectId("proj?x=1"), ValidationError);

    assert.throws(() => validateLocation("evil.com#"), ValidationError);
    assert.throws(() => validateLocation("US-CENTRAL1"), ValidationError);
    assert.throws(() => validateLocation("us-central1/../../etc"), ValidationError);

    assert.throws(() => validateModelId("../secret"), ValidationError);
    assert.throws(() => validateModelId("google/a/b"), ValidationError);
    assert.throws(() => validateModelId("gemini-2.5-flash?alt=json"), ValidationError);

    assert.throws(() => validateTrackingId("bad\r\nheader: inject"), ValidationError);
    assert.throws(() => validateTrackingId("has space"), ValidationError);
    assert.equal(validateTrackingId("team-alpha.v1:prod"), "team-alpha.v1:prod");

    assert.throws(() => validateServiceAccountEmail("user@gmail.com"), ValidationError);
    assert.equal(
      validateServiceAccountEmail("runner@your-gcp-project-id.iam.gserviceaccount.com"),
      "runner@your-gcp-project-id.iam.gserviceaccount.com"
    );

    assert.throws(
      () => validatePlatformUrl("https://evil-aiplatform.googleapis.com.attacker.test/v1"),
      ValidationError
    );
    assert.throws(
      () => validatePlatformUrl("http://aiplatform.googleapis.com/v1/projects/a"),
      ValidationError
    );
    assert.throws(
      () => validatePlatformUrl("https://global-aiplatform.googleapis.com/v1/projects/a"),
      ValidationError
    );
    assert.throws(
      () => validatePlatformUrl("https://user:pass@aiplatform.googleapis.com/v1/projects/a"),
      ValidationError
    );
    assert.throws(
      () => validatePlatformUrl("https://aiplatform.googleapis.com:8443/v1/projects/a"),
      ValidationError
    );
    assert.throws(() => assertLoopbackHost("0.0.0.0"), ValidationError);
    assert.equal(assertLoopbackHost("127.0.0.1"), "127.0.0.1");
    assert.equal(validatePromptCacheTtl("1h"), "1h");
    assert.throws(() => validatePromptCacheTtl("24h"), ValidationError);
  });
});

describe("fail-closed 3-mode explicit auth (ZERO silent fallback)", () => {
  afterEach(() => {
    clearAuthCache();
  });

  it("sa-key mode fails closed without falling back to ADC when saKeyPath is missing or invalid", async () => {
    const tmp = makeTempDir();
    // Create a valid ADC file in CLOUDSDK_CONFIG to prove sa-key mode refuses to fall back to it.
    const adcFile = path.join(tmp, "application_default_credentials.json");
    fs.writeFileSync(
      adcFile,
      JSON.stringify({
        type: "authorized_user",
        client_id: "fake-client",
        client_secret: "fake-secret",
        refresh_token: "fake-refresh",
      })
    );
    const envWithAdc = { CLOUDSDK_CONFIG: tmp };

    await assert.rejects(
      () =>
        resolveAuthClient({
          authMode: "sa-key",
          env: envWithAdc,
          allowMetadataServer: false,
        }),
      (err: unknown) =>
        err instanceof AuthConfigurationError &&
        err.authMode === "sa-key" &&
        /Refusing to fall back/i.test(err.message)
    );

    await assert.rejects(
      () =>
        resolveAuthClient({
          authMode: "sa-key",
          saKeyPath: path.join(tmp, "missing-sa.json"),
          env: envWithAdc,
          allowMetadataServer: false,
        }),
      (err: unknown) => err instanceof AuthConfigurationError && err.authMode === "sa-key"
    );

    // Passing an authorized_user JSON file to sa-key mode must also fail closed.
    await assert.rejects(
      () =>
        resolveAuthClient({
          authMode: "sa-key",
          saKeyPath: adcFile,
          env: envWithAdc,
          allowMetadataServer: false,
        }),
      (err: unknown) =>
        err instanceof AuthConfigurationError && /Disallowed credential JSON type/i.test(err.message)
    );

    fs.rmSync(tmp, { recursive: true, force: true });
  });

  it("impersonate mode fails closed without falling back to un-impersonated ADC", async () => {
    const tmp = makeTempDir();
    const adcFile = path.join(tmp, "application_default_credentials.json");
    fs.writeFileSync(
      adcFile,
      JSON.stringify({
        type: "authorized_user",
        client_id: "fake-client",
        client_secret: "fake-secret",
        refresh_token: "fake-refresh",
      })
    );

    await assert.rejects(
      () =>
        resolveAuthClient({
          authMode: "impersonate",
          env: { CLOUDSDK_CONFIG: tmp },
          allowMetadataServer: false,
        }),
      (err: unknown) =>
        err instanceof AuthConfigurationError &&
        err.authMode === "impersonate" &&
        /Refusing to fall back/i.test(err.message)
    );

    // Even with a valid target SA email, if isolated source ADC is absent, fail closed deterministically.
    const emptyDir = makeTempDir();
    await assert.rejects(
      () =>
        resolveAuthClient({
          authMode: "impersonate",
          impersonateServiceAccount: "runner@your-gcp-project-id.iam.gserviceaccount.com",
          env: { CLOUDSDK_CONFIG: emptyDir, APPDATA: emptyDir },
          homedir: emptyDir,
          platform: "linux",
          allowMetadataServer: false,
        }),
      (err: unknown) =>
        err instanceof AuthConfigurationError &&
        err.authMode === "impersonate" &&
        /No source ADC credentials found/i.test(err.message)
    );

    // Isolated adc mode also fails closed deterministically when no ADC exists.
    await assert.rejects(
      () =>
        resolveAuthClient({
          authMode: "adc",
          env: { CLOUDSDK_CONFIG: emptyDir, APPDATA: emptyDir },
          homedir: emptyDir,
          platform: "linux",
          allowMetadataServer: false,
        }),
      (err: unknown) =>
        err instanceof AuthConfigurationError &&
        err.authMode === "adc" &&
        /Refusing to fall back/i.test(err.message)
    );

    const impersonatedClient = await resolveAuthClient({
      authMode: "impersonate",
      impersonateServiceAccount: "runner@your-gcp-project-id.iam.gserviceaccount.com",
      env: { CLOUDSDK_CONFIG: tmp },
      allowMetadataServer: false,
    });
    assert.equal(impersonatedClient.authMode, "impersonate");
    assert.match(impersonatedClient.sourceDescription, /Service Account Impersonation/);

    fs.rmSync(tmp, { recursive: true, force: true });
    fs.rmSync(emptyDir, { recursive: true, force: true });
  });

  it("caches GoogleAuth clients by SHA-256 fingerprint and never mutates process.env.GOOGLE_APPLICATION_CREDENTIALS", async () => {
    const tmp = makeTempDir();
    const saPath = path.join(tmp, "sa.json");
    const pemHeader = ["-----BEGIN ", "PRIVATE KEY-----"].join("");
    const pemFooter = ["-----END ", "PRIVATE KEY-----"].join("");
    fs.writeFileSync(
      saPath,
      JSON.stringify({
        type: "service_account",
        client_email: "runner@your-gcp-project-id.iam.gserviceaccount.com",
        private_key: `${pemHeader}\nMIIBVQIBADANBgkqhkiG9w0BAQEFAASCAT8wggE7AgEAAkEA\n${pemFooter}\n`,
        token_uri: "https://oauth2.googleapis.com/token",
      })
    );

    const beforeEnv = process.env.GOOGLE_APPLICATION_CREDENTIALS;
    const c1 = await resolveAuthClient({ authMode: "sa-key", saKeyPath: saPath });
    const c2 = await resolveAuthClient({ authMode: "sa-key", saKeyPath: saPath });

    assert.equal(c1, c2);
    assert.equal(c1.fingerprint, c2.fingerprint);
    assert.equal(getAuthPoolSize(), 1);
    assert.equal(process.env.GOOGLE_APPLICATION_CREDENTIALS, beforeEnv);

    fs.rmSync(tmp, { recursive: true, force: true });
  });

  it("rejects unknown credential JSON types and discovers cross-platform ADC paths", () => {
    const tmp = makeTempDir();
    const badPath = path.join(tmp, "bad.json");
    fs.writeFileSync(badPath, JSON.stringify({ type: "malicious_plugin" }));

    assert.throws(
      () => readAndValidateCredentialFile(badPath, "adc"),
      AuthConfigurationError
    );

    const winCandidates = discoverAdcCredentialCandidates(
      { CLOUDSDK_CONFIG: "/custom/gcloud", APPDATA: "C:\\AppData" },
      "win32",
      "C:\\Home"
    );
    assert.equal(winCandidates.length, 3);
    assert.ok(winCandidates[0]!.includes("custom"));
    assert.ok(winCandidates[1]!.includes("AppData"));

    fs.rmSync(tmp, { recursive: true, force: true });
  });
});

describe("DLP secret redaction & constant-time bearer auth", () => {
  it("redacts OAuth tokens, refresh tokens, Google API keys, PEM keys, and sensitive JSON fields", () => {
    const fakeAccess = ["ya29.", "A0FakeOAuthToken1234567890"].join("");
    const fakeRefresh = ["1//", "0gFakeRefreshToken1234567890"].join("");
    const fakeApiKey = ["AIza", "SyFakeApiKeyValue1234567890"].join("");
    const fakeAqKey = ["AQ.", "Ab8RN6FakeKey123456789012345"].join("");
    const fakePem = [
      "-----BEGIN ",
      "PRIVATE KEY-----\nabcdef123456\n-----END ",
      "PRIVATE KEY-----",
    ].join("");
    const fakeJson = `{"refresh_token":"super-secret","client_secret":"top-secret"}`;

    const combined = `tok=${fakeAccess} ref=${fakeRefresh} key=${fakeApiKey} aq=${fakeAqKey} pem=${fakePem} json=${fakeJson}`;
    const redacted = redactSecrets(combined);

    assert.ok(!redacted.includes(fakeAccess));
    assert.ok(!redacted.includes(fakeRefresh));
    assert.ok(!redacted.includes(fakeApiKey));
    assert.ok(!redacted.includes(fakeAqKey));
    assert.ok(!redacted.includes("abcdef123456"));
    assert.ok(!redacted.includes("super-secret"));
    assert.ok(!redacted.includes("top-secret"));
    assert.match(redacted, /\[REDACTED_OAUTH_TOKEN\]/);
    assert.match(redacted, /\[REDACTED_REFRESH_TOKEN\]/);
    assert.match(redacted, /\[REDACTED_API_KEY\]/);
    assert.match(redacted, /\[REDACTED_PRIVATE_KEY\]/);

    const obj = redactObject({
      authorization: `Bearer ${fakeAccess}`,
      nested: { msg: `failed with ${fakeApiKey}` },
    });
    assert.equal(obj.authorization, "[REDACTED]");
    assert.ok(!obj.nested.msg.includes(fakeApiKey));
    assert.ok(!formatSafeError(new Error(`leak ${fakeAccess}`)).includes(fakeAccess));
  });

  it("generates CSPRNG gpb_ tokens and checks them with constant-time comparison", () => {
    const t1 = generateEphemeralToken();
    const t2 = generateEphemeralToken();
    assert.ok(t1.startsWith("gpb_"));
    assert.notEqual(t1, t2);
    assert.equal(verifyBearerTokenConstantTime(t1, t1), true);
    assert.equal(verifyBearerTokenConstantTime(t2, t1), false);
    assert.equal(verifyBearerTokenConstantTime(undefined, t1), false);
    assert.equal(verifyBearerTokenConstantTime("short", t1), false);
  });

  it("emits DLP-redacted structured JSON logs and respects log levels", () => {
    assert.equal(parseLogLevel("INFO"), "info");
    assert.equal(parseLogLevel("invalid", "error"), "error");

    const lines: string[] = [];
    const logger = createLogger({ level: "info", sink: (line) => lines.push(line) });
    const fakeToken = ["ya29.", "A0FakeLogSecret1234567890"].join("");
    logger.debug("should.not.log", { a: 1 });
    logger.info("request.completed", {
      requestId: "req_123",
      authorization: `Bearer ${fakeToken}`,
      detail: `token=${fakeToken}`,
    });

    assert.equal(lines.length, 1);
    const parsed = JSON.parse(lines[0]!) as Record<string, unknown>;
    assert.equal(parsed.event, "request.completed");
    assert.equal(parsed.authorization, "[REDACTED]");
    assert.ok(!String(parsed.detail).includes(fakeToken));
  });
});
