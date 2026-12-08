// One sync round: bring down what changed on the server, send up what changed here, and never lose an edit.
//
//   pull  — files that changed only on the server are written here
//   push  — files that changed here go up as one change set, each with the hash it started from; the server merges
//           text changed on both sides
//   pull  — again, to pick up our own commit and anything that landed meanwhile
//
// A real conflict keeps both: the server's version stays in place and ours is saved next to it as a conflict copy.

import { blobHash, localDateTime, MAX_OPS, roleAtLeast, symlinkProblem, textContent, type ChangeOp, type Conflict, type FileMode, type Role } from "@fontego/core";
import { lstat } from "node:fs/promises";
import { hostname } from "node:os";
import { join } from "node:path";
import { Client, ClientError } from "../client.ts";
import { IGNORE_FILE, loadIgnoreRules, type IgnoreMatch, type IgnoreRules } from "./ignore.ts";
import {
  absent,
  conflictName,
  ignoredHere,
  insideUnreadable,
  readBytes,
  readEntry,
  insideRoot,
  own,
  reasonOf,
  replaceIf,
  RunsCodeError,
  runsCodeHere,
  UnsafePathError,
  scan,
  stillInTheWay,
  SwappedError,
  type LocalEntry,
  type Unreadable,
} from "./local.ts";
import { CopyGoneError, saveState, statePath, type IgnoreRule, type Sender, type Skipped, type SyncState } from "./state.ts";

export interface SyncReport {
  head: string | null;
  pulled: Array<{ path: string; status: "put" | "delete" }>;
  pushed: Array<{ path: string; status: "put" | "delete"; merged?: boolean }>;
  conflicts: Array<{ path: string; reason: Conflict["reason"]; copy?: string; message: string }>;
  /**
   * What this round left out that wasn't left out before: a file the server refused for the first time (with its
   * `code` and the server's `hint`, which for a protected or rejected path names the pattern), or one of the server's
   * that couldn't be written here. These make a round incomplete.
   */
  skipped: SkippedNow[];
  /**
   * What stays set aside as before: files refused earlier with this same content and for the same reason (sent again
   * now and then, and once they change), and files of the server's that still can't be here (`down`). They don't make
   * a round incomplete: nothing new failed. `fontego status` says the same.
   */
  setAside: Array<{ path: string; reason: string; code?: string; hint?: string; retryAt?: string; down?: true }>;
  /**
   * Files of the workspace that this copy's ignore rules leave on the server, left there for the first time in this
   * round: this copy doesn't have them, so they don't come down (nor would they go up). With `mine`, this copy has a
   * file of its own at that path, which the rules ignore too: it stays as it is, and so does the workspace's. They
   * don't make a round incomplete, since the rules say so; `fontego status` names them all, and they come down once the
   * rules no longer ignore them.
   */
  leftOnServer: Array<{ path: string; rule: IgnoreRule; mine?: true }>;
  /**
   * Files of this copy that a server admin took out of the workspace's whole history, said in this round: they stay
   * here and are never sent (set aside, `removed`), until they are gone from here. Not a failure: nothing to do, unless
   * the person wants them out of the folder.
   */
  removed: string[];
  invalid: string[];
  /**
   * Folders and files here that couldn't be read. Nothing under them is sent or deleted, and the server's changes to
   * them wait: the copy stays at its last full step (state.head) until they can be read again.
   */
  unreadable: Unreadable[];
  /** Symlinks here that could point outside the folder: not sent (nor their target), and not taken for deleted */
  unsentLinks: Array<{ path: string; reason: string }>;
  /**
   * Files here that would make agents or tools run code (runsCodeHere), with the pattern: never sent, nor taken for
   * deleted, as the ones of the workspace's never come down. Not news, so they don't make a round incomplete.
   */
  codeFiles: Array<{ path: string; pattern: string }>;
  /**
   * Files deleted here whose deletion this round held back, because too many went at once (heldDeletions): they stay in
   * the workspace until the person chooses, `fontego sync --allow-deletes` or `--restore`. They make a round incomplete.
   */
  held: string[];
  /**
   * Local changes not sent in this round: with read-only access (readOnly), or because the round gave up (the server
   * kept refusing without saying which file). The next round tries them again. Held deletions don't count here.
   */
  pending: number;
  readOnly: boolean;
}

const same = (a: LocalEntry | undefined, b: LocalEntry | undefined) =>
  a === b || (!!a && !!b && a.hash === b.hash && a.mode === b.mode);

/** A download whose bytes aren't the ones the server listed: damaged on the way, or a server that is wrong. */
class DamagedDownload extends Error {
  constructor(path: string) {
    super(`what came down for ${path} isn't what the server lists; it is tried again next round`);
  }
}

/**
 * Errors that say a path can't be written here as things are (a name this file system doesn't take, a folder or a
 * file in the way, a link that could lead out), not that it failed this once (no space, no permission, a damaged
 * download).
 */
const LASTING = ["ENAMETOOLONG", "EINVAL", "EISDIR", "ENOTDIR", "EEXIST", "ENOTEMPTY", "ELOOP", "EILSEQ"];
const lasting = (e: unknown) => e instanceof UnsafePathError || LASTING.includes((e as NodeJS.ErrnoException)?.code ?? "");
/** Of those, the ones that say the name itself can't be here: too long, or not one this file system takes. */
const BAD_NAME = ["ENAMETOOLONG", "EINVAL", "EILSEQ"];

/** ".fontego/ignore:3 (webapp/)", for the rule that ignores a path; through which folder, when it is one above. */
export const ruleText = (m: IgnoreRule) =>
  `${m.source}${m.line ? `:${m.line}` : ""} (${m.pattern})${m.folder ? `, through the folder ${m.folder}/` : ""}`;

/** An ignore match as the state keeps it: the rule, without `ignored`. */
const ruleOf = ({ ignored: _, ...rule }: IgnoreMatch): IgnoreRule => rule;

/** Whether a path is an ignore file of the workspace, whose rules decide what else comes down. */
const isRulesFile = (path: string) => path === IGNORE_FILE || path.endsWith(`/${IGNORE_FILE}`);

/**
 * Refusals whose answer depends on who sends: a protected path takes the sign-in of an admin of the workspace (a
 * token or a connected app never writes one). Kept with who was refused (`by`), and sent again as soon as that changes.
 */
const WHO_DECIDES = new Set(["path_protected"]);

/** The server's code for a file whose content a server admin took out of the workspace's history */
export const REMOVED_FROM_HISTORY = "removed_from_history";

