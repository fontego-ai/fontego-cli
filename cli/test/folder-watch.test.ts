// What fontego watch listens to on disk (cli/src/sync/folder-watch.ts): one folder at a time, only the ones a sync
// walks, so a project whose rules leave node_modules out doesn't spend the person's inotify watches on it.

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { FolderWatch, LOOK_AGAIN_MS, lossyEvents } from "../src/sync/folder-watch.ts";
import type { LocalEntry } from "../src/sync/local.ts";

let root: string;
let changes: number;
let tracked: Record<string, LocalEntry>;
let fw: FolderWatch | undefined;

const put = (path: string, text = "x\n") => {
  mkdirSync(dirname(join(root, path)), { recursive: true });
  writeFileSync(join(root, path), text);
};

/** Waits until `cond` holds, for up to `ms`; false if it never did. */
async function until(cond: () => boolean, ms = 3000): Promise<boolean> {
  const t0 = Date.now();
  while (!cond()) {
    if (Date.now() - t0 > ms) return false;
    await Bun.sleep(20);
  }
  return true;
}

/**
 * Waits until no change has come for a moment, on macOS: FSEvents tells of one write in batches some way apart, and a
 * late one of the write before would count for the next.
 */
async function quiet() {
  if (process.platform !== "darwin") return;
  for (let last = -1, i = 0; last !== changes && i < 20; i++) {
    last = changes;
    await Bun.sleep(250);
  }
}

/** Whether a change to `path` reaches onChange (true) or not, within a short wait. */
async function counts(path: string): Promise<boolean> {
  await quiet();
  const before = changes;
  put(path, `${Date.now()}\n`);
  return until(() => changes > before, 600);
}

/** inotify watches this process holds (Linux), as /proc says: the per-user limit counts these */
function inotifyMarks(): number {
  let marks = 0;
  for (const fd of readdirSync("/proc/self/fd")) {
    try {
      if (readlinkSync(`/proc/self/fd/${fd}`) !== "anon_inode:inotify") continue;
      marks += readFileSync(`/proc/self/fdinfo/${fd}`, "utf8").split("\n").filter((l) => l.startsWith("inotify")).length;
    } catch {
      // closed meanwhile
    }
  }
  return marks;
}

/** A watch just started, once it tells of changes: macOS's begins a moment after. Nothing before counts. */
async function settled(w: FolderWatch) {
  if (process.platform === "darwin") await Bun.sleep(500);
  changes = 0;
  return w;
}

/** Without the round a moment after (lossy, tried on its own below), so that only the event itself counts. */
async function start(perFolder = true) {
  fw = new FolderWatch(root, () => tracked, () => changes++, { perFolder, lossy: false });
  await fw.start();
  return settled(fw);
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "fontego-folder-watch-"));
  changes = 0;
  tracked = Object.create(null);
  mkdirSync(join(root, ".fontego"));
  put(".fontegoignore", "node_modules/\n");
  put("notes/sub/a.md");
  for (let i = 0; i < 30; i++) put(`node_modules/pkg${i}/lib/deep/index.js`);
});

afterEach(() => {
  fw?.close();
  fw = undefined;
  rmSync(root, { recursive: true, force: true });
});

