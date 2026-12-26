const PEM_PRIVATE_KEY_RE =
  /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g;
const OAUTH_ACCESS_TOKEN_RE = /\bya29\.[A-Za-z0-9._-]{10,}/g;
const OAUTH_REFRESH_TOKEN_RE = /(?:^|[^A-Za-z0-9])(1\/\/[A-Za-z0-9._-]{10,})/g;
const GOOGLE_API_KEY_RE = /\bAIza[0-9A-Za-z_-]{16,}/g;
const GOOGLE_AQ_KEY_RE = /\bAQ\.[A-Za-z0-9._-]{16,}/g;
const BRIDGE_TOKEN_RE = /\bgpb_[A-Za-z0-9_-]{16,}/g;
const BEARER_HEADER_RE = /\b(Bearer)\s+[A-Za-z0-9._~+/=-]{8,}/gi;
const SENSITIVE_JSON_FIELD_RE =
  /("(?:refresh_token|client_secret|private_key|access_token|id_token|api_key)"\s*:\s*")((?:\\.|[^"\\])*)(")/gi;

export function redactSecrets(input: string): string {
  if (!input) {
    return input;
  }
  return input
    .replace(PEM_PRIVATE_KEY_RE, "[REDACTED_PRIVATE_KEY]")
    .replace(SENSITIVE_JSON_FIELD_RE, "$1[REDACTED]$3")
    .replace(OAUTH_ACCESS_TOKEN_RE, "[REDACTED_OAUTH_TOKEN]")
    .replace(OAUTH_REFRESH_TOKEN_RE, (match, token: string) =>
      match.replace(token, "[REDACTED_REFRESH_TOKEN]")
    )
    .replace(GOOGLE_API_KEY_RE, "[REDACTED_API_KEY]")
    .replace(GOOGLE_AQ_KEY_RE, "[REDACTED_API_KEY]")
    .replace(BRIDGE_TOKEN_RE, "[REDACTED_BRIDGE_TOKEN]")
    .replace(BEARER_HEADER_RE, "$1 [REDACTED_TOKEN]");
}

export function redactObject<T>(value: T, seen = new WeakSet<object>()): T {
  if (typeof value === "string") {
    return redactSecrets(value) as T;
  }
  if (value === null || typeof value !== "object") {
    return value;
  }
  if (seen.has(value as object)) {
    return "[Circular]" as T;
  }
  seen.add(value as object);

  if (Array.isArray(value)) {
    return value.map((item) => redactObject(item, seen)) as T;
  }

  const out: Record<string, unknown> = {};
  for (const [key, val] of Object.entries(value as Record<string, unknown>)) {
    if (
      /^(authorization|x-api-key|x-goog-api-key|private_key|refresh_token|client_secret|access_token)$/i.test(
        key
      )
    ) {
      out[key] = "[REDACTED]";
    } else {
      out[key] = redactObject(val, seen);
    }
  }
  return out as T;
}

export function formatSafeError(err: unknown): string {
  if (err instanceof Error) {
    return redactSecrets(err.message);
  }
  return redactSecrets(String(err));
}
