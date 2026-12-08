// One Bun for the whole repository: `engines.bun` in package.json names it, every workflow reads it from there
// (setup-bun's bun-version-file), and what can't read it says the same version: the container image's base, the types
// and the setup in the docs. Each executable carries the Bun that builds it, so scripts/build.ts builds on that one only.

import { describe, expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";

const ROOT = resolve(import.meta.dir, "../..");
const read = (file: string) => readFileSync(join(ROOT, file), "utf8");
const pkg = JSON.parse(read("package.json")) as { engines?: { bun?: string }; devDependencies: Record<string, string> };
const BUN = pkg.engines?.bun ?? "";

describe("the repository's Bun", () => {
  test("is one exact version, in engines.bun, and the types are that version's", () => {
    expect(BUN).toMatch(/^\d+\.\d+\.\d+$/);
    expect(pkg.devDependencies["@types/bun"]).toBe(BUN);
  });

  test("every workflow sets up that one, read from package.json", () => {
    const workflows = readdirSync(join(ROOT, ".github/workflows")).filter((f) => f.endsWith(".yml"));
    for (const file of workflows) {
      const text = read(`.github/workflows/${file}`);
      const setups = text.split("\n").filter((l) => /uses: oven-sh\/setup-bun@/.test(l)).length;
      const fromFile = text.match(/^\s+bun-version-file: (\S+)$/gm) ?? [];
      expect([file, text.match(/^\s+bun-version: .*$/gm)]).toEqual([file, null]);
      expect([file, fromFile.length]).toEqual([file, setups]);
      for (const line of fromFile) expect([file, line.trim()]).toEqual([file, expect.stringMatching(/^bun-version-file: (fontego-cli\/)?package\.json$/)]);
    }
  });

  test("the container image is built with it", () => {
    const from = read("Dockerfile").match(/^FROM .*oven\/bun:\S+/gm) ?? [];
    expect(from.length).toBeGreaterThan(0);
    for (const line of from) expect(line).toEndWith(`oven/bun:${BUN}-slim`);
  });

  test("the docs ask for it", () => {
    for (const file of ["AGENTS.md", "CONTRIBUTING.md"]) {
      const named = [...read(file).matchAll(/\bBun\]?(?:\([^)]*\))? (\d+\.\d+\.\d+)/g)].map((m) => m[1]);
      expect([file, named.length > 0, [...new Set(named)]]).toEqual([file, true, [BUN]]);
    }
  });
});
