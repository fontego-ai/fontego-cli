// Path rules shared by the server and the client, so both reject the same things.

export class PathError extends Error {
  constructor(
    readonly code: string,
    message: string,
    readonly hint?: string,
  ) {
    super(message);
  }
}

/** The longest path a workspace holds, in UTF-16 code units (JavaScript's length) */
export const MAX_PATH = 1024;
/** The longest name in a path, the same way */
export const MAX_SEGMENT = 255;
/**
 * Folders no workspace may hold, at any depth: Git's, and `.fontego`, where each synced copy keeps its own state (the
 * server it syncs with, what it last saw, its own ignore rules). A file there from the workspace would rewrite that
 * state on every member's machine.
 */
const RESERVED = [".git", ".fontego"];
/** Their short names on Windows (GIT~1, FONTEG~1), which open the same folder. */
const SHORT_NAME = /^(git|fonteg)~\d+$/;
/**
 * A Windows short name (8.3): up to eight characters with a tilde and a number, and up to three after a dot. On a
 * disk with short names (C: has them), `CLAUDE~1` opens `.claude` and `MCP~1.JSO` opens `.mcp.json`, so a path with
 * one would land, on a Windows machine that syncs it, in a folder the path rules keep for admins or keep out. No one
 * can tell from the name which long one it stands for, so a workspace holds none.
 */
const WINDOWS_SHORT = /^[^.~]{1,7}~[0-9]{1,7}(\.[^.]{1,3})?$/;
const looksShort = (name: string) => WINDOWS_SHORT.test(name) && name.split(".")[0]!.length <= 8;
// Control characters: C0 (NUL, tab and newline among them), DEL and C1.
const CONTROL = /[\u0000-\u001f\u007f-\u009f]/;
/** Code points HFS+ leaves out when it compares names, the list Git's protectHFS uses: `.g‌it` is .git there. */
const HFS_IGNORED = /[‌-‏‪-‮⁪-⁯﻿]/gu;

/**
 * The name a file system really opens for this one. HFS+ skips some invisible code points; Windows drops trailing dots
 * and spaces and reads what follows a colon as a stream of the same file: `.git.`, `.git ` and
 * `.git::$INDEX_ALLOCATION` are all the folder .git there.
 */
const aliasOf = (name: string) => name.replace(HFS_IGNORED, "").split(":")[0]!.replace(/[. ]+$/, "");

/**
 * Whether a name is .git or .fontego on some file system, whatever the case (as Git's verify_path checks .git with
 * protectNTFS and protectHFS). Both case mappings, because Windows upcases `ı` to `I`.
 */
export function isReservedName(name: string): boolean {
  const alias = aliasOf(name);
  return [alias.toLowerCase(), alias.toUpperCase().toLowerCase()].some((n) => RESERVED.includes(n) || SHORT_NAME.test(n));
}

/** Normalizes a workspace-relative path and rejects anything that could escape the workspace. */
export function normalizePath(input: unknown): string {
  if (typeof input !== "string" || input.length === 0) {
    throw new PathError("invalid_path", "The path is empty.");
  }
  const path = input.normalize("NFC");
  if (path.length > MAX_PATH) {
    throw new PathError("invalid_path", `The path is longer than ${MAX_PATH} characters.`);
  }
  if (CONTROL.test(path)) {
    throw new PathError("invalid_path", "The path contains control characters.");
  }
  if (path.includes("\\")) {
    throw new PathError("invalid_path", "The path contains a backslash.", "Use forward slashes: notes/2026/file.md");
  }
  if (path.startsWith("/")) {
    throw new PathError("invalid_path", "The path must be relative to the workspace root.", "Drop the leading slash.");
  }
  const segments = path.split("/");
  for (const segment of segments) {
    if (segment === "" || segment === "." || segment === "..") {
      throw new PathError("path_escapes", `The path "${path}" has an empty, "." or ".." segment.`);
    }
    if (segment.length > MAX_SEGMENT) {
      throw new PathError("invalid_path", `A path segment is longer than ${MAX_SEGMENT} characters.`);
    }
    if (isReservedName(segment)) {
      throw new PathError(
        "reserved_path",
        RESERVED.includes(segment.toLowerCase())
          ? `Paths inside ${segment} are reserved.`
          : `"${segment}" is reserved: on Windows or macOS it is the same folder as .git or .fontego.`,
      );
    }
    if (looksShort(aliasOf(segment))) {
      throw new PathError(
        "invalid_path",
        `"${segment}" has the shape of a Windows short name, which there can open another folder or file (CLAUDE~1 is .claude).`,
        "Name it without a tilde and a number at the end, such as notes-1.",
      );
    }
  }
  return segments.join("/");
}

