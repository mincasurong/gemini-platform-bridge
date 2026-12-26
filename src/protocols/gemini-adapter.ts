import type { CatalogModel } from "../catalog/public-models.js";
import { resolveModel } from "../catalog/public-models.js";
import { validateModelId } from "../core/validation.js";

export interface ParsedGeminiRoute {
  modelId: string;
  action: "generateContent" | "streamGenerateContent";
}

const GEMINI_ROUTE_RE =
  /^\/v1(?:beta)?\/models\/([^/?#:]+):(generateContent|streamGenerateContent)$/;

export function parseGeminiDeveloperRoute(pathname: string): ParsedGeminiRoute | undefined {
  const match = GEMINI_ROUTE_RE.exec(pathname);
  if (!match) {
    return undefined;
  }
  const rawModel = decodeURIComponent(match[1]!);
  const modelId = validateModelId(rawModel);
  const action = match[2] as "generateContent" | "streamGenerateContent";
  return { modelId, action };
}

export function resolveGeminiDeveloperModel(
  modelId: string,
  catalog: readonly CatalogModel[]
): CatalogModel {
  return resolveModel(modelId, catalog);
}
