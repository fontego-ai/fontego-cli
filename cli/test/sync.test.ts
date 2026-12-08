import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { chmodSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, readlinkSync, renameSync, rmdirSync, rmSync, statSync, symlinkSync, unlinkSync, utimesSync, writeFileSync } from "node:fs";
import { hostname } from "node:os";
import { join } from "node:path";
import { blobHash } from "@fontego/core";
import { startTestServer, tempDir, WINDOWS, type TestServer } from "./server.ts";
import { Client, ClientError } from "../src/client.ts";
import { HOLD_DELETES_MIN, heldDeletions, localStatus, SyncEngine } from "../src/sync/engine.ts";
import { incomplete } from "../src/output.ts";
import { isConflictCopy, RACY_MS } from "../src/sync/local.ts";
import { CopyGoneError, loadState, newState, saveState } from "../src/sync/state.ts";
import { acquireLock, LockedError, removeIfHeldBy, Watcher } from "../src/sync/watch.ts";

let s: TestServer;
let ana: { token: string; id: number };
let bea: { token: string; id: number };
let carl: { token: string; id: number };
const dirs: string[] = [];

async function copy(token: string, user: string, ws = "team"): Promise<SyncEngine> {
  const dir = tempDir(`fontego-sync-${user}-`);
  dirs.push(dir);
  const state = newState(s.url, ws, user);
  await saveState(dir, state);
  const engine = new SyncEngine(dir, new Client(s.url, token), state);
  await engine.sync();
  return engine;
}

const read = (e: SyncEngine, p: string) => readFileSync(join(e.root, p), "utf8");
const write = (e: SyncEngine, p: string, text: string) => {
  mkdirSync(join(e.root, p, ".."), { recursive: true });
  writeFileSync(join(e.root, p), text);
};
const DOC = "one\ntwo\nthree\nfour\nfive\n";

beforeAll(async () => {
  s = await startTestServer();
  ana = await s.person("ana@example.org", "Ana");
  bea = await s.person("bea@example.org", "Bea");
  carl = await s.person("carl@example.org", "Carl");
  await s.call(s.adminToken, "POST", "/v1/workspaces", { slug: "team" });
  for (const [who, role] of [["ana", "editor"], ["bea", "editor"], ["carl", "reader"]]) {
    await s.call(s.adminToken, "PUT", `/v1/workspaces/team/members/${who}@example.org`, { role });
  }
  await s.call(ana.token, "POST", "/v1/workspaces/team/changes", {
    baseCommit: null,
    ops: [
      { op: "put", path: "doc.md", content: DOC, baseHash: null },
      { op: "put", path: "notes/old.md", content: "old\n", baseHash: null },
    ],
  });
});
afterAll(async () => {
  await s.stop();
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});

