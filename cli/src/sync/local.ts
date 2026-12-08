// The local side of sync: scanning the folder, reading and writing files safely.

import {
  blobHash,
  DEFAULT_REJECTED_PATHS,
  MAX_PATH,
  MAX_SEGMENT,
  normalizePath,
  PathError,
  patternFor,
  symlinkProblem,
  symlinkTarget,
  windowsNameProblem,
} from "@fontego/core";
import { constants, realpathSync } from "node:fs";
import { link, lstat, mkdir, open, readdir, readlink, rename, rm, rmdir, symlink, writeFile } from "node:fs/promises";
import { randomBytes } from "node:crypto";
import { basename, dirname, join, posix, sep } from "node:path";
import { BUILT_IN, IgnoreRules, isJunk, STATE_DIR, type IgnoreMatch } from "./ignore.ts";

export { STATE_DIR } from "./ignore.ts";

export interface LocalEntry {
  hash: string;
  mode: string;
  size: number;
  mtimeMs: number;
}

const toPosix = (p: string) => (sep === "/" ? p : p.split(sep).join("/"));

/** Whether an error means the thing isn't there (as opposed to being there and unreadable). */
export const absent = (e: unknown) => ["ENOENT", "ENOTDIR"].includes((e as NodeJS.ErrnoException)?.code ?? "");
export const reasonOf = (e: unknown) => (e as NodeJS.ErrnoException)?.code ?? (e as Error)?.message ?? String(e);

/** A folder or file the scan couldn't read: what is there is unknown, so nothing under it counts as added or gone. */
export interface Unreadable {
  path: string;
  reason: string;
}

/** Whether a path is written the way the server writes paths (normalizePath leaves it as it is). */
export function isWorkspacePath(path: string): boolean {
  try {
    return normalizePath(path) === path;
  } catch {
    return false;
  }
}

/** A record's own value for a key: a file named `constructor` or `__proto__` is never one of every object's. */
export const own = <T>(record: Record<string, T>, key: string): T | undefined => (Object.hasOwn(record, key) ? record[key] : undefined);

/** Whether a path is one of `unreadable`, or inside one of them. */
export const insideUnreadable = (unreadable: Unreadable[], path: string) =>
  unreadable.some((u) => path === u.path || path.startsWith(`${u.path}/`));

/**
 * Reads one local file (or symlink) as a sync entry; null if it doesn't exist or isn't a file. A file that is there
 * but can't be read (permissions, I/O) throws: it must never pass for a deleted one.
 */
// Not on Windows, where both are 0: there readPlain looks at the path again once the file is open.
const { O_RDONLY, O_NOFOLLOW = 0, O_NONBLOCK = 0 } = constants;

/** A file that became something else (a symlink, a pipe) between looking at it and reading it. */
export class SwappedError extends Error {
  readonly code = "ESWAPPED";
  constructor(path: string) {
    super(`${path} changed into something else while it was being read`);
  }
}

/**
 * A plain file's bytes, never through a symlink nor from a pipe: one swapped for either since the lstat is refused
 * (SwappedError), instead of sending up what is at the other end, or waiting forever for a writer.
 */
async function readPlain(full: string, path: string): Promise<Uint8Array> {
  const fh = await open(full, O_RDONLY | O_NOFOLLOW | O_NONBLOCK).catch((e: NodeJS.ErrnoException) => {
    throw e.code === "ELOOP" ? new SwappedError(path) : e;
  });
  try {
    const opened = await fh.stat();
    if (!opened.isFile()) throw new SwappedError(path);
    // Without O_NOFOLLOW (Windows) the open followed a symlink, if one was there by then: the path must still be this
    // very file, and not a link to it.
    if (!O_NOFOLLOW) {
      const there = await lstat(full).catch(() => null);
      if (!there || there.isSymbolicLink() || there.ino !== opened.ino || there.dev !== opened.dev) throw new SwappedError(path);
    }
    return new Uint8Array(await fh.readFile());
  } finally {
    await fh.close();
  }
}

