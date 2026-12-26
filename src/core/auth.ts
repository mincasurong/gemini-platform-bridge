import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { type AuthClient, GoogleAuth, Impersonated } from "google-auth-library";
import { formatSafeError } from "./dlp.js";
import {
  type AuthMode,
  validateAuthMode,
  validateServiceAccountEmail,
} from "./validation.js";

export const CLOUD_PLATFORM_SCOPE = "https://www.googleapis.com/auth/cloud-platform";

export const ALLOWED_CREDENTIAL_TYPES = new Set([
  "service_account",
  "authorized_user",
  "external_account",
  "impersonated_service_account",
]);

export class AuthConfigurationError extends Error {
  readonly authMode: AuthMode;

  constructor(authMode: AuthMode, message: string) {
    super(`[auth:${authMode}] ${message}`);
    this.name = "AuthConfigurationError";
    this.authMode = authMode;
  }
}

export class AuthExecutionError extends Error {
  readonly authMode: AuthMode;

  constructor(authMode: AuthMode, message: string) {
    super(`[auth:${authMode}] ${message}`);
    this.name = "AuthExecutionError";
    this.authMode = authMode;
  }
}

export interface AuthConfig {
  authMode: AuthMode;
  impersonateServiceAccount?: string;
  saKeyPath?: string;
  projectId?: string;
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
  homedir?: string;
  /** Disable GCE/GKE metadata server probing in unit tests or offline environments. */
  allowMetadataServer?: boolean;
}

export interface ResolvedAuthClient {
  authMode: AuthMode;
  fingerprint: string;
  sourceDescription: string;
  getAccessToken(): Promise<string>;
}

interface ParsedCredentialFile {
  type: string;
  raw: Record<string, unknown>;
  filePath: string;
  fingerprint: string;
}

interface AdcSourceContext {
  env: NodeJS.ProcessEnv;
  platform: NodeJS.Platform;
  homedir: string;
  allowMetadataServer: boolean;
}

const authClientPool = new Map<string, ResolvedAuthClient>();

export function clearAuthCache(): void {
  authClientPool.clear();
}

export function getAuthPoolSize(): number {
  return authClientPool.size;
}

export function computeCredentialFingerprint(parts: string[]): string {
  const hash = crypto.createHash("sha256");
  for (const part of parts) {
    hash.update(part);
    hash.update("\0");
  }
  return hash.digest("hex");
}

export function discoverAdcCredentialCandidates(
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
  homedir: string = os.homedir()
): string[] {
  const candidates: string[] = [];

  if (env.GOOGLE_APPLICATION_CREDENTIALS && env.GOOGLE_APPLICATION_CREDENTIALS.trim()) {
    candidates.push(path.resolve(env.GOOGLE_APPLICATION_CREDENTIALS.trim()));
  }

  if (env.CLOUDSDK_CONFIG && env.CLOUDSDK_CONFIG.trim()) {
    candidates.push(
      path.join(env.CLOUDSDK_CONFIG.trim(), "application_default_credentials.json")
    );
  }

  if (platform === "win32" && env.APPDATA && env.APPDATA.trim()) {
    candidates.push(
      path.join(env.APPDATA.trim(), "gcloud", "application_default_credentials.json")
    );
  }

  candidates.push(
    path.join(homedir, ".config", "gcloud", "application_default_credentials.json")
  );

  return [...new Set(candidates)];
}

export function discoverExistingAdcFile(
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
  homedir: string = os.homedir()
): string | undefined {
  for (const candidate of discoverAdcCredentialCandidates(env, platform, homedir)) {
    if (fs.existsSync(candidate)) {
      return candidate;
    }
  }
  return undefined;
}