describe("sync between two copies", () => {
  let A: SyncEngine;
  let B: SyncEngine;

  test("a clone brings every file", async () => {
    A = await copy(ana.token, "Ana");
    B = await copy(bea.token, "Bea");
    expect(read(A, "doc.md")).toBe(DOC);
    expect(read(B, "notes/old.md")).toBe("old\n");
    expect(existsSync(join(A.root, ".fontego/state.json"))).toBe(true);
  });

  test("an edit and a new file travel from A to B", async () => {
    write(A, "doc.md", DOC + "six\n");
    write(A, "ideas/new.md", "# New\n");
    expect((await localStatus(A.root, A.state)).modified).toEqual(["doc.md"]);
    const up = await A.sync();
    expect(up.pushed.map((p) => p.path).sort()).toEqual(["doc.md", "ideas/new.md"]);
    const down = await B.sync();
    expect(down.pulled.map((p) => p.path).sort()).toEqual(["doc.md", "ideas/new.md"]);
    expect(read(B, "doc.md")).toBe(DOC + "six\n");
    expect((await localStatus(B.root, B.state)).modified).toEqual([]);
  });

  test("a delete travels and empty folders go with it", async () => {
    unlinkSync(join(B.root, "notes/old.md"));
    await B.sync();
    await A.sync();
    expect(existsSync(join(A.root, "notes/old.md"))).toBe(false);
    expect(existsSync(join(A.root, "notes"))).toBe(false);
  });

  test("edits to different lines of the same file are merged", async () => {
    const base = read(A, "doc.md");
    write(A, "doc.md", base.replace("one", "ONE"));
    write(B, "doc.md", base.replace("five", "FIVE"));
    await A.sync();
    const r = await B.sync();
    expect(r.pushed).toEqual([{ path: "doc.md", status: "put", merged: true }]);
    const merged = base.replace("one", "ONE").replace("five", "FIVE");
    expect(read(B, "doc.md")).toBe(merged);
    await A.sync();
    expect(read(A, "doc.md")).toBe(merged);
  });

  test("the same lines changed on both sides: keep both, nothing lost", async () => {
    const base = read(A, "doc.md");
    write(A, "doc.md", base.replace("three", "three by Ana"));
    write(B, "doc.md", base.replace("three", "three by Bea"));
    await A.sync();
    const r = await B.sync();
    expect(r.conflicts).toHaveLength(1);
    const copyPath = r.conflicts[0]!.copy!;
    expect(isConflictCopy(copyPath)).toBe(true);
    expect(copyPath).toContain("conflict Bea");
    expect(read(B, "doc.md")).toContain("three by Ana");
    expect(read(B, copyPath)).toContain("three by Bea");
    // The copy is shared too, so Ana sees there's something to merge.
    await A.sync();
    expect(read(A, copyPath)).toContain("three by Bea");
    // Bea merges by hand and removes the copy.
    write(B, "doc.md", read(B, "doc.md").replace("three by Ana", "three by Ana and Bea"));
    unlinkSync(join(B.root, copyPath));
    await B.sync();
    await A.sync();
    expect(read(A, "doc.md")).toContain("three by Ana and Bea");
    expect(existsSync(join(A.root, copyPath))).toBe(false);
  });

  test("edited here, deleted there: the edit survives", async () => {
    write(A, "keep.md", "v1\n");
    await A.sync();
    await B.sync();
    unlinkSync(join(A.root, "keep.md"));
    await A.sync();
    write(B, "keep.md", "v2 edited by Bea\n");
    const r = await B.sync();
    expect(r.pushed.map((p) => p.path)).toContain("keep.md");
    await A.sync();
    expect(read(A, "keep.md")).toBe("v2 edited by Bea\n");
  });

  test("deleted here, edited there: the newer content comes back", async () => {
    write(A, "edit-wins.md", "v1\n");
    await A.sync();
    await B.sync();
    write(A, "edit-wins.md", "v2 by Ana\n");
    await A.sync();
    unlinkSync(join(B.root, "edit-wins.md"));
    const r = await B.sync();
    expect(read(B, "edit-wins.md")).toBe("v2 by Ana\n");
    expect(r.conflicts.length + r.pulled.length).toBeGreaterThan(0);
  });

  test("secrets are skipped and the rest still goes up", async () => {
    write(B, ".env", "API_KEY=1234\n");
    write(B, "fine.md", "fine\n");
    const r = await B.sync();
    expect(r.skipped.map((x) => x.path)).toEqual([".env"]);
    expect(r.pushed.map((p) => p.path)).toEqual(["fine.md"]);
    const again = await B.sync();
    expect(again.pushed).toEqual([]);
    expect((await localStatus(B.root, B.state)).skipped[".env"]).toBeDefined();
  });

  test("symlinks, executables and binaries round-trip", async () => {
    // Not AGENTS.md and CLAUDE.md: only workspace admins write those, and Ana is an editor.
    write(A, "guide.md", "# Guide\n");
    symlinkSync("guide.md", join(A.root, "start-here.md"));
    write(A, "tools/run.sh", "#!/bin/sh\necho hi\n");
    chmodSync(join(A.root, "tools/run.sh"), 0o755);
    writeFileSync(join(A.root, "logo.bin"), new Uint8Array([0, 255, 1, 2, 0]));
    await A.sync();
    await B.sync();
    expect(lstatSync(join(B.root, "start-here.md")).isSymbolicLink()).toBe(true);
    expect(readlinkSync(join(B.root, "start-here.md"))).toBe("guide.md");
    // Windows has no executable bit to set or to read: the next test is what counts there.
    if (process.platform !== "win32") expect(lstatSync(join(B.root, "tools/run.sh")).mode & 0o111).toBeGreaterThan(0);
    expect([...readFileSync(join(B.root, "logo.bin"))]).toEqual([0, 255, 1, 2, 0]);
  });

  test("an executable of the workspace stays one when a copy edits it, also on Windows, which keeps no such bit", async () => {
    const meta = async () => (await s.call(ana.token, "GET", "/v1/workspaces/team/files/tools/deploy.sh?meta=1")).data;
    expect((await s.call(ana.token, "PUT", "/v1/workspaces/team/files/tools/deploy.sh", { content: "#!/bin/sh\necho one\n", mode: "100755" })).status).toBe(201);
    await B.sync();
    expect(B.state.files["tools/deploy.sh"]!.mode).toBe("100755");
    if (process.platform !== "win32") expect(lstatSync(join(B.root, "tools/deploy.sh")).mode & 0o111).toBeGreaterThan(0);
    write(B, "tools/deploy.sh", "#!/bin/sh\necho two\n");
    expect((await B.sync()).pushed).toEqual([expect.objectContaining({ path: "tools/deploy.sh" })]);
    expect(await meta()).toMatchObject({ hash: blobHash(new TextEncoder().encode("#!/bin/sh\necho two\n")), mode: "100755" });
    expect((await B.sync()).pushed).toEqual([]);
  });

  test("every byte survives the trip: Latin-1, a BOM, binary without a NUL", async () => {
    const utf8 = new TextEncoder().encode("# Título\n");
    const files: Record<string, Uint8Array> = {
      "bytes/latin1.txt": new Uint8Array([0x63, 0x61, 0x66, 0xe9, 0x0a]), // "café\n" in Latin-1
      "bytes/bom.md": new Uint8Array([0xef, 0xbb, 0xbf, ...utf8]),
      "bytes/plain.md": utf8,
      "bytes/odd.bin": new Uint8Array([0xff, 0xfe, 0x80, 0x01, 0x7f]),
    };
    mkdirSync(join(A.root, "bytes"), { recursive: true });
    for (const [p, b] of Object.entries(files)) writeFileSync(join(A.root, p), b);
    await A.sync();
    await B.sync();
    for (const [p, b] of Object.entries(files)) {
      const onServer = (await s.call(ana.token, "GET", `/v1/workspaces/team/files/${p}?meta=1`)).data.hash;
      expect([p, onServer]).toEqual([p, blobHash(b)]);
      expect([p, blobHash(new Uint8Array(readFileSync(join(B.root, p))))]).toEqual([p, blobHash(b)]);
    }
  });

  test("a reader gets everything but sends nothing", async () => {
    const C = await copy(carl.token, "Carl");
    expect(read(C, "fine.md")).toBe("fine\n");
    write(C, "fine.md", "carl tried\n");
    const r = await C.sync();
    expect(r.readOnly).toBe(true);
    expect(r.pending).toBe(1);
    await A.sync();
    expect(read(A, "fine.md")).toBe("fine\n");
  });

  test("one fontego per folder: a live holder keeps the lock, a gone one loses it, and only the holder releases it", async () => {
    const lock = join(A.root, ".fontego/lock");
    const release = await acquireLock(A.root);
    // Another live process holds it (here, as an older version wrote it: just the pid): nobody else gets it, and the
    // release of a lock that isn't ours any more leaves it be.
    writeFileSync(lock, String(process.ppid));
    await expect(acquireLock(A.root)).rejects.toBeInstanceOf(LockedError);
    await release();
    expect(existsSync(lock)).toBe(true);
    // Left by a process that is gone: taken.
    const gone = Bun.spawnSync(["true"]).pid;
    writeFileSync(lock, JSON.stringify({ pid: gone, host: hostname(), command: "fontego watch" }));
    const mine = await acquireLock(A.root);
    expect(JSON.parse(readFileSync(lock, "utf8")).pid).toBe(process.pid);
    await mine();
    expect(existsSync(lock)).toBe(false);
  });

  test("a process that stalled after judging a lock stale never deletes the newer one that took its place", async () => {
    const lock = join(A.root, ".fontego/lock");
    const gone = { pid: Bun.spawnSync(["true"]).pid, host: hostname() };
    // It judged `gone`'s lock stale, then stalled; meanwhile another process cleared it and took the lock.
    const newer = { pid: process.ppid, host: hostname(), command: "fontego watch" };
    writeFileSync(lock, JSON.stringify(newer));
    await removeIfHeldBy(lock, gone);
    expect(JSON.parse(readFileSync(lock, "utf8"))).toEqual(newer);
    // The one it judged is still removed when it still is there, and nothing is left beside it.
    writeFileSync(lock, JSON.stringify(gone));
    await removeIfHeldBy(lock, gone);
    expect(existsSync(lock)).toBe(false);
    expect(readdirSync(join(A.root, ".fontego")).filter((n) => n.startsWith("lock"))).toEqual([]);
  });

  test("nor the one a new process took with the stale one's number, which Windows soon gives again", async () => {
    const lock = join(A.root, ".fontego/lock");
    const gone = { pid: Bun.spawnSync(["true"]).pid, host: hostname() };
    const release = await acquireLock(A.root, "fontego watch");
    const taken = JSON.parse(readFileSync(lock, "utf8"));
    expect(taken.id).toMatch(/^[0-9a-f]{16}$/);
    // The new process got the number of the one that left the stale lock: only the lock's id tells them apart.
    const newer = { ...taken, pid: gone.pid };
    writeFileSync(lock, JSON.stringify(newer));
    await removeIfHeldBy(lock, gone);
    expect(JSON.parse(readFileSync(lock, "utf8"))).toEqual(newer);
    writeFileSync(lock, JSON.stringify(taken));
    await release();
    expect(existsSync(lock)).toBe(false);
  });

  test("of several processes at once, never two inside, a lock left behind included", async () => {
    const lock = join(A.root, ".fontego/lock");
    for (let round = 0; round < 3; round++) {
      writeFileSync(lock, JSON.stringify({ pid: Bun.spawnSync(["true"]).pid, host: hostname() })); // left behind
      const log = join(tempDir("fontego-lock-log-"), "log");
      writeFileSync(log, "");
      const kids = Array.from({ length: 6 }, () =>
        Bun.spawn(["bun", join(import.meta.dir, "lock-child.ts"), A.root, log, "80"], { stdout: "ignore", stderr: "inherit" }),
      );
      await Promise.all(kids.map((k) => k.exited));
      const lines = readFileSync(log, "utf8").trim().split("\n");
      let inside: string | null = null;
      let entered = 0;
      for (const line of lines) {
        const [what, pid] = line.split(" ");
        if (what === "in") {
          expect(inside).toBeNull();
          inside = pid!;
          entered++;
        } else if (what === "out") {
          expect(inside).toBe(pid!);
          inside = null;
        }
      }
      expect(entered).toBeGreaterThan(0);
      expect(lines).toHaveLength(6 + entered); // each one either went in and out, or was refused
      expect(existsSync(lock)).toBe(false);
    }
  });

  test("watchers keep both copies in step within seconds", async () => {
    const wa = new Watcher(A, new Client(s.url, ana.token), { debounceMs: 200, safetyMs: 60_000 });
    const wb = new Watcher(B, new Client(s.url, bea.token), { debounceMs: 200, safetyMs: 60_000 });
    await wa.start();
    await wb.start();
    await Bun.sleep(300); // let both event streams connect
    const t0 = Date.now();
    write(A, "live/from-ana.md", "hello Bea\n");
    while (!existsSync(join(B.root, "live/from-ana.md")) && Date.now() - t0 < 10_000) await Bun.sleep(100);
    expect(read(B, "live/from-ana.md")).toBe("hello Bea\n");
    expect(Date.now() - t0).toBeLessThan(10_000);
    await wa.stop();
    await wb.stop();
  });

  test("a file written all the time doesn't hold the rounds back", async () => {
    const w = new Watcher(A, new Client(s.url, ana.token), { debounceMs: 300, maxWaitMs: 1000, safetyMs: 60_000 });
    await w.start();
    const onServer = async () => (await s.call(ana.token, "GET", "/v1/workspaces/team/files/live/note.md")).status === 200;
    // Every 100 ms, more often than the quiet time a round waits for: without a limit, no round would ever run.
    let busy = true;
    const writing = (async () => {
      for (let i = 0; busy; i++) {
        write(A, "live/busy.md", `${i}\n`);
        await Bun.sleep(100);
      }
    })();
    try {
      write(A, "live/note.md", "while another file never stops\n");
      const t0 = Date.now();
      while (!(await onServer()) && Date.now() - t0 < 8000) await Bun.sleep(200);
      expect(await onServer()).toBe(true);
    } finally {
      busy = false;
      await writing;
      await w.stop();
    }
  });

  test("a watcher whose session ends waits, and carries on once its person signs in again", async () => {
    // A credential that stops working, as a session that ended; signing in again gives a new one.
    let current = "fontego_at_ended";
    let signedInAgain = false;
    const auth = {
      token: async () => current,
      recover: async () => {
        if (!signedInAgain) throw new ClientError(401, "session_ended", "Your session on test ended.", "Sign in again: fontego login test");
        current = ana.token;
      },
    };
    const errors: string[] = [];
    const client = new Client(s.url, auth);
    const engine = new SyncEngine(A.root, client, A.state); // the engine and the watcher share it, as in fontego watch
    const w = new Watcher(engine, client, { debounceMs: 200, safetyMs: 400, onError: (e) => errors.push(e.message) });
    await w.start(); // signed out: it waits instead of failing
    write(A, "paused/note.md", "written while signed out\n");
    await Bun.sleep(600);
    expect(errors.some((m) => m.includes("session on test ended"))).toBe(true);
    signedInAgain = true;
    const t0 = Date.now();
    let synced = false;
    while (!synced && Date.now() - t0 < 10_000) {
      await Bun.sleep(200);
      synced = (await s.call(ana.token, "GET", "/v1/workspaces/team/files/paused/note.md")).status === 200;
    }
    await w.stop();
    expect(synced).toBe(true);
  });

  test("a watcher started while the server is down waits, then catches up", async () => {
    await s.pause();
    const errors: string[] = [];
    const w = new Watcher(A, new Client(s.url, ana.token), { debounceMs: 200, safetyMs: 500, onError: (e) => errors.push(e.message) });
    await w.start(); // no server: it keeps watching instead of failing
    write(A, "offline/note.md", "written offline\n");
    await Bun.sleep(400);
    await s.resume();
    const t0 = Date.now();
    let synced = false;
    while (!synced && Date.now() - t0 < 15_000) {
      await Bun.sleep(200);
      synced = (await s.call(ana.token, "GET", "/v1/workspaces/team/files/offline/note.md")).status === 200;
    }
    await w.stop();
    expect(errors.some((m) => m.includes("Can't reach"))).toBe(true);
    expect(synced).toBe(true);
  });
});