/** A symlink's target as bytes, the way a workspace keeps it; SwappedError if it isn't a symlink any more. */
async function readTarget(full: string, path: string): Promise<Uint8Array> {
  const target = await readlink(full).catch((e: NodeJS.ErrnoException) => {
    throw e.code === "EINVAL" ? new SwappedError(path) : e;
  });
  return new TextEncoder().encode(toPosix(target));
}

/**
 * How long a file's mtime can't be trusted yet ("racy", as Git calls it). File systems stamp mtimes with a coarse clock
 * (a few milliseconds on ext4, two seconds on FAT), so a file saved again in the same tick as it was read, or written
 * by sync, keeps its mtime, and with the same size would look unchanged until it changed again. Such an entry keeps
 * no mtime (-1), so the next scan reads the file again, until its mtime is older than this.
 */
export const RACY_MS = 2000;
const settled = (mtimeMs: number) => (Date.now() - mtimeMs >= RACY_MS ? mtimeMs : -1);

/**
 * A plain file's mode as a workspace keeps it. Windows has no executable bit, so there a file keeps the mode the
 * workspace gave it (`known`), as Git does with core.fileMode off: an executable edited on Windows stays executable,
 * and one that comes down from the server is still one in this copy's state.
 */
export function fileMode(st: { mode: number }, known: string | undefined, platform: NodeJS.Platform = process.platform): "100644" | "100755" {
  if (platform === "win32") return known === "100755" ? "100755" : "100644";
  return st.mode & 0o111 ? "100755" : "100644";
}

/** `known`: the mode the workspace has for it, which counts where the file system keeps none (fileMode) */
export async function readEntry(root: string, path: string, cached?: LocalEntry, known = cached?.mode): Promise<LocalEntry | null> {
  const full = join(root, path);
  let st;
  try {
    st = await lstat(full);
  } catch (e) {
    if (absent(e)) return null;
    throw e;
  }
  if (st.isSymbolicLink()) {
    const bytes = await readTarget(full, path);
    return { hash: blobHash(bytes), mode: "120000", size: bytes.length, mtimeMs: st.mtimeMs };
  }
  if (!st.isFile()) return null;
  const mode = fileMode(st, known);
  if (cached && cached.size === st.size && cached.mtimeMs === st.mtimeMs && cached.mode === mode) return cached;
  const bytes = await readPlain(full, path);
  return { hash: blobHash(bytes), mode, size: st.size, mtimeMs: settled(st.mtimeMs) };
}

/** The bytes to send for a file the scan saw as `mode`; SwappedError if it became something else since. */
export async function readBytes(root: string, path: string, mode: string): Promise<Uint8Array> {
  const full = join(root, path);
  return mode === "120000" ? readTarget(full, path) : readPlain(full, path);
}

export interface ScanResult {
  files: Map<string, LocalEntry>;
  /** Names that can't exist in a workspace (backslashes, control characters...) */
  invalid: string[];
  /** New files and folders (ending in /) the ignore rules keep from going up */
  ignored: string[];
  /** Files already in the workspace that the ignore rules match: they keep syncing */
  trackedIgnored: Array<{ path: string } & IgnoreMatch>;
  /** Folders and files that couldn't be read: left as they were, never taken for deleted */
  unreadable: Unreadable[];
  /**
   * Symlinks here that could point outside the folder (an absolute target, `..` after a name...): never sent, nor their
   * target, which may name a folder of this machine. Not taken for deleted either.
   */
  unsentLinks: Array<{ path: string; reason: string }>;
  /**
   * Files here that would make agents or tools run code (runsCodeHere), with the pattern each matches: never sent,
   * whatever the server's rules say, as the workspace's never come down. Not in `files`, nor taken for deleted (a copy
   * from before kept some in its state: loadState forgets them).
   */
  codeFiles: Array<{ path: string; pattern: string }>;
}

/**
 * Whether the rules here ignore a path of the workspace's, with each folder's .fontegoignore read on the way down as a
 * scan reads them: only real folders here, and never below one the rules ignore. A path the server wouldn't write isn't
 * ignored: what writes it refuses it (insideRoot).
 */