describe("one folder at a time", () => {
  test("watches only the folders the rules don't ignore, and a change in an ignored one starts nothing", async () => {
    const w = await start();
    expect(w.watched()).toEqual(["", ".fontego", "notes", "notes/sub"]);
    expect(await counts("node_modules/pkg3/lib/deep/index.js")).toBe(false);
    expect(await counts("notes/sub/a.md")).toBe(true);
    expect(await counts("top.md")).toBe(true);
  });

  test.if(process.platform === "linux")("costs one inotify watch per watched folder, not one per folder below", async () => {
    const before = inotifyMarks();
    const w = await start();
    // 95 folders here, 4 of them not ignored
    expect(inotifyMarks() - before).toBe(w.watched().length);
    w.close();
    const recursive = await start(false);
    expect(inotifyMarks() - before).toBeGreaterThan(90);
    recursive.close();
  });

  test("a folder made later is watched, with what it already holds", async () => {
    const w = await start();
    const before = changes;
    put("notes/new/deeper/b.md"); // the folder and its file land before any watch can be on them
    expect(await until(() => w.watched().includes("notes/new/deeper"))).toBe(true);
    expect(await until(() => changes > before)).toBe(true);
    expect(await counts("notes/new/deeper/b.md")).toBe(true);
  });

  test("a folder that goes away stops being watched", async () => {
    const w = await start();
    rmSync(join(root, "notes/sub"), { recursive: true });
    expect(await until(() => !w.watched().includes("notes/sub"))).toBe(true);
    expect(w.watched()).toContain("notes");
  });

  test("the rules changing adds and drops folders: this copy's own rules and the shared ones", async () => {
    const w = await start();
    put(".fontego/ignore", "notes/\n");
    expect(await until(() => !w.watched().includes("notes"))).toBe(true);
    expect(w.watched()).not.toContain("notes/sub");
    expect(await counts("notes/sub/a.md")).toBe(false);
    rmSync(join(root, ".fontego/ignore"));
    expect(await until(() => w.watched().includes("notes/sub"))).toBe(true);
    put(".fontegoignore", "");
    expect(await until(() => w.watched().includes("node_modules/pkg7/lib/deep"))).toBe(true);
  });

  test("a file the workspace has below an ignored folder: only its own folder is watched, and only it counts", async () => {
    tracked["node_modules/pkg1/kept.md"] = { hash: "0".repeat(40), mode: "100644", size: 2, mtimeMs: 0 };
    const w = await start();
    expect(w.watched()).toContain("node_modules/pkg1");
    expect(w.watched().filter((d) => d.startsWith("node_modules"))).toEqual(["node_modules/pkg1"]);
    expect(await counts("node_modules/pkg1/kept.md")).toBe(true);
    expect(await counts("node_modules/pkg1/other.md")).toBe(false);
  });

  test("a symlink to a folder isn't followed", async () => {
    const outside = `${root}-outside`;
    mkdirSync(join(outside, "inside"), { recursive: true });
    try {
      symlinkSync(outside, join(root, "notes/link"));
      const w = await start();
      expect(w.watched()).not.toContain("notes/link");
    } finally {
      rmSync(outside, { recursive: true, force: true });
    }
  });

  test("closing stops every watch", async () => {
    const w = await start();
    w.close();
    expect(w.watched()).toEqual([]);
    expect(await counts("notes/sub/a.md")).toBe(false);
  });
});

/**
 * Lets the first batch of a recursive watch go by. On macOS it brings events from just before the watch started, and
 * Bun 1.3 keeps one event of each kind per batch (oven-sh/bun#36328), so a change made right away can be lost in it.
 * fontego watch doesn't count on that one: its first round scans the folder after the watch starts.
 */
describe("one recursive watch (macOS and Windows)", () => {
  test("Windows, once the folder is removed, names the folder itself, again and again: each counts", async () => {
    const w = await start(false);
    for (let i = 0; i < 3; i++) (w as any).event("", root); // its path as the system writes it
    expect(changes).toBe(3);
  });

  test("a change counts unless the rules ignore it", async () => {
    const w = await start(false);
    expect(w.watched()).toEqual([]);
    expect(await counts("notes/sub/a.md")).toBe(true);
    expect(await counts("node_modules/pkg3/lib/deep/index.js")).toBe(false);
  });
});

describe("where the system drops events (macOS with Bun 1.3)", () => {
  test("only there: Bun 1.4 passes on every event", () => {
    expect([lossyEvents("darwin", "1.3.14"), lossyEvents("darwin", "1.4.5"), lossyEvents("linux", "1.3.14"), lossyEvents("win32", "1.3.14")]).toEqual([true, false, false, false]);
  });

  for (const lossy of [true, false]) {
    test(`an event that doesn't count on its own ${lossy ? "makes a round look a moment later, once for all of them" : "is left there where none get lost"}`, async () => {
      // Files at the top, which no folder's own change comes with (Windows tells of those too).
      put(".fontegoignore", "*.log\n");
      put("debug.log");
      put(".fontego/state.json", "{}\n");
      fw = new FolderWatch(root, () => tracked, () => changes++, { perFolder: false, lossy });
      await fw.start();
      await settled(fw);
      put("debug.log", "y\n");
      put(".fontego/state.json", "{}\n");
      put("trace.log", "y\n");
      expect(await until(() => changes > 0, 300)).toBe(false); // not right away
      expect(await until(() => changes > 0, LOOK_AGAIN_MS + 1500)).toBe(lossy);
      await Bun.sleep(LOOK_AGAIN_MS + 300);
      expect(changes).toBe(lossy ? 1 : 0);
    });
  }
});