describe("a copy that couldn't send tries again once it may", () => {
  const space = async (ws: string, people: Array<[string, string]>, seed = true) => {
    await s.call(s.adminToken, "POST", "/v1/workspaces", { slug: ws });
    for (const [who, role] of people) await s.call(s.adminToken, "PUT", `/v1/workspaces/${ws}/members/${who}@example.org`, { role });
    if (seed) await s.call(s.adminToken, "PUT", `/v1/workspaces/${ws}/files/readme.md`, { content: "hi\n" });
  };
  const fileOn = async (ws: string, path: string) => {
    const r = await s.call(s.adminToken, "GET", `/v1/workspaces/${ws}/files/${path}`);
    return r.status === 200 ? (r.data as string) : null;
  };

  test("a reader made an editor while watch runs: the edit that waited goes up, untouched", async () => {
    await space("promote", [["carl", "reader"]]);
    let clock = Date.now();
    let asked = 0;
    class Counting extends Client {
      override workspace(ws: string) {
        asked++;
        return super.workspace(ws);
      }
    }
    const client = new Counting(s.url, carl.token);
    const C0 = await copy(carl.token, "Carl", "promote");
    const C = new SyncEngine(C0.root, client, C0.state, { now: () => clock });
    write(C, "note.md", "carl's edit\n");
    const first = await C.sync();
    expect([first.readOnly, first.pending]).toEqual([true, 1]);
    const w = new Watcher(C, client, { debounceMs: 100, safetyMs: 150 });
    await w.start();
    await Bun.sleep(700); // several rounds while still a reader: none of them asks for the role yet
    expect(asked).toBe(0);
    await s.call(s.adminToken, "PUT", "/v1/workspaces/promote/members/carl@example.org", { role: "editor" });
    clock += 61_000;
    const t0 = Date.now();
    while ((await fileOn("promote", "note.md")) === null && Date.now() - t0 < 10_000) await Bun.sleep(100);
    await w.stop();
    expect(await fileOn("promote", "note.md")).toBe("carl's edit\n");
    expect(C.state.readOnly).toBe(false);
    expect(asked).toBe(1);
  });

  test("a file the rules refused goes up once they allow it, untouched; until then it isn't sent again", async () => {
    await space("allow", [["ana", "editor"]]);
    await s.call(s.adminToken, "PUT", "/v1/workspaces/allow/paths/protected/plans/**");
    let clock = Date.now();
    const A0 = await copy(ana.token, "Ana", "allow");
    const A = new SyncEngine(A0.root, new Client(s.url, ana.token), A0.state, { now: () => clock });
    write(A, "plans/q1.md", "the plan\n");
    expect((await A.sync()).skipped.map((x) => x.path)).toEqual(["plans/q1.md"]);
    const soon = await A.sync(); // same content, too soon: it isn't sent again
    expect([soon.skipped, soon.pushed]).toEqual([[], []]);
    await s.call(s.adminToken, "DELETE", "/v1/workspaces/allow/paths/protected/plans/**");
    clock += 5 * 60_000 + 1000;
    expect((await A.sync()).pushed.map((p) => p.path)).toEqual(["plans/q1.md"]);
    expect(await fileOn("allow", "plans/q1.md")).toBe("the plan\n");
    expect(A.state.skipped["plans/q1.md"]).toBeUndefined();
  });

  test("a file refused again with the same content is nothing new: it stays set aside and the round is complete", async () => {
    await space("same-env", [["ana", "editor"]]);
    let clock = Date.now();
    const A0 = await copy(ana.token, "Ana", "same-env");
    const A = new SyncEngine(A0.root, new Client(s.url, ana.token), A0.state, { now: () => clock });
    write(A, ".env", "API_KEY=1234\n");
    const first = await A.sync();
    expect(first.skipped).toEqual([{ path: ".env", reason: ".env looks like an environment file with secrets.", code: "secret_file", hint: expect.stringContaining(".env.example") }]);
    expect(incomplete(first)).toBe(true);
    // Too soon to send it again, and then sent again and refused the same way: set aside as before, nothing new.
    write(A, "notes.md", "a note\n");
    const soon = await A.sync();
    expect([soon.skipped, soon.setAside.map((x) => x.path), soon.pushed.map((x) => x.path), incomplete(soon)]).toEqual([[], [".env"], ["notes.md"], false]);
    clock += 5 * 60_000 + 1000;
    const later = await A.sync();
    expect(A.state.skipped[".env"]!.tries).toBe(2); // it did go again
    expect(later.skipped).toEqual([]);
    expect(later.setAside).toEqual([{ path: ".env", reason: ".env looks like an environment file with secrets.", code: "secret_file", hint: expect.any(String), retryAt: A.state.skipped[".env"]!.retryAt }]);
    expect(incomplete(later)).toBe(false);
    // Changed, it is new: refused again, and the round is incomplete.
    write(A, ".env", "API_KEY=5678\n");
    const changed = await A.sync();
    expect([changed.skipped.map((x) => x.path), changed.setAside, incomplete(changed)]).toEqual([[".env"], [], true]);
  });

  test("a refusal for another reason is new, and a state from an earlier fontego (no code) still tells the same one", async () => {
    await space("reason", [["ana", "editor"]]);
    let clock = Date.now();
    const A0 = await copy(ana.token, "Ana", "reason");
    const A = new SyncEngine(A0.root, new Client(s.url, ana.token), A0.state, { now: () => clock });
    write(A, "plans/a.md", "the plan\n");
    // Set aside by an earlier fontego, with the server's words and no code: the same refusal again is nothing new.
    await s.call(s.adminToken, "PUT", "/v1/workspaces/reason/paths/protected/plans/**");
    const reason = 'Only an admin of "reason" can write plans/a.md: it is a protected path.';
    A.state.skipped["plans/a.md"] = { hash: blobHash(new TextEncoder().encode("the plan\n")), reason, retryAt: new Date(clock - 1).toISOString(), tries: 1 };
    const old = await A.sync();
    expect([old.skipped, old.setAside.map((x) => x.code)]).toEqual([[], ["path_protected"]]);
    // Now rejected instead of protected: a new refusal, which names the pattern it matches.
    await s.call(s.adminToken, "PUT", "/v1/workspaces/reason/paths/rejected/plans/**");
    clock = Date.parse(A.state.skipped["plans/a.md"]!.retryAt!) + 1;
    const other = await A.sync();
    expect(other.skipped).toEqual([{ path: "plans/a.md", reason: expect.stringContaining("can't be written"), code: "path_rejected", hint: expect.stringContaining('It matches "plans/**"') }]);
  });

  test("a refused file deleted or ignored since is forgotten: neither sync nor status names it any more", async () => {
    await space("forget", [["ana", "editor"]]);
    await s.call(s.adminToken, "PUT", "/v1/workspaces/forget/paths/protected/locked/**");
    const A = await copy(ana.token, "Ana", "forget");
    write(A, ".env", "API_KEY=1234\n");
    write(A, "locked/a.md", "mine\n");
    expect((await A.sync()).skipped.map((x) => x.path).sort()).toEqual([".env", "locked/a.md"]);
    rmSync(join(A.root, "locked/a.md"));
    write(A, ".fontego/ignore", ".env\n");
    expect(Object.keys((await localStatus(A.root, A.state)).skipped)).toEqual([]);
    const r = await A.sync();
    expect([r.skipped, r.setAside]).toEqual([[], []]);
    expect(Object.keys(A.state.skipped)).toEqual([]);
  });

  test("a protected file refused to a token goes again at once with the admin's own sign-in", async () => {
    await space("who", [["ana", "admin"]]);
    await s.call(s.adminToken, "PUT", "/v1/workspaces/who/paths/protected/plans/**");
    const clock = Date.now(); // no time passes: only who sends changes
    const A0 = await copy(s.token("ana@example.org", { workspaces: ["who"] }), "Ana", "who");
    write(A0, "plans/q1.md", "the plan\n");
    const linked = await A0.sync(); // a link with a token: a token never writes a protected path
    expect(linked.skipped.map((x) => x.code)).toEqual(["path_protected"]);
    const by = A0.state.skipped["plans/q1.md"]!.by!;
    expect(by.credential).toMatch(/^token:[0-9a-f]{16}$/);
    // The same token again, too soon: it waits.
    const A1 = new SyncEngine(A0.root, new Client(s.url, s.token("ana@example.org", { workspaces: ["who"] })), A0.state, { now: () => clock });
    const other = await A1.sync(); // another token is another credential: sent again, refused again as before
    expect([other.skipped, other.setAside.map((x) => x.path)]).toEqual([[], ["plans/q1.md"]]);
    expect(A1.state.skipped["plans/q1.md"]!.tries).toBe(2);
    // Ana's own session: it goes up now, without waiting for the retry.
    const A = new SyncEngine(A0.root, new Client(s.url, ana.token), A0.state, { now: () => clock });
    expect((await A.sync()).pushed.map((p) => p.path)).toEqual(["plans/q1.md"]);
    expect(await fileOn("who", "plans/q1.md")).toBe("the plan\n");
  });

  test("refused to an editor, it goes again once they are made an admin; until then the role is asked only now and then", async () => {
    await space("made-admin", [["bea", "editor"]]);
    await s.call(s.adminToken, "PUT", "/v1/workspaces/made-admin/paths/protected/plans/**");
    let clock = Date.now();
    const client = new Client(s.url, bea.token);
    let asked = 0;
    const workspace = client.workspace.bind(client);
    client.workspace = (ws: string) => (asked++, workspace(ws));
    const B0 = await copy(bea.token, "Bea", "made-admin");
    const B = new SyncEngine(B0.root, client, B0.state, { now: () => clock });
    write(B, "plans/q1.md", "the plan\n");
    expect((await B.sync()).skipped.map((x) => x.code)).toEqual(["path_protected"]);
    expect(B.state.skipped["plans/q1.md"]!.by!.role).toBe("editor");
    // Asked with the refusal; then not for a minute, then two, and so on.
    asked = 0;
    for (let n = 0; n < 3; n++) {
      clock += 1000;
      await B.sync();
    }
    expect(asked).toBe(0);
    clock += 60_000;
    await B.sync();
    expect(asked).toBe(1);
    await s.call(s.adminToken, "PUT", "/v1/workspaces/made-admin/members/bea@example.org", { role: "admin" });
    clock += 2 * 60_000 + 1000; // past the next ask, before the 5 minutes of the retry
    expect((await B.sync()).pushed.map((p) => p.path)).toEqual(["plans/q1.md"]);
    expect(await fileOn("made-admin", "plans/q1.md")).toBe("the plan\n");
  });

  test("who a refusal was to is kept across runs, and one that doesn't hold is forgotten", async () => {
    await space("kept-who", [["ana", "editor"]]);
    await s.call(s.adminToken, "PUT", "/v1/workspaces/kept-who/paths/protected/x.md");
    const A = await copy(ana.token, "Ana", "kept-who");
    write(A, "x.md", "x\n");
    await A.sync();
    expect((await loadState(A.root)).skipped["x.md"]!.by).toEqual(A.state.skipped["x.md"]!.by!);
    const raw = JSON.parse(readFileSync(join(A.root, ".fontego/state.json"), "utf8"));
    raw.skipped["x.md"].by = { credential: 7 };
    writeFileSync(join(A.root, ".fontego/state.json"), JSON.stringify(raw));
    const read = await loadState(A.root);
    expect([read.skipped["x.md"]!.by, read.skipped["x.md"]!.code]).toEqual([undefined, "path_protected"]);
  });

  test("a refusal that keeps coming waits longer each time", async () => {
    await space("refuse", [["ana", "editor"]]);
    await s.call(s.adminToken, "PUT", "/v1/workspaces/refuse/paths/protected/locked.md");
    let clock = Date.now();
    const A0 = await copy(ana.token, "Ana", "refuse");
    const A = new SyncEngine(A0.root, new Client(s.url, ana.token), A0.state, { now: () => clock });
    write(A, "locked.md", "no\n");
    const waits: number[] = [];
    for (let n = 0; n < 3; n++) {
      await A.sync();
      const at = Date.parse(A.state.skipped["locked.md"]!.retryAt!);
      waits.push(at - clock);
      clock = at + 1;
    }
    expect(waits).toEqual([5 * 60_000, 10 * 60_000, 20 * 60_000]);
  });

  test("a one-off 403 doesn't leave the copy read-only", async () => {
    await space("oneoff", [["ana", "editor"]]);
    class ForbiddenOnce extends Client {
      done = false;
      override change(ws: string, cs: Parameters<Client["change"]>[1]) {
        if (this.done) return super.change(ws, cs);
        this.done = true;
        return Promise.reject(new ClientError(403, "forbidden", "Not right now."));
      }
    }
    let clock = Date.now();
    const A0 = await copy(ana.token, "Ana", "oneoff");
    const A = new SyncEngine(A0.root, new ForbiddenOnce(s.url, ana.token), A0.state, { now: () => clock });
    write(A, "x.md", "x\n");
    expect((await A.sync()).readOnly).toBe(true);
    clock += 61_000;
    const r = await A.sync();
    expect(r.readOnly).toBe(false);
    expect(r.pushed.map((p) => p.path)).toEqual(["x.md"]);
  });
});