export async function ignoredHere(root: string, rules: IgnoreRules, path: string): Promise<IgnoreMatch> {
  if (!isWorkspacePath(path)) return { ignored: false };
  const parts = path.split("/");
  for (let i = 1; i < parts.length; i++) {
    const dir = parts.slice(0, i).join("/");
    if (rules.match(dir, true).ignored) break;
    const real = await lstat(join(root, dir)).then(
      (st) => st.isDirectory(),
      () => false,
    );
    if (!real) break; // nothing there yet, or not a folder of this copy's: no rules of its own
    await rules.enter(dir);
  }
  return rules.match(path, false);
}

/** Whether a folder holds a file the workspace doesn't have (junk aside). */
async function holdsUntracked(root: string, dir: string, tracked: Record<string, LocalEntry>): Promise<boolean> {
  let names: string[];
  try {
    names = await readdir(join(root, dir));
  } catch {
    return false;
  }
  for (const name of names) {
    const path = `${dir}/${name}`;
    let st;
    try {
      st = await lstat(join(root, path));
    } catch {
      continue;
    }
    if (st.isDirectory() ? await holdsUntracked(root, path, tracked) : !own(tracked, path.normalize("NFC")) && !isJunk(name)) return true;
  }
  return false;
}

/**
 * Walks the folder and returns every file to sync with its hash, reusing a known hash when size and mtime match (an
 * mtime too recent to trust is never kept: RACY_MS).
 * `tracked` is what the workspace already has here (the sync state): those files are read even when the ignore rules
 * match them, also inside an ignored folder, because an ignore rule only keeps new files back (ignore.ts).
 */
export async function scan(root: string, rules: IgnoreRules, tracked: Record<string, LocalEntry>): Promise<ScanResult> {
  const files = new Map<string, LocalEntry>();
  const invalid: string[] = [];
  const ignored: string[] = [];
  const trackedIgnored: ScanResult["trackedIgnored"] = [];
  const unreadable: Unreadable[] = [];
  const unsentLinks: ScanResult["unsentLinks"] = [];
  const codeFiles: ScanResult["codeFiles"] = [];
  const trackedPaths = Object.keys(tracked);

  const add = async (path: string, match?: IgnoreMatch) => {
    const key = path.normalize("NFC");
    let entry;
    let link: string | null = null;
    try {
      entry = await readEntry(root, path, own(tracked, key));
      if (entry?.mode === "120000") link = await linkProblem(root, path, key);
    } catch (e) {
      unreadable.push({ path: key, reason: reasonOf(e) });
      return;
    }
    if (!entry) return;
    const pattern = runsCodeHere(key, entry.mode);
    if (pattern) {
      codeFiles.push({ path: key, pattern });
      return;
    }
    if (link) {
      unsentLinks.push({ path: key, reason: link });
      return;
    }
    files.set(key, entry);
    if (match?.ignored) trackedIgnored.push({ path: key, ...match });
  };

  /**
   * Whether a path the workspace has, inside a folder the scan doesn't walk, can be read as a file of this folder: one
   * written as the server writes paths, below real folders only. Through a symlink (npm link puts one where a folder
   * was) it would read, and send up, whatever is at the other end; a path with ".." from a state edited by hand, too.
   * Like a folder replaced by a link anywhere else, what is below it isn't here. Throws if a folder can't be looked at.
   */
  const underRealFolders = async (path: string) => {
    if (!isWorkspacePath(path)) return false;
    const parts = path.split("/");
    for (let i = 1; i < parts.length; i++) {
      if (!(await lstat(join(root, parts.slice(0, i).join("/")))).isDirectory()) return false;
    }
    return true;
  };

  async function walk(rel: string) {
    await rules.enter(rel);
    let names: string[];
    try {
      names = await readdir(rel ? join(root, rel) : root);
    } catch (e) {
      if (absent(e)) return; // gone while we walked
      if (!rel) throw new Error(`Can't read the synced folder ${root}: ${reasonOf(e)}.`);
      // There, but unreadable: what it holds is unknown, so nothing inside counts as deleted.
      unreadable.push({ path: rel.normalize("NFC"), reason: reasonOf(e) });
      return;
    }
    for (const name of names) {
      const path = rel ? `${rel}/${name}` : name;
      let st;
      try {
        st = await lstat(join(root, path));
      } catch (e) {
        if (!absent(e)) unreadable.push({ path: path.normalize("NFC"), reason: reasonOf(e) });
        continue;
      }
      const isDir = st.isDirectory();
      const match = rules.match(path, isDir);
      if (match.ignored) {
        if (match.source === BUILT_IN) continue;
        if (isDir) {
          // Not walked (node_modules can be huge): only what the workspace already has inside is read. Like Git, the
          // folder counts as ignored only if it holds something new.
          const prefix = `${path.normalize("NFC")}/`;
          const inside = trackedPaths.filter((p) => p.startsWith(prefix));
          for (const p of inside) {
            try {
              if (!(await underRealFolders(p))) continue;
            } catch (e) {
              if (!absent(e)) unreadable.push({ path: p, reason: reasonOf(e) });
              continue;
            }
            await add(p, rules.match(p, false));
          }
          if (!inside.length || (await holdsUntracked(root, path, tracked))) ignored.push(`${path}/`);
        } else if (own(tracked, path.normalize("NFC"))) await add(path, match);
        else ignored.push(path);
        continue;
      }
      try {
        normalizePath(path);
      } catch (e) {
        if (e instanceof PathError) {
          invalid.push(path);
          continue;
        }
        throw e;
      }
      if (isDir) await walk(path);
      else await add(path);
    }
  }
  await walk("");
  return {
    files,
    invalid: invalid.sort(),
    ignored: ignored.sort(),
    trackedIgnored: trackedIgnored.sort((a, b) => a.path.localeCompare(b.path)),
    unreadable: unreadable.sort((a, b) => a.path.localeCompare(b.path)),
    unsentLinks: unsentLinks.sort((a, b) => a.path.localeCompare(b.path)),
    codeFiles: codeFiles.sort((a, b) => a.path.localeCompare(b.path)),
  };
}

