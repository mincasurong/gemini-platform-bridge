#!/usr/bin/env node
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, "..");

const SKIP_DIRS = new Set([".git", "node_modules", "dist", ".test-dist", "coverage"]);
const SKIP_FILES = new Set(["package-lock.json"]);

/**
 * Positive allowlist of publicly documented, GA model identifiers allowed in this repository.
 * Enforcing a positive allowlist guarantees zero unreleased or private identifiers can enter
 * the codebase without embedding any non-public names in this script.
 */
export const ALLOWED_PUBLIC_MODEL_IDS = new Set([
  "gemini-2.5-pro",
  "gemini-2.5-flash",
  "gemini-2.5-flash-lite",
  "gemini-2.0-flash",
  "gemini-2.5-flash-image",
  "imagen-3.0-generate-002",
  "imagen-3.0-fast-generate-001",
  "claude-sonnet-4",
  "claude-sonnet-4@20250514",
  "claude-3-7-sonnet@20250219",
  "claude-3-5-haiku@20241022",
  "llama-3.3-70b-instruct-maas",
  "meta/llama-3.3-70b-instruct-maas",
]);

/**
 * Non-model hyphenated identifiers (package names, CLI commands, harness names, SA examples).
 */
const ALLOWED_NON_MODEL_TOKENS = new Set([
  "gemini-platform",
  "gemini-platform-bridge",
  "gemini-platform-bridge.git",
  "gemini-platform-runner",
  "gemini-runner",
  "claude-code",
  "claude-settings",
  "gemini-adapter",
  "gemini-adapter.ts",
  "gemini-adapter.js",
  "gemini-schema",
  "gemini-schema.ts",
  "gemini-schema.js",
  "gemini-cache",
  "gemini-api",
]);

const SECRET_RULES = [
  { name: "Google API key (AIza)", re: new RegExp("AI" + "za[0-9A-Za-z_-]{16,}", "g") },
  { name: "Google API key (AQ.)", re: new RegExp("\\bAQ\\.[A-Za-z0-9._-]{16,}", "g") },
  { name: "OAuth access token (ya29.)", re: new RegExp("\\bya" + "29\\.[A-Za-z0-9._-]{10,}", "g") },
  { name: "OAuth refresh token (1//)", re: new RegExp("(?:^|[^A-Za-z0-9])1//" + "[A-Za-z0-9._-]{10,}", "g") },
  { name: "PEM private key", re: new RegExp("-----BEGIN [A-Z0-9 ]*PRIVATE" + " KEY-----", "g") },
  {
    name: "Personal local user path",
    re: /(?:[A-Za-z]:[/\\]Users[/\\](?!<username>|example\b)[A-Za-z0-9._-]+|\/Users\/(?!<username>|example\b)[A-Za-z0-9._-]+|\/home\/(?!<username>|user\b|runner\b)[A-Za-z0-9._-]+)/g,
  },
];

const MODEL_TOKEN_RE = /\b(?:meta\/)?(?:gemini|imagen|claude|llama|mistral)-[a-z0-9](?:%40|[a-z0-9._@-])*\b/gi;

function walkFiles(dir, out = []) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (SKIP_DIRS.has(entry.name)) {
      continue;
    }
    const fullPath = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      walkFiles(fullPath, out);
    } else if (entry.isFile() && !SKIP_FILES.has(entry.name)) {
      out.push(fullPath);
    }
  }
  return out;
}

export function scanRepository(rootDir = REPO_ROOT) {
  const findings = [];
  const files = walkFiles(rootDir);

  for (const filePath of files) {
    const rel = path.relative(rootDir, filePath).replace(/\\/g, "/");
    let content;
    try {
      content = fs.readFileSync(filePath, "utf8");
    } catch {
      continue;
    }

    for (const rule of SECRET_RULES) {
      rule.re.lastIndex = 0;
      const match = rule.re.exec(content);
      if (match) {
        findings.push(`[SECRET] ${rel}: matched ${rule.name}`);
      }
    }

    MODEL_TOKEN_RE.lastIndex = 0;
    let m;
    while ((m = MODEL_TOKEN_RE.exec(content)) !== null) {
      const token = m[0].toLowerCase().replace(/%40/g, "@").replace(/[.,;:]+$/, "");
      if (
        token.endsWith(".gserviceaccount.com") ||
        ALLOWED_PUBLIC_MODEL_IDS.has(token) ||
        ALLOWED_NON_MODEL_TOKENS.has(token)
      ) {
        continue;
      }
      // Allow prefix checks in source code such as `claude-` or `imagen-` (already excluded by [a-z0-9] after hyphen).
      findings.push(
        `[NON-PUBLIC-MODEL] ${rel}: unlisted model identifier "${m[0]}" (must be in public GA allowlist or configured only in user-local ~/.gemini-platform-bridge/models.json)`
      );
    }
  }

  // Verify git commit messages contain zero AI co-author trailers.
  try {
    const log = execFileSync("git", ["log", "-n", "50", "--format=%H %B"], {
      cwd: rootDir,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    });
    const trailerRe = new RegExp("Co-authored-" + "by:|sisyphus-dev-" + "ai", "i");
    if (trailerRe.test(log)) {
      findings.push("[GIT-HYGIENE] Disallowed AI commit trailer found in git history.");
    }
  } catch {
    // Ignore if executed outside a git checkout (e.g., extracted tarball).
  }

  return { filesScanned: files.length, findings };
}

const isDirect =
  process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (isDirect) {
  const { filesScanned, findings } = scanRepository(REPO_ROOT);
  if (findings.length > 0) {
    console.error(`Confidentiality & security gate FAILED (${findings.length} finding(s) across ${filesScanned} files):`);
    for (const f of findings) {
      console.error(`  - ${f}`);
    }
    process.exit(1);
  }
  console.log(`Confidentiality & security gate PASSED (${filesScanned} files scanned, 0 findings).`);
}