/** Why a file taken out of the workspace's history stays here, unsent */
const REMOVED_REASON =
  "a server admin took it out of the workspace's whole history, so it is never sent; it stays here, and only here. Move it out of the folder if you keep it, or delete it.";

/** Which of a list of files and folders a path falls under: itself, or a folder above it. */
function underAny(paths: string[]): (path: string) => boolean {
  const set = new Set(paths);
  return (path) => {
    if (set.has(path)) return true;
    for (let i = path.lastIndexOf("/"); i > 0; i = path.lastIndexOf("/", i - 1)) if (set.has(path.slice(0, i))) return true;
    return false;
  };
}

/** What it takes for a file of the server's that can't be here to come down, in words. */
export function whatItTakes(k: Skipped): string {
  const d = k.down;
  if (!d) return "";
  if (d.runsCode) return "It stays in the workspace, where fontego read shows it.";
  if (d.ignored) return "It comes down once the ignore rules here no longer leave it out.";
  if (d.blocker) return `It comes down once ${d.blocker.path} is no longer a ${d.blocker.is} here.`;
  if (d.never) return "It stays on the server, and comes down only once it changes there (renamed, say).";
  return `It is tried again${k.retryAt ? ` after ${localDateTime(k.retryAt)}` : ""}.`;
}

/** Why one path failed, in words: our own errors say it; a file system's has its code. */
function whyNot(e: unknown): string {
  if (e instanceof UnsafePathError || e instanceof DamagedDownload || e instanceof RunsCodeError) return e.message;
  const code = (e as NodeJS.ErrnoException)?.code;
  if (!code) return reasonOf(e);
  return lasting(e) ? `it can't be written in this folder (${code})` : `it couldn't be written here this time (${code}); it is tried again next round`;
}

/**
 * The server's changes in its order, except that a delete which clears the way for a put goes first: a file that
 * became a folder (or the other way round), or a name that only changes case, which a system that ignores case sees
 * as the same file.
 */
function clearingFirst<T>(changes: Map<string, T | null>): Array<[string, T | null]> {
  const names = new Set<string>();
  const folders = new Set<string>();
  for (const [path, r] of changes) {
    if (!r) continue;
    const parts = path.toLowerCase().split("/");
    names.add(parts.join("/"));
    for (let i = 1; i < parts.length; i++) folders.add(parts.slice(0, i).join("/"));
  }
  const inTheWay = (path: string) => {
    const parts = path.toLowerCase().split("/");
    return names.has(parts.join("/")) || folders.has(parts.join("/")) || parts.some((_, i) => i > 0 && names.has(parts.slice(0, i).join("/")));
  };
  const all = [...changes];
  const first = all.filter(([path, r]) => !r && inTheWay(path));
  return [...first, ...all.filter(([path, r]) => r || !inTheWay(path))];
}

/** One path left out of a round. `again`: the same as the last time it was left out (only while the round runs). */
export interface SkippedNow {
  path: string;
  reason: string;
  code?: string;
  hint?: string;
  again?: boolean;
}

/** Why the server refused a file: its message, code and hint. */
interface Refusal {
  reason: string;
  code?: string;
  hint?: string;
}

/** Notes one path left out of this round, once, however many times the round goes past it. */
function noteSkipped(report: SyncReport, path: string, why: Refusal, again = false) {
  if (report.skipped.some((s) => s.path === path && s.reason === why.reason)) return;
  report.skipped.push({ path, ...why, ...(again ? { again } : {}) });
}

/** Whether a refusal says what an earlier one said: its code, or, from a state written before codes were kept, its words. */
const sameRefusal = (before: Skipped, now: Refusal) => (before.code && now.code ? before.code === now.code : before.reason === now.reason);

/**
 * At the end of a round: what was left out again, as before, moves from `skipped` to `setAside`, with everything else
 * the state keeps aside, so `skipped` holds only what is new.
 */
function settle(report: SyncReport, skipped: Record<string, Skipped>) {
  const fresh = report.skipped.filter((s) => !s.again);
  report.skipped = fresh.map(({ again: _, ...s }) => s);
  report.leftOnServer.sort((a, b) => a.path.localeCompare(b.path));
  // What the rules here leave on the server isn't set aside: it is where they say. Status names it.
  report.setAside = Object.entries(skipped)
    .filter(([path, k]) => !k.down?.ignored && !fresh.some((s) => s.path === path))
    .map(([path, k]) => ({
      path,
      reason: k.down ? `${k.reason} ${whatItTakes(k)}` : k.reason,
      ...(k.code ? { code: k.code } : {}),
      ...(k.hint ? { hint: k.hint } : {}),
      ...(k.retryAt ? { retryAt: k.retryAt } : {}),
      ...(k.down ? { down: true as const } : {}),
    }));
}

/**
 * At most this much JSON per change set: well under the smallest body a server takes (64 MiB). A file bigger than this
 * goes on its own, which always fits: a server takes a body of twice its largest file.
 */
export const BATCH_BYTES = 32 * 1024 * 1024;

/** How long a refused file waits before the same content goes again: 5 min, doubling up to 6 h. */
export const retryDelay = (tries: number) => Math.min(5 * 60_000 * 2 ** (tries - 1), 6 * 3_600_000);
/** How long a copy that can only read waits before asking the server for its role again: 1 min, doubling up to 1 h. */
export const roleDelay = (tries: number) => Math.min(60_000 * 2 ** (tries - 1), 3_600_000);

export interface EngineOptions {
  /** Most JSON in one change set (BATCH_BYTES) */
  batchBytes?: number;
  /** Send every deletion, also those heldDeletions holds back (`fontego sync --allow-deletes`) */
  allowDeletes?: boolean;
  /** The clock, for tests */
  now?: () => number;
}

/**
 * Whether a file set aside still is: one of the server's that can't be here, or a refused one of ours that is still a
 * change to send. Not one deleted here (and not in the workspace), ignored now, or back to what the workspace has.
 */
function stillAside(path: string, k: Skipped, scanned: Awaited<ReturnType<typeof scan>>, files: SyncState["files"]): boolean {
  if (k.down || insideUnreadable(scanned.unreadable, path) || scanned.unsentLinks.some((u) => u.path === path)) return true;
  return !same(scanned.files.get(path), own(files, path));
}

/** One local change waiting to go up; its bytes are read only when its batch is made. */
interface Outgoing {
  path: string;
  /** The file here (none: deleted here) */
  local?: LocalEntry;
  /** The file at the last sync, its base */
  base?: LocalEntry;
}