/** Why a symlink here can't go up as it is (symlinkProblem, the rule every link in a workspace follows), or null. */
async function linkProblem(root: string, path: string, key: string): Promise<string | null> {
  const problem = symlinkProblem(key, new TextEncoder().encode(toPosix(await readlink(join(root, path)))));
  return problem ? `it is ${problem.why}, so it isn't sent` : null;
}

/**
 * The pattern of a file sync never writes here, whatever the server sends: one of the files that make agents or tools
 * on this machine run code (core's DEFAULT_REJECTED_PATHS, the floor no server can lower), or a symlink that would lead
 * files into one. Undefined for any other path.
 */
export const runsCodeHere = (path: string, mode: string): string | undefined => patternFor(DEFAULT_REJECTED_PATHS, path, mode === "120000");

/** A file of the server's that sync won't write here: it would make agents or tools here run code (runsCodeHere). */
export class RunsCodeError extends Error {
  constructor(
    readonly path: string,
    readonly pattern: string,
  ) {
    super(
      `Left ${JSON.stringify(path)} alone: it is a file that makes agents or tools here run code (it matches ${pattern}), and fontego never writes one, whatever the server's rules say.`,
    );
  }
}

/**
 * The name Windows gives a file or folder that exists, read from the disk: `PROGRA~1` opens "Program Files", and a
 * short name set by hand needs no tilde (`fsutil file setshortname`), so `CLAUDE` may open ".claude".
 */
export const longNameOnDisk = (full: string): string => basename(realpathSync.native(full));

/** Whether Windows takes two names for the same one: it ignores case, with its own table of capitals. */
const sameOnWindows = (a: string, b: string) => a.toUpperCase() === b.toUpperCase() || a.toLowerCase() === b.toLowerCase();

