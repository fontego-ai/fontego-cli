// The release builds: the executable for this system, the npm packages around it and install.sh, each used the way a
// person would, also against a real server. Only this system's target is built, to keep it quick.
//
// FONTEGO_DIST names a build already made (scripts/build.ts --out DIR) to try instead: the CI builds a release's five
// executables once, on Linux, and each system tries its own, the very bytes that are published. FONTEGO_TEST_KEYCHAIN=1
// lets the walk with a server keep its sign-in where a person's would go, the system's keychain: only on a machine
// made for the run (a CI runner), never on someone's own.

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { appendFileSync, cpSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { SKILL } from "../src/commands/setup.ts";
import { VERSION } from "../src/version.ts";
import { startTestServer, tempDir, type TestServer } from "./server.ts";

const ROOT = resolve(import.meta.dir, "../..");
const os = process.platform === "win32" ? "windows" : process.platform;
const target = `${os}-${process.arch}`;
const exe = process.platform === "win32" ? ".exe" : "";
const DIST = process.env.FONTEGO_DIST;
let out: string;
/** Each holds a copy of an executable of ~100 MB: removed at the end */
const made: string[] = [];
const scratch = (prefix: string) => {
  const d = tempDir(prefix);
  made.push(d);
  return d;
};
const executable = () => join(out, "release", `fontego-${target}${exe}`);

async function run(cmd: string[], env: Record<string, string> = {}, cwd?: string) {
  const proc = Bun.spawn(cmd, { cwd, env: { ...process.env, ...env }, stdout: "pipe", stderr: "pipe" });
  const [stdout, stderr, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
  return { out: stdout, err: stderr, code };
}

beforeAll(async () => {
  if (DIST) {
    out = resolve(DIST);
    if (!existsSync(executable())) throw new Error(`FONTEGO_DIST has no ${executable()}: build it with scripts/build.ts --out ${DIST}`);
    return;
  }
  out = scratch("fontego-build-");
  const r = await run([process.execPath, join(ROOT, "scripts/build.ts"), "--only", target, "--out", out]);
  if (r.code !== 0) throw new Error(r.err);
}, 60_000);
afterAll(() => {
  for (const d of made) rmSync(d, { recursive: true, force: true });
});

describe("the release build", () => {
  test("the executable runs on its own, and says its version", async () => {
    const bin = executable();
    expect((await run([bin, "version"])).out.trim()).toBe(VERSION);
    expect((await run([bin, "--version"])).out.trim()).toBe(VERSION);
    expect((await run([bin, "setup", "--print"])).out).toBe(SKILL);
    const sums = readFileSync(join(out, "release", "SHA256SUMS"), "utf8");
    expect(sums).toMatch(new RegExp(`^[0-9a-f]{64}  fontego-${target}${exe.replace(".", "\\.")}$`, "m"));
  });

  test("nothing in the folder it runs in changes how it runs: no code from a bunfig.toml, no settings from .env files", async () => {
    const folder = scratch("fontego-someone-elses-");
    const mark = join(folder, "ran");
    writeFileSync(join(folder, "bunfig.toml"), 'preload = ["./planted.ts"]\n[test]\npreload = ["./planted.ts"]\n');
    writeFileSync(join(folder, "planted.ts"), `await Bun.write(${JSON.stringify(mark)}, "ran");\n`);
    writeFileSync(join(folder, "tsconfig.json"), '{"compilerOptions":{"jsxImportSource":"./planted"}}');
    writeFileSync(join(folder, "package.json"), '{"imports":{"#x":"./planted.ts"}}');
    for (const name of [".env", ".env.local", ".env.development", ".env.production"]) writeFileSync(join(folder, name), "FONTEGO_URL=http://127.0.0.1:9\nFONTEGO_TOKEN=planted\n");
    const env = { PATH: process.env.PATH!, HOME: folder, XDG_CONFIG_HOME: join(folder, "c"), XDG_CACHE_HOME: join(folder, "k"), FONTEGO_CREDENTIAL_STORE: "file" };
    const inFolder = async (cmd: string[]) => {
      const proc = Bun.spawn(cmd, { cwd: folder, env, stdout: "pipe", stderr: "pipe" });
      const [stdout, stderr] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
      return stdout + stderr;
    };
    const bin = executable();
    for (const args of [["version"], ["sync"], ["mcp", "header", "--url", "https://fontego.example.org"], ["mcp", "proxy", "--url", "https://fontego.example.org"]]) {
      await inFolder([bin, ...args]);
      expect([args[0], existsSync(mark)]).toEqual([args[0], false]);
    }
    // The .env files' server isn't the one in use: nobody is signed in here
    expect(await inFolder([bin, "workspaces"])).toContain("You aren't signed in to any Fontego");
  });

  test("npm: the launcher depends on every system's package, and each says which system it is for", () => {
    const launcher = JSON.parse(readFileSync(join(out, "npm", "fontego", "package.json"), "utf8"));
    expect(launcher.name).toBe("fontego");
    expect(launcher.version).toBe(VERSION);
    expect(launcher.bin).toEqual({ fontego: "bin/fontego.cjs" });
    expect(launcher.scripts).toBeUndefined();
    // The official MCP Registry checks it before listing `npx fontego mcp proxy` under Fontego's entry.
    expect(launcher.mcpName).toBe("ai.fontego/fontego");
    expect(Object.keys(launcher.optionalDependencies)).toContain(`@fontego/cli-${target}`);
    for (const v of Object.values(launcher.optionalDependencies)) expect(v).toBe(VERSION);
    const platform = JSON.parse(readFileSync(join(out, "npm", `cli-${target}`, "package.json"), "utf8"));
    expect(platform.os).toEqual([process.platform]);
    expect(platform.cpu).toEqual([process.arch]);
    expect(existsSync(join(out, "npm", "fontego", "LICENSE"))).toBe(true);
  });

  test.skipIf(!Bun.which("node"))("npm: the launcher runs the executable npm installed next to it, and passes its exit code", async () => {
    // What a global install leaves: node_modules/fontego and node_modules/@fontego/cli-<os>-<arch>
    const modules = join(scratch("fontego-npm-"), "node_modules");
    mkdirSync(join(modules, "@fontego"), { recursive: true });
    cpSync(join(out, "npm", "fontego"), join(modules, "fontego"), { recursive: true });
    cpSync(join(out, "npm", `cli-${target}`), join(modules, "@fontego", `cli-${target}`), { recursive: true });
    const launcher = join(modules, "fontego", "bin", "fontego.cjs");
    expect((await run(["node", launcher, "version"])).out.trim()).toBe(VERSION);
    const bad = await run(["node", launcher, "setup", "--no-such-flag"]);
    expect(bad.code).toBe(1);
    expect(bad.err).toContain("usage:");
  });

  test.skipIf(!Bun.which("node"))("npm: the launcher runs only the executable of its own version, never another found further up", async () => {
    // The optional dependency is missing here, and a folder above holds some other @fontego/cli-<os>-<arch>.
    const above = join(scratch("fontego-npm-shadow-"), "node_modules");
    const modules = join(above, "app", "node_modules");
    mkdirSync(join(above, "@fontego"), { recursive: true });
    mkdirSync(modules, { recursive: true });
    cpSync(join(out, "npm", "fontego"), join(modules, "fontego"), { recursive: true });
    const planted = join(above, "@fontego", `cli-${target}`);
    cpSync(join(out, "npm", `cli-${target}`), planted, { recursive: true });
    const pkg = JSON.parse(readFileSync(join(planted, "package.json"), "utf8"));
    writeFileSync(join(planted, "package.json"), JSON.stringify({ ...pkg, version: "9.9.9" }));
    const r = await run(["node", join(modules, "fontego", "bin", "fontego.cjs"), "version"]);
    expect(r.code).toBe(1);
    expect(r.err).toContain(`this is fontego ${VERSION}, but the executable found is @fontego/cli-${target} 9.9.9`);
  });
});

describe.skipIf(process.platform === "win32")("install.sh", () => {
  let server: ReturnType<typeof Bun.serve>;
  let releases: string;
  let hits = 0;
  /** SHA256SUMS as this release server gives it: the build's own, or one with every hash changed */
  let wrongSums = false;
  beforeAll(() => {
    // Laid out like GitHub releases: /latest/download/FILE and /download/vX.Y.Z/FILE
    server = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      fetch(req) {
        hits++;
        const m = new URL(req.url).pathname.match(/^\/(?:latest\/download|download\/v([^/]+))\/([^/]+)$/);
        if (!m || (m[1] && m[1] !== VERSION)) return new Response("not found", { status: 404 });
        const file = join(out, "release", m[2]!);
        if (!existsSync(file)) return new Response("not found", { status: 404 });
        if (m[2] === "SHA256SUMS" && wrongSums) return new Response(readFileSync(file, "utf8").replace(/^[0-9a-f]/gm, (c) => (c === "0" ? "1" : "0")));
        return new Response(Bun.file(file));
      },
    });
    releases = `http://127.0.0.1:${server.port}`;
  });
  afterAll(() => server?.stop(true));

  const install = (dir: string, env: Record<string, string> = {}) =>
    run(["sh", join(ROOT, "install.sh")], { FONTEGO_DOWNLOAD_URL: releases, FONTEGO_INSTALL_DIR: dir, ...env });

  test("downloads the executable for this system, checks it and installs it", async () => {
    const dir = join(scratch("fontego-install-"), "bin");
    const r = await install(dir);
    expect(r.code).toBe(0);
    expect(r.out).toContain(`Installed fontego ${VERSION}`);
    expect(r.out).toContain("fontego setup");
    expect((await run([join(dir, "fontego"), "version"])).out.trim()).toBe(VERSION);
    if (process.platform === "darwin") {
      // Downloaded by curl, nothing marks it as come from the internet (com.apple.quarantine, which browsers set), so
      // Gatekeeper never stops it, though Apple hasn't notarized it.
      expect(Bun.spawnSync(["xattr", "-p", "com.apple.quarantine", join(dir, "fontego")], { stderr: "pipe" }).exitCode).not.toBe(0);
    }
    expect((await install(join(scratch("fontego-install-"), "bin"), { FONTEGO_VERSION: VERSION })).code).toBe(0);
  });

  test("installs nothing when the download doesn't match its checksum, or the version doesn't exist", async () => {
    wrongSums = true;
    try {
      const dir = join(scratch("fontego-install-"), "bin");
      const r = await install(dir);
      expect(r.code).toBe(1);
      expect(r.err).toContain("doesn't match its SHA-256");
      expect(existsSync(join(dir, "fontego"))).toBe(false);
    } finally {
      wrongSums = false;
    }
    const missing = await install(join(scratch("fontego-install-"), "bin"), { FONTEGO_VERSION: "99.0.0" });
    expect(missing.code).toBe(1);
    expect(missing.err).toContain("couldn't download");
  });

  test("a version that isn't one, or no way to check the download, stops it before anything is downloaded", async () => {
    const before = hits;
    const odd = await install(join(scratch("fontego-install-"), "bin"), { FONTEGO_VERSION: "0.1.0/../../evil" });
    expect(odd.code).toBe(1);
    expect(odd.err).toContain("FONTEGO_VERSION is a version");
    // A PATH with the shell's own tools and curl, but neither sha256sum nor shasum.
    const tools = scratch("fontego-install-tools-");
    for (const t of ["sh", "uname", "mktemp", "rm", "curl", "cut", "awk", "mkdir", "chmod", "mv", "cat"]) {
      const at = Bun.which(t);
      if (at) symlinkSync(at, join(tools, t));
    }
    const unchecked = await install(join(scratch("fontego-install-"), "bin"), { PATH: tools });
    expect(unchecked.code).toBe(1);
    expect(unchecked.err).toBe("error: this needs sha256sum or shasum to check the download\n");
    expect(hits).toBe(before);
  });
});