function emptyReport(): SyncReport {
  return { head: null, pulled: [], pushed: [], conflicts: [], skipped: [], setAside: [], leftOnServer: [], removed: [], invalid: [], unreadable: [], unsentLinks: [], codeFiles: [], held: [], pending: 0, readOnly: false };
}

/** A round holds deletions back when at least this many files would go at once, and at least half of the copy. */
export const HOLD_DELETES_MIN = 5;

/**
 * Of the files deleted here, the ones whose deletion a round holds back: all of them when at least HOLD_DELETES_MIN, and
 * at least half of the files this copy has (`tracked`), would go at once. That looks more like a copy that lost its
 * files (a folder emptied by mistake, a disk that isn't there, a tool that cleaned up, an agent that ran git clean)
 * than like a person deleting, so the workspace keeps them until the person says which. A file whose content is here
 * under a new name (`newHere`: the hashes of the files this copy didn't have) was moved, not lost, and doesn't count.
 * None otherwise.
 */
export function heldDeletions(deleted: Array<{ path: string; hash: string }>, newHere: Iterable<string>, tracked: number): string[] {
  const moved = new Set(newHere);
  const lost = deleted.filter((d) => !moved.has(d.hash));
  return lost.length >= HOLD_DELETES_MIN && lost.length * 2 >= tracked ? lost.map((d) => d.path) : [];
}

export class SyncEngine {
  private running: Promise<SyncReport> | null = null;
  private again = false;
  /** The state file as this engine last wrote it (save) */
  private saved: string | undefined;

  private readonly batchBytes: number;
  private readonly allowDeletes: boolean;
  private readonly now: () => number;
  /** When a copy that can only read asks for its role again, and how many times it asked in vain */
  private roleCheckAt = 0;
  private roleTries = 0;
  /** The role here as the server said it in this round (asked at most once a round); undefined: not asked yet */
  private roundRole: Promise<Role | null | undefined> | undefined;
  /**
   * When a refusal kept with who it was refused to (`by`) may ask for the role again, with the same credential, and how
   * many times in a row it found it the same: a role rarely changes, so it waits longer each time, like roleDelay.
   * `mayAskSender` is decided at the start of a round, `senderAsked` notes that the round did ask.
   */
  private senderCheckAt = 0;
  private senderTries = 0;
  private mayAskSender = false;
  private senderAsked = false;

  constructor(
    readonly root: string,
    private readonly client: Client,
    readonly state: SyncState,
    opts: EngineOptions = {},
  ) {
    this.batchBytes = opts.batchBytes ?? BATCH_BYTES;
    this.allowDeletes = opts.allowDeletes ?? false;
    this.now = opts.now ?? Date.now;
  }

  /**
   * Throws CopyGoneError unless the folder still is the synced copy this engine works on, with its state file: one
   * removed meanwhile would scan as empty, and every file in it would look deleted. Looked at before a round, after
   * each scan that decides what goes up, and before each change set and each save.
   */
  private async ensureCopy() {
    try {
      if ((await lstat(statePath(this.root))).isFile()) return;
    } catch (e) {
      if (!absent(e)) throw e;
    }
    throw new CopyGoneError(this.root, this.state.workspace);
  }

  /**
   * Saves the state, if the folder still is this copy (ensureCopy): a removed folder isn't made again. Only when it
   * changed: each write is an event for `fontego watch`, which on macOS may look again for it (folder-watch.ts).
   */
  private async save() {
    await this.ensureCopy();
    this.saved = await saveState(this.root, this.state, this.saved);
  }

  /**
   * `fontego sync --restore`: brings back the files deleted here that the workspace still has. This copy forgets them
   * and the next round lists the whole workspace (head null), so they come down as files it doesn't have; edits here
   * stay as they are, and go up. Says which paths it forgot.
   */
  async restoreDeleted(): Promise<string[]> {
    await this.ensureCopy();
    // The whole workspace is listed again, which takes away here what it doesn't have: first, what was taken out of its
    // history since this copy's base is set aside, so it stays
    if (this.state.head) {
      const res = await this.client.sync(this.state.workspace, this.state.head);
      if (res.removed?.length) await this.setAsideRemoved(res.removed, emptyReport());
    }
    const { deleted } = await localStatus(this.root, this.state);
    if (!deleted.length) return [];
    for (const path of deleted) delete this.state.files[path];
    this.state.head = null;
    await this.save();
    return deleted;
  }

  /**
   * Paths a server admin took out of the workspace's history since this copy's base: every file here under them, the
   * ones it tracked and any it never sent, stays here, set aside for good: never sent, and never deleted by a sync,
   * whatever comes later (a reset, sync --restore). One it tracked and deleted here is forgotten: it is gone both ways.
   */
  private async setAsideRemoved(removed: string[], report: SyncReport) {
    const under = underAny(removed);
    const scanned = await scan(this.root, await loadIgnoreRules(this.root), this.state.files);
    const paths = new Set([...Object.keys(this.state.files), ...scanned.files.keys()].filter(under));
    for (const path of [...paths].sort()) {
      const here = scanned.files.get(path);
      const tracked = own(this.state.files, path);
      delete this.state.files[path];
      // Not seen because its folder can't be read now: kept aside as it was tracked
      if (!here && !insideUnreadable(scanned.unreadable, path)) continue;
      this.state.skipped[path] = { hash: here?.hash ?? tracked!.hash, reason: REMOVED_REASON, code: REMOVED_FROM_HISTORY, removed: true };
      report.removed.push(path);
    }
  }

  /**
   * Sets a file aside after a refusal of this content, with when to try it again. Says whether it is the same refusal
   * as before (this content, for the same reason), which is nothing new.
   */
  private skip(path: string, hash: string, why: Refusal, by?: Sender): boolean {
    const before = own(this.state.skipped, path);
    // Taken out of the workspace's history: set aside for good, and no longer this copy's to send or to delete
    if (why.code === REMOVED_FROM_HISTORY) {
      delete this.state.files[path];
      this.state.skipped[path] = { hash, ...why, removed: true };
      return !!before?.removed;
    }
    const sameContent = !!before && !before.down && before.hash === hash;
    const tries = sameContent ? (before.tries ?? 0) + 1 : 1;
    const entry: Skipped = { hash, ...why, retryAt: new Date(this.now() + retryDelay(tries)).toISOString(), tries, ...(by ? { by } : {}) };
    this.state.skipped[path] = entry;
    return sameContent && sameRefusal(before, why);
  }

