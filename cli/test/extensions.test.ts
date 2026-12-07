// The extensions installed with a server, as `fontego extensions` lists them: what each is and the views it adds to
// the web app, the problem of one that can't be used, and --json as the API answered.

import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { startTestServer, tempDir, type TestServer } from "./server.ts";

const MAIN = join(import.meta.dir, "../src/main.ts");
let s: TestServer;
let home: string;
let extensions: string;

async function fontego(...args: string[]) {
  const proc = Bun.spawn(["bun", MAIN, ...args], {
    stdin: "ignore",
    env: { ...process.env, XDG_CONFIG_HOME: home, XDG_CACHE_HOME: home, FONTEGO_URL: "", FONTEGO_TOKEN: "", FONTEGO_INSTANCE: "", FONTEGO_CREDENTIAL_STORE: "file", FONTEGO_BROWSER: "none", COLUMNS: "200" },
    stdout: "pipe",
    stderr: "pipe",
  });
  const [out, err, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
  return { out, err, code };
}

function extension(id: string, manifest: unknown) {
  const dir = join(extensions, id);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "index.html"), "<p>view</p>");
  writeFileSync(join(dir, "fontego-extension.json"), JSON.stringify(manifest));
}

beforeAll(async () => {
  extensions = tempDir("fontego-cli-extensions-");
  s = await startTestServer({ env: { FONTEGO_EXTENSIONS_DIR: extensions } });
  home = tempDir("fontego-cli-home-");
  const olga = await s.person("olga@example.org", "Olga");
  expect((await fontego("login", s.url, "--token", olga.token)).code).toBe(0);
});

test("extensions are in beta: off, the server offers none, says how to turn them on, and help marks the command", async () => {
  expect((await fontego("extensions")).out).toBe(
    "(no extensions on this server)\n\nExtensions are in beta, and off on this server: a server admin turns them on with fontego admin settings set extensions.enabled true\n",
  );
  expect(JSON.parse((await fontego("extensions", "--json")).out)).toMatchObject({ enabled: false, extensions: [] });
  expect((await fontego("help")).out).toMatch(/extensions +The extensions installed with this server and the views each adds to the web app \(beta\)/);
  expect((await fontego("help", "extensions")).out).toContain("(beta)");
  expect((await s.call(s.adminToken, "PUT", "/v1/admin/settings/extensions.enabled", { value: true })).status).toBe(200);
});
afterAll(async () => {
  await s.stop();
  rmSync(home, { recursive: true, force: true });
  rmSync(extensions, { recursive: true, force: true });
});

test("none, then each with its views, and one with a problem", async () => {
  expect((await fontego("extensions")).out).toBe("(no extensions on this server)\n");
  extension("map", {
    id: "map",
    name: "Map",
    version: "0.1.0",
    description: "The folder as a map.",
    views: [
      { id: "files", name: "Map", where: "files", page: "index.html" },
      { id: "calls", name: "Calls", where: "files", page: "index.html" },
    ],
  });
  extension("broken", { id: "broken", name: "Broken", version: "1.0.0", views: [{ id: "a", name: "A", where: "sidebar", page: "index.html" }] });
  const out = (await fontego("extensions")).out.split("\n");
  expect(out[0]).toMatch(/^EXTENSION +VERSION +VIEWS +DESCRIPTION +PROBLEM$/);
  expect(out[1]).toMatch(/^broken +1\.0\.0 +- +- +fontego-extension\.json: views\.0\.where is where the view shows: files$/);
  expect(out[2]).toMatch(/^map +0\.1\.0 +Map, Calls +The folder as a map\.$/);
  const json = JSON.parse((await fontego("extensions", "--json")).out);
  expect(json.extensions[1]).toEqual({
    id: "map",
    name: "Map",
    version: "0.1.0",
    description: "The folder as a map.",
    views: [
      { id: "files", name: "Map", where: "files", url: "/x/map/index.html" },
      { id: "calls", name: "Calls", where: "files", url: "/x/map/index.html" },
    ],
  });
  // A view of one, as each person's way to see a workspace's files in the web app
  expect((await fontego("preferences", "set", "filesView", "map.files")).out.trim()).toBe("filesView is now map.files.");
});