describe("an edit saved while sync is busy is never lost", () => {
  /** A client that, at a chosen point (a download just done, a change set about to go), runs what a person does there. */
  class Busy extends Client {
    hooks: Array<{ at: "file" | "change"; path?: string; run: () => unknown }> = [];
    private async fire(at: "file" | "change", path?: string) {
      const i = this.hooks.findIndex((h) => h.at === at && (!h.path || h.path === path));
      if (i >= 0) await this.hooks.splice(i, 1)[0]!.run();
    }
    override async file(ws: string, path: string, rev?: string) {
      const f = await super.file(ws, path, rev);
      await this.fire("file", path);
      return f;
    }
    override async change(ws: string, cs: Parameters<Client["change"]>[1]) {
      await this.fire("change");
      return super.change(ws, cs);
    }
  }
  const TEXT = "one\ntwo\nthree\nfour\nfive\n";
  let n = 0;
  async function pair() {
    const ws = `busy${++n}`;
    await s.call(s.adminToken, "POST", "/v1/workspaces", { slug: ws });
    for (const who of ["ana", "bea"]) await s.call(s.adminToken, "PUT", `/v1/workspaces/${ws}/members/${who}@example.org`, { role: "editor" });
    await s.call(ana.token, "POST", `/v1/workspaces/${ws}/changes`, {
      baseCommit: null,
      ops: [
        { op: "put", path: "doc.md", content: TEXT, baseHash: null },
        { op: "put", path: "z-gone.md", content: "soon gone\n", baseHash: null },
      ],
    });
    const A = await copy(ana.token, "Ana", ws);
    const bea2 = new Busy(s.url, bea.token);
    const B0 = await copy(bea.token, "Bea", ws);
    const B = new SyncEngine(B0.root, bea2, B0.state);
    const onServer = async (path: string) => {
      const r = await s.call(ana.token, "GET", `/v1/workspaces/${ws}/files/${path}`);
      return r.status === 200 ? (r.data as string) : null;
    };
    return { ws, A, B, client: bea2, onServer };
  }

  test("saved during a download: it stays, and goes up merged with what came", async () => {
    const { A, B, client, onServer } = await pair();
    write(A, "doc.md", TEXT.replace("one", "ONE by Ana"));
    await A.sync();
    client.hooks.push({ at: "file", path: "doc.md", run: () => write(B, "doc.md", TEXT.replace("five", "FIVE by Bea")) });
    await B.sync();
    const both = TEXT.replace("one", "ONE by Ana").replace("five", "FIVE by Bea");
    expect(read(B, "doc.md")).toBe(both);
    expect(await onServer("doc.md")).toBe(both);
  });

  test("saved while the server's merge comes down: it stays, and is merged next", async () => {
    const { ws, B, client, onServer } = await pair();
    // Ana commits between Bea's pull and her change set, so the server merges; while the merged text comes down,
    // Bea saves once more.
    client.hooks.push({
      at: "change",
      run: async () => {
        const hash = (await s.call(ana.token, "GET", `/v1/workspaces/${ws}/files/doc.md?meta=1`)).data.hash;
        await s.call(ana.token, "PUT", `/v1/workspaces/${ws}/files/doc.md`, { content: TEXT.replace("one", "ONE by Ana"), baseHash: hash });
      },
    });
    client.hooks.push({
      at: "file",
      path: "doc.md",
      run: () => write(B, "doc.md", read(B, "doc.md").replace("three", "THREE by Bea, later")),
    });
    write(B, "doc.md", TEXT.replace("five", "FIVE by Bea"));
    await B.sync();
    expect(read(B, "doc.md")).toContain("THREE by Bea, later");
    await B.sync();
    const all = TEXT.replace("one", "ONE by Ana").replace("three", "THREE by Bea, later").replace("five", "FIVE by Bea");
    expect(await onServer("doc.md")).toBe(all);
    expect(read(B, "doc.md")).toBe(all);
  });

  test("saved after the scan to a file deleted on the server: it stays, and goes back up", async () => {
    const { A, B, client, onServer } = await pair();
    // On the server: doc.md changes and z-gone.md goes. While doc.md comes down (after Bea's scan), she edits z-gone.md.
    write(A, "doc.md", TEXT.replace("two", "TWO by Ana"));
    unlinkSync(join(A.root, "z-gone.md"));
    await A.sync();
    expect(await onServer("z-gone.md")).toBeNull();
    client.hooks.push({ at: "file", path: "doc.md", run: () => write(B, "z-gone.md", "kept by Bea\n") });
    const r = await B.sync();
    expect(r.pulled.map((p) => p.path)).not.toContain("z-gone.md");
    expect(read(B, "z-gone.md")).toBe("kept by Bea\n");
    expect(await onServer("z-gone.md")).toBe("kept by Bea\n");
  });

  test("saved again in the same tick, with the same size: it still goes up (2026-11-29)", async () => {
    // A file system stamps mtimes with a coarse clock (FAT's ticks every two seconds): an edit in the same tick as sync
    // read or wrote the file keeps its mtime. A whole second, which utimes sets exactly, plays that tick; one not yet
    // passed, so this machine's speed doesn't matter.
    const { A, B, onServer } = await pair();
    const tick = Math.ceil(Date.now() / 1000) + 1;
    const stamp = (at: number) => utimesSync(join(B.root, "doc.md"), at, at);
    write(A, "doc.md", TEXT.replace("two", "2by"));
    await A.sync();
    await B.sync();
    // What sync just wrote isn't trusted by its mtime yet
    expect(B.state.files["doc.md"]!.mtimeMs).toBe(-1);
    stamp(tick);
    await B.sync(); // read in that tick
    write(B, "doc.md", TEXT.replace("two", "2be"));
    stamp(tick); // saved again in it, the same size
    await B.sync();
    expect(await onServer("doc.md")).toBe(TEXT.replace("two", "2be"));
    // Once its mtime is old enough, it is trusted and kept, and the hash reused as before.
    stamp((Date.now() - RACY_MS - 1000) / 1000);
    await B.sync();
    expect(B.state.files["doc.md"]!.mtimeMs).toBe(statSync(join(B.root, "doc.md")).mtimeMs);
  });

  test("saved while a conflict is being resolved: the conflict copy has it", async () => {
    const { A, B, client, onServer } = await pair();
    write(A, "doc.md", TEXT.replace("three", "three by Ana"));
    await A.sync();
    // Bea changed the same line; her change set conflicts, and while the server's version comes down she saves again.
    client.hooks.push({ at: "file", path: "doc.md", run: () => write(B, "doc.md", TEXT.replace("three", "three by Bea, saved again")) });
    write(B, "doc.md", TEXT.replace("three", "three by Bea"));
    const r = await B.sync();
    const copies = r.conflicts.map((c) => c.copy).filter(Boolean) as string[];
    const kept = copies.map((c) => read(B, c)).join("") + read(B, "doc.md") + ((await onServer("doc.md")) ?? "");
    expect(kept).toContain("three by Bea, saved again");
    expect(read(B, "doc.md")).toContain("three by Ana");
  });
});