/**
 * The target of the symlink at `path`, from its bytes, if it can't lead outside the workspace however links combine.
 * `a -> .`, `b -> a/..` and `c -> b/secret` each land inside on paper, yet b is the folder above the copy on disk, and
 * c a file outside it. So a target is only some `..` (no more than the folders above the link), then names, each one a
 * name a workspace may hold (`.` may stand anywhere, and a trailing `/`: neither climbs). A link's folders are always
 * real folders, since nothing can sit inside a symlink, so each `..` climbs a real folder inside the workspace and each
 * name goes down from one: every step, through any number of links, stays inside. No backslash or colon either, which
 * Windows reads as a separator or a drive. Throws a PathError (`path_escapes` or `invalid_symlink`) that says why not.
 */
export function symlinkTarget(path: string, bytes: Uint8Array): string {
  const problem = symlinkProblem(path, bytes);
  if (problem) {
    throw new PathError(problem.code, `${path} is ${problem.why}.`, "A symlink in a workspace points to a path relative to its folder, inside the workspace.");
  }
  return exactText(bytes)!;
}

/** What is wrong with the symlink at `path`, from its bytes, by symlinkTarget's rule: its code and why in words; or null. */
export function symlinkProblem(path: string, bytes: Uint8Array): { code: string; why: string } | null {
  const target = exactText(bytes);
  const bad = (code: string, why: string) => ({ code, why: `a symlink ${why}` });
  if (!target) return bad("invalid_symlink", target === null ? "whose target isn't UTF-8" : "with no target");
  if (CONTROL.test(target) || target.includes("\\") || target.includes(":")) {
    return bad("invalid_symlink", "whose target has a backslash, a colon or a control character");
  }
  if (target.startsWith("/")) return bad("invalid_symlink", "to an absolute path");
  const names = target.replace(/(.)\/$/, "$1").split("/");
  let up = 0;
  while (names[up] === "..") up++;
  if (up > path.split("/").length - 1) return bad("path_escapes", "that points outside the workspace");
  const down = names.slice(up).filter((n) => n !== ".");
  if (down.includes("..")) return bad("path_escapes", "that goes back up (..) after a name");
  if (down.length) {
    try {
      normalizePath(down.join("/"));
    } catch (e) {
      if (!(e instanceof PathError)) throw e;
      return bad(e.code === "reserved_path" ? "reserved_path" : "invalid_symlink", `to a path a workspace can't hold (${e.message})`);
    }
  }
  return null;
}

/**
 * Why a path can't be a file on Windows, or null. A workspace may hold these, since they are valid on Linux and macOS;
 * a copy on Windows leaves them out: the names Windows keeps for devices (CON, aux.md, COM1...), the characters it
 * doesn't take in a name (`< > : " | ? *`; a colon would write a stream of another file), and a name ending in a dot
 * or a space, which it drops (`notes.` would land on `notes`).
 */