/**
 * Refuses a path that would reach outside the folder: one that isn't a clean workspace path (the server could send
 * anything), or one whose folders on the way down include a symlink here, which a write or a delete would follow
 * wherever it points (`a -> .` and `b -> a/..` look harmless one by one, and `b/x` lands next to the folder). On
 * Windows, also one where a name that exists here is another name of what it opens (longNameOnDisk): the path rules a
 * workspace follows read the name the path says, not the one Windows opens.
 */
export async function insideRoot(
  root: string,
  path: string,
  platform: NodeJS.Platform = process.platform,
  longName: (full: string) => string = longNameOnDisk,
): Promise<void> {
  let clean: string;
  try {
    clean = normalizePath(path);
  } catch (e) {
    throw new UnsafePathError(path, e instanceof PathError ? e.message : String(e));
  }
  if (clean !== path) throw new UnsafePathError(path, "it isn't written the way the server writes paths");
  // Valid in the workspace, but Windows would open a device, write a stream of another file, or drop a trailing dot.
  const problem = platform === "win32" ? windowsNameProblem(path) : null;
  if (problem) throw new UnsafePathError(path, `it isn't a valid name on Windows: ${problem}`);
  const parts = path.split("/");
  /** On Windows, refuses a name that exists here as another name of what it opens: through it, or in its place. */
  const sameName = (at: string, name: string) => {
    if (platform !== "win32") return;
    let real: string;
    try {
      real = longName(join(root, at));
    } catch {
      return; // gone meanwhile: nothing to go through
    }
    if (!sameOnWindows(real, name)) {
      throw new UnsafePathError(path, `on this disk "${name}" is another name of "${real}", and fontego writes only through the names things have`);
    }
  };
  // The name itself is looked at only on Windows: elsewhere what is at the path is never gone through
  const last = platform === "win32" ? parts.length : parts.length - 1;
  for (let i = 1; i <= last; i++) {
    const at = parts.slice(0, i).join("/");
    let st;
    try {
      st = await lstat(join(root, at));
    } catch {
      return; // from here down nothing exists yet: mkdir makes real folders
    }
    const folder = i < parts.length;
    if (folder && st.isSymbolicLink()) {
      throw new UnsafePathError(path, `${at} is a symlink here, and Fontego doesn't write through one`, { path: at, is: "symlink" });
    }
    // A symlink in the file's place is replaced, never gone through: its name is its own.
    if (!st.isSymbolicLink()) sameName(at, parts[i - 1]!);
    if (!folder || !st.isDirectory()) return; // a file on the way: the write fails on its own, inside the folder
  }
}

/**
 * What stands in the way of a path here, as things are: a folder where the file goes, or a file or a symlink where a
 * folder above it goes. Once it is gone, the path can be written.
 */
export interface Blocker {
  path: string;
  is: "folder" | "file" | "symlink";
}

export class UnsafePathError extends Error {
  constructor(
    readonly path: string,
    why: string,
    /** Something here in its way; none when the path itself can't be here (its name, or where a link points) */
    readonly blocker?: Blocker,
  ) {
    super(`Left ${JSON.stringify(path)} alone: ${why}.`);
  }
}

/** Whether a blocker is still in the way, with one lstat. One that can't be looked at counts as still there. */
export async function stillInTheWay(root: string, b: Blocker): Promise<boolean> {
  let st;
  try {
    st = await lstat(join(root, b.path));
  } catch (e) {
    return !absent(e);
  }
  return b.is === "folder" ? st.isDirectory() : b.is === "symlink" ? st.isSymbolicLink() : !st.isDirectory();
}

/**
 * Refuses to write a file that would make agents or tools here run code (runsCodeHere), before anything is made for it
 * (not even its folders). Every write of what the server sends goes through writeLocal or replaceIf, which ask this
 * first: the last word, whatever path led there.
 */
function neverCode(path: string, mode: string) {
  const pattern = runsCodeHere(path, mode);
  if (pattern) throw new RunsCodeError(path, pattern);
}