  /**
   * A copy that can only read, with changes waiting: asks the server whether it may write now (a reader made an
   * editor, or a refusal that was a one-off), at most once per roleDelay, so a lasting refusal costs few calls.
   */
  private async mayWriteAgain(): Promise<boolean> {
    if (this.now() < this.roleCheckAt) return false;
    let role: Role | null;
    try {
      role = (await this.client.workspace(this.state.workspace)).role;
    } catch (e) {
      if (e instanceof ClientError && (e.status === 0 || e.status >= 500)) return false; // offline: next round
      throw e;
    }
    if (roleAtLeast(role, "editor")) {
      this.state.readOnly = false;
      this.roleTries = 0;
      this.roleCheckAt = 0;
      return true;
    }
    this.roleCheckAt = this.now() + roleDelay(++this.roleTries);
    return false;
  }

  /** The role here now, asked of the server at most once a round; undefined when it can't be asked (offline). */
  private roleNow(): Promise<Role | null | undefined> {
    this.roundRole ??= this.client.workspace(this.state.workspace).then(
      (w) => w.role,
      (e) => {
        if (e instanceof ClientError && (e.status === 0 || e.status >= 500)) return undefined;
        throw e;
      },
    );
    return this.roundRole;
  }

  /** Who sends now, for a refusal that depends on it (WHO_DECIDES); null when that can't be told. */
  private async senderNow(): Promise<Sender | null> {
    const credential = this.client.credentialKey();
    const role = await this.roleNow();
    return credential && role !== undefined ? { credential, role } : null;
  }

  /**
   * Whether a file refused to someone (`by`) is sent now by someone else: another credential (signed in as yourself
   * after a link with a token), told here at no cost; or, with the same one, another role (made an admin), asked of the
   * server only now and then (senderCheckAt). Then it goes again at once, without waiting for its retryAt.
   */
  private async sentByAnother(k: Skipped): Promise<boolean> {
    if (!k.by) return false;
    const credential = this.client.credentialKey();
    if (credential && credential !== k.by.credential) return true;
    if (!credential || !this.mayAskSender) return false;
    const role = await this.roleNow(); // once for every refusal waiting in this round
    if (role === undefined) return false; // offline: the next round
    this.senderAsked = true;
    if (role === k.by.role) return false;
    this.senderTries = 0;
    return true;
  }

  /** Runs a round; if one is already running, runs one more right after it. */
  sync(): Promise<SyncReport> {
    if (this.running) {
      this.again = true;
      return this.running;
    }
    this.running = (async () => {
      try {
        let report: SyncReport;
        do {
          this.again = false;
          report = await this.round();
        } while (this.again);
        return report;
      } finally {
        this.running = null;
      }
    })();
    return this.running;
  }

  private async round(): Promise<SyncReport> {
    await this.ensureCopy();
    const report = emptyReport();
    this.roundRole = undefined;
    this.mayAskSender = this.now() >= this.senderCheckAt;
    this.senderAsked = false;
    await this.pull(report);
    await this.bringDown(report);
    // A refused file (the server names one per answer), a conflict or a stale base sends the round back to scan and
    // try again. It goes on as long as each try gets somewhere, so five refusals in a row don't keep a sixth, valid,
    // file waiting; five tries in a row without progress end it, and what is left shows in `pending`.
    const progress = () => report.pushed.length + report.skipped.length + report.conflicts.length;
    for (let idle = 0, tries = 0; idle < 5 && tries < 10_000; tries++) {
      const before = progress();
      if ((await this.push(report)) !== "retry") break;
      idle = progress() > before ? 0 : idle + 1;
    }
    if (report.pushed.length) await this.pull(report);
    if (this.senderAsked) this.senderCheckAt = this.now() + roleDelay(++this.senderTries);
    settle(report, this.state.skipped);
    report.head = this.state.head;
    report.readOnly = !!this.state.readOnly;
    await this.save();
    return report;
  }

  /** A file at a commit, checked against the hash the server listed for it. */
  private async download(path: string, rev: string, hash: string): Promise<{ bytes: Uint8Array; mode: string; hash: string }> {
    const f = await this.client.file(this.state.workspace, path, rev);
    if (blobHash(f.bytes) !== hash) throw new DamagedDownload(path);
    return { bytes: f.bytes, mode: f.mode, hash };
  }

  /**
   * Writes the server's version of a file here, unless the local file changed since we looked at it: checked before
   * downloading, and again, without a gap, when the new version goes in (replaceIf), so an edit saved during the
   * download stays and goes up next.
   */
  private async writeIfUnchanged(path: string, expected: LocalEntry | undefined, rev: string, hash: string): Promise<boolean> {
    const now = await readEntry(this.root, path, expected);
    if (!same(now ?? undefined, expected)) return false;
    const f = await this.download(path, rev, hash);
    const done = await replaceIf(this.root, path, { bytes: f.bytes, mode: f.mode }, expected, { who: this.state.user });
    if (!done) return false;
    this.state.files[path] = done.entry!;
    return true;
  }

  private async pull(report: SyncReport) {
    const res = await this.client.sync(this.state.workspace, this.state.head);
    if (!res.head) {
      this.state.head = null;
      return;
    }
    if (!res.reset && res.head === this.state.head) return;

    if (res.removed?.length) await this.setAsideRemoved(res.removed, report);
    const remote = new Map<string, { hash: string; mode: string } | null>();
    for (const c of res.changes) remote.set(c.path, c.status === "put" ? { hash: c.hash!, mode: c.mode ?? "100644" } : null);
    if (res.reset) {
      // The server doesn't know our base: whatever we track and it doesn't list is gone there, and so is a file of its
      // own that isn't here.
      for (const path of Object.keys(this.state.files)) if (!remote.has(path)) remote.set(path, null);
      for (const [path, k] of Object.entries(this.state.skipped)) if (k.down && !remote.has(path)) delete this.state.skipped[path];
    }

    // The ignore files first, from the top down, each decided by the rules above it, and the rest by the rules as they
    // are then: what a .fontegoignore that comes now ignores stays on the server, also in a clone, whose only rules
    // are the ones that come with the workspace.
    const changes = clearingFirst(remote);
    const depth = (path: string) => path.split("/").length;
    const rulesFiles = changes.filter(([path]) => isRulesFile(path)).sort(([a], [b]) => depth(a) - depth(b));
    let rules = await loadIgnoreRules(this.root);
    let scanned = await scan(this.root, rules, this.state.files);
    let waiting = false;
    let rulesChanged = false;
    for (const [path, r] of rulesFiles) {
      const before = report.pulled.length;
      waiting = (await this.pullEach(report, path, r, scanned, rules, res.head)) || waiting;
      if (report.pulled.length === before) continue;
      rules = await loadIgnoreRules(this.root);
      rulesChanged = true;
    }
    // What the folder holds, as the rules now say: a file of its own that a new rule ignores isn't one to send.
    if (rulesChanged) scanned = await scan(this.root, rules, this.state.files);
    report.unreadable = scanned.unreadable;
    for (const [path, r] of changes) {
      if (!isRulesFile(path)) waiting = (await this.pullEach(report, path, r, scanned, rules, res.head)) || waiting;
    }
    // A change that had to wait keeps the copy at its last full step, so the server sends it again next round. What
    // was applied meanwhile is in state.files, and comes again as "already identical". (The server only checks that a
    // change set's baseCommit exists; each file merges from its own baseHash.)
    if (!waiting) this.state.head = res.head;
  }

