// What `fontego watch` listens to on disk: it says when something that could sync changed in a synced folder.
//
// On Linux a recursive fs.watch is one inotify watch per folder below, node_modules and every worktree included, and
// those come out of a limit per user (fs.inotify.max_user_watches, 65,536 on many systems) that every other program of
// that person shares: a project folder with code in it, whose rules leave the code out, could use them all up, and
// then editors and dev servers can't watch their own files. So on Linux it watches, one by one and not recursively,
// only the folders a sync walks: those the rules don't ignore, plus each folder that holds a file the workspace already
// has (an ignore rule only keeps new files back). It adds and drops them as folders come and go and as the rules
// change. On macOS and Windows one recursive watch is one handle for the whole tree, so that is what it uses there.
//
// Where events get lost (lossyEvents: macOS with Bun 1.3, which passes on one event of each kind per batch of FSEvents
// and drops the rest, oven-sh/bun#36328, fixed in Bun 1.4), the one left of a batch may be in .fontego/ or in an
// ignored folder while a file next to it changed too, or the folder was removed. So there an event that doesn't count
// still makes a round look, a moment later (lookAgain).

import { watch as fsWatch, type FSWatcher } from "node:fs";
import { lstat, readdir } from "node:fs/promises";
import { isAbsolute, join } from "node:path";
import { IGNORE_FILE, loadIgnoreRules, MACHINE_IGNORE, STATE_DIR, type IgnoreRules } from "./ignore.ts";
import { own, type LocalEntry } from "./local.ts";

export interface FolderWatchOptions {
  /** One watch per folder (the default on Linux) or one recursive watch (elsewhere). Tests choose. */
  perFolder?: boolean;
  /** Whether the system's events may stand for others it dropped (the default: lossyEvents). Tests choose. */
  lossy?: boolean;
}

/** Whether fs.watch drops events here: on macOS, Bun 1.3 keeps one of each kind per batch (oven-sh/bun#36328). */
export const lossyEvents = (platform: NodeJS.Platform = process.platform, bun: string = Bun.version) =>
  platform === "darwin" && bun.startsWith("1.3.");

/** How long after an event that doesn't count a round looks, where events get lost: once for all of them meanwhile. */
export const LOOK_AGAIN_MS = 1000;

const isRulesFile = (path: string) => path === MACHINE_IGNORE || path === IGNORE_FILE || path.endsWith(`/${IGNORE_FILE}`);
const inState = (path: string) => path === STATE_DIR || path.startsWith(`${STATE_DIR}/`);
const parentOf = (path: string) => path.slice(0, Math.max(0, path.lastIndexOf("/")));

export class FolderWatch {
  /** The folders watched one by one, by path from the top ("" is the top itself) */
  private readonly folders = new Map<string, FSWatcher>();
  private recursive: FSWatcher | undefined;
  private rules!: IgnoreRules;
  private refreshing: Promise<void> | null = null;
  private again = false;
  private closed = false;
  private later: ReturnType<typeof setTimeout> | undefined;
  readonly perFolder: boolean;
  readonly lossy: boolean;

  /**
   * @param tracked what the workspace has in this folder now (the sync state's files), read at each event
   * @param onChange something that may need a sync changed
   */
  constructor(
    private readonly root: string,
    private readonly tracked: () => Record<string, LocalEntry>,
    private readonly onChange: () => void,
    opts: FolderWatchOptions = {},
  ) {
    this.perFolder = opts.perFolder ?? process.platform === "linux";
    this.lossy = opts.lossy ?? lossyEvents();
  }

  async start() {
    this.rules = await loadIgnoreRules(this.root);
    if (!this.perFolder) {
      this.recursive = fsWatch(this.root, { recursive: true }, (_event, filename) => this.event("", filename));
      // A watch that fails (its folder went away): a round looks, and finds out.
      this.recursive.on("error", () => this.closed || this.onChange());
      return;
    }
    await this.refresh();
  }

  /** The folders watched one by one, sorted (empty with one recursive watch) */
  watched(): string[] {
    return [...this.folders.keys()].sort();
  }

  /**
   * Brings the watched folders in line with the folder and its rules: watches the new ones, drops the ones that are
   * gone or now ignored. One at a time; a call while one runs makes it go once more after.
   */
  refresh(): Promise<void> {
    if (!this.perFolder || this.closed) return Promise.resolve();
    if (this.refreshing) {
      this.again = true;
      return this.refreshing;
    }
    this.refreshing = (async () => {
      do {
        this.again = false;
        const want = await this.wanted();
        if (this.closed) return;
        for (const [dir, w] of this.folders) {
          if (!want.has(dir)) {
            w.close();
            this.folders.delete(dir);
          }
        }
        for (const dir of want) if (!this.folders.has(dir)) this.add(dir);
      } while (this.again && !this.closed);
    })().finally(() => {
      this.refreshing = null;
    });
    return this.refreshing;
  }

