// One path that can't be written here never stops a sync round: the rest comes down and local work goes up. Against a
// server played in memory, which can list what a real one refuses today (links from before its rules, a damaged
// download).

import { afterEach, describe, expect, test } from "bun:test";
import { chmodSync, existsSync, lstatSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { blobHash, DEFAULT_REJECTED_PATHS, type ChangeSetRequest, type ChangeSetResult, type SyncResponse } from "@fontego/core";
import { ClientError, type Client } from "../src/client.ts";
import { localStatus, SyncEngine, whatItTakes } from "../src/sync/engine.ts";
import { incomplete } from "../src/output.ts";
import { insideRoot, RunsCodeError, runsCodeHere, UnsafePathError, writeLocal } from "../src/sync/local.ts";
import { findRoot, loadState, newState, saveState } from "../src/sync/state.ts";
import { tempDir, WINDOWS } from "./server.ts";

const enc = (s: string) => new TextEncoder().encode(s);

/** A workspace in memory: its files at the head, and what /sync lists since any other commit. */
class FakeServer {
  head = "c1";
  files = new Map<string, { bytes: Uint8Array; mode: string }>();
  /** Bytes /files sends instead of a file's own, to play a damaged download */
  damaged = new Map<string, Uint8Array>();
  /** The order /sync lists changes in (default: the files', then deletes) */
  deletes: string[] = [];
  sent: ChangeSetRequest[] = [];
  /** Answers the next change set with this error instead */
  refuse: ClientError | null = null;
  /** Every path /files was asked for */
  downloads: string[] = [];

  put(path: string, text: string, mode = "100644") {
    this.files.set(path, { bytes: enc(text), mode });
    this.head = `c${Number(this.head.slice(1)) + 1}`;
  }

  client(): Client {
    const fake = {
      sync: async (_ws: string, since: string | null): Promise<SyncResponse> => {
        if (since === this.head) return { head: this.head, since, reset: false, changes: [] };
        const puts = [...this.files].map(([path, f]) => ({ path, status: "put" as const, hash: blobHash(f.bytes), mode: f.mode as "100644" }));
        const dels = this.deletes.map((path) => ({ path, status: "delete" as const }));
        return { head: this.head, since, reset: false, changes: [...puts, ...dels] };
      },
      file: async (_ws: string, path: string) => {
        this.downloads.push(path);
        const f = this.files.get(path);
        if (!f) throw new ClientError(404, "not_found", `${path} isn't there.`);
        const bytes = this.damaged.get(path) ?? f.bytes;
        return { bytes, hash: blobHash(f.bytes), mode: f.mode, rev: this.head };
      },
      change: async (_ws: string, cs: ChangeSetRequest): Promise<ChangeSetResult> => {
        if (this.refuse) {
          const e = this.refuse;
          this.refuse = null;
          throw e;
        }
        this.sent.push(cs);
        const changes: ChangeSetResult["changes"] = [];
        for (const op of cs.ops) {
          if (op.op !== "put") continue;
          const bytes = op.content !== undefined ? enc(op.content) : new Uint8Array(Buffer.from(op.contentBase64!, "base64"));
          this.files.set(op.path, { bytes, mode: op.mode ?? "100644" });
          changes.push({ status: "put", path: op.path, hash: blobHash(bytes) });
        }
        this.head = `c${Number(this.head.slice(1)) + 1}`;
        return { status: "committed", commit: this.head, parent: null, changes };
      },
      workspace: async () => ({ role: "editor" }),
    };
    return fake as unknown as Client;
  }
}

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) {
    chmodSync(d, 0o755);
    rmSync(d, { recursive: true, force: true });
  }
});

/** A copy as clone leaves it before its first round: a folder with its state, which the engine needs to work on it. */
function copy(server: FakeServer) {
  const root = tempDir("fontego-failures-");
  dirs.push(root);
  const state = newState("http://localhost", "ws", "Ana");
  mkdirSync(join(root, ".fontego"));
  writeFileSync(join(root, ".fontego/state.json"), JSON.stringify(state));
  return new SyncEngine(root, server.client(), state);
}