  /** One change of the server's, here. True when it has to wait for the next round: it can't be seen or written now. */
  private async pullEach(
    report: SyncReport,
    path: string,
    r: { hash: string; mode: string } | null,
    scanned: Awaited<ReturnType<typeof scan>>,
    rules: IgnoreRules,
    head: string,
  ): Promise<boolean> {
    // Can't see what is here: leave it, keep its base, and don't step past this change (pull).
    if (insideUnreadable(scanned.unreadable, path)) return true;
    // Listed again: what was set aside for it is superseded by what happens now.
    const setAside = own(this.state.skipped, path);
    if (setAside?.down || setAside?.removed) delete this.state.skipped[path];
    try {
      await this.pullOne(report, path, r, scanned.files, rules, head, setAside);
    } catch (e) {
      // One path that can't be written here never stops the rest, nor what goes up. One that can't be as things
      // are here (a name this system doesn't take, a folder in the way, a link that could lead out) is set aside
      // with what it takes (notHere); one that failed this once waits, like a folder that can't be read.
      if (e instanceof ClientError) throw e;
      if (!lasting(e)) {
        noteSkipped(report, path, { reason: whyNot(e) });
        return true;
      }
      delete this.state.files[path];
      if (r) this.notHere(report, path, r, head, e, setAside?.down ? setAside : undefined);
      else noteSkipped(report, path, { reason: whyNot(e) });
    }
    return false;
  }

  /**
   * Leaves on the server a file of the workspace that this copy's rules ignore and that it doesn't have: kept in
   * state.skipped with its rule, so that status names it and it comes down once the rules don't ignore it
   * (bringDown). A file of this copy's own at that path, which the rules ignore too, stays as it is: it is named
   * (`mine`), not written over, nor sent.
   */
  private async leaveOnServer(report: SyncReport, path: string, r: { hash: string; mode: string }, rev: string, m: IgnoreMatch, before?: Skipped) {
    const rule = ruleOf(m);
    this.state.skipped[path] = { hash: r.hash, reason: `the ignore rules here leave it on the server: ${ruleText(rule)}.`, down: { mode: r.mode, rev, ignored: rule } };
    if (before?.down?.ignored) return; // left there before, and a newer version stays there too: nothing new
    const mine = await lstat(join(this.root, path)).then(
      () => true,
      (e) => !absent(e),
    );
    report.leftOnServer.push({ path, rule, ...(mine ? { mine: true as const } : {}) });
  }

  /**
   * Leaves in the workspace a file of the server's that would make agents or tools here run code (runsCodeHere): sync
   * never writes one, whatever the server sends. Kept in state.skipped with the pattern, so that status names it, and a
   * fontego that no longer counts it brings it down. A file of this copy's own at that path stays as it is: scan leaves
   * it out (codeFiles), so it doesn't go up either.
   */
  private keepOut(report: SyncReport, path: string, r: { hash: string; mode: string }, rev: string, pattern: string, before?: Skipped) {
    const reason = new RunsCodeError(path, pattern).message;
    const k: Skipped = { hash: r.hash, reason, down: { mode: r.mode, rev, runsCode: pattern } };
    this.state.skipped[path] = k;
    // The same version, kept out before: nothing new.
    noteSkipped(report, path, { reason: `${reason} ${whatItTakes(k)}` }, !!before?.down?.runsCode && before.hash === r.hash);
  }

  /**
   * Sets aside a file of the server's that can't be written here as things are, in state.skipped, so that status
   * keeps naming it and a later round brings it down: once what is in its way is gone (bringDown looks every round),
   * or, when that isn't known, after a growing wait. A path that can't be here at all waits until it changes there.
   */
  private notHere(report: SyncReport, path: string, r: { hash: string; mode: string }, rev: string, e: unknown, before = own(this.state.skipped, path)) {
    const blocker = e instanceof UnsafePathError ? e.blocker : undefined;
    const never = !blocker && (e instanceof UnsafePathError || BAD_NAME.includes((e as NodeJS.ErrnoException)?.code ?? ""));
    const k: Skipped = { hash: r.hash, reason: whyNot(e), down: { mode: r.mode, rev, ...(blocker ? { blocker } : never ? { never: true } : {}) } };
    const sameAsBefore = !!before?.down && before.hash === r.hash;
    if (!blocker && !never) {
      k.tries = sameAsBefore ? (before!.tries ?? 0) + 1 : 1;
      k.retryAt = new Date(this.now() + retryDelay(k.tries)).toISOString();
    }
    this.state.skipped[path] = k;
    // The same version, failing the same way it did: nothing new.
    noteSkipped(report, path, { reason: `${k.reason} ${whatItTakes(k)}` }, sameAsBefore && before!.reason === k.reason);
  }

