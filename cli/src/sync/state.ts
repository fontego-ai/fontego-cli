// .fontego/state.json: what the folder looked like after the last sync. Without .git, this is all the client keeps.

import { randomBytes } from "node:crypto";
import { existsSync, lstatSync } from "node:fs";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import type { Role } from "@fontego/core";
import type { IgnoreMatch } from "./ignore.ts";
import { isWorkspacePath, runsCodeHere, STATE_DIR, type Blocker, type LocalEntry } from "./local.ts";

export interface SyncState {
  version: 1;
  url: string;
  workspace: string;
  /** Who this copy belongs to, for conflict copy names */
  user: string;
  /** Last server commit this folder is in step with */
  head: string | null;
  /** Each file as it was at "head" (the base for the next edit) */
  files: Record<string, LocalEntry>;
  /**
   * Files the server refused (policy), by the hash that was refused: retried when the file changes, and, the same
   * content, from `retryAt` on (the rules may have changed), waiting longer after each refusal (`tries`). And files of
   * the server's that aren't here (`down`): left on the server by this copy's ignore rules, or that can't be written here
   */
  skipped: Record<string, Skipped>;
  /** Set when the server says this person can only read; the role is checked again while changes wait to go up */
  readOnly?: boolean;
  /**
   * This copy's id: random, made by the clone or link that made it, and kept also in this machine's record of its
   * copies (copies.ts), which says the folder it belongs in. A state copied into another folder carries it there, and
   * the record says it isn't that folder's. None in a copy made by a fontego from before (or written by hand): its
   * first sync once accepted gives it one.
   */
  copy?: string;
}

export interface Skipped {
  hash: string;
  reason: string;
  /** The server's code for a refusal (path_protected, secret_file...), to tell the same refusal from a new one */
  code?: string;
  /** What the server said to do about it: for a protected or rejected path, the pattern it matches */
  hint?: string;
  /** When to send the same content again (ISO time); none (a state from an earlier version): at the next round */
  retryAt?: string;
  /** Refusals of this same content so far */
  tries?: number;
  /**
   * Who sent it when the server refused it, for a refusal that depends on who sends (a protected path): the credential
   * and the role then. Sent again at once when either is another one (signed in as yourself after a link with a token,
   * made an admin), without waiting for `retryAt`.
   */
  by?: Sender;
  /**
   * Set when it is a file of the server's that isn't here (without it, a local file the server refused): its mode and
   * the commit to bring it from, `hash` being its hash there. With `runsCode`, it would make agents or tools here run
   * code (the pattern it matches), so sync never writes it: it stays in the workspace. With `ignored`, this copy's
   * ignore rules leave it on the server, by that rule: it comes down once they don't. With `blocker`, what is in its
   * way here, looked at every round: it comes down once that is gone. With `never`, the path itself can't be here (a
   * name this system doesn't take, a link that could lead out): it waits until it changes on the server. With none of
   * them, it is tried again from `retryAt`.
   */
  down?: { mode: string; rev: string; runsCode?: string; ignored?: IgnoreRule; blocker?: Blocker; never?: true };
  /**
   * A file of this copy that a server admin took out of the workspace's whole history (the sync said so, or the server
   * refused it so): it stays here, and is never sent, whatever it holds, until it is gone from here or the workspace
   * lists that path again.
   */
  removed?: true;
}

/** The rule that ignores a path here: as `IgnoreMatch` says it, without `ignored`. */
export type IgnoreRule = Omit<IgnoreMatch, "ignored">;

/** Who sends a change: its credential (`Client.credentialKey`, no secret) and the role in the workspace then. */
export interface Sender {
  credential: string;
  role: Role | null;
}

export const statePath = (root: string) => join(root, STATE_DIR, "state.json");

/** A new copy's id (SyncState.copy): 128 random bits, in hex. */
export const newCopyId = () => randomBytes(16).toString("hex");
const COPY_ID = /^[0-9a-f]{32}$/;

export function newState(url: string, workspace: string, user: string, copy = newCopyId()): SyncState {
  return { version: 1, url, workspace, user, head: null, files: pathRecord(), skipped: pathRecord(), copy };
}

