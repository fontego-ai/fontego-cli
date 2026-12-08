// A server admin takes paths out of a workspace's whole history (fontego admin history remove): copies on machines
// follow by themselves. What they had of those paths stays on their disk, set aside, and is never sent again, edited
// or not, tracked or new; everything else they hadn't sent yet goes up as usual. A fontego from before, which doesn't
// read what the sync says went, deletes nothing either, and the server refuses what went when it comes back.

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { SyncResponse } from "@fontego/core";
import { Client } from "../src/client.ts";
import { incomplete } from "../src/output.ts";
import { localStatus, SyncEngine } from "../src/sync/engine.ts";
import { newState, saveState } from "../src/sync/state.ts";
import { startTestServer, tempDir, type TestServer } from "./server.ts";

let s: TestServer;
let ana: { token: string; id: number };
const dirs: string[] = [];

/** A fontego from before this server could rewrite a history: it never reads `removed` */
class OldClient extends Client {
  override async sync(ws: string, since: string | null): Promise<SyncResponse> {
    const { removed: _, ...res } = await super.sync(ws, since);
    return res;
  }
}

async function copy(ws: string, client: Client = new Client(s.url, ana.token)): Promise<SyncEngine> {
  const dir = tempDir(`fontego-removed-${ws}-`);
  dirs.push(dir);
  const state = newState(s.url, ws, "Ana");
  await saveState(dir, state);
  const engine = new SyncEngine(dir, client, state);
  await engine.sync();
  return engine;
}

const read = (e: SyncEngine, p: string) => readFileSync(join(e.root, p), "utf8");
const write = (e: SyncEngine, p: string, text: string) => {
  mkdirSync(join(e.root, p, ".."), { recursive: true });
  writeFileSync(join(e.root, p), text);
};
const tree = async (ws: string) => ((await s.call(s.adminToken, "GET", `/v1/workspaces/${ws}/tree?recursive=1`)).data.entries as Array<{ path: string; type: string }>).filter((e) => e.type !== "tree").map((e) => e.path);
const removeFromHistory = async (ws: string, paths: string[]) => {
  const r = await s.call(s.adminToken, "POST", `/v1/admin/workspaces/${ws}/history/removals`, { paths, confirm: true });
  // The whole answer, so a removal that failed says why
  expect(r.data).toMatchObject({ status: "done", error: null });
};

/** A workspace with notes, a secret and a private folder, and Ana an editor of it */
async function workspace(ws: string) {
  await s.call(s.adminToken, "POST", "/v1/workspaces", { slug: ws });
  await s.call(s.adminToken, "PUT", `/v1/workspaces/${ws}/members/ana@example.org`, { role: "editor" });
  const r = await s.call(ana.token, "POST", `/v1/workspaces/${ws}/changes`, {
    baseCommit: null,
    ops: [
      { op: "put", path: "doc.md", content: "doc\n", baseHash: null },
      { op: "put", path: "secret.txt", content: "password=hunter2\n", baseHash: null },
      { op: "put", path: "private/a.txt", content: "a\n", baseHash: null },
      { op: "put", path: "private/b.txt", content: "b\n", baseHash: null },
    ],
  });
  expect(r.status).toBe(201);
}

beforeAll(async () => {
  s = await startTestServer();
  ana = await s.person("ana@example.org", "Ana");
});
afterAll(async () => {
  await s.stop();
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});