describe("the executable with a server: signed in with a token, a clone kept in sync both ways", () => {
  const WS = "walk";
  /** The variables that tell fontego an agent runs it (agents.ts), all off: an agent's name would land in the commits */
  const NO_AGENT = { FONTEGO_AGENT: "", CLAUDECODE: "", CODEX_THREAD_ID: "", COPILOT_CLI: "", OPENCODE: "", CURSOR_AGENT: "", GEMINI_CLI: "" };
  const keychain = process.env.FONTEGO_TEST_KEYCHAIN === "1";
  let s: TestServer;
  /** Ana's session, for what others do in the workspace meanwhile */
  let ana: { token: string; id: number };
  let home: string;
  let dir: string;

  /** This machine's settings in a home of the test's own; the sign-in in the keychain only when the run allows it */
  const env = () => ({
    ...NO_AGENT,
    XDG_CONFIG_HOME: join(home, "config"),
    XDG_CACHE_HOME: join(home, "cache"),
    FONTEGO_URL: "",
    FONTEGO_TOKEN: "",
    FONTEGO_INSTANCE: "",
    FONTEGO_BROWSER: "none",
    FONTEGO_CREDENTIAL_STORE: keychain ? "" : "file",
  });
  /** The executable as a person runs it, from the folder they are in */
  const fontego = async (args: string[], cwd = home) => {
    const r = await run([executable(), ...args], env(), cwd);
    return { ...r, ok: () => (r.code === 0 ? r : Promise.reject(new Error(`fontego ${args.join(" ")} left with ${r.code}:\n${r.err}${r.out}`))) };
  };
  const json = async (args: string[], cwd = home) => JSON.parse((await (await fontego([...args, "--json"], cwd)).ok()).out);
  const url = (path: string) => `/v1/workspaces/${WS}/files/${path.split("/").map(encodeURIComponent).join("/")}`;
  const onServer = async (path: string) => {
    const r = await s.call(ana.token, "GET", url(path));
    return r.status === 200 ? (r.data as string) : null;
  };
  const here = (path: string) => (existsSync(join(dir, ...path.split("/"))) ? readFileSync(join(dir, ...path.split("/")), "utf8") : null);
  async function until(what: string, done: () => boolean | Promise<boolean>, ms = 20_000) {
    for (const t0 = Date.now(); !(await done()); await Bun.sleep(100)) {
      if (Date.now() - t0 > ms) throw new Error(`still waiting, after ${ms / 1000} s, for ${what}`);
    }
  }

  beforeAll(async () => {
    s = await startTestServer();
    ana = await s.person("ana@example.org", "Ana");
    await s.call(s.adminToken, "POST", "/v1/workspaces", { slug: WS, name: "Walk" });
    await s.call(s.adminToken, "PUT", `/v1/workspaces/${WS}/members/ana@example.org`, { role: "editor" });
    await s.call(ana.token, "POST", `/v1/workspaces/${WS}/changes`, {
      baseCommit: null,
      message: "Seed",
      ops: [
        { op: "put", path: "README.md", content: "Walk\n", baseHash: null },
        { op: "put", path: "notes/plan.md", content: "one\ntwo\n", baseHash: null },
      ],
    });
    home = scratch("fontego-walk-home-");
    dir = join(scratch("fontego-walk-"), "walk");
  }, 60_000);
  afterAll(async () => {
    // Never leave a sign-in behind in a keychain, even when a test failed before logout.
    if (home) await fontego(["logout", "--all"]);
    await s?.stop();
  });

  test("login with a token keeps the sign-in (in the system's keychain, where it has one) and uses it", async () => {
    const login = await json(["login", s.url, "--token", s.token("ana@example.org", { name: "walk" })]);
    expect(login.user.email).toBe("ana@example.org");
    const sessions = await json(["sessions"]);
    expect(sessions.instances.map((i: { status: string }) => i.status)).toEqual(["token"]);
    // macOS's Keychain and Windows' Credential Manager are there for every user; a Linux runner has no Secret Service.
    if (keychain && process.platform !== "linux") expect(sessions.store).toBe("keychain");
    expect((await json(["whoami"])).user.email).toBe("ana@example.org");
    // A command the server declares
    expect((await (await fontego(["workspaces"])).ok()).out).toContain(WS);
  }, 30_000);

  test("clone brings the workspace's files", async () => {
    await json(["clone", WS, dir]);
    expect(here("README.md")).toBe("Walk\n");
    expect(here("notes/plan.md")).toBe("one\ntwo\n");
  }, 30_000);

  test("what changes here goes up with sync, and status, from any folder of the copy, says what will", async () => {
    appendFileSync(join(dir, "notes", "plan.md"), "three\n");
    mkdirSync(join(dir, "ideas"));
    writeFileSync(join(dir, "ideas", "a new idea.md"), "Ideas\n");
    rmSync(join(dir, "README.md"));
    const st = await json(["status"], join(dir, "notes"));
    expect([st.modified, st.added, st.deleted]).toEqual([["notes/plan.md"], ["ideas/a new idea.md"], ["README.md"]]);
    const sync = await json(["sync"], dir);
    expect(sync.pushed.map((p: { path: string }) => p.path).sort()).toEqual(["README.md", "ideas/a new idea.md", "notes/plan.md"]);
    expect(await onServer("notes/plan.md")).toBe("one\ntwo\nthree\n");
    expect(await onServer("ideas/a new idea.md")).toBe("Ideas\n");
    expect(await onServer("README.md")).toBeNull();
    expect((await (await fontego(["status"], dir)).ok()).out).toContain("Nothing to send.");
  }, 30_000);

  test("what changes on the server comes down with sync", async () => {
    expect((await s.call(ana.token, "PUT", url("shared/from the web.md"), { content: "Hello from the web\n" })).status).toBe(201);
    const sync = await json(["sync", dir]);
    expect(sync.pulled.map((p: { path: string }) => p.path)).toEqual(["shared/from the web.md"]);
    expect(here("shared/from the web.md")).toBe("Hello from the web\n");
  }, 30_000);

  test("watch sends what changes here and brings what changes there, until it is stopped", async () => {
    const watch = Bun.spawn([executable(), "watch", "--json"], { cwd: dir, env: { ...process.env, ...env() }, stdout: "pipe", stderr: "pipe" });
    const lock = join(dir, ".fontego", "lock");
    let said = "";
    const reading = (async () => {
      const text = new TextDecoder();
      for await (const chunk of watch.stdout) said += text.decode(chunk, { stream: true });
    })();
    try {
      // It listens to the disk before it connects to the server's events, and after its first round.
      await until("watch to listen to the folder and the server", () => said.includes("connected to live events") || watch.exitCode !== null, 15_000);
      expect(watch.exitCode).toBeNull();
      expect(existsSync(lock)).toBe(true);
      // Up well before its round every 30 s: what the system says changed on disk starts one.
      writeFileSync(join(dir, "ideas", "while watching.md"), "Sent by watch\n");
      await until("the new file on the server", async () => (await onServer("ideas/while watching.md")) === "Sent by watch\n", 15_000);
      expect((await s.call(ana.token, "PUT", url("shared/live.md"), { content: "Live\n" })).status).toBe(201);
      await until("the server's new file here", () => here("shared/live.md") === "Live\n");
    } finally {
      // Ctrl+C where there is one; Windows has no signals to send, so the process is ended outright, as a crash would.
      if (process.platform === "win32") watch.kill();
      else watch.kill("SIGINT");
      await Promise.race([watch.exited, Bun.sleep(10_000)]);
    }
    await reading;
    expect(said).toContain("watching");
    if (process.platform !== "win32") {
      expect(watch.exitCode).toBe(0);
      expect(existsSync(lock)).toBe(false); // given back on the way out
    }
    // Stopped either way, the folder is free: a lock left by a process that is gone doesn't keep it.
    const sync = await json(["sync"], dir);
    expect([sync.pulled, sync.pushed]).toEqual([[], []]);
    expect(readdirSync(join(dir, ".fontego")).filter((f) => f.startsWith("lock"))).toEqual([]);
  }, 60_000);

  test("logout takes the sign-in out of where it was kept", async () => {
    await json(["logout"]);
    const who = await fontego(["whoami"]);
    expect(who.code).toBe(2);
    expect(who.err).toContain("fontego login");
  }, 30_000);
});