export function readAndValidateCredentialFile(
  filePath: string,
  authMode: AuthMode,
  allowedTypes: ReadonlySet<string> = ALLOWED_CREDENTIAL_TYPES
): ParsedCredentialFile {
  const resolvedPath = path.resolve(filePath);
  if (!fs.existsSync(resolvedPath)) {
    throw new AuthConfigurationError(
      authMode,
      `Credential file not found at "${resolvedPath}". Refusing to fall back to another auth mode.`
    );
  }

  let rawText: string;
  try {
    rawText = fs.readFileSync(resolvedPath, "utf8");
  } catch (err) {
    throw new AuthConfigurationError(
      authMode,
      `Unable to read credential file "${resolvedPath}": ${formatSafeError(err)}`
    );
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(rawText);
  } catch {
    throw new AuthConfigurationError(
      authMode,
      `Credential file "${resolvedPath}" does not contain valid JSON.`
    );
  }

  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw new AuthConfigurationError(
      authMode,
      `Credential file "${resolvedPath}" must contain a JSON object.`
    );
  }

  const record = parsed as Record<string, unknown>;
  const credType = typeof record.type === "string" ? record.type : "";
  if (!allowedTypes.has(credType)) {
    throw new AuthConfigurationError(
      authMode,
      `Disallowed credential JSON type "${credType || "<missing>"}" in "${resolvedPath}". Allowed types: ${[...allowedTypes].join(", ")}.`
    );
  }

  if (credType === "service_account") {
    if (typeof record.client_email !== "string" || typeof record.private_key !== "string") {
      throw new AuthConfigurationError(
        authMode,
        `Service account key "${resolvedPath}" is missing required "client_email" or "private_key" fields.`
      );
    }
  }

  return {
    type: credType,
    raw: record,
    filePath: resolvedPath,
    fingerprint: computeCredentialFingerprint([authMode, credType, rawText]),
  };
}

async function isMetadataServerAvailable(allowMetadataServer: boolean): Promise<boolean> {
  if (!allowMetadataServer) {
    return false;
  }
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 500);
  try {
    const res = await fetch(
      "http://169.254.169.254/computeMetadata/v1/instance/service-accounts/default/email",
      {
        headers: { "Metadata-Flavor": "Google" },
        signal: controller.signal,
      }
    );
    return res.ok;
  } catch {
    return false;
  } finally {
    clearTimeout(timer);
  }
}

function createAuthClientFromJson(cred: ParsedCredentialFile): AuthClient {
  // Construct GoogleAuth purely in-memory without ever mutating process.env.GOOGLE_APPLICATION_CREDENTIALS.
  const googleAuth = new GoogleAuth({ scopes: [CLOUD_PLATFORM_SCOPE] });
  const client = googleAuth.fromJSON(cred.raw);
  if ("scopes" in client && !client.scopes) {
    (client as { scopes?: string[] }).scopes = [CLOUD_PLATFORM_SCOPE];
  }
  return client;
}

async function buildAdcSourceClient(
  authModeForErrors: AuthMode,
  ctx: AdcSourceContext
): Promise<{ client: AuthClient; fingerprint: string; sourceDescription: string }> {
  const adcFile = discoverExistingAdcFile(ctx.env, ctx.platform, ctx.homedir);
  if (adcFile) {
    const parsed = readAndValidateCredentialFile(
      adcFile,
      authModeForErrors,
      ALLOWED_CREDENTIAL_TYPES
    );
    return {
      client: createAuthClientFromJson(parsed),
      fingerprint: parsed.fingerprint,
      sourceDescription: `ADC (${parsed.type}) from ${parsed.filePath}`,
    };
  }

  if (await isMetadataServerAvailable(ctx.allowMetadataServer)) {
    const googleAuth = new GoogleAuth({ scopes: [CLOUD_PLATFORM_SCOPE] });
    const client = await googleAuth.getClient();
    return {
      client,
      fingerprint: computeCredentialFingerprint([authModeForErrors, "gce-metadata-server"]),
      sourceDescription: "ADC (Workload Identity / GCE Metadata Server)",
    };
  }

  throw new AuthConfigurationError(
    authModeForErrors,
    authModeForErrors === "impersonate"
      ? "No source ADC credentials found for service account impersonation. Run `gcloud auth application-default login` first. Refusing to fall back."
      : "No Application Default Credentials (ADC) found. Run `gcloud auth application-default login` or configure Workload Identity. Refusing to fall back to another auth mode."
  );
}

function resolveSaKeyClient(config: AuthConfig): ResolvedAuthClient {
  if (!config.saKeyPath || !config.saKeyPath.trim()) {
    throw new AuthConfigurationError(
      "sa-key",
      'Explicit `saKeyPath` (--sa-key or GPB_SA_KEY_PATH) is required when authMode is "sa-key". Refusing to fall back to ADC.'
    );
  }

  const parsed = readAndValidateCredentialFile(
    config.saKeyPath,
    "sa-key",
    new Set(["service_account"])
  );
  const cached = authClientPool.get(parsed.fingerprint);
  if (cached) {
    return cached;
  }

  const googleAuth = new GoogleAuth({
    credentials: parsed.raw,
    scopes: [CLOUD_PLATFORM_SCOPE],
  });
  const entry: ResolvedAuthClient = {
    authMode: "sa-key",
    fingerprint: parsed.fingerprint,
    sourceDescription: `Service Account key (${String(parsed.raw.client_email)})`,
    async getAccessToken(): Promise<string> {
      try {
        const token = await googleAuth.getAccessToken();
        if (!token) {
          throw new Error("Empty access token returned by GoogleAuth.");
        }
        return token;
      } catch (err) {
        if (err instanceof AuthExecutionError) throw err;
        throw new AuthExecutionError(
          "sa-key",
          `Service account key token exchange failed (fail-closed, no fallback): ${formatSafeError(err)}`
        );
      }
    },
  };
  authClientPool.set(parsed.fingerprint, entry);
  return entry;
}