describe("a copy with changes it hadn't sent", () => {
  let A: SyncEngine;

  test("what went stays here, set aside, edited or new; the rest goes up", async () => {
    await workspace("hist");
    A = await copy("hist");
    write(A, "doc.md", "doc, edited before the removal\n");
    write(A, "private/a.txt", "a, edited before the removal\n");
    write(A, "private/new.txt", "a new private file, never sent\n");
    await removeFromHistory("hist", ["private", "secret.txt"]);

    const r = await A.sync();
    expect(r.removed).toEqual(["private/a.txt", "private/b.txt", "private/new.txt", "secret.txt"]);
    expect(r.pushed).toEqual([{ path: "doc.md", status: "put" }]);
    expect(r.pulled).toEqual([]);
    expect(incomplete(r)).toBe(false);
    // Nothing of it in the workspace, everything of it here, as it was
    expect(await tree("hist")).toEqual(["doc.md"]);
    expect(read(A, "private/a.txt")).toBe("a, edited before the removal\n");
    expect(read(A, "private/b.txt")).toBe("b\n");
    expect(read(A, "private/new.txt")).toBe("a new private file, never sent\n");
    expect(read(A, "secret.txt")).toBe("password=hunter2\n");
    expect(A.state.files["private/a.txt"]).toBeUndefined();
    expect(A.state.skipped["secret.txt"]).toMatchObject({ code: "removed_from_history", removed: true });
  });

  test("said once; later rounds send nothing of it, even edited again, and status names it", async () => {
    write(A, "private/a.txt", "a, edited after\n");
    const r = await A.sync();
    expect(r.removed).toEqual([]);
    expect(r.pushed).toEqual([]);
    expect(r.setAside.map((x) => x.path)).toEqual(["private/a.txt", "private/b.txt", "private/new.txt", "secret.txt"]);
    expect(incomplete(r)).toBe(false);
    expect(await tree("hist")).toEqual(["doc.md"]);
    const st = await localStatus(A.root, A.state);
    expect(st.added).toEqual([]);
    expect(st.modified).toEqual([]);
    expect(Object.keys(st.skipped).sort()).toEqual(["private/a.txt", "private/b.txt", "private/new.txt", "secret.txt"]);
  });

  test("deleted here, it is forgotten; a new file there afterwards goes up as any other", async () => {
    unlinkSync(join(A.root, "private/b.txt"));
    await A.sync();
    expect(A.state.skipped["private/b.txt"]).toBeUndefined();
    write(A, "private/later.txt", "written after the removal\n");
    const r = await A.sync();
    expect(r.pushed).toEqual([{ path: "private/later.txt", status: "put" }]);
  });

  test("when the workspace has that path again, the file here comes back into sync, keeping both", async () => {
    await s.call(s.adminToken, "PUT", "/v1/workspaces/hist/files/secret.txt", { content: "password=from-a-vault\n" });
    const r = await A.sync();
    expect(A.state.skipped["secret.txt"]).toBeUndefined();
    // The two contents are both here: the workspace's at its path, and the one this copy had as a conflict copy
    expect(read(A, "secret.txt")).toBe("password=from-a-vault\n");
    const copyPath = r.conflicts.find((c) => c.path === "secret.txt")?.copy;
    expect(copyPath).toBeString();
    expect(read(A, copyPath!)).toBe("password=hunter2\n");
  });
});

describe("a fontego from before", () => {
  test("deletes nothing, and what it edits of what went is refused and set aside", async () => {
    await workspace("old");
    const O = await copy("old", new OldClient(s.url, ana.token));
    await removeFromHistory("old", ["private"]);
    const r = await O.sync();
    expect(r.pulled).toEqual([]);
    expect(existsSync(join(O.root, "private/a.txt"))).toBe(true);
    write(O, "private/a.txt", "a, edited\n");
    const again = await O.sync();
    expect(again.pushed).toEqual([]);
    expect(again.skipped.map((x) => [x.path, x.code])).toEqual([["private/a.txt", "removed_from_history"]]);
    expect(await tree("old")).toEqual(["doc.md", "secret.txt"]);
    expect(read(O, "private/a.txt")).toBe("a, edited\n");
  });
});

describe("sync --restore after a removal", () => {
  test("what went stays here, even though the whole workspace is listed again", async () => {
    await workspace("restore");
    const R = await copy("restore");
    await removeFromHistory("restore", ["private"]);
    // Many files gone here at once: the deletion is held, and --restore brings them back
    unlinkSync(join(R.root, "doc.md"));
    unlinkSync(join(R.root, "secret.txt"));
    expect(await R.restoreDeleted()).toEqual(["doc.md", "secret.txt"]);
    const r = await R.sync();
    expect(r.pulled.map((p) => p.path).sort()).toEqual(["doc.md", "secret.txt"]);
    expect(read(R, "private/a.txt")).toBe("a\n");
    expect(read(R, "private/b.txt")).toBe("b\n");
    expect(R.state.skipped["private/a.txt"]?.removed).toBe(true);
  });
});