/**
 * A record by path with no prototype, so that a file named `constructor`, `toString` or `__proto__` is just a key.
 * Only the paths the server would write are kept from `from`: a key with "..", or one a newer rule refuses (a state
 * edited by hand, planted, or written before the rule), is forgotten, so sync never reads or writes there. `keep` may
 * leave out more.
 */
function pathRecord<T>(from: Record<string, T> = {}, keep: (path: string, value: T) => boolean = () => true): Record<string, T> {
  const record = Object.create(null) as Record<string, T>;
  for (const [path, value] of Object.entries(from)) if (isWorkspacePath(path) && keep(path, value)) record[path] = value;
  return record;
}

/** A synced folder's state that can't be used: damaged, or written by a newer fontego. The hint says what to do. */
export class StateError extends Error {
  constructor(
    message: string,
    readonly hint: string,
  ) {
    super(message);
  }
}

/**
 * A synced folder that stopped being one while fontego worked on it: the folder, or its .fontego/, was removed (deleted,
 * moved away, a disk no longer there). What it would read there now is an empty folder, not a person's deletions, so it
 * stops: nothing more goes up from it, and the workspace keeps its files.
 */
export class CopyGoneError extends StateError {
  constructor(root: string, workspace: string) {
    super(
      `${root} is no longer a synced copy: the folder or its ${STATE_DIR}/ was removed while fontego worked on it, so it stopped without deleting anything in the workspace.`,
      `The workspace keeps its files. For a copy here again: fontego clone ${workspace} ${root} (into a new or empty folder), or fontego link ${workspace} ${root} if the files are still there.`,
    );
  }
}

/** What is wrong with a parsed state, or null. */
function stateProblem(s: unknown): string | null {
  if (!s || typeof s !== "object" || Array.isArray(s)) return "it isn't an object";
  const o = s as Record<string, unknown>;
  const str = (k: string) => typeof o[k] === "string" && (o[k] as string).length > 0;
  const map = (v: unknown) => !!v && typeof v === "object" && !Array.isArray(v);
  if (!str("url") || !str("workspace") || typeof o.user !== "string") return "url, workspace or user is missing";
  if (o.head !== null && typeof o.head !== "string") return "head is neither a commit nor null";
  if (!map(o.files) || !map(o.skipped)) return "files or skipped is missing";
  for (const [path, f] of Object.entries(o.files as Record<string, unknown>)) {
    const e = f as Record<string, unknown> | null;
    if (!e || typeof e.hash !== "string" || typeof e.mode !== "string" || typeof e.size !== "number" || typeof e.mtimeMs !== "number") {
      return `the entry of ${path} is broken`;
    }
  }
  for (const [path, k] of Object.entries(o.skipped as Record<string, unknown>)) {
    const e = k as Record<string, unknown> | null;
    if (!e || typeof e.hash !== "string" || typeof e.reason !== "string") return `the skipped entry of ${path} is broken`;
  }
  if (o.readOnly !== undefined && typeof o.readOnly !== "boolean") return "readOnly is neither true nor false";
  return null;
}

/** Reads a synced folder's state, checking it is one this fontego can use. */
export async function loadState(root: string): Promise<SyncState> {
  const path = statePath(root);
  // Without the state the files are still all there: link the folder again and only what differs moves.
  const relink = (ws?: string) =>
    `The files are fine. Move ${join(root, STATE_DIR)} aside (keep it until you're sure) and run \`fontego link ${ws ?? "WORKSPACE"} ${root}\`: what is the same as the workspace stays, anything different goes up or into a conflict copy.`;
  let raw: unknown;
  try {
    raw = JSON.parse(await readFile(path, "utf8"));
  } catch (e) {
    throw new StateError(`${path} can't be read: ${(e as Error).message}.`, relink());
  }
  const version = (raw as { version?: unknown } | null)?.version;
  if (typeof version === "number" && version > 1) {
    throw new StateError(
      `${path} was written by a newer fontego (state version ${version}; this one reads version 1).`,
      "Update fontego (the same way you installed it), then run this again.",
    );
  }
  const problem = version === 1 ? stateProblem(raw) : "it has no version 1";
  if (problem) throw new StateError(`${path} is damaged: ${problem}.`, relink((raw as { workspace?: string } | null)?.workspace));
  const state = raw as SyncState;
  const skipped = pathRecord(state.skipped);
  for (const [p, k] of Object.entries(skipped)) {
    // A file to bring down whose details don't hold is forgotten: the next change to it on the server brings it again.
    if (k.down !== undefined && !validDown(k.down)) delete skipped[p];
    // Who it was refused to, if that doesn't hold: unknown, so it waits as a refusal did before it was kept.
    else if (k.by !== undefined && !validSender(k.by)) delete k.by;
  }
  // A file that would make agents or tools here run code isn't synced either way (runsCodeHere): one an earlier fontego
  // synced is forgotten, so the file here stays as it is, never sent nor taken for deleted.
  const files = pathRecord(state.files, (path, e) => !runsCodeHere(path, e.mode));
  // An id that isn't one is no id: the copy is then as one made before ids, and has to be accepted (copies.ts).
  const copy = typeof state.copy === "string" && COPY_ID.test(state.copy) ? state.copy : undefined;
  const { copy: _, ...rest } = state;
  return { ...rest, files, skipped, ...(copy ? { copy } : {}) };
}