/** Writes the bytes to a new temporary file inside the folder (so a rename or link to their place stays on one disk). */
async function prepare(root: string, path: string, bytes: Uint8Array, mode: string): Promise<string> {
  const tmp = join(await tmpDir(root), randomBytes(8).toString("hex"));
  if (mode === "120000") {
    // The server checks this rule too, but a workspace may hold links from before it, or the server may be wrong.
    let target: string;
    try {
      target = symlinkTarget(path, bytes);
    } catch (e) {
      if (e instanceof PathError) throw new UnsafePathError(path, `it is a symlink that could point outside this folder (${e.message})`);
      throw e;
    }
    await symlink(target, tmp);
  } else {
    await writeFile(tmp, bytes, { mode: mode === "100755" ? 0o755 : 0o644 });
  }
  return tmp;
}

async function tmpDir(root: string): Promise<string> {
  const dir = join(root, STATE_DIR, "tmp");
  await mkdir(dir, { recursive: true });
  return dir;
}

/** Refuses to put a file where a folder is. */
async function notAFolder(full: string, path: string) {
  let st;
  try {
    st = await lstat(full);
  } catch (e) {
    if (absent(e)) return;
    throw e;
  }
  if (st.isDirectory()) throw new UnsafePathError(path, "it is a folder here, and a folder never becomes a file", { path, is: "folder" });
}

/** Makes the folders above `path`, saying which file is in the way when one is. */
async function makeFolders(root: string, path: string) {
  try {
    await mkdir(dirname(join(root, path)), { recursive: true });
  } catch (e) {
    if (!["ENOTDIR", "EEXIST"].includes((e as NodeJS.ErrnoException)?.code ?? "")) throw e;
    const parts = path.split("/");
    for (let i = 1; i < parts.length; i++) {
      const folder = parts.slice(0, i).join("/");
      const isFolder = await lstat(join(root, folder)).then((st) => st.isDirectory(), () => true);
      if (!isFolder) throw new UnsafePathError(path, `${folder} is a file here, so nothing can go inside it`, { path: folder, is: "file" });
    }
    throw e;
  }
}

/** Writes a file atomically (temp file + rename) and returns its new entry. */
export async function writeLocal(root: string, path: string, bytes: Uint8Array, mode: string): Promise<LocalEntry> {
  neverCode(path, mode);
  await insideRoot(root, path);
  const full = join(root, path);
  await makeFolders(root, path);
  const tmp = await prepare(root, path, bytes, mode);
  try {
    await notAFolder(full, path);
  } catch (e) {
    await rm(tmp, { force: true });
    throw e;
  }
  await rename(tmp, full);
  return (await readEntry(root, path, undefined, mode))!;
}

/**
 * Puts `src` at `dst` only if nothing is there, in one step: link() never overwrites, so a file saved at `dst` in the
 * meantime stays. Where a hard link isn't possible (a symlink, or a file system without them) it checks and renames,
 * with only that instant in between. False if `dst` was taken.
 */
async function placeNew(src: string, dst: string): Promise<boolean> {
  if (!(await lstat(src)).isSymbolicLink()) {
    try {
      await link(src, dst);
      await rm(src, { force: true });
      return true;
    } catch (e) {
      const code = (e as NodeJS.ErrnoException).code ?? "";
      if (code === "EEXIST") return false;
      if (!["EPERM", "ENOTSUP", "EOPNOTSUPP", "ENOSYS", "EXDEV", "EMLINK"].includes(code)) throw e;
    }
  }
  try {
    await lstat(dst);
    return false;
  } catch (e) {
    if (!absent(e)) throw e;
  }
  await rename(src, dst);
  return true;
}

/** Puts `src` at `path`, or, if that is taken, at the first free "path 2", "path 3"... next to it. Returns where. */
async function placeAt(root: string, src: string, path: string): Promise<string> {
  await insideRoot(root, path);
  await makeFolders(root, path);
  const dot = posix.basename(path).lastIndexOf(".");
  const cut = dot > 0 ? path.length - posix.basename(path).length + dot : path.length;
  for (let n = 1; ; n++) {
    const candidate = n === 1 ? path : `${path.slice(0, cut)} ${n}${path.slice(cut)}`;
    if (await placeNew(src, join(root, candidate))) return candidate;
  }
}