  /**
   * Brings down the files of the server's set aside by notHere whose way is clear now: a blocker that one lstat finds
   * gone, or a wait that is over. Each round, also when nothing changed on the server, so a folder moved out of the
   * way lets the file come at the next sync.
   */
  private async bringDown(report: SyncReport) {
    let rules: IgnoreRules | undefined;
    // The ignore files first, from the top down, as pull takes them: what one that comes now ignores stays there.
    const rank = (path: string) => (isRulesFile(path) ? path.split("/").length : Infinity);
    const entries = Object.entries(this.state.skipped).sort(([a], [b]) => (rank(a) === rank(b) ? 0 : rank(a) < rank(b) ? -1 : 1));
    for (const [path, k] of entries) {
      const d = k.down;
      if (!d || d.never || report.skipped.some((s) => s.path === path)) continue;
      // Left on the server by the rules here, it comes once they no longer ignore it (changed here, or by a
      // .fontegoignore that came with the workspace); still ignored, the rule that does it now is the one kept. One
      // that waited for its way to clear and that the rules came to ignore meanwhile stays on the server instead.
      // A file that would make agents or tools here run code never comes down; one this fontego no longer counts as
      // such (kept out by an earlier one) is brought down like any other.
      const pattern = runsCodeHere(path, d.mode);
      if (pattern) {
        if (d.runsCode !== pattern) this.keepOut(report, path, { hash: k.hash, mode: d.mode }, d.rev, pattern, k);
        continue;
      }
      rules ??= await loadIgnoreRules(this.root);
      const m = await ignoredHere(this.root, rules, path);
      if (m.ignored) {
        if (d.ignored) d.ignored = ruleOf(m);
        else await this.leaveOnServer(report, path, { hash: k.hash, mode: d.mode }, d.rev, m, k);
        continue;
      }
      if (!d.ignored && (d.blocker ? await stillInTheWay(this.root, d.blocker) : k.retryAt && Date.parse(k.retryAt) > this.now())) continue;
      delete this.state.skipped[path];
      try {
        await insideRoot(this.root, path);
        // A file of this copy's own there, the same as the workspace's (one the rules ignored until now): it is that one.
        const here = d.ignored ? await readEntry(this.root, path) : null;
        if (here && here.hash === k.hash && here.mode === d.mode) {
          this.state.files[path] = here;
          continue;
        }
        // Nothing there is expected: a file made here meanwhile stays, and goes up as a new one (a conflict, if so).
        if (await this.writeIfUnchanged(path, undefined, d.rev, k.hash)) {
          report.pulled.push({ path, status: "put" });
          if (isRulesFile(path)) rules = undefined; // read them again, with this one
        }
      } catch (e) {
        if (e instanceof ClientError) {
          if (e.status === 404) continue; // not there any more
          this.state.skipped[path] = k;
          throw e;
        }
        if (lasting(e)) this.notHere(report, path, { hash: k.hash, mode: d.mode }, d.rev, e, k);
        else {
          this.state.skipped[path] = k;
          noteSkipped(report, path, { reason: whyNot(e) });
        }
      }
    }
  }

  private async pullOne(
    report: SyncReport,
    path: string,
    r: { hash: string; mode: string } | null,
    local: Map<string, LocalEntry>,
    rules: IgnoreRules,
    head: string,
    before?: Skipped,
  ) {
    // A file that would make agents or tools here run code never comes down, whatever the server sends (and none of
    // this copy's goes up: scan leaves them out): it stays in the workspace.
    const pattern = r ? runsCodeHere(path, r.mode) : undefined;
    if (r && pattern) return this.keepOut(report, path, r, head, pattern, before);
    const s = own(this.state.files, path);
    if (r && !s) {
      // A file this copy doesn't have, which its rules ignore: it stays on the server, as what they ignore here doesn't
      // go up. What the copy has keeps syncing both ways, whatever the rules say: they never delete.
      const m = await ignoredHere(this.root, rules, path);
      if (m.ignored) return this.leaveOnServer(report, path, r, head, m, before);
    }
    await insideRoot(this.root, path);
    const l = local.get(path);
    const changedHere = !same(l, s);
    if (!r) {
      if (!changedHere && l) {
        // Gone from the workspace. A file the rules here ignore stays, as one of this copy's own; any other goes.
        await rules.prepare(path);
        // Only if it is still what we scanned: an edit saved since then stays, and goes back up as a new file.
        if (!rules.match(path, false).ignored && (await replaceIf(this.root, path, null, l, { who: this.state.user }))) {
          report.pulled.push({ path, status: "delete" });
        }
      }
      // Deleted there: forget it. If it was edited here, the push step sends it back as a new file.
      delete this.state.files[path];
      return;
    }
    if (l && l.hash === r.hash && l.mode === r.mode) {
      this.state.files[path] = l; // already identical
      return;
    }
    if (l && !s && before?.removed) {
      // Taken out of the history and kept here, and now the workspace has that path again: both stay. The workspace's
      // comes to its path, and the file here (as it is at that moment) to a conflict copy, still set aside for good
      const f = await this.download(path, head, r.hash);
      const done = await replaceIf(this.root, path, { bytes: f.bytes, mode: f.mode }, undefined, { who: this.state.user, keepAs: conflictName(path, this.state.user) });
      if (done) this.state.files[path] = done.entry!;
      const copy = done?.keptAs;
      if (copy) this.state.skipped[copy] = { hash: l.hash, reason: REMOVED_REASON, code: REMOVED_FROM_HISTORY, removed: true };
      const message = `${path} is in the workspace again, with other contents${copy ? `; yours, taken out of its history, is in "${copy}" and is never sent` : ""}.`;
      report.conflicts.push({ path, reason: "exists", ...(copy ? { copy } : {}), message });
      return;
    }
    if (!changedHere) {
      if (await this.writeIfUnchanged(path, l, head, r.hash)) report.pulled.push({ path, status: "put" });
    }
    // else: changed on both sides; push sends ours with its original base and the server merges
  }

