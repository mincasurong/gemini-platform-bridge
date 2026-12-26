export interface GeminiContentTurn {
  role: "user" | "model";
  parts: Array<Record<string, unknown>>;
}

/**
 * Appends parts to a Gemini `contents` array while merging consecutive turns of the same role.
 * Gemini platform `generateContent` requires strictly alternating `user` and `model` turns,
 * which matters when harnesses emit multiple parallel tool results in consecutive messages.
 */
export function appendGeminiContentTurn(
  contents: GeminiContentTurn[],
  role: "user" | "model",
  parts: Array<Record<string, unknown>>
): void {
  if (parts.length === 0) {
    return;
  }
  const previous = contents[contents.length - 1];
  if (previous && previous.role === role) {
    previous.parts.push(...parts);
    return;
  }
  contents.push({ role, parts: [...parts] });
}

const UNSUPPORTED_GEMINI_SCHEMA_KEYS = new Set([
  "$schema",
  "$id",
  "$defs",
  "$ref",
  "$comment",
  "definitions",
  "additionalProperties",
  "default",
  "examples",
  "title",
]);

function sanitizeSchemaNode(node: unknown): unknown {
  if (Array.isArray(node)) {
    return node.map((item) => sanitizeSchemaNode(item));
  }
  if (typeof node !== "object" || node === null) {
    return node;
  }

  const record = node as Record<string, unknown>;
  const cleaned: Record<string, unknown> = {};

  for (const [key, value] of Object.entries(record)) {
    if (UNSUPPORTED_GEMINI_SCHEMA_KEYS.has(key)) {
      continue;
    }

    if (key === "type" && Array.isArray(value)) {
      const types = value.filter((t): t is string => typeof t === "string");
      const nonNull = types.filter((t) => t !== "null");
      if (nonNull.length > 0) {
        cleaned.type = nonNull[0];
      }
      if (types.includes("null")) {
        cleaned.nullable = true;
      }
      continue;
    }

    if (key === "properties" && typeof value === "object" && value !== null && !Array.isArray(value)) {
      const cleanProps: Record<string, unknown> = {};
      for (const [propName, propSchema] of Object.entries(value as Record<string, unknown>)) {
        cleanProps[propName] = sanitizeSchemaNode(propSchema);
      }
      cleaned.properties = cleanProps;
      continue;
    }

    cleaned[key] = sanitizeSchemaNode(value);
  }

  return cleaned;
}

/**
 * Sanitizes JSON Schema objects from OpenAI/Anthropic/TypeBox tool declarations into
 * the subset accepted by Gemini platform `v1` `functionDeclarations[].parameters`.
 */
export function sanitizeGeminiFunctionParameters(
  schema: Record<string, unknown> | undefined
): Record<string, unknown> {
  if (!schema || typeof schema !== "object" || Array.isArray(schema)) {
    return { type: "object", properties: {} };
  }
  const sanitized = sanitizeSchemaNode(schema) as Record<string, unknown>;
  if (!sanitized.type) {
    sanitized.type = "object";
  }
  if (sanitized.type === "object" && !sanitized.properties) {
    sanitized.properties = {};
  }
  return sanitized;
}