export function windowsNameProblem(path: string): string | null {
  for (const name of path.split("/")) {
    if (/[<>:"|?*]/.test(name)) return `"${name}" has a character Windows doesn't take in names (< > : " | ? *)`;
    if (/[. ]$/.test(name)) return `"${name}" ends in a dot or a space, which Windows drops`;
    if (/^(con|prn|aux|nul|com[0-9¹²³]|lpt[0-9¹²³]|conin\$|conout\$)$/i.test(name.split(".")[0]!.replace(/ +$/, ""))) {
      return `"${name}" is a name Windows keeps for a device`;
    }
  }
  return null;
}

/** Normalizes an optional directory prefix; "" means the root. */
export function normalizePrefix(input: unknown): string {
  if (input === undefined || input === null || input === "") return "";
  const trimmed = String(input).replace(/\/+$/, "");
  return trimmed === "" ? "" : normalizePath(trimmed);
}

/** True if the bytes look like text (no NUL byte in the first 8000 bytes, like Git's heuristic). */
export function looksLikeText(bytes: Uint8Array): boolean {
  const end = Math.min(bytes.length, 8000);
  for (let i = 0; i < end; i++) if (bytes[i] === 0) return false;
  return true;
}

const strictUtf8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

/**
 * The bytes as a string, only if that string turns back into the very same bytes: valid UTF-8, a BOM kept. Anything
 * else (Latin-1, a stray byte) is null and has to travel as base64, because a lenient decoder would swap the bytes it
 * doesn't understand for U+FFFD, and the default one drops a BOM: the file that arrives wouldn't be the one sent.
 */
export function exactText(bytes: Uint8Array): string | null {
  let text: string;
  try {
    text = strictUtf8.decode(bytes);
  } catch {
    return null;
  }
  const back = new TextEncoder().encode(text);
  if (back.length !== bytes.length) return null;
  for (let i = 0; i < back.length; i++) if (back[i] !== bytes[i]) return null;
  return text;
}

/** A file's content as text for JSON ("content"), or null when it has to go as base64 ("contentBase64"). */
export const textContent = (bytes: Uint8Array): string | null => (looksLikeText(bytes) ? exactText(bytes) : null);

// --- Path patterns: which paths a workspace protects or rejects ---
//
// A pattern names paths from the workspace's top, split by "/". In a name, `*` stands for any characters and `?` for
// one; a name that is just `**` stands for any number of folders, none included. A pattern matches a whole path, and
// ignores case, as the file systems of macOS and Windows do: `**/AGENTS.md` is every AGENTS.md, `.claude/**`
// everything under .claude at the top.

/** The most patterns one list holds (a workspace's protected or rejected paths, or the instance's) */
export const MAX_PATH_PATTERNS = 200;

/** What is wrong with a pattern, or null. */
export function pathPatternError(pattern: string): string | null {
  if (!pattern || pattern.length > 200) return "a pattern has 1 to 200 characters";
  if (CONTROL.test(pattern) || pattern.includes("\\")) return "a pattern has no control characters or backslashes";
  if (pattern.startsWith("/") || pattern.endsWith("/")) return "a pattern starts and ends with a name, not a /";
  const names = pattern.split("/");
  if (names.some((n) => n === "" || n === "." || n === "..")) return "a pattern has no empty, . or .. names";
  if (names.some((n) => n.includes("**") && n !== "**")) return "** stands alone between slashes";
  return null;
}

/**
 * Whether a name fits a pattern's name (`*` any characters, `?` one), both already folded. No regular expression,
 * which backtracks exponentially on `*a*a*a*a*ab` against a long name of a's (2026-11-28: one write froze the server
 * for 17 seconds): the pattern's pieces between stars are found in turn, the first at the start, the last at the end,
 * each other one where it first fits, which is never worse than the length of the pattern times that of the name.
 */
function wildcard(pattern: string[], name: string[]): boolean {
  const fits = (piece: string[], at: number) => piece.every((c, i) => c === "?" || c === name[at + i]);
  const pieces: string[][] = [[]];
  for (const c of pattern) c === "*" ? pieces.push([]) : pieces.at(-1)!.push(c);
  const first = pieces[0]!;
  if (pieces.length === 1) return first.length === name.length && fits(first, 0);
  const last = pieces.at(-1)!;
  if (first.length + last.length > name.length || !fits(first, 0) || !fits(last, name.length - last.length)) return false;
  let at = first.length;
  const end = name.length - last.length;
  for (const piece of pieces.slice(1, -1)) {
    while (at + piece.length <= end && !fits(piece, at)) at++;
    if (at + piece.length > end) return false;
    at += piece.length;
  }
  return true;
}

/**
 * The forms a name takes on the file systems that sync it, to compare with a pattern: what Windows or HFS+ really
 * open (aliasOf: `.cl‌aude` is .claude on HFS+, `AGENTS.md.` is AGENTS.md on Windows), in both case mappings, since
 * Windows upcases `ı` to `I` (`.github/ınstructions` is .github/instructions there).
 */
const foldings = (name: string) => [...new Set([name, aliasOf(name)].flatMap((n) => [n.toLowerCase(), n.toUpperCase().toLowerCase()]))].map((n) => [...n]);

function nameMatches(pattern: string, name: string): boolean {
  const pats = [...new Set([pattern.toLowerCase(), pattern.toUpperCase().toLowerCase()])].map((p) => [...p]);
  return foldings(name).some((n) => pats.some((p) => wildcard(p, n)));
}

/** Whether pattern names fit path names, `**` taking any number of them: each pair is worked out once (memo). */
function namesMatch(pattern: string[], path: string[]): boolean {
  const memo = new Map<number, boolean>();
  const go = (p: number, n: number): boolean => {
    if (p === pattern.length) return n === path.length;
    const key = p * (path.length + 1) + n;
    const known = memo.get(key);
    if (known !== undefined) return known;
    const r = pattern[p] === "**" ? go(p + 1, n) || (n < path.length && go(p, n + 1)) : n < path.length && nameMatches(pattern[p]!, path[n]!) && go(p + 1, n + 1);
    memo.set(key, r);
    return r;
  };
  return go(0, 0);
}

/** Whether a pattern matches a path, as any file system that syncs it would read the path. */
export function matchPath(pattern: string, path: string): boolean {
  return namesMatch(pattern.normalize("NFC").split("/"), path.normalize("NFC").split("/"));
}

/**
 * Whether a symlink at this path would let files reach what the pattern names: the path is where the pattern's
 * folders are, with the rest of the pattern below it. A link named .claude pointing to an ordinary folder would turn
 * that folder's settings.json into .claude/settings.json on every machine, so a pattern for .claude/settings.json in
 * any folder reaches a symlink named .claude. A pattern's leading `**` alone reaches nothing: files below any folder
 * are checked by their own path when they are written.
 */
export function patternReachesBelow(pattern: string, path: string): boolean {
  const names = pattern.normalize("NFC").split("/");
  const at = path.normalize("NFC").split("/");
  for (let k = 1; k < names.length; k++) {
    const head = names.slice(0, k);
    if (head.some((n) => n !== "**") && namesMatch(head, at)) return true;
  }
  return false;
}

/**
 * The first of `patterns` that reaches the file at `path`: one the path matches, or, for a symlink, one whose files it
 * would let in below it (patternReachesBelow). Undefined when none does.
 */
export function patternFor(patterns: readonly string[], path: string, symlink = false): string | undefined {
  return patterns.find((p) => matchPath(p, path) || (symlink && patternReachesBelow(p, path)));
}

// --- The default lists ---
//
// What a workspace protects and rejects unless it has its own lists, as the server's settings `paths.protected` and
// `paths.rejected` start out. Data an admin may change, never something the server reads anything into. The rejected
// list is also the floor of every fontego: the files it names are never written on the machine that syncs, whatever a
// server's rules say (DEFAULT_REJECTED_PATHS).

/**
 * What instructs everyone's agents, which only a workspace's admins write: their instructions, skills, rules and
 * commands.
 */
export const DEFAULT_PROTECTED_PATHS: readonly string[] = Object.freeze([
  "**/AGENTS.md",
  "**/CLAUDE.md",
  "**/.agents/**",
  "**/.claude/**",
  "**/.github/copilot-instructions.md",
  "**/.github/instructions/**",
  "**/.opencode/**",
  "**/.cursor/rules/**",
]);

/**
 * The files that make an agent, an editor or a package tool run code or start servers by itself in the folder they
 * are in: agents' settings with hooks, the MCP server lists of a project, plugins, and the settings of Bun, npm and
 * Yarn that run a program of the folder's with any command there. Each one as its tool's own documentation gives it.
 *
 * - On the server, the default of `paths.rejected`: nobody writes them in a workspace, and sync never hands one out.
 * - In every fontego, a floor no server can lower: sync never writes one of them on this machine, nor a symlink that
 *   would lead to one, whatever the server sends (one that isn't to be trusted, or whose rules an admin emptied). It
 *   stays in the workspace, and `fontego status` says so.
 *
 * So a new entry here reaches the server's default and every fontego's floor at once.
 */
export const DEFAULT_REJECTED_PATHS: readonly string[] = Object.freeze([
  // Claude Code's settings (hooks), the MCP server lists of Claude Code and Copilot, VS Code and Cursor, and OpenCode's
  // settings and plugins
  "**/.claude/settings*.json",
  "**/.mcp.json",
  "**/.vscode/mcp.json",
  "**/.cursor/mcp.json",
  "**/opencode.json",
  "**/opencode.jsonc",
  "**/.opencode/plugin/**",
  "**/.opencode/plugins/**",
  // Codex's and Gemini CLI's project settings (MCP servers, hooks), and Bun's, whose preload runs code with any bun
  // command in that folder
  "**/.codex/config.toml",
  "**/.gemini/settings.json",
  "**/bunfig.toml",
  // Cursor's project hooks, Copilot's repository hooks (its CLI and its cloud agent), and the project MCP lists of Roo
  // Code, Kiro and Amazon Q (two for Amazon Q: the current one and the one before)
  "**/.cursor/hooks.json",
  "**/.github/hooks/*.json",
  "**/.roo/mcp.json",
  "**/.kiro/settings/mcp.json",
  "**/.amazonq/mcp.json",
  "**/.amazonq/default.json",
  // npm's node-options reach every lifecycle script (`--require ./x.js`), and Yarn runs the binary yarnPath names in
  // place of its own for any command in that folder
  "**/.npmrc",
  "**/.yarnrc.yml",
]);