/**
 * Puts the person's own version at its conflict copy's name, or, if that name can't be made here, at a short one next
 * to it. Throws only if neither can be made, with `src` still where it was.
 */
async function keepCopy(root: string, src: string, name: string, path: string): Promise<string> {
  try {
    return await placeAt(root, src, name);
  } catch (e) {
    const short = shortConflictName(path);
    if (short === name) throw e;
    return placeAt(root, src, short);
  }
}

/**
 * The person's file, moved aside, that couldn't go where it was meant to: back to its place, or, if a new file took
 * that place meanwhile, next to it as a conflict copy. Never deleted: if neither works, it stays in .fontego/tmp and
 * the error says where.
 */
async function putBack(root: string, aside: string, path: string, who: string) {
  try {
    if (await placeNew(aside, join(root, path))) return;
    await keepCopy(root, aside, conflictName(path, who), path);
  } catch (e) {
    throw new Error(`Your version of ${path} couldn't be put back, so it is kept in ${aside} (${reasonOf(e)}).`);
  }
}

const sameFile = (a: LocalEntry | null | undefined, b: LocalEntry | undefined) => (!a && !b) || (!!a && !!b && a.hash === b.hash && a.mode === b.mode);

/**
 * Changes the file at `path` (to `next`, or deletes it when `next` is null) only if it still is `expected` (undefined:
 * nothing there), so that an edit saved here while sync was busy is never lost. The file there is first moved aside in
 * one step (rename) and checked there, and the new one goes in with placeNew, which never overwrites:
 * - it wasn't the expected one: it goes back to its place, or, if a new file took that place meanwhile, next to it as a
 *   conflict copy, and nothing changes;
 * - a new file took the place after it was moved aside: that one stays and nothing changes;
 * - with `keepAs` (a conflict: keep both), whatever is there goes to that path, checked or not, and the new one in.
 * What was moved aside is deleted only once it is known to be the expected file, which the server has; anything else
 * is placed somewhere, or put back if that fails (putBack). Returns the new entry (null for a delete) and where the
 * old file went, or null when it left things as they were.
 */
export async function replaceIf(
  root: string,
  path: string,
  next: { bytes: Uint8Array; mode: string } | null,
  expected: LocalEntry | undefined,
  opts: { who: string; keepAs?: string },
): Promise<{ entry: LocalEntry | null; keptAs?: string } | null> {
  if (next) neverCode(path, next.mode);
  await insideRoot(root, path);
  const full = join(root, path);
  const dir = await tmpDir(root);
  let tmp: string | null = null;
  let entry: LocalEntry | null = null;
  if (next) {
    await makeFolders(root, path);
    tmp = await prepare(root, path, next.bytes, next.mode);
    entry = await readEntry(root, posix.join(STATE_DIR, "tmp", basename(tmp)), undefined, next.mode);
  }
  const name = randomBytes(8).toString("hex");
  const aside = join(dir, name);
  /** Whether `aside` holds the person's file, not yet placed anywhere nor known to be the expected one */
  let held = false;
  try {
    await notAFolder(full, path);
    try {
      await rename(full, aside);
      held = true;
    } catch (e) {
      if (!absent(e)) throw e;
    }
    let keptAs: string | undefined;
    if (opts.keepAs) {
      if (held) {
        keptAs = await keepCopy(root, aside, opts.keepAs, path);
        held = false;
      }
    } else {
      const there = held ? await readEntry(root, posix.join(STATE_DIR, "tmp", name), undefined, expected?.mode) : null;
      if (!sameFile(there, expected)) {
        // Edited (or made, or deleted) here since the scan: leave it be.
        if (held && !(await placeNew(aside, full))) await keepCopy(root, aside, conflictName(path, opts.who), path);
        held = false;
        return null;
      }
      held = false; // the expected file: the server has it
    }
    if (tmp && !(await placeNew(tmp, full))) return null; // a file saved here just now: it stays
    if (!next) await removeEmptyFolders(root, path);
    // The entry is the temporary file's: a link or a rename keeps its mtime, while reading the place again could
    // already see an edit saved right after, and take it for what the server sent.
    return { entry, ...(keptAs ? { keptAs } : {}) };
  } finally {
    if (tmp) await rm(tmp, { force: true });
    if (held) await putBack(root, aside, path, opts.who);
    else await rm(aside, { force: true });
  }
}