describe("big sends go in batches the server takes", () => {
  const files = async (ws: string) => (await s.call(s.adminToken, "GET", `/v1/workspaces/${ws}/tree?recursive=1`)).data.entries.filter((e: any) => e.type === "blob").length;
  const linkDir = async (ws: string, make: (dir: string) => void, client?: Client, batchBytes?: number) => {
    await s.call(s.adminToken, "POST", "/v1/workspaces", { slug: ws });
    await s.call(s.adminToken, "PUT", `/v1/workspaces/${ws}/members/ana@example.org`, { role: "editor" });
    const dir = tempDir(`fontego-link-${ws}-`);
    dirs.push(dir);
    make(dir);
    // What `fontego link` does: a state with no files yet, then a sync that sends everything up.
    const state = newState(s.url, ws, "Ana");
    await saveState(dir, state);
    return { dir, engine: new SyncEngine(dir, client ?? new Client(s.url, ana.token), state, { batchBytes }) };
  };

  test("a link of 1,001 files sends them all, past the 1,000 operations of one change set", async () => {
    const { engine } = await linkDir("thousand", (dir) => {
      for (let n = 0; n < 1001; n++) writeFileSync(join(dir, `f${String(n).padStart(4, "0")}.md`), `file ${n}\n`);
    });
    const r = await engine.sync();
    expect(r.pushed).toHaveLength(1001);
    expect(r.pending).toBe(0);
    expect(await files("thousand")).toBe(1001);
  }, 60_000);

  test("files that together pass the server's body limit go in several change sets", async () => {
    // 4 files of 17 MiB: each under the 20 MiB file limit, 68 MiB together, over the smallest body limit (64 MiB).
    const line = "a plain line of text to fill a big file with\n";
    const big = line.repeat(Math.ceil((17 * 1024 * 1024) / line.length));
    const { engine } = await linkDir("heavy", (dir) => {
      for (const n of [1, 2, 3, 4]) writeFileSync(join(dir, `big${n}.txt`), big);
    });
    const r = await engine.sync();
    expect(r.pushed.map((p) => p.path)).toEqual(["big1.txt", "big2.txt", "big3.txt", "big4.txt"]);
    expect(await files("heavy")).toBe(4);
    const commits = (await s.call(ana.token, "GET", "/v1/workspaces/heavy/history?limit=10")).data.commits;
    expect(commits.length).toBeGreaterThan(1);
  }, 60_000);

  test("a link stopped after a batch carries on with the next sync of that folder", async () => {
    class Dropped extends Client {
      calls = 0;
      override change(ws: string, cs: Parameters<Client["change"]>[1]) {
        if (++this.calls === 2) return Promise.reject(new Error("connection lost"));
        return super.change(ws, cs);
      }
    }
    // Small batches (1 KiB) so that 30 files take several change sets.
    const { dir, engine } = await linkDir(
      "halfway",
      (d) => {
        for (let n = 0; n < 30; n++) writeFileSync(join(d, `n${String(n).padStart(2, "0")}.md`), `note ${n} `.repeat(20) + "\n");
      },
      new Dropped(s.url, ana.token),
      1024,
    );
    await expect(engine.sync()).rejects.toThrow("connection lost");
    const sent = await files("halfway");
    expect(sent).toBeGreaterThan(0);
    expect(sent).toBeLessThan(30);
    // What the first batch committed is in the saved state: `fontego sync` (a new process) sends only the rest.
    const again = new SyncEngine(dir, new Client(s.url, ana.token), await loadState(dir), { batchBytes: 1024 });
    const r = await again.sync();
    expect(r.pushed).toHaveLength(30 - sent);
    expect(await files("halfway")).toBe(30);
    const B = await copy(ana.token, "Bea", "halfway");
    expect(read(B, "n29.md")).toBe("note 29 ".repeat(20) + "\n");
  }, 60_000);

  test("five refused files in a row don't keep a sixth, valid one from going up", async () => {
    const { engine } = await linkDir("refusals", (dir) => {
      for (const n of [1, 2, 3, 4, 5]) {
        mkdirSync(join(dir, `s${n}`));
        writeFileSync(join(dir, `s${n}/.env`), `TOKEN=${n}\n`);
      }
      writeFileSync(join(dir, "valid.md"), "fine\n");
    });
    const r = await engine.sync();
    expect(r.skipped.map((x) => x.path).sort()).toEqual(["s1/.env", "s2/.env", "s3/.env", "s4/.env", "s5/.env"]);
    expect(r.pushed.map((p) => p.path)).toEqual(["valid.md"]);
    expect(r.pending).toBe(0);
  });
});