  close() {
    this.closed = true;
    clearTimeout(this.later);
    this.recursive?.close();
    for (const w of this.folders.values()) w.close();
    this.folders.clear();
  }

  private add(dir: string) {
    let w: FSWatcher;
    try {
      w = fsWatch(dir ? join(this.root, dir) : this.root, (_event, filename) => this.event(dir, filename));
    } catch {
      return; // gone since the walk (or unreadable): the next refresh looks again
    }
    // A watch that fails (its folder went away) is dropped; the next refresh adds it back if the folder returns.
    w.on("error", () => {
      w.close();
      if (this.folders.get(dir) === w) this.folders.delete(dir);
      void this.refresh();
    });
    this.folders.set(dir, w);
  }

  /** The folders a sync walks, which are the ones worth watching. */
  private async wanted(): Promise<Set<string>> {
    const want = new Set<string>([""]);
    const rules = this.rules;
    const isRealDir = async (path: string) => {
      try {
        return (await lstat(join(this.root, path))).isDirectory();
      } catch {
        return false;
      }
    };
    // This copy's own rules file lives in .fontego/, which is otherwise never watched.
    if (await isRealDir(STATE_DIR)) want.add(STATE_DIR);
    const walk = async (rel: string) => {
      await rules.enter(rel);
      let entries;
      try {
        entries = await readdir(rel ? join(this.root, rel) : this.root, { withFileTypes: true });
      } catch {
        return; // gone, or unreadable: the scan says so; nothing to watch in it
      }
      for (const e of entries) {
        // A symlink to a folder isn't walked by the scan either (it isn't a folder of this one).
        if (!e.isDirectory()) continue;
        const path = rel ? `${rel}/${e.name}` : e.name;
        if (rules.match(path, true).ignored) continue;
        want.add(path);
        await walk(path);
      }
    };
    await walk("");
    // A file the workspace has below an ignored folder keeps syncing, so its own folder is watched too (only that
    // one, not the ignored folder around it), when every folder on the way is a real one, as the scan reads it.
    for (const path of Object.keys(this.tracked())) {
      const dir = parentOf(path);
      if (!dir || want.has(dir)) continue;
      const parts = dir.split("/");
      let real = true;
      for (let i = 1; i <= parts.length && real; i++) real = await isRealDir(parts.slice(0, i).join("/"));
      if (real) want.add(dir);
    }
    return want;
  }

  private event(dir: string, filename: string | Buffer | null | undefined) {
    if (this.closed) return;
    // No name, or the watched folder's own path (Windows, once it is removed: again and again): the folder itself
    // changed or went away, or the system dropped events. Look again.
    if (!filename || isAbsolute(String(filename))) {
      void this.refresh();
      return this.onChange();
    }
    const name = String(filename).split("\\").join("/");
    const path = dir ? `${dir}/${name}` : name;
    if (isRulesFile(path)) void this.reloadRules();
    if (inState(path)) return this.lookAgain();
    if (this.perFolder) void this.folderChanged(path);
    if (this.rules.match(path, false).ignored && !own(this.tracked(), path.normalize("NFC"))) return this.lookAgain();
    this.onChange();
  }

  /**
   * An event that is no change to sync (this copy's own files, an ignored path) may be, where events get lost, the one
   * left of a batch that had others: a round looks a moment later. That round writes nothing when nothing changed
   * (SyncEngine.save), so its own writes don't keep it going.
   */
  private lookAgain() {
    if (!this.lossy || this.later) return;
    this.later = setTimeout(() => {
      this.later = undefined;
      if (!this.closed) this.onChange();
    }, LOOK_AGAIN_MS);
  }

  /** A folder appeared, went away or was renamed: the watched ones follow. */
  private async folderChanged(path: string) {
    if (this.folders.has(path)) return void this.refresh();
    try {
      if ((await lstat(join(this.root, path))).isDirectory()) {
        await this.refresh();
        this.onChange(); // it may have come with files in it already
      }
    } catch {
      // gone already: nothing was watched there
    }
  }

  private async reloadRules() {
    this.rules = await loadIgnoreRules(this.root);
    await this.refresh();
  }
}