/** Deletes a file and the folders it leaves empty (never the root). */
export async function removeLocal(root: string, path: string) {
  await insideRoot(root, path);
  await rm(join(root, path), { force: true });
  await removeEmptyFolders(root, path);
}

/** Removes the folders above `path` that are left empty (never the root). */
async function removeEmptyFolders(root: string, path: string) {
  let dir = posix.dirname(path);
  while (dir && dir !== ".") {
    try {
      await rmdir(join(root, dir));
    } catch {
      break; // not empty
    }
    dir = posix.dirname(dir);
  }
}

/**
 * The longest name a conflict copy gets: a name fits 255 bytes of UTF-8 on Linux and macOS and 255 UTF-16 units on
 * Windows and in a workspace, less room for the " 2" placeAt may add.
 */
const COPY_NAME_MAX = MAX_SEGMENT - 5;
const fitsName = (name: string) => name.length <= COPY_NAME_MAX && Buffer.byteLength(name, "utf8") <= COPY_NAME_MAX;

const stampOf = (date: Date) => {
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}.${pad(date.getMinutes())}.${pad(date.getSeconds())}`;
};

/** Who, as a name can hold it on any system: letters, digits, spaces and . - _, in NFC, at most 40 characters. */
const whoInName = (who: string) =>
  [...who.normalize("NFC").replace(/[^\p{L}\p{M}\p{N} ._-]/gu, "").replace(/ {2,}/g, " ").trim()].slice(0, 40).join("").trim().normalize("NFC") ||
  "someone";

/**
 * "notes/plan.md" → "notes/plan (conflict Ana 2026-11-16 10.42.07).md". The name is cut short where it has to be (a
 * long name, or one of many bytes in UTF-8) so that the copy can always be made: the end of its stem goes, then the
 * extension too if it alone wouldn't fit.
 */
export function conflictName(path: string, who: string, date = new Date()): string {
  const dir = posix.dirname(path);
  const base = posix.basename(path);
  const dot = base.lastIndexOf(".");
  let stem = dot > 0 ? base.slice(0, dot) : base;
  let ext = dot > 0 ? base.slice(dot) : "";
  const mark = ` (conflict ${whoInName(who)} ${stampOf(date)})`;
  if (!fitsName(`x${mark}${ext}`)) [stem, ext] = [base, ""];
  const room = MAX_PATH - (dir === "." ? 0 : dir.length + 1);
  const chars = [...stem];
  let name = `${stem}${mark}${ext}`;
  while ((!fitsName(name) || name.length > room) && chars.length) {
    chars.pop();
    name = `${chars.join("").trimEnd()}${mark}${ext}`;
  }
  return dir === "." ? name : `${dir}/${name}`;
}

/** A conflict copy's name when the usual one can't be made: "(conflict 2026-11-16 10.42.07).md", next to the file. */
export function shortConflictName(path: string, date = new Date()): string {
  const dir = posix.dirname(path);
  const base = posix.basename(path);
  const dot = base.lastIndexOf(".");
  const ext = dot > 0 && /^\.[A-Za-z0-9]{1,10}$/.test(base.slice(dot)) ? base.slice(dot) : "";
  const name = `(conflict ${stampOf(date)})${ext}`;
  return dir === "." ? name : `${dir}/${name}`;
}

export const isConflictCopy = (path: string) => /\(conflict [^)]*\d{4}-\d{2}-\d{2} \d{2}\.\d{2}\.\d{2}\)/.test(posix.basename(path));