describe("a folder that can't be read is not a deleted one", () => {
  // chmod doesn't close a folder on Windows.
  test.skipIf(WINDOWS)("nothing in it is sent or deleted, the server's edits to it wait, and it catches up once readable", async () => {
    if (process.getuid?.() === 0) return; // root reads every folder, whatever its permissions
    const onServer = async (path: string) => (await s.call(s.adminToken, "GET", `/v1/workspaces/perm/files/${path}`)).status === 200;
    await s.call(s.adminToken, "POST", "/v1/workspaces", { slug: "perm" });
    for (const who of ["ana", "bea"]) await s.call(s.adminToken, "PUT", `/v1/workspaces/perm/members/${who}@example.org`, { role: "editor" });
    await s.call(ana.token, "POST", "/v1/workspaces/perm/changes", {
      baseCommit: null,
      ops: [
        { op: "put", path: "private/plan.md", content: "v1\n", baseHash: null },
        { op: "put", path: "private/old.md", content: "old\n", baseHash: null },
        { op: "put", path: "open.md", content: "open\n", baseHash: null },
      ],
    });
    const A = await copy(ana.token, "Ana", "perm");
    const B = await copy(bea.token, "Bea", "perm");
    chmodSync(join(A.root, "private"), 0o000);
    try {
      write(B, "private/plan.md", "v2 by Bea\n");
      await B.sync();
      unlinkSync(join(A.root, "open.md")); // a real delete, next to it
      const st = await localStatus(A.root, A.state);
      expect(st.deleted).toEqual(["open.md"]);
      expect(st.unreadable.map((u) => [u.path, u.reason])).toEqual([["private", "EACCES"]]);
      const r = await A.sync();
      expect(r.pushed).toEqual([{ path: "open.md", status: "delete" }]);
      expect(r.unreadable.map((u) => u.path)).toEqual(["private"]);
      expect(await onServer("private/plan.md")).toBe(true);
      expect(await onServer("private/old.md")).toBe(true);
      expect(await onServer("open.md")).toBe(false);
    } finally {
      chmodSync(join(A.root, "private"), 0o755);
    }
    // Readable again: the edit that waited arrives, with nothing to do by hand.
    const back = await A.sync();
    expect(back.unreadable).toEqual([]);
    expect(read(A, "private/plan.md")).toBe("v2 by Bea\n");
    expect(read(A, "private/old.md")).toBe("old\n");
    await B.sync();
    expect(existsSync(join(B.root, "open.md"))).toBe(false);
    expect(read(B, "private/old.md")).toBe("old\n");
  });
});

describe("ignore rules never delete", () => {
  // Like Git: an ignore rule only keeps new files from going up. A file already in the workspace keeps syncing.
  let A: SyncEngine;
  let B: SyncEngine;
  const onServer = async (path: string) => (await s.call(s.adminToken, "GET", `/v1/workspaces/ign/files/${path}`)).status === 200;

  beforeAll(async () => {
    await s.call(s.adminToken, "POST", "/v1/workspaces", { slug: "ign" });
    for (const who of ["ana", "bea"]) await s.call(s.adminToken, "PUT", `/v1/workspaces/ign/members/${who}@example.org`, { role: "editor" });
    await s.call(ana.token, "POST", "/v1/workspaces/ign/changes", {
      baseCommit: null,
      ops: [
        { op: "put", path: "build/out.txt", content: "built\n", baseHash: null },
        { op: "put", path: "notes.md", content: "notes\n", baseHash: null },
      ],
    });
    A = await copy(ana.token, "Ana", "ign");
    B = await copy(bea.token, "Bea", "ign");
  });

  test("a file already in the workspace that a new rule matches is not deleted, and keeps syncing both ways", async () => {
    write(A, ".fontegoignore", "build/\n");
    await A.sync();
    expect(await onServer("build/out.txt")).toBe(true);
    await B.sync();
    expect(read(B, "build/out.txt")).toBe("built\n");
    write(B, "build/out.txt", "built again\n");
    await B.sync();
    await A.sync();
    expect(read(A, "build/out.txt")).toBe("built again\n");
  });

  test("an ignore rule of * from one person deletes nothing for anyone", async () => {
    write(B, ".fontegoignore", "*\n");
    await B.sync();
    await A.sync();
    await B.sync();
    for (const path of ["notes.md", "build/out.txt", ".fontegoignore"]) expect(await onServer(path)).toBe(true);
    expect(read(A, "notes.md")).toBe("notes\n");
  });

  test("a file the rules ignore that comes from the server stays there, for a copy that doesn't have it, and nothing deletes it", async () => {
    write(A, ".fontegoignore", "cache/\n");
    await A.sync();
    await s.call(s.adminToken, "PUT", "/v1/workspaces/ign/files/cache/x.tmp", { content: "from the server\n" });
    const C = await copy(bea.token, "Bea", "ign");
    expect(existsSync(join(C.root, "cache/x.tmp"))).toBe(false);
    await C.sync();
    await C.sync();
    expect(await onServer("cache/x.tmp")).toBe(true);
    expect(C.state.skipped["cache/x.tmp"]?.down?.ignored).toEqual({ source: ".fontegoignore", line: 1, pattern: "cache/", folder: "cache" });
  });
});