  /**
   * Sends what changed here, in batches the server takes: at most MAX_OPS operations and BATCH_BYTES of JSON each,
   * reading the files of one batch at a time. What each batch commits is saved in the state at once, so an interrupted
   * round (a link of thousands of files, a lost connection) goes on from there with the next `fontego sync`.
   */
  private async push(report: SyncReport): Promise<"done" | "retry"> {
    const scanned = await scan(this.root, await loadIgnoreRules(this.root), this.state.files);
    // A folder removed while the scan ran reads as one whose files were all deleted: stop before sending any.
    await this.ensureCopy();
    report.invalid = scanned.invalid;
    report.unreadable = scanned.unreadable;
    report.unsentLinks = scanned.unsentLinks;
    report.codeFiles = scanned.codeFiles;
    const local = scanned.files;
    const unsent = new Set(scanned.unsentLinks.map((u) => u.path));

    // A file set aside that is no longer anything to send is forgotten: status and sync would name it for ever.
    for (const [path, k] of Object.entries(this.state.skipped)) if (!stillAside(path, k, scanned, this.state.files)) delete this.state.skipped[path];

    let todo: Outgoing[] = [];
    const paths = new Set([...local.keys(), ...Object.keys(this.state.files)]);
    for (const path of [...paths].sort()) {
      if (insideUnreadable(scanned.unreadable, path)) continue; // unknown here: neither sent nor deleted
      if (unsent.has(path)) continue; // a link that can't go up as it is: neither sent nor deleted
      const l = local.get(path);
      const s = own(this.state.files, path);
      if (same(l, s)) {
        // Unchanged: keep what the scan read now, so a mtime too recent to trust before is trusted once it settles,
        // and the file isn't read again every round (RACY_MS).
        if (l && l.mtimeMs !== s!.mtimeMs) this.state.files[path] = l;
        continue;
      }
      // Refused before with this same content: it waits until its retryAt (the rules may have changed by then), unless
      // the refusal depended on who sent it and someone else sends it now.
      const skip = own(this.state.skipped, path);
      // Taken out of the workspace's history: never sent, whatever it holds now
      if (skip?.removed && l) continue;
      if (skip && skip.hash === (l?.hash ?? "deleted") && skip.retryAt && Date.parse(skip.retryAt) > this.now() && !(await this.sentByAnother(skip))) continue;
      if (l || s) todo.push({ path, local: l, base: s });
    }
    // Too many files gone here at once: their deletion waits until the person chooses (heldDeletions).
    if (!this.allowDeletes) {
      report.held = heldDeletions(
        todo.flatMap((t) => (!t.local && t.base ? [{ path: t.path, hash: t.base.hash }] : [])),
        todo.flatMap((t) => (t.local && !t.base ? [t.local.hash] : [])),
        Object.keys(this.state.files).length,
      );
      const held = new Set(report.held);
      if (held.size) todo = todo.filter((t) => !held.has(t.path));
    }
    report.pending = todo.length;
    if (todo.length === 0) return "done";
    if (this.state.readOnly && !(await this.mayWriteAgain())) return "done";

    type Ready = { item: Outgoing; op: ChangeOp; size: number };
    let carry: Ready | null = null;
    for (let i = 0; i < todo.length || carry; ) {
      const batch: Array<{ item: Outgoing; op: ChangeOp }> = [];
      let bytes = 0;
      while (batch.length < MAX_OPS) {
        let next: Ready | null = carry;
        carry = null;
        if (!next) {
          if (i >= todo.length) break;
          const item = todo[i++]!;
          const op = await this.opFor(item);
          if (!op) continue; // gone since the scan: the next round sees it
          next = { item, op, size: Buffer.byteLength(JSON.stringify(op)) };
        }
        if (batch.length && bytes + next.size > this.batchBytes) {
          carry = next;
          break;
        }
        batch.push(next);
        bytes += next.size;
      }
      if (!batch.length) break;
      await this.ensureCopy();
      const outcome = await this.send(report, batch, local);
      if (outcome !== "sent") return outcome;
      report.pending = todo.length - i + (carry ? 1 : 0);
      // What the server confirmed stays confirmed, even if a later batch fails or the process is stopped.
      await this.save();
    }
    report.pending = 0;
    return "done";
  }

  /** The operation for one local change, with the bytes read now; null if the file is gone since the scan. */
  private async opFor(item: Outgoing): Promise<ChangeOp | null> {
    const { path, local: l, base: s } = item;
    if (!l) return { op: "delete", path, baseHash: s!.hash };
    let bytes: Uint8Array;
    try {
      bytes = await readBytes(this.root, path, l.mode);
    } catch (e) {
      if (absent(e) || e instanceof SwappedError) return null; // changed since the scan: the next round sees it
      throw e;
    }
    // A link changed since the scan to point outside: it waits for the next scan, which lists it, target unsent.
    if (l.mode === "120000" && symlinkProblem(path, bytes)) return null;
    // Edited between the scan and now: what goes up is what was read, so that is what the state must remember.
    const hash = blobHash(bytes);
    if (hash !== l.hash) item.local = { ...l, hash, size: bytes.length, mtimeMs: -1 };
    const op: ChangeOp = { op: "put", path, baseHash: s?.hash ?? null, mode: l.mode as FileMode };
    const text = textContent(bytes);
    if (text === null) op.contentBase64 = Buffer.from(bytes).toString("base64");
    else op.content = text;
    return op;
  }

  /** Settles one conflict the server answered, keeping both sides when it can. */
  private async resolve(report: SyncReport, c: Conflict, ops: ChangeOp[], local: Map<string, LocalEntry>, rev: string | undefined) {
    const op = ops.find((o) => (o.op === "move" ? o.to === c.path || o.from === c.path : o.path === c.path));
    const l = local.get(c.path);
    if (op?.op === "put" && c.reason === "missing") {
      // Deleted on the server, edited here: keep the edit as a new file.
      delete this.state.files[c.path];
      report.conflicts.push({ path: c.path, reason: c.reason, message: `${c.path} was deleted on the server; your edited copy is kept.` });
      return;
    }
    if (op?.op === "put" && l && c.currentHash && rev) {
      // The server's version first; then, in one go, the file here (as it is at that moment, with any edit saved
      // meanwhile) moves to the conflict copy and the server's takes its place.
      const f = await this.download(c.path, rev, c.currentHash);
      const done = await replaceIf(this.root, c.path, { bytes: f.bytes, mode: f.mode }, undefined, {
        who: this.state.user,
        keepAs: conflictName(c.path, this.state.user),
      });
      if (done) this.state.files[c.path] = done.entry!;
      const copy = done?.keptAs;
      report.conflicts.push({ path: c.path, reason: c.reason, copy, message: copy ? `${c.message} Your version is in "${copy}".` : c.message });
      return;
    }
    if (op?.op === "delete" && c.currentHash && rev) {
      const f = await this.download(c.path, rev, c.currentHash);
      const done = await replaceIf(this.root, c.path, { bytes: f.bytes, mode: f.mode }, undefined, { who: this.state.user });
      if (done) this.state.files[c.path] = done.entry!;
      report.conflicts.push({ path: c.path, reason: c.reason, message: `${c.path} changed on the server, so it was not deleted; it's back with the new version.` });
      return;
    }
    // Can't be resolved by keeping both (e.g. a file where a folder is): leave it out until it changes.
    this.skip(c.path, l?.hash ?? "deleted", { reason: c.message });
    report.conflicts.push({ path: c.path, reason: c.reason, message: c.message });
  }