function validDown(d: unknown): boolean {
  const o = d as Skipped["down"] & object;
  if (!o || typeof o !== "object" || typeof o.mode !== "string" || typeof o.rev !== "string") return false;
  if (o.runsCode !== undefined && typeof o.runsCode !== "string") return false;
  const i = o.ignored;
  if (i !== undefined && (!i || typeof i !== "object" || typeof i.source !== "string")) return false;
  const b = o.blocker;
  return b === undefined || (!!b && isWorkspacePath(b.path) && ["folder", "file", "symlink"].includes(b.is));
}

const validSender = (b: unknown) => {
  const o = b as Sender | null;
  return !!o && typeof o === "object" && typeof o.credential === "string" && (o.role === null || typeof o.role === "string");
};

/**
 * Writes the state file. `unless`: what this process wrote there last (the text it returned); the same state isn't
 * written again, so a round that changed nothing leaves the folder as it was. Returns what is in the file now.
 */
export async function saveState(root: string, state: SyncState, unless?: string): Promise<string> {
  const text = JSON.stringify(state, null, 1) + "\n";
  if (text === unless) return text;
  const path = statePath(root);
  // Only .fontego/, never the folder above it: a synced folder removed while fontego works on it isn't made again.
  await mkdir(dirname(path)).catch((e: NodeJS.ErrnoException) => {
    if (e.code !== "EEXIST") throw e;
  });
  // A temporary file of its own: two writers never write into the same one (and a lock keeps them apart anyway).
  const tmp = `${path}.${process.pid}-${randomBytes(4).toString("hex")}.tmp`;
  await writeFile(tmp, text, { mode: 0o600 });
  await rename(tmp, path);
  return text;
}

/**
 * Finds the synced folder that contains "start" by walking up to the first .fontego/state.json of this user's. A state
 * someone else could have put there is never taken (like Git since CVE-2022-24765), since it says which server the
 * commands run here talk to and which files go up: the walk doesn't go up into a folder of another user (the top of
 * /tmp, a shared drive), it passes over a .fontego or a state that isn't this user's, and the top of a disk is never a
 * synced folder. Where files have no owner to compare (Windows), only the last holds: C:\.fontego is never taken.
 * `notes` gets why a state was passed over, for the message that says there is none. `uid` is for tests.
 */
export function findRoot(start: string, opts: { notes?: string[]; uid?: number } = {}): string | null {
  const uid = opts.uid ?? process.getuid?.();
  const mine = (path: string, kind: "dir" | "file") => {
    const st = lstatSync(path, { throwIfNoEntry: false });
    if (!st || !(kind === "dir" ? st.isDirectory() : st.isFile())) return null;
    return uid === undefined || st.uid === uid;
  };
  let dir = resolve(start);
  for (;;) {
    const parent = dirname(dir);
    if (parent === dir) return null;
    const state = statePath(dir);
    if (existsSync(state)) {
      if (mine(join(dir, STATE_DIR), "dir") && mine(state, "file")) return dir;
      opts.notes?.push(`${state} isn't yours (or isn't a plain file in a folder of yours), so it was left alone`);
    }
    if (mine(parent, "dir") === false) return null;
    dir = parent;
  }
}
