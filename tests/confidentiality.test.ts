import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { PUBLIC_MODELS } from "../src/catalog/public-models.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, "..", "..");

describe("confidentiality & public-catalog firewall", () => {
  it("passes scripts/check-confidentiality.mjs with zero findings", () => {
    const scriptPath = path.join(REPO_ROOT, "scripts", "check-confidentiality.mjs");
    const output = execFileSync(process.execPath, [scriptPath], {
      cwd: REPO_ROOT,
      encoding: "utf8",
    });
    assert.match(output, /PASSED/);
  });

  it("ships strictly publicly documented GA models in PUBLIC_MODELS", () => {
    assert.ok(PUBLIC_MODELS.length >= 6);
    for (const model of PUBLIC_MODELS) {
      assert.equal(model.source, "public-ga");
      assert.ok(model.id.length > 0);
      assert.ok(model.publisher.length > 0);
    }
  });
});