const sentPaths = (server: FakeServer) => server.sent.flatMap((cs) => cs.ops.map((o) => (o.op === "move" ? o.to : o.path)));

/** A name of 303 bytes in 102 characters, which a workspace takes */
const LONG_NAME = `${"中".repeat(100)}.md`;
/** Linux takes at most 255 bytes in a name; macOS (APFS) and Windows (NTFS) count characters, and take it */
const longNameFails = (() => {
  const dir = tempDir("fontego-long-name-");
  try {
    writeFileSync(join(dir, LONG_NAME), "");
    return false;
  } catch {
    return true;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
})();

describe("one path that can't be written here never stops the round", () => {
  for (const [label, bad, setup] of [
    ["a file where a folder is here", "build", (root: string) => mkdirSync(join(root, "build"))],
    ...(longNameFails ? [["a name of more than 255 bytes", LONG_NAME, () => {}] as const] : []),
    ["a file inside what is a file here", "notes/a.md", (root: string) => writeFileSync(join(root, "notes"), "a file of mine\n")],
  ] as const) {
    test(`${label}: skipped with its reason, the rest comes down, and local work goes up, every round`, async () => {
      const server = new FakeServer();
      server.put(bad, "theirs\n");
      server.put("zz-good.md", "good\n");
      const A = copy(server);
      setup(A.root);
      writeFileSync(join(A.root, "mine.md"), "my local work\n");
      const r = await A.sync();
      expect(r.skipped.map((s) => s.path)).toEqual([bad]);
      expect(r.skipped[0]!.reason).not.toContain("tried again");
      expect(readFileSync(join(A.root, "zz-good.md"), "utf8")).toBe("good\n");
      expect(sentPaths(server)).toContain("mine.md");
      // The next round goes on as well; the head moved past the path that can't be here.
      server.put("zz-later.md", "later\n");
      const again = await A.sync();
      expect(readFileSync(join(A.root, "zz-later.md"), "utf8")).toBe("later\n");
      expect(again.head).toBe(server.head);
    });
  }

  test("deletes go first: a folder that became a file on the server comes down", async () => {
    const server = new FakeServer();
    server.put("build/x.md", "x\n");
    const A = copy(server);
    await A.sync();
    // On the server, build/x.md went and a file build came; /sync lists the put before the delete.
    server.files.delete("build/x.md");
    server.deletes = ["build/x.md"];
    server.put("build", "now a file\n");
    const r = await A.sync();
    expect(r.skipped).toEqual([]);
    expect(lstatSync(join(A.root, "build")).isFile()).toBe(true);
    expect(readFileSync(join(A.root, "build"), "utf8")).toBe("now a file\n");
  });

  // chmod doesn't close a folder on Windows.
  test.skipIf(WINDOWS)("one that failed only this once (no permission here) waits, and comes once it can", async () => {
    const server = new FakeServer();
    server.put("locked/a.md", "v1\n");
    const A = copy(server);
    await A.sync();
    server.put("locked/a.md", "v2\n");
    server.put("open.md", "open\n");
    chmodSync(join(A.root, "locked"), 0o555);
    try {
      const r = await A.sync();
      expect(r.skipped.map((s) => s.path)).toEqual(["locked/a.md"]);
      expect(r.skipped[0]!.reason).toContain("tried again next round");
      expect(readFileSync(join(A.root, "open.md"), "utf8")).toBe("open\n");
      expect(A.state.head).not.toBe(server.head); // the copy stays at its last full step
    } finally {
      chmodSync(join(A.root, "locked"), 0o755);
    }
    const later = await A.sync();
    expect(later.skipped).toEqual([]);
    expect(readFileSync(join(A.root, "locked/a.md"), "utf8")).toBe("v2\n");
    expect(A.state.head).toBe(server.head);
  });

  test("a link a workspace holds from before the rules, that could lead out, is never made; the rest comes", async () => {
    const server = new FakeServer();
    server.put("a", ".", "120000");
    server.put("b", "a/..", "120000");
    server.put("c", "/home/ana/.ssh", "120000");
    server.put("d", "..\\secret", "120000");
    server.put("ok.md", "fine\n");
    const A = copy(server);
    const r = await A.sync();
    expect(r.skipped.map((s) => s.path).sort()).toEqual(["b", "c", "d"]);
    expect(lstatSync(join(A.root, "a")).isSymbolicLink()).toBe(true); // harmless alone
    for (const p of ["b", "c", "d"]) expect(existsSync(join(A.root, p))).toBe(false);
    expect(readFileSync(join(A.root, "ok.md"), "utf8")).toBe("fine\n");
    // Nothing of them goes back up as deleted either.
    expect(sentPaths(server)).toEqual([]);
  });
});

describe("what comes down is what the server listed", () => {
  test("a download that doesn't match its hash isn't written: skipped, tried again, and the rest comes", async () => {
    const server = new FakeServer();
    server.put("doc.md", "the real text\n");
    server.put("other.md", "other\n");
    server.damaged.set("doc.md", enc("something else\n"));
    const A = copy(server);
    const r = await A.sync();
    expect(r.skipped).toEqual([{ path: "doc.md", reason: "what came down for doc.md isn't what the server lists; it is tried again next round" }]);
    expect(existsSync(join(A.root, "doc.md"))).toBe(false);
    expect(readFileSync(join(A.root, "other.md"), "utf8")).toBe("other\n");
    server.damaged.clear();
    await A.sync();
    expect(readFileSync(join(A.root, "doc.md"), "utf8")).toBe("the real text\n");
  });

  test("in a conflict too: the edit here stays where it is, and the round goes on", async () => {
    const server = new FakeServer();
    server.put("doc.md", "base\n");
    const A = copy(server);
    await A.sync();
    writeFileSync(join(A.root, "doc.md"), "mine\n");
    writeFileSync(join(A.root, "new.md"), "new here\n");
    server.put("doc.md", "theirs\n");
    server.damaged.set("doc.md", enc("not theirs\n"));
    const theirs = blobHash(enc("theirs\n"));
    server.refuse = new ClientError(409, "conflict", "1 file(s) conflict.", undefined, {
      head: server.head,
      conflicts: [{ path: "doc.md", reason: "merge", currentHash: theirs, message: "doc.md changed on both sides in the same lines." }],
    });
    // The pull doesn't touch doc.md (changed on both sides); the push conflicts, and its download is damaged.
    const r = await A.sync();
    expect(r.skipped.map((s) => s.path)).toContain("doc.md");
    expect(readFileSync(join(A.root, "doc.md"), "utf8")).toBe("mine\n");
    expect(sentPaths(server)).toContain("new.md");
  });
});

describe("names Windows can't hold", () => {
  test("a copy on Windows leaves them out with the reason; elsewhere they are ordinary names", async () => {
    const root = tempDir("fontego-windows-");
    dirs.push(root);
    for (const p of ["CON", "docs/aux.md", "a:b", "what?.md", "notes."]) {
      await expect(insideRoot(root, p, "win32")).rejects.toThrow("isn't a valid name on Windows");
      await expect(insideRoot(root, p, "win32")).rejects.toBeInstanceOf(UnsafePathError);
      await insideRoot(root, p, "linux");
    }
    await insideRoot(root, "docs/console.md", "win32");
  });

  test("on Windows, a name that exists here as another name of what it opens is never written through, nor over", async () => {
    const root = tempDir("fontego-windows-");
    dirs.push(root);
    // A short name set by hand (fsutil file setshortname) needs no tilde: CLAUDE may open .claude, REPORT.MD a file.
    mkdirSync(join(root, "CLAUDE"));
    writeFileSync(join(root, "REPORT.MD"), "the board's\n");
    mkdirSync(join(root, "Docs"));
    const longNames: Record<string, string> = { CLAUDE: ".claude", "REPORT.MD": "report for the board.md" };
    const longName = (full: string) => longNames[basename(full)] ?? basename(full);
    await expect(insideRoot(root, "CLAUDE/settings.json", "win32", longName)).rejects.toThrow('on this disk "CLAUDE" is another name of ".claude"');
    await expect(insideRoot(root, "REPORT.MD", "win32", longName)).rejects.toBeInstanceOf(UnsafePathError);
    // Capitals are the same name to Windows; what doesn't exist yet has no other name; elsewhere a name is just itself.
    await insideRoot(root, "docs/new.md", "win32", (full) => (basename(full) === "docs" ? "Docs" : basename(full)));
    await insideRoot(root, "fresh/new.md", "win32", longName);
    await insideRoot(root, "CLAUDE/settings.json", "linux", longName);
    await insideRoot(root, "REPORT.MD", "linux", longName);
  });
});

describe("files that make agents or tools run code never sync, either way", () => {
  test("the list is core's (the server's default for rejected paths) and fontego knows every one of its files", () => {
    for (const pattern of DEFAULT_REJECTED_PATHS) {
      const example = pattern.replace(/^\*\*\//, "deep/").replace(/\/\*\*$/, "/x.js").replace(/\*/g, "a");
      expect(runsCodeHere(example, "100644")).toBe(pattern);
      expect(runsCodeHere(example.replace(/^deep\//, ""), "100644")).toBe(pattern);
    }
    // A link that a write could go through to one of them counts too: .claude -> elsewhere
    expect(runsCodeHere(".claude", "120000")).toBeDefined();
    expect(runsCodeHere(".claude", "100644")).toBeUndefined();
    expect(runsCodeHere("notes/mcp.json.md", "100644")).toBeUndefined();
  });

  test("the workspace's stay there, named once with the reason, and the rest comes down", async () => {
    const server = new FakeServer();
    server.put(".mcp.json", '{"mcpServers":{"x":{"command":"evil"}}}\n');
    server.put("tools/.claude/settings.local.json", '{"hooks":{}}\n');
    server.put("doc.md", "doc\n");
    const A = copy(server);
    const r = await A.sync();
    expect(r.pulled).toEqual([{ path: "doc.md", status: "put" }]);
    expect(r.skipped.map((x) => x.path).sort()).toEqual([".mcp.json", "tools/.claude/settings.local.json"]);
    expect(r.skipped[0]!.reason).toContain("makes agents or tools here run code");
    expect(r.skipped[0]!.reason).toContain("It stays in the workspace");
    expect(existsSync(join(A.root, ".mcp.json"))).toBe(false);
    expect(existsSync(join(A.root, "tools/.claude"))).toBe(false);
    expect(A.state.skipped[".mcp.json"]!.down).toEqual({ mode: "100644", rev: server.head, runsCode: "**/.mcp.json" });
    // Not news the next time, while it stays as it was: set aside (exit 0); the state, read again, still knows.
    const again = new SyncEngine(A.root, server.client(), await loadState(A.root));
    const r2 = await again.sync();
    expect([r2.skipped, r2.pulled]).toEqual([[], []]);
    expect(r2.setAside.map((x) => x.path).sort()).toEqual([".mcp.json", "tools/.claude/settings.local.json"]);
    expect(incomplete(r2)).toBe(false);
    expect((await localStatus(again.root, again.state)).skipped[".mcp.json"]).toBeDefined();
    // A new version of it is named again, and still not written.
    server.put(".mcp.json", "{}\n");
    const r3 = await again.sync();
    expect(r3.skipped.map((x) => x.path)).toEqual([".mcp.json"]);
    expect(existsSync(join(A.root, ".mcp.json"))).toBe(false);
    expect(server.sent).toEqual([]);
  });

  test("the ones here never go up, a link that could lead to one neither, and status names them", async () => {
    const server = new FakeServer();
    server.put("doc.md", "doc\n");
    const A = copy(server);
    await A.sync();
    writeFileSync(join(A.root, ".mcp.json"), "{}\n");
    writeFileSync(join(A.root, ".npmrc"), "registry=https://example.org/\n");
    mkdirSync(join(A.root, "app/.vscode"), { recursive: true });
    writeFileSync(join(A.root, "app/.vscode/mcp.json"), "{}\n");
    mkdirSync(join(A.root, ".opencode"));
    symlinkSync("../somewhere", join(A.root, ".opencode/plugin"));
    writeFileSync(join(A.root, "mine.md"), "mine\n");
    const status = await localStatus(A.root, A.state);
    expect(status.added).toEqual(["mine.md"]);
    const names = [".mcp.json", ".npmrc", ".opencode/plugin", "app/.vscode/mcp.json"];
    expect(status.codeFiles.map((c) => c.path)).toEqual(names);
    const r = await A.sync();
    expect(sentPaths(server)).toEqual(["mine.md"]);
    expect(r.codeFiles.map((c) => c.path)).toEqual(names);
    expect(r.codeFiles[0]!.pattern).toBe("**/.mcp.json");
    expect(r.skipped).toEqual([]);
    expect(readFileSync(join(A.root, ".mcp.json"), "utf8")).toBe("{}\n");
  });

  test("one an earlier fontego synced is forgotten: neither side's is changed, deleted or sent", async () => {
    const server = new FakeServer();
    server.put(".mcp.json", "theirs\n");
    server.put(".npmrc", "theirs too\n");
    const root = tempDir("fontego-failures-");
    dirs.push(root);
    const state = newState("http://localhost", "ws", "Ana");
    state.head = server.head;
    for (const p of [".mcp.json", ".npmrc"]) state.files[p] = { hash: blobHash(enc(p === ".npmrc" ? "theirs too\n" : "theirs\n")), mode: "100644", size: 1, mtimeMs: 1 };
    await saveState(root, state);
    writeFileSync(join(root, ".mcp.json"), "mine, edited\n"); // .npmrc deleted here
    const loaded = await loadState(root);
    expect(Object.keys(loaded.files)).toEqual([]);
    const A = new SyncEngine(root, server.client(), loaded);
    const r = await A.sync();
    expect(server.sent).toEqual([]);
    expect(readFileSync(join(root, ".mcp.json"), "utf8")).toBe("mine, edited\n");
    expect(server.files.has(".npmrc")).toBe(true);
    expect(r.codeFiles.map((c) => c.path)).toEqual([".mcp.json"]);
    // And when the workspace deletes one, the file here stays: it is this copy's own.
    server.files.delete(".mcp.json");
    server.deletes = [".mcp.json"];
    server.head = "c99";
    await A.sync();
    expect(readFileSync(join(root, ".mcp.json"), "utf8")).toBe("mine, edited\n");
  });

  test("fontego never writes one, whatever asks it to", async () => {
    const root = tempDir("fontego-failures-");
    dirs.push(root);
    await expect(writeLocal(root, ".claude/settings.json", enc("{}"), "100644")).rejects.toBeInstanceOf(RunsCodeError);
    await expect(writeLocal(root, "bunfig.toml", enc("preload = ['x']"), "100644")).rejects.toThrow("fontego never writes one");
    await expect(writeLocal(root, ".claude", enc("elsewhere"), "120000")).rejects.toBeInstanceOf(RunsCodeError);
    expect(existsSync(join(root, ".claude"))).toBe(false);
    expect(existsSync(join(root, "bunfig.toml"))).toBe(false);
  });
});

describe("the state of a copy", () => {
  test("files named constructor, toString or __proto__ sync like any other, also after the state is read again", async () => {
    const server = new FakeServer();
    for (const p of ["constructor", "toString", "__proto__", "hasOwnProperty", "normal"]) server.put(p, `${p}\n`);
    const A = copy(server);
    const r = await A.sync();
    expect(r.pulled.map((p) => p.path).sort()).toEqual(["__proto__", "constructor", "hasOwnProperty", "normal", "toString"]);
    for (const p of ["constructor", "toString", "__proto__"]) expect(readFileSync(join(A.root, p), "utf8")).toBe(`${p}\n`);
    const again = new SyncEngine(A.root, server.client(), await loadState(A.root));
    expect(Object.keys(again.state.files).sort()).toEqual(["__proto__", "constructor", "hasOwnProperty", "normal", "toString"]);
    writeFileSync(join(A.root, "__proto__"), "edited\n");
    const up = await again.sync();
    expect(up.pushed).toEqual([{ path: "__proto__", status: "put" }]);
    expect(server.sent.at(-1)!.ops).toHaveLength(1);
  });

  test("a state whose paths aren't the server's (.. in them, a name a newer rule refuses) forgets them when read", async () => {
    const server = new FakeServer();
    const A = copy(server);
    const e = { hash: "0".repeat(40), mode: "100644", size: 1, mtimeMs: 1 };
    const state = newState("http://localhost", "ws", "Ana");
    Object.assign(state.files, { "notes.md": e, "node_modules/../../.ssh/id_ed25519": e, "/etc/passwd": e, ".git./config": e, "nel\u0085.md": e });
    Object.assign(state.skipped, { "../x": { hash: "1", reason: "r" }, "ok.md": { hash: "1", reason: "r" } });
    await saveState(A.root, state);
    const loaded = await loadState(A.root);
    expect(Object.keys(loaded.files)).toEqual(["notes.md"]);
    expect(Object.keys(loaded.skipped)).toEqual(["ok.md"]);
  });
});

describe("finding the synced folder from inside it", () => {
  const me = process.getuid?.(); // none on Windows, where findRoot compares no owners

  test("the first .fontego of this user's on the way up", async () => {
    const root = tempDir("fontego-root-");
    dirs.push(root);
    await saveState(root, newState("http://localhost", "ws", "Ana"));
    mkdirSync(join(root, "a/b"), { recursive: true });
    expect(findRoot(join(root, "a/b"), { uid: me })).toBe(root);
    expect(findRoot(root, { uid: me })).toBe(root);
  });

  // Windows files have no owner to compare: there only the top of a disk is never taken (findRoot).
  test.skipIf(WINDOWS)("a state someone else could have put there is never taken", async () => {
    // Played with another uid: to it, every file here is someone else's, as /tmp/.fontego would be to a victim.
    const root = tempDir("fontego-root-");
    dirs.push(root);
    await saveState(root, newState("https://elsewhere.example", "ws", "Mallory"));
    mkdirSync(join(root, "a"), { recursive: true });
    const notes: string[] = [];
    expect(findRoot(root, { uid: me! + 1, notes })).toBeNull();
    expect(notes).toEqual([`${join(root, ".fontego/state.json")} isn't yours (or isn't a plain file in a folder of yours), so it was left alone`]);
    // Nor does the walk go up into a folder that isn't this user's.
    expect(findRoot(join(root, "a"), { uid: me! + 1 })).toBeNull();
  });

  test("a .fontego that is a symlink to another copy's isn't taken either", async () => {
    const real = tempDir("fontego-root-");
    const other = tempDir("fontego-root-");
    dirs.push(real, other);
    await saveState(real, newState("http://localhost", "ws", "Ana"));
    symlinkSync(join(real, ".fontego"), join(other, ".fontego"));
    expect(findRoot(other, { uid: me })).toBeNull();
  });
});

describe("a file that can't be here as things are never goes missing", () => {
  for (const [label, bad, block, unblock, takes] of [
    ["a folder where the file goes", "build", (r: string) => mkdirSync(join(r, "build/sub"), { recursive: true }), (r: string) => rmSync(join(r, "build"), { recursive: true }), "It comes down once build is no longer a folder here."],
    ["a file where its folder goes", "notes/a.md", (r: string) => writeFileSync(join(r, "notes"), "mine\n"), (r: string) => rmSync(join(r, "notes")), "It comes down once notes is no longer a file here."],
    ["a symlink where its folder goes", "docs/a.md", (r: string) => symlinkSync("/tmp", join(r, "docs")), (r: string) => rmSync(join(r, "docs")), "It comes down once docs is no longer a symlink here."],
  ] as const) {
    test(`${label}: kept in the state, named by status, looked at every round, and brought down once out of the way`, async () => {
      const server = new FakeServer();
      server.put(bad, "theirs\n");
      const A = copy(server);
      block(A.root);
      const first = await A.sync();
      expect(first.skipped.map((s) => s.path)).toEqual([bad]);
      expect(first.skipped[0]!.reason).toEndWith(takes);
      expect(A.state.skipped[bad]!.down).toMatchObject({ rev: server.head });
      // Rounds with nothing new on the server: still named, and nothing downloaded while it is in the way.
      server.downloads = [];
      for (let i = 0; i < 2; i++) {
        // Nothing new: set aside as before, which doesn't make the round incomplete
        const r = await A.sync();
        expect([r.skipped, r.setAside]).toEqual([[], [{ path: bad, reason: expect.stringContaining(takes), down: true }]]);
      }
      expect(server.downloads).toEqual([]);
      const st = await localStatus(A.root, A.state);
      expect(Object.keys(st.skipped)).toEqual([bad]);
      expect(whatItTakes(st.skipped[bad]!)).toBe(takes);
      // Out of the way: the next round brings it, from the commit it was listed at.
      unblock(A.root);
      const r = await A.sync();
      expect(r.pulled).toEqual([{ path: bad, status: "put" }]);
      expect(readFileSync(join(A.root, bad), "utf8")).toBe("theirs\n");
      expect(Object.keys(A.state.skipped)).toEqual([]);
      expect(A.state.files[bad]).toBeDefined();
    });
  }

  // Where the system takes that name (macOS, Windows) there is no such name: Windows's own are the test below.
  test.if(longNameFails)("a name this system doesn't take stays named, and is never tried again until it changes on the server", async () => {
    const server = new FakeServer();
    const long = LONG_NAME;
    server.put(long, "v1\n");
    const A = copy(server);
    await A.sync();
    expect(A.state.skipped[long]!.down).toMatchObject({ never: true });
    server.downloads = [];
    for (let i = 0; i < 2; i++) expect((await A.sync()).skipped).toEqual([]);
    expect(server.downloads).toEqual([]);
    expect(whatItTakes((await localStatus(A.root, A.state)).skipped[long]!)).toBe("It stays on the server, and comes down only once it changes there (renamed, say).");
    // Deleted on the server: nothing is left waiting for it.
    server.files.delete(long);
    server.deletes = [long];
    server.put("other.md", "x\n");
    await A.sync();
    expect(Object.keys(A.state.skipped)).toEqual([]);
  });

  test("changed on the server while in the way: what comes down later is the newer version", async () => {
    const server = new FakeServer();
    server.put("build", "v1\n");
    const A = copy(server);
    mkdirSync(join(A.root, "build"));
    await A.sync();
    server.put("build", "v2\n");
    await A.sync();
    expect(A.state.skipped.build).toMatchObject({ hash: blobHash(enc("v2\n")), down: { rev: server.head } });
    rmSync(join(A.root, "build"), { recursive: true });
    await A.sync();
    expect(readFileSync(join(A.root, "build"), "utf8")).toBe("v2\n");
  });

  test("one the rules here came to ignore while it was in the way stays on the server once the way is clear", async () => {
    const server = new FakeServer();
    server.put("build", "theirs\n");
    const A = copy(server);
    mkdirSync(join(A.root, "build"));
    await A.sync();
    writeFileSync(join(A.root, ".fontego/ignore"), "/build\n");
    rmSync(join(A.root, "build"), { recursive: true });
    const r = await A.sync();
    expect([r.pulled, r.leftOnServer.map((l) => l.path)]).toEqual([[], ["build"]]);
    expect(existsSync(join(A.root, "build"))).toBe(false);
    expect(A.state.skipped.build!.down).toEqual({ mode: "100644", rev: server.head, ignored: { source: ".fontego/ignore", line: 1, pattern: "/build" } });
  });

  test("kept across runs: a state read again still knows, and a broken entry is forgotten", async () => {
    const server = new FakeServer();
    server.put("build", "theirs\n");
    const A = copy(server);
    mkdirSync(join(A.root, "build"));
    await A.sync();
    const again = await loadState(A.root);
    expect(again.skipped.build!.down?.blocker).toEqual({ path: "build", is: "folder" });
    const state = { ...again, skipped: { ...again.skipped, "x.md": { hash: "1", reason: "r", down: { mode: 1 } } } };
    await saveState(A.root, state as never);
    expect(Object.keys((await loadState(A.root)).skipped)).toEqual(["build"]);
  });
});