describe("what a copy ignores doesn't come down to it either", () => {
  // Each copy leaves out, both ways, what its rules ignore, except what it already has: a rule still deletes nothing.
  let A: SyncEngine;
  let B: SyncEngine;
  const hashOf = (text: string) => blobHash(new TextEncoder().encode(text));
  /** Writes a file on the server, as someone else would: a new one, or over what is there */
  const put = async (ws: string, path: string, content: string) => {
    const meta = await s.call(ana.token, "GET", `/v1/workspaces/${ws}/files/${path}?meta=1`);
    const res = await s.call(ana.token, "PUT", `/v1/workspaces/${ws}/files/${path}`, { content, ...(meta.status === 200 ? { baseHash: meta.data.hash } : {}) });
    expect(res.status).toBeLessThan(300);
  };
  const fileOn = async (ws: string, path: string) => {
    const r = await s.call(ana.token, "GET", `/v1/workspaces/${ws}/files/${path}`);
    return r.status === 200 ? (r.data as string) : null;
  };
  const rules = (e: SyncEngine, text: string) => write(e, ".fontego/ignore", text);

  beforeAll(async () => {
    await s.call(s.adminToken, "POST", "/v1/workspaces", { slug: "down" });
    for (const who of ["ana", "bea"]) await s.call(s.adminToken, "PUT", `/v1/workspaces/down/members/${who}@example.org`, { role: "editor" });
    await put("down", "notes.md", "notes\n");
    A = await copy(ana.token, "Ana", "down");
    B = await copy(bea.token, "Bea", "down");
  });

  test("a file the rules here ignore stays on the server, named once with its rule, and comes down once they don't", async () => {
    rules(B, "build/\n");
    await put("down", "build/out.txt", "built\n");
    const r = await B.sync();
    expect(existsSync(join(B.root, "build/out.txt"))).toBe(false);
    const rule = { source: ".fontego/ignore", line: 1, pattern: "build/", folder: "build" };
    expect(r.leftOnServer).toEqual([{ path: "build/out.txt", rule }]);
    // Not a failure, nor set aside: it is where the rules here say.
    expect([incomplete(r), r.skipped, r.setAside]).toEqual([false, [], []]);
    expect((await localStatus(B.root, B.state)).leftOnServer).toEqual([{ path: "build/out.txt", hash: hashOf("built\n"), rule }]);
    expect((await localStatus(B.root, B.state)).skipped).toEqual({});
    // A newer version stays there too, and isn't news.
    await put("down", "build/out.txt", "built again\n");
    const again = await B.sync();
    expect([again.leftOnServer, again.pulled]).toEqual([[], []]);
    expect(B.state.skipped["build/out.txt"]!.hash).toBe(hashOf("built again\n"));
    // Without the rule it comes down, the newest version, and then syncs both ways like any other.
    rules(B, "");
    expect((await localStatus(B.root, B.state)).leftOnServer).toEqual([{ path: "build/out.txt", hash: hashOf("built again\n"), rule: null }]);
    expect((await B.sync()).pulled).toEqual([{ path: "build/out.txt", status: "put" }]);
    expect(read(B, "build/out.txt")).toBe("built again\n");
    expect(B.state.skipped["build/out.txt"]).toBeUndefined();
    write(B, "build/out.txt", "built by Bea\n");
    await B.sync();
    expect(await fileOn("down", "build/out.txt")).toBe("built by Bea\n");
  });

  test("what a copy has keeps syncing both ways when a rule comes to match it", async () => {
    rules(B, "build/\n");
    await A.sync();
    write(A, "build/out.txt", "built again by Ana\n");
    await A.sync();
    const r = await B.sync();
    expect([r.pulled, r.leftOnServer]).toEqual([[{ path: "build/out.txt", status: "put" }], []]);
    expect(read(B, "build/out.txt")).toBe("built again by Ana\n");
  });

  test("deleted on the server while it was left there: forgotten", async () => {
    await put("down", "build/gone.txt", "soon gone\n");
    await B.sync();
    expect(B.state.skipped["build/gone.txt"]?.down?.ignored).toBeDefined();
    const hash = (await s.call(ana.token, "GET", "/v1/workspaces/down/files/build/gone.txt?meta=1")).data.hash;
    await s.call(ana.token, "DELETE", "/v1/workspaces/down/files/build/gone.txt", { baseHash: hash });
    await B.sync();
    expect(B.state.skipped["build/gone.txt"]).toBeUndefined();
    expect((await localStatus(B.root, B.state)).leftOnServer).toEqual([]);
  });

  test("a file of this copy's own where the workspace has one that the rules ignore: both stay, and it is named", async () => {
    rules(B, "*.log\n");
    write(B, "run.log", "Bea's log\n");
    await put("down", "run.log", "Ana's log\n");
    const r = await B.sync();
    expect(r.leftOnServer).toEqual([{ path: "run.log", rule: { source: ".fontego/ignore", line: 1, pattern: "*.log" }, mine: true }]);
    expect(read(B, "run.log")).toBe("Bea's log\n");
    expect(await fileOn("down", "run.log")).toBe("Ana's log\n");
    expect((await localStatus(B.root, B.state)).leftOnServer).toEqual([expect.objectContaining({ path: "run.log", mine: true })]);
    // Without the rule, they meet as any two new files of one name do: the workspace's in place, Bea's next to it.
    rules(B, "");
    const met = await B.sync();
    expect(met.conflicts.map((c) => c.path)).toEqual(["run.log"]);
    expect(read(B, "run.log")).toBe("Ana's log\n");
    const copyOf = readdirSync(B.root).find(isConflictCopy)!;
    expect(read(B, copyOf)).toBe("Bea's log\n");
    rmSync(join(B.root, copyOf));
    await B.sync();
  });

  test("the same file here and there, once the rules let it come: it is that one, nothing to write", async () => {
    rules(B, "*.cfg\n");
    write(B, "app.cfg", "same\n");
    await put("down", "app.cfg", "same\n");
    expect((await B.sync()).leftOnServer).toEqual([expect.objectContaining({ path: "app.cfg", mine: true })]);
    rules(B, "");
    const r = await B.sync();
    expect([r.pulled, r.pushed, r.conflicts]).toEqual([[], [], []]);
    expect(B.state.files["app.cfg"]?.hash).toBe(hashOf("same\n"));
  });

  test("an ignored folder that is a symlink here leaves its files on the server, and no rules are read through a link", async () => {
    const elsewhere = tempDir("fontego-sync-elsewhere-");
    dirs.push(elsewhere);
    mkdirSync(join(elsewhere, "pkg"));
    writeFileSync(join(elsewhere, ".fontegoignore"), "!*\n"); // rules at the other end of a link are not this copy's
    symlinkSync(elsewhere, join(B.root, "node_modules"));
    symlinkSync(elsewhere, join(B.root, "linked"));
    rules(B, "node_modules/\nlinked/*.tmp\n");
    await put("down", "node_modules/pkg/index.js", "x\n");
    await put("down", "linked/a.tmp", "x\n");
    const r = await B.sync();
    expect(r.leftOnServer.map((l) => l.path)).toEqual(["linked/a.tmp", "node_modules/pkg/index.js"]);
    expect(r.skipped).toEqual([]);
    expect(readdirSync(join(elsewhere, "pkg"))).toEqual([]);
    for (const link of ["node_modules", "linked"]) (WINDOWS ? rmdirSync : rmSync)(join(B.root, link)); // a link to a folder is one on Windows
    rules(B, "");
    await B.sync();
  });

  test("a clone leaves out what the workspace's own .fontegoignore files ignore, from the first one down", async () => {
    await s.call(s.adminToken, "POST", "/v1/workspaces", { slug: "fresh" });
    for (const who of ["ana", "bea"]) await s.call(s.adminToken, "PUT", `/v1/workspaces/fresh/members/${who}@example.org`, { role: "editor" });
    await s.call(ana.token, "POST", "/v1/workspaces/fresh/changes", {
      baseCommit: null,
      ops: [
        [".fontegoignore", "vendor/\n*.tmp\n"],
        ["vendor/lib.js", "lib\n"],
        // Inside a folder the top ignores: never read, so its ! takes nothing back
        ["vendor/.fontegoignore", "!*.tmp\n"],
        ["docs/.fontegoignore", "drafts/\n"],
        ["docs/drafts/a.md", "draft\n"],
        ["docs/b.md", "b\n"],
        ["a.tmp", "tmp\n"],
        ["notes.md", "notes\n"],
      ].map(([path, content]) => ({ op: "put", path, content, baseHash: null })),
    });
    const dir = tempDir("fontego-sync-fresh-");
    dirs.push(dir);
    const state = newState(s.url, "fresh", "Bea");
    await saveState(dir, state);
    const C = new SyncEngine(dir, new Client(s.url, bea.token), state);
    const r = await C.sync();
    expect(r.pulled.map((p) => p.path).sort()).toEqual([".fontegoignore", "docs/.fontegoignore", "docs/b.md", "notes.md"]);
    expect(r.leftOnServer.map((l) => [l.path, ruleTextOf(l.rule)])).toEqual([
      ["a.tmp", ".fontegoignore:2"],
      ["docs/drafts/a.md", "docs/.fontegoignore:1"],
      ["vendor/.fontegoignore", ".fontegoignore:1"],
      ["vendor/lib.js", ".fontegoignore:1"],
    ]);
    expect(incomplete(r)).toBe(false);

    // The workspace's rules change: what they no longer ignore comes down with them, read with its own rules.
    await put("fresh", ".fontegoignore", "*.tmp\n");
    await put("fresh", "vendor/.fontegoignore", "*.secret\n");
    await put("fresh", "vendor/key.secret", "k\n");
    const after = await C.sync();
    expect(after.pulled.map((p) => p.path).sort()).toEqual([".fontegoignore", "vendor/.fontegoignore", "vendor/lib.js"]);
    expect(after.leftOnServer.map((l) => l.path)).toEqual(["vendor/key.secret"]);
    expect(Object.keys(C.state.skipped).sort()).toEqual(["a.tmp", "docs/drafts/a.md", "vendor/key.secret"]);
  });
});

const ruleTextOf = (r: { source?: string; line?: number }) => `${r.source}:${r.line}`;

describe("taking an ignored file out of the workspace", () => {
  test("its copy stays where the rules ignore it, and goes where they don't", async () => {
    await s.call(s.adminToken, "POST", "/v1/workspaces", { slug: "out" });
    for (const who of ["ana", "bea"]) await s.call(s.adminToken, "PUT", `/v1/workspaces/out/members/${who}@example.org`, { role: "editor" });
    await s.call(ana.token, "POST", "/v1/workspaces/out/changes", { baseCommit: null, ops: [{ op: "put", path: "local.cfg", content: "mine\n", baseHash: null }] });
    const A = await copy(ana.token, "Ana", "out");
    const B = await copy(bea.token, "Bea", "out");
    mkdirSync(join(A.root, ".fontego"), { recursive: true });
    writeFileSync(join(A.root, ".fontego/ignore"), "*.cfg\n");
    const hash = (await s.call(ana.token, "GET", "/v1/workspaces/out/files/local.cfg?meta=1")).data.hash;
    await s.call(ana.token, "DELETE", "/v1/workspaces/out/files/local.cfg", { baseHash: hash });
    await A.sync();
    await B.sync();
    expect(read(A, "local.cfg")).toBe("mine\n");
    expect(existsSync(join(B.root, "local.cfg"))).toBe(false);
    expect((await A.sync()).pushed).toEqual([]); // and it doesn't go back up
  });
});

describe("one file that can't be here never stops sync", () => {
  test("a file where a folder is here: the rest comes down and local work goes up, round after round", async () => {
    await s.call(s.adminToken, "POST", "/v1/workspaces", { slug: "clash" });
    for (const who of ["ana", "bea"]) await s.call(s.adminToken, "PUT", `/v1/workspaces/clash/members/${who}@example.org`, { role: "editor" });
    const B = await copy(bea.token, "Bea", "clash");
    mkdirSync(join(B.root, "build"));
    writeFileSync(join(B.root, "build/out.txt"), "Bea's build, local only\n");
    writeFileSync(join(B.root, ".fontegoignore"), "build/\n");
    await s.call(ana.token, "POST", "/v1/workspaces/clash/changes", {
      baseCommit: null,
      ops: [
        { op: "put", path: "build", content: "a file named build\n", baseHash: null },
        { op: "put", path: "zz.md", content: "later file\n", baseHash: null },
      ],
    });
    write(B, "mine.md", "Bea's new work\n");
    for (let round = 1; round <= 2; round++) {
      const r = await B.sync();
      if (round === 1) {
        expect(r.skipped).toEqual([
          { path: "build", reason: 'Left "build" alone: it is a folder here, and a folder never becomes a file. It comes down once build is no longer a folder here.' },
        ]);
      }
      expect(read(B, "zz.md")).toBe("later file\n");
      expect(read(B, "build/out.txt")).toBe("Bea's build, local only\n");
      // It never goes missing: status keeps naming it, with what it takes.
      expect(Object.keys((await localStatus(B.root, B.state)).skipped)).toEqual(["build"]);
    }
    expect((await s.call(ana.token, "GET", "/v1/workspaces/clash/files/mine.md")).data).toBe("Bea's new work\n");
    // Once the folder is out of the way, the next sync brings the file, though nothing changed on the server.
    rmSync(join(B.root, "build"), { recursive: true });
    const r = await B.sync();
    expect(r.pulled).toEqual([{ path: "build", status: "put" }]);
    expect(read(B, "build")).toBe("a file named build\n");
    expect((await localStatus(B.root, B.state)).skipped).toEqual({});
  });
});