async function resolveImpersonatedClient(
  config: AuthConfig,
  sourceCtx: AdcSourceContext
): Promise<ResolvedAuthClient> {
  if (!config.impersonateServiceAccount || !config.impersonateServiceAccount.trim()) {
    throw new AuthConfigurationError(
      "impersonate",
      'Explicit `impersonateServiceAccount` (--impersonate-sa or GPB_IMPERSONATE_SA) is required when authMode is "impersonate". Refusing to fall back to un-impersonated ADC.'
    );
  }

  const targetPrincipal = validateServiceAccountEmail(config.impersonateServiceAccount);
  const source = await buildAdcSourceClient("impersonate", sourceCtx);
  const fingerprint = computeCredentialFingerprint([
    "impersonate",
    source.fingerprint,
    targetPrincipal,
    CLOUD_PLATFORM_SCOPE,
  ]);

  const cached = authClientPool.get(fingerprint);
  if (cached) {
    return cached;
  }

  const impersonatedClient = new Impersonated({
    sourceClient: source.client,
    targetPrincipal,
    targetScopes: [CLOUD_PLATFORM_SCOPE],
    lifetime: 3600,
  });

  const entry: ResolvedAuthClient = {
    authMode: "impersonate",
    fingerprint,
    sourceDescription: `Service Account Impersonation -> ${targetPrincipal} (via ${source.sourceDescription})`,
    async getAccessToken(): Promise<string> {
      try {
        const response = await impersonatedClient.getAccessToken();
        if (!response.token) {
          throw new Error("Empty impersonated access token returned.");
        }
        return response.token;
      } catch (err) {
        if (err instanceof AuthExecutionError) throw err;
        throw new AuthExecutionError(
          "impersonate",
          `Service account impersonation for "${targetPrincipal}" failed (fail-closed, refusing to fall back to source ADC): ${formatSafeError(err)}. Verify roles/iam.serviceAccountTokenCreator with \`gpb init-sa\`.`
        );
      }
    },
  };
  authClientPool.set(fingerprint, entry);
  return entry;
}

async function resolveAdcClient(sourceCtx: AdcSourceContext): Promise<ResolvedAuthClient> {
  const source = await buildAdcSourceClient("adc", sourceCtx);
  const cached = authClientPool.get(source.fingerprint);
  if (cached) {
    return cached;
  }

  const entry: ResolvedAuthClient = {
    authMode: "adc",
    fingerprint: source.fingerprint,
    sourceDescription: source.sourceDescription,
    async getAccessToken(): Promise<string> {
      try {
        const response = await source.client.getAccessToken();
        if (!response.token) {
          throw new Error("Empty ADC access token returned.");
        }
        return response.token;
      } catch (err) {
        if (err instanceof AuthExecutionError) throw err;
        throw new AuthExecutionError(
          "adc",
          `ADC token refresh failed (fail-closed, no fallback): ${formatSafeError(err)}. Run \`gcloud auth application-default login\`.`
        );
      }
    },
  };
  authClientPool.set(source.fingerprint, entry);
  return entry;
}

export async function resolveAuthClient(config: AuthConfig): Promise<ResolvedAuthClient> {
  const authMode = validateAuthMode(config.authMode);
  const sourceCtx: AdcSourceContext = {
    env: config.env ?? process.env,
    platform: config.platform ?? process.platform,
    homedir: config.homedir ?? os.homedir(),
    allowMetadataServer: config.allowMetadataServer ?? true,
  };

  if (authMode === "sa-key") {
    return resolveSaKeyClient(config);
  }
  if (authMode === "impersonate") {
    return resolveImpersonatedClient(config, sourceCtx);
  }
  return resolveAdcClient(sourceCtx);
}

export async function getAuthHeaders(config: AuthConfig): Promise<Record<string, string>> {
  const client = await resolveAuthClient(config);
  const token = await client.getAccessToken();
  const headers: Record<string, string> = {
    Authorization: `Bearer ${token}`,
  };
  if (config.projectId) {
    headers["x-goog-user-project"] = config.projectId;
  }
  return headers;
}