  /** Sends one batch as a change set and takes in the answer. */
  private async send(
    report: SyncReport,
    batch: Array<{ item: Outgoing; op: ChangeOp }>,
    local: Map<string, LocalEntry>,
  ): Promise<"sent" | "retry" | "done"> {
    const ops = batch.map((b) => b.op);
    const names = ops.map((o) => (o.op === "move" ? o.to : o.path));
    const message = `${names.slice(0, 3).join(", ")}${names.length > 3 ? ` and ${names.length - 3} more` : ""} (from ${hostname()})`;
    let result;
    try {
      result = await this.client.change(this.state.workspace, { baseCommit: this.state.head, message, ops, client: "fontego" });
    } catch (e) {
      if (!(e instanceof ClientError)) throw e;
      if (e.status === 403) {
        // Can only read here (or so it says now): the changes wait, and the role is asked again later (mayWriteAgain).
        this.state.readOnly = true;
        this.roleCheckAt = this.now() + roleDelay(++this.roleTries);
        return "done";
      }
      if (e.code === "unknown_base") {
        this.state.head = null;
        await this.pull(report);
        return "retry";
      }
      if (e.status === 422) {
        // The server won't take one file (too big, a secret, a path only admins write...): set it aside, send the
        // rest, and try it again once it changes here. A refused delete is set aside too: the file stays there.
        const path = (e.details as { path?: string } | undefined)?.path;
        if (!path || !ops.some((o) => o.op !== "move" && o.path === path)) throw e;
        const why: Refusal = { reason: e.message, code: e.code, ...(e.hint ? { hint: e.hint } : {}) };
        const by = WHO_DECIDES.has(e.code) ? await this.senderNow() : null;
        const again = this.skip(path, local.get(path)?.hash ?? "deleted", why, by ?? undefined);
        report.skipped.push({ path, ...why, ...(again ? { again } : {}) });
        return "retry";
      }
      if (e.code === "conflict") {
        const details = e.details as { head: string | null; conflicts: Conflict[] };
        for (const c of details.conflicts) {
          try {
            await this.resolve(report, c, ops, local, details.head ?? undefined);
          } catch (err) {
            // A conflict that can't be settled here (its copy or the server's version can't be written) waits like a
            // refused file; the rest goes on.
            if (err instanceof ClientError) throw err;
            const why = { reason: whyNot(err) };
            noteSkipped(report, c.path, why, this.skip(c.path, local.get(c.path)?.hash ?? "deleted", why));
          }
        }
        return "retry";
      }
      throw e;
    }

    const byPath = new Map(result.changes.map((c) => [c.path, c]));
    for (const { item } of batch) {
      const { path, local: l } = item;
      const change = byPath.get(path);
      if (!l) {
        delete this.state.files[path];
        if (change) report.pushed.push({ path, status: "delete" });
        continue;
      }
      if (change?.merged && result.commit && change.hash) {
        // The server merged our edit with someone else's: bring the merged text here (checked against its hash).
        // If it changed again meanwhile, or can't be written now, keep the original base: the next round merges once
        // more.
        try {
          await this.writeIfUnchanged(path, l, result.commit, change.hash);
        } catch (e) {
          if (e instanceof ClientError) throw e;
          noteSkipped(report, path, { reason: whyNot(e) });
        }
        report.pushed.push({ path, status: "put", merged: true });
        continue;
      }
      this.state.files[path] = l;
      delete this.state.skipped[path];
      if (change) report.pushed.push({ path, status: "put" });
    }
    return "sent";
  }
}

/** Local changes compared with the last sync, without talking to the server. */
export async function localStatus(root: string, state: SyncState) {
  const rules = await loadIgnoreRules(root);
  const scanned = await scan(root, rules, state.files);
  const added: string[] = [];
  const modified: string[] = [];
  const deleted: string[] = [];
  for (const [path, l] of scanned.files) {
    const s = own(state.files, path);
    // What was taken out of the workspace's history isn't new here: it is set aside for good (in skipped)
    if (!s) {
      if (!own(state.skipped, path)?.removed) added.push(path);
    } else if (!same(l, s)) modified.push(path);
  }
  const unsent = new Set(scanned.unsentLinks.map((u) => u.path));
  for (const path of Object.keys(state.files)) {
    if (!scanned.files.has(path) && !insideUnreadable(scanned.unreadable, path) && !unsent.has(path)) deleted.push(path);
  }
  const held = heldDeletions(
    deleted.map((path) => ({ path, hash: own(state.files, path)!.hash })),
    added.map((path) => scanned.files.get(path)!.hash),
    Object.keys(state.files).length,
  );
  // What is still set aside: a refused file deleted or ignored since, which the next sync forgets, isn't named. What the
  // rules here leave on the server goes apart, with the rule that does it now: none, once they don't (it comes down
  // at the next sync).
  const skipped: SyncState["skipped"] = Object.create(null);
  const leftOnServer: Array<{ path: string; hash: string; rule: IgnoreRule | null; mine?: true }> = [];
  for (const [path, k] of Object.entries(state.skipped)) {
    if (k.down?.ignored) {
      const m = await ignoredHere(root, rules, path);
      const mine = await lstat(join(root, path)).then(
        () => true,
        (e) => !absent(e),
      );
      leftOnServer.push({ path, hash: k.hash, rule: m.ignored ? ruleOf(m) : null, ...(mine ? { mine: true as const } : {}) });
    } else if (stillAside(path, k, scanned, state.files)) skipped[path] = k;
  }
  return {
    added: added.sort(),
    modified: modified.sort(),
    deleted: deleted.sort(),
    /** Of those deleted, the ones a sync holds back because too many went at once (heldDeletions) */
    held: held.sort(),
    invalid: scanned.invalid,
    /** Folders and files that couldn't be read: nothing under them counts as deleted */
    unreadable: scanned.unreadable,
    /** Symlinks here that could point outside the folder: never sent */
    unsentLinks: scanned.unsentLinks,
    /** Files here that would make agents or tools run code: never sent (the workspace's never come down) */
    codeFiles: scanned.codeFiles,
    skipped,
    /**
     * Files of the workspace that the rules here leave on the server, with the rule that does it (none: they no longer
     * do, and it comes down at the next sync). `mine`: a file of this copy's own is at that path, and stays as it is.
     */
    leftOnServer: leftOnServer.sort((a, b) => a.path.localeCompare(b.path)),
    /** New files and folders the ignore rules keep here */
    ignored: scanned.ignored,
    /** Files in the workspace that the rules match: they keep syncing */
    trackedIgnored: scanned.trackedIgnored,
    /** Ignore files that couldn't be read (a symlink, not a plain file), or only in part: the rest doesn't count */
    rulesNotRead: [...rules.problems].sort((a, b) => a.source.localeCompare(b.source)),
  };
}