describe("a symlink here that could point outside the folder", () => {
  test("isn't sent, nor its target, and the rest goes up; one the workspace has isn't taken for deleted", async () => {
    await s.call(s.adminToken, "POST", "/v1/workspaces", { slug: "links" });
    await s.call(s.adminToken, "PUT", "/v1/workspaces/links/members/ana@example.org", { role: "editor" });
    const A = await copy(ana.token, "Ana", "links");
    write(A, "guide.md", "# Guide\n");
    symlinkSync("guide.md", join(A.root, "start.md"));
    await A.sync();
    symlinkSync("/tmp", join(A.root, "downloads"));
    symlinkSync("a/../..", join(A.root, "up"));
    unlinkSync(join(A.root, "start.md"));
    symlinkSync("/home/ana/elsewhere.md", join(A.root, "start.md")); // was in the workspace
    write(A, "report.md", "work\n");
    for (let round = 1; round <= 2; round++) {
      const r = await A.sync();
      expect(r.unsentLinks.map((l) => l.path)).toEqual(["downloads", "start.md", "up"]);
      // Windows writes an absolute target with its drive (C:/tmp), which is reason enough on its own.
      expect(r.unsentLinks[0]!.reason).toBe(
        WINDOWS ? "it is a symlink whose target has a backslash, a colon or a control character, so it isn't sent" : "it is a symlink to an absolute path, so it isn't sent",
      );
      expect(incompleteFree(r)).toBe(true);
    }
    const tree = (await s.call(ana.token, "GET", "/v1/workspaces/links/tree?recursive=1")).data.entries.map((e: any) => e.path).sort();
    expect(tree).toEqual(["guide.md", "report.md", "start.md"]);
    expect((await s.call(ana.token, "GET", "/v1/workspaces/links/files/start.md")).data).toBe("guide.md");
    const st = await localStatus(A.root, A.state);
    expect([st.deleted, st.unsentLinks.map((l) => l.path)]).toEqual([[], ["downloads", "start.md", "up"]]);
  });
});

/** A round that went through: nothing refused, nothing waiting. */
const incompleteFree = (r: { skipped: unknown[]; pending: number; unreadable: unknown[] }) => !r.skipped.length && !r.pending && !r.unreadable.length;

describe("a copy that lost its files never empties the workspace", () => {
  /** A workspace of `n` files (f/0.md…) where Ana is an editor, and her synced copy of it. */
  async function seeded(slug: string, n: number) {
    await s.call(s.adminToken, "POST", "/v1/workspaces", { slug });
    await s.call(s.adminToken, "PUT", `/v1/workspaces/${slug}/members/ana@example.org`, { role: "editor" });
    const ops = Array.from({ length: n }, (_, i) => ({ op: "put", path: `f/${i}.md`, content: `file ${i}\n`, baseHash: null }));
    await s.call(ana.token, "POST", `/v1/workspaces/${slug}/changes`, { baseCommit: null, ops });
    return copy(ana.token, "Ana", slug);
  }
  const onServer = async (slug: string) =>
    ((await s.call(ana.token, "GET", `/v1/workspaces/${slug}/tree?recursive=1`)).data.entries as Array<{ type: string; path: string }>)
      .filter((e) => e.type === "blob")
      .map((e) => e.path)
      .sort();
  const files = (n: number, from = 0) => Array.from({ length: n }, (_, i) => `f/${from + i}.md`);

  test("the rule: at least HOLD_DELETES_MIN files, and at least half of the copy; a move doesn't count", () => {
    const d = (n: number) => Array.from({ length: n }, (_, i) => ({ path: `f/${i}.md`, hash: `h${i}` }));
    expect(HOLD_DELETES_MIN).toBe(5);
    expect(heldDeletions(d(5), [], 10)).toHaveLength(5);
    expect(heldDeletions(d(4), [], 4)).toEqual([]); // a small copy emptied: few enough to go
    expect(heldDeletions(d(5), [], 11)).toEqual([]); // less than half
    expect(heldDeletions(d(6), ["h0", "h1"], 10)).toEqual([]); // two of them moved: four lost
    expect(heldDeletions(d(7), ["h0", "h1"], 10)).toEqual(["f/2.md", "f/3.md", "f/4.md", "f/5.md", "f/6.md"]);
  });

  test("a copy removed while a round runs: it stops, and the folder isn't made again", async () => {
    const A = await seeded("gone-sync", 3);
    rmSync(A.root, { recursive: true, force: true });
    const e = await A.sync().catch((err) => err);
    expect(e).toBeInstanceOf(CopyGoneError);
    expect(e.hint).toContain(`fontego clone gone-sync ${A.root}`);
    expect(existsSync(A.root)).toBe(false);
    expect(await onServer("gone-sync")).toEqual(files(3));
  });

  test("a copy whose .fontego is removed: the files stay, and so does the workspace", async () => {
    const A = await seeded("gone-state", 3);
    rmSync(join(A.root, ".fontego"), { recursive: true, force: true });
    unlinkSync(join(A.root, "f/0.md"));
    expect(await A.sync().catch((err) => err)).toBeInstanceOf(CopyGoneError);
    expect(existsSync(join(A.root, ".fontego"))).toBe(false);
    expect(await onServer("gone-state")).toEqual(files(3));
  });

  test("fontego watch on a copy that is removed stops for good, and deletes nothing in the workspace", async () => {
    const A = await seeded("gone-watch", 12);
    const client = new Client(s.url, ana.token);
    const gone: Error[] = [];
    const errors: string[] = [];
    const w = new Watcher(A, client, { debounceMs: 100, safetyMs: 300, onGone: (e) => gone.push(e), onError: (e) => errors.push(e.message) });
    await w.start();
    rmSync(A.root, { recursive: true, force: true });
    const t0 = Date.now();
    while (!gone.length && Date.now() - t0 < 10_000) await Bun.sleep(50);
    await w.stop();
    expect(gone[0]).toBeInstanceOf(CopyGoneError);
    expect(errors).toEqual([]);
    await Bun.sleep(700); // two more safety ticks, if it were still running
    expect(existsSync(A.root)).toBe(false);
    expect(await onServer("gone-watch")).toEqual(files(12).sort());
  });

  test("many files deleted at once are held back until the person chooses: restore, or allow the deletes", async () => {
    const A = await seeded("held", 10);
    for (const f of files(6)) unlinkSync(join(A.root, f));
    write(A, "new.md", "written meanwhile\n");
    const r = await A.sync();
    expect(r.held).toEqual(files(6));
    expect(incomplete(r)).toBe(true);
    expect(r.pending).toBe(0);
    expect(r.pushed).toEqual([{ path: "new.md", status: "put" }]); // the rest goes as always
    expect(await onServer("held")).toEqual([...files(10), "new.md"].sort());
    expect((await localStatus(A.root, A.state)).held).toEqual(files(6));
    // Held again, round after round, until something changes
    expect((await A.sync()).held).toEqual(files(6));

    // --restore: they come back here
    expect(await A.restoreDeleted()).toEqual(files(6));
    const back = await A.sync();
    expect(back.held).toEqual([]);
    expect(back.pulled.map((p) => p.path).sort()).toEqual(files(6));
    expect(read(A, "f/0.md")).toBe("file 0\n");
    expect((await localStatus(A.root, A.state)).deleted).toEqual([]);

    // --allow-deletes: they go
    for (const f of files(6)) unlinkSync(join(A.root, f));
    expect((await A.sync()).held).toHaveLength(6);
    const allowed = new SyncEngine(A.root, new Client(s.url, ana.token), await loadState(A.root), { allowDeletes: true });
    const r2 = await allowed.sync();
    expect(r2.held).toEqual([]);
    expect(r2.pushed.filter((p) => p.status === "delete")).toHaveLength(6);
    expect(await onServer("held")).toEqual([...files(4, 6), "new.md"].sort());
  });

  test("deletions held back, made on purpose in the workspace (fontego rm): the copy takes them in", async () => {
    const A = await seeded("held-rm", 6);
    for (const f of files(6)) unlinkSync(join(A.root, f));
    expect((await A.sync()).held).toEqual(files(6));
    const rm = await s.call(ana.token, "DELETE", "/v1/workspaces/held-rm/files", { paths: files(6), rev: A.state.head });
    expect(rm.status).toBe(201); // a commit made
    const r = await A.sync();
    expect(r.held).toEqual([]);
    expect(incomplete(r)).toBe(false);
    expect(await onServer("held-rm")).toEqual([]);
  });

  test("moving files isn't losing them, and a few deletions go as always", async () => {
    const A = await seeded("moved", 10);
    mkdirSync(join(A.root, "archive"));
    for (const f of files(8)) renameSync(join(A.root, f), join(A.root, "archive", f.slice(2)));
    const r = await A.sync();
    expect(r.held).toEqual([]);
    expect(await onServer("moved")).toEqual([...files(8).map((f) => `archive/${f.slice(2)}`), ...files(2, 8)].sort());
    for (const f of ["archive/0.md", "archive/1.md", "archive/2.md", "archive/3.md"]) unlinkSync(join(A.root, f));
    expect((await A.sync()).held).toEqual([]); // four: fewer than five
    expect(await onServer("moved")).toHaveLength(6);
  });
});
