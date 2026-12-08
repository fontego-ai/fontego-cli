import { localDateTime, localTime, MAX_DELETE_PATHS } from "@fontego/core";
import { existsSync, lstatSync, readdirSync } from "node:fs";
import { mkdir } from "node:fs/promises";
import { dirname, relative, resolve, sep } from "node:path";
import { UsageError, type UsageArg } from "../args.ts";
import { quote } from "../ask.ts";
import { ClientError } from "../client.ts";
import { KEYCHAIN_UNAVAILABLE } from "../config.ts";
import type { Connection } from "../connect.ts";
import { localStatus, ruleText, SyncEngine, whatItTakes, type EngineOptions, type SyncReport } from "../sync/engine.ts";
import { loadIgnoreRules, type IgnoreMatch } from "../sync/ignore.ts";
import { isConflictCopy, own, runsCodeHere, scan } from "../sync/local.ts";
import { findRoot, loadState, newState, saveState, statePath, type IgnoreRule } from "../sync/state.ts";
import { acquireLock, Watcher } from "../sync/watch.ts";
import { EXIT, incomplete } from "../output.ts";
import type { Builtin, RunContext } from "./command.ts";

export function describeReport(r: SyncReport): string[] {
  const lines: string[] = [];
  for (const p of r.pulled) lines.push(`↓ ${p.status === "delete" ? "deleted " : ""}${p.path}`);
  for (const p of r.pushed) lines.push(`↑ ${p.status === "delete" ? "deleted " : ""}${p.path}${p.merged ? " (merged with other changes)" : ""}`);
  return lines.concat(describeSyncIssues(r));
}

/** Past this many files under one rule, what the rules leave on the server is said in one line for them all. */
const ONE_BY_ONE = 3;

/**
 * What the ignore rules here leave on the server, in lines: each file with its rule, or, past ONE_BY_ONE under the
 * same rule (all of them with `all`), how many and the first. `start` begins each line, as sync and status write them.
 */
export function leftOnServerLines(left: Array<{ path: string; rule: IgnoreRule | null; mine?: true }>, start: string, all = false): string[] {
  const lines: string[] = [];
  const byRule = new Map<string, typeof left>();
  for (const l of left) {
    const key = l.rule ? ruleText(l.rule) : "";
    byRule.set(key, [...(byRule.get(key) ?? []), l]);
  }
  for (const [rule, files] of byRule) {
    if (!rule) {
      for (const f of files) lines.push(`${start}${f.path}: the ignore rules here no longer leave it out, so it comes down at the next sync`);
      continue;
    }
    if (all || files.length <= ONE_BY_ONE) {
      for (const f of files) lines.push(`${start}${f.path}: ignored here by ${rule}${f.mine ? "; the file of yours at that path stays as it is" : ""}`);
      continue;
    }
    const mine = files.filter((f) => f.mine).length;
    lines.push(
      `${start}${files.length} files ignored here by ${rule}, such as ${files[0]!.path}${mine ? `; at ${mine} of them a file of yours stays as it is` : ""} (fontego status --ignored lists them)`,
    );
  }
  return lines;
}

/** How to keep a file in the folder for good without sync sending it, said once under what the server refused. */
export const KEEP_IT_HERE = "To keep a file here without sending it, list it in .fontegoignore (every copy) or .fontego/ignore (only this one).";

/**
 * What status says of the files this copy has that the rules here match, which keep syncing: each with its rule, and the
 * fontego rm that takes them out of the workspace (the copies here stay). Several go in one commit, each as it was at
 * the commit this copy last synced at (--rev; at most MAX_DELETE_PATHS to an rm); one alone, or any without that
 * commit, by its hash.
 */
function takeOutNotes(workspace: string, head: string | null, files: Array<{ path: string; hash: string | null } & IgnoreMatch>): string[] {
  const rm = (paths: string[], version: string) => `fontego rm ${quote(workspace)} ${paths.map(quote).join(" ")} ${version}`;
  const matches = (t: (typeof files)[number]) => `note: ${t.path} matches ${ruleText(t)} but is in the workspace, so it keeps syncing.`;
  if (files.length === 1 || !head) {
    return files.map((t) => `${matches(t)} To take it out of the workspace (the copy here stays): ${rm([t.path], `--base ${t.hash}`)}`);
  }
  const commands = [];
  for (let i = 0; i < files.length; i += MAX_DELETE_PATHS) commands.push(rm(files.slice(i, i + MAX_DELETE_PATHS).map((t) => t.path), `--rev ${head}`));
  return [...files.map(matches), `To take them out of the workspace (the copies here stay), in one commit${commands.length > 1 ? ` per ${MAX_DELETE_PATHS}` : ""}:`, ...commands.map((c) => `  ${c}`)];
}

function describeSyncIssues(r: SyncReport): string[] {
  const lines: string[] = [];
  for (const c of r.conflicts) lines.push(`! ${c.message}`);
  // What the rules here leave in the workspace, the first time: not a failure, but the person should know.
  lines.push(...leftOnServerLines(r.leftOnServer, "left on the server "));
  // The server's hint goes with its refusal: for a protected or rejected path, the pattern it matches.
  for (const s of r.skipped) lines.push(`skipped ${s.path}: ${s.reason}${s.hint ? ` ${s.hint}` : ""}`);
  if (r.skipped.some((s) => s.code)) lines.push(KEEP_IT_HERE);
  for (const p of r.invalid) lines.push(`skipped ${p}: this name can't be synced`);
  for (const u of r.unreadable) lines.push(`can't read ${u.path} (${u.reason}): left as it was, nothing in it sent or deleted`);
  for (const l of r.unsentLinks) lines.push(`not sent ${l.path}: ${l.reason}`);
  if (r.readOnly && r.pending) lines.push(`${r.pending} local change(s) not sent: you can only read this workspace.`);
  else if (r.pending) lines.push(`${r.pending} local change(s) not sent yet: run fontego sync again to send them.`);
  return lines;
}

/**
 * What sync, status and watch say of deletions held back (SyncReport.held), with the two ways out, both run on this
 * folder. `watching`: said by a watch, which has to stop first, since only one fontego works on a folder at a time.
 */
export function heldLines(root: string, held: string[], watching = false): string[] {
  if (!held.length) return [];
  const names = `${held.slice(0, 3).join(", ")}${held.length > 3 ? ` and ${held.length - 3} more` : ""}`;
  const dir = quote(root);
  return [
    `held back: ${held.length} files deleted here at once (${names}), half of this copy or more, so the workspace keeps them until you choose${watching ? ". Stop this watch first, then" : ""}:`,
    `  to delete them there too: fontego sync --allow-deletes ${dir}`,
    `  to bring them back here:  fontego sync --restore ${dir}`,
  ];
}

/** What stays set aside as before, in one line (fontego sync; watch says only what is new). */
export function setAsideLine(r: SyncReport): string | null {
  if (!r.setAside.length) return null;
  const names = r.setAside.slice(0, 5).map((s) => s.path);
  const more = r.setAside.length - names.length;
  return `Set aside as before: ${names.join(", ")}${more ? ` and ${more} more` : ""} (fontego status says why).`;
}

/**
 * The files here that sync leaves out because they would make agents or tools run code, in one line (fontego sync; the
 * workspace's own are set aside, so setAsideLine says them).
 */
export function codeFilesLine(r: SyncReport): string | null {
  if (!r.codeFiles.length) return null;
  const names = r.codeFiles.slice(0, 5).map((c) => c.path);
  const more = r.codeFiles.length - names.length;
  return `Not synced, as files that make agents or tools run code: ${names.join(", ")}${more ? ` and ${more} more` : ""} (fontego status says more).`;
}

/** What status says of a file here that sync leaves out because it would make agents or tools run code. */
const codeFileLine = (c: { path: string; pattern: string }) =>
  `not synced ${c.path}: it makes agents or tools here run code (it matches ${c.pattern}), so fontego syncs it neither way`;

/** The synced folder a command works on. */
function rootOf(dirArg: string | undefined): string {
  const notes: string[] = [];
  const root = findRoot(dirArg ?? process.cwd(), { notes });
  if (!root) {
    throw new UsageError(
      [`${dirArg ?? "This folder"} is not a synced workspace. Create one with: fontego clone WORKSPACE [DIR]`, ...notes.map((n) => `(${n}.)`)].join(" "),
    );
  }
  return root;
}

/** The synced folder a command only reads, and its state. */
async function folder(dirArg: string | undefined) {
  const root = rootOf(dirArg);
  return { root, state: await loadState(root) };
}

/**
 * The synced folder a command changes, with its lock taken before its state is read (so no other fontego changes it
 * meanwhile), and a sync engine signed in to its instance. `release` gives the lock back.
 */
async function lockedFolder(rc: RunContext, dirArg: string | undefined, command: string, opts: EngineOptions = {}) {
  const root = rootOf(dirArg);
  const release = await acquireLock(root, command);
  try {
    const state = await loadState(root);
    const conn = await rc.connect({ folderUrl: state.url });
    return { root, state, release, conn, client: conn.client, engine: new SyncEngine(root, conn.client, state, opts) };
  } catch (e) {
    await release();
    throw e;
  }
}

/**
 * The first round of clone and link, under the folder's lock: checked again once the lock is held, so of two at once
 * the second finds the folder already synced instead of starting it over.
 */
async function firstSync({ client, url }: Connection, workspace: string, dir: string, command: string) {
  const [info, me] = await Promise.all([client.workspace(workspace), client.me()]);
  await mkdir(dir, { recursive: true });
  const release = await acquireLock(dir, command);
  try {
    if (existsSync(statePath(dir))) throw alreadySynced(dir, (await loadState(dir)).workspace);
    const state = newState(url, workspace, me.user.name || me.user.email.split("@")[0]!);
    await saveState(dir, state);
    const report = await new SyncEngine(dir, client, state).sync();
    return { role: info.role, report };
  } finally {
    await release();
  }
}

const alreadySynced = (root: string, workspace: string) =>
  new UsageError(`${root} is already synced with "${workspace}". If a link there stopped halfway, carry on with: fontego sync ${root}`);

const DIR = { name: "DIR", optional: true } as const;

const FOLDERS = "Synced folders";

/** A workspace, picked from the ones you can see there when left out at a terminal */
const WORKSPACE: UsageArg = {
  name: "WORKSPACE",
  pick: {
    async load(connect) {
      const { workspaces } = await (await connect()).client.workspaces();
      return workspaces.map((w) => ({ value: w.slug, label: [w.name, w.role].filter(Boolean).join(" · ") }));
    },
  },
};

export const folderCommands: Builtin[] = [
  {
    name: "clone",
    summary: "Make DIR (default ./WORKSPACE) a synced copy of the workspace",
    group: FOLDERS,
    args: [WORKSPACE, DIR],
    async run({ parsed, print, connect: signIn }) {
      const conn = await signIn();
      const ws = parsed.args.WORKSPACE!;
      const dir = resolve(parsed.args.DIR ?? ws);
      if (existsSync(dir) && readdirSync(dir).length > 0) throw new UsageError(`${dir} is not empty. Clone into a new or empty folder.`);
      const { role, report } = await firstSync(conn, ws, dir, "fontego clone");
      if (incomplete(report)) process.exitCode = EXIT.partial;
      print({ dir, workspace: ws, role, complete: !incomplete(report), ...report }, () =>
        [`Cloned ${ws} into ${dir} (${report.pulled.length} file(s), you are ${role}).`, ...describeSyncIssues(report), `Keep it in sync with: fontego watch ${dir}`].join("\n"),
      );
    },
  },
  {
    name: "link",
    summary: "Connect a folder that already has files (default: this one) and send them up",
    group: FOLDERS,
    args: [WORKSPACE, DIR],
    async run({ parsed, print, connect: signIn }) {
      const conn = await signIn();
      const ws = parsed.args.WORKSPACE!;
      const dir = resolve(parsed.args.DIR ?? ".");
      if (!existsSync(dir)) throw new UsageError(`${dir} doesn't exist.`);
      const existing = findRoot(dir);
      if (existing) throw alreadySynced(existing, (await loadState(existing)).workspace);
      const { role, report } = await firstSync(conn, ws, dir, "fontego link");
      if (incomplete(report)) process.exitCode = EXIT.partial;
      print({ dir, workspace: ws, role, complete: !incomplete(report), ...report }, () =>
        [
          `Linked ${dir} to ${ws}: ${report.pushed.length} file(s) sent, ${report.pulled.length} received.`,
          ...describeSyncIssues(report),
          `Keep it in sync with: fontego watch ${dir}`,
        ].join("\n"),
      );
    },
  },
  {
    name: "status",
    summary: "What changed here since the last sync, and what the ignore rules keep here or leave on the server (works offline)",
    group: FOLDERS,
    args: [DIR],
    flags: [{ name: "ignored", type: "boolean", description: "List what the ignore rules keep here (--json always does)" }],
    async run(rc) {
      const { root, state } = await folder(rc.parsed.args.DIR);
      const st = await localStatus(root, state);
      // A file in the workspace that the rules match keeps syncing; say so, and how to take it out.
      const trackedIgnored = st.trackedIgnored.map((t) => ({ ...t, hash: own(state.files, t.path)?.hash ?? null }));
      rc.print({ root, workspace: state.workspace, head: state.head, ...st, trackedIgnored }, () => {
        const lines = [
          ...st.added.map((p) => `new       ${p}`),
          ...st.modified.map((p) => `modified  ${p}`),
          ...st.deleted.map((p) => `deleted   ${p}`),
          ...st.unreadable.map((u) => `unreadable ${u.path} (${u.reason}): left as it was, nothing in it counts as deleted`),
          ...st.unsentLinks.map((l) => `not sent  ${l.path}: ${l.reason}`),
          ...st.codeFiles.map(codeFileLine),
          ...Object.entries(st.skipped).map(([p, s]) =>
            s.down
              ? `skipped   ${p}: ${s.reason} ${whatItTakes(s)}`
              : `skipped   ${p}: ${s.reason}${s.hint ? ` ${s.hint}` : ""}${s.retryAt ? ` (sent again after ${localDateTime(s.retryAt)}, or once it changes)` : ""}`,
          ),
          // In the workspace, not here: what the rules here ignore and this copy didn't have doesn't come down.
          ...leftOnServerLines(st.leftOnServer, "on server ", !!rc.parsed.flags.ignored),
          ...(rc.parsed.flags.ignored ? st.ignored.map((p) => `ignored   ${p}`) : []),
        ];
        const notes = takeOutNotes(state.workspace, state.head, trackedIgnored);
        const rulesNotRead = st.rulesNotRead.map((p) => `note: ${p.source}: ${p.reason}.`);
        // Only under what the server refused (it has a code), as sync says it
        const refused = Object.values(st.skipped).some((k) => !k.down && k.code) ? [KEEP_IT_HERE] : [];
        const ignored =
          st.ignored.length && !rc.parsed.flags.ignored
            ? [`${st.ignored.length} ignored here (fontego status --ignored lists them; fontego check-ignore PATH says why).`]
            : [];
        return [`${state.workspace} in ${root}`, lines.length ? lines.join("\n") : "Nothing to send.", ...heldLines(root, st.held), ...refused, ...notes, ...rulesNotRead, ...ignored].join("\n");
      });
    },
  },
  {
    name: "check-ignore",
    summary: "Which ignore rule keeps a path from syncing, if any, like git check-ignore -v (works offline)",
    group: FOLDERS,
    args: [{ name: "PATH", description: "A file or folder inside a synced folder" }],
    async run(rc) {
      const given = rc.parsed.args.PATH!;
      const abs = resolve(given);
      const root = findRoot(dirname(abs));
      if (!root) throw new UsageError(`${given} is not inside a synced workspace.`);
      const rel = relative(root, abs).split(sep).join("/");
      if (!rel || rel.startsWith("..")) throw new UsageError(`Give a path inside ${root}.`);
      let isDir = given.endsWith("/");
      let isLink = false;
      try {
        const st = lstatSync(abs);
        isDir ||= st.isDirectory();
        isLink = st.isSymbolicLink();
      } catch {
        // it doesn't exist (yet): check it as a file, or a folder with a trailing /
      }
      // Before any rule: a file that would make agents or tools here run code never syncs, whatever the rules say.
      const runsCode = runsCodeHere(rel.normalize("NFC"), isLink ? "120000" : "100644");
      if (runsCode) {
        rc.print({ path: rel, folder: isDir, ignored: true, source: "fontego", pattern: runsCode, runsCode: true }, () =>
          [`fontego:${runsCode}\t${rel}`, `${rel} would make agents or tools here run code, so fontego syncs it neither way, whatever the ignore rules or the server's rules say.`].join("\n"),
        );
        return;
      }
      const state = await loadState(root);
      const rules = await loadIgnoreRules(root);
      await rules.prepare(rel);
      const m = rules.match(rel, isDir);
      const key = rel.normalize("NFC");
      const tracked = !!own(state.files, key);
      // A file of the workspace's that the rules leave there (the last sync knew of it)
      const onServer = !tracked && !!own(state.skipped, key)?.down?.ignored;
      rc.print({ path: rel, folder: isDir, ...m, tracked, onServer }, () => {
        if (!m.ignored) return `${rel} is not ignored.${onServer ? ` The workspace has it, and the next sync brings it down.` : ""}`;
        const why = `${m.source}${m.line ? `:${m.line}` : ""}:${m.pattern}\t${rel}${m.folder ? `  (through the folder ${m.folder}/)` : ""}`;
        if (tracked) return `${why}\n${rel} is in the workspace, though, so it keeps syncing. To take it out: fontego rm.`;
        return onServer ? `${why}\nThe workspace has it, and it stays there: this copy doesn't bring it down.` : why;
      });
      // As git check-ignore: 1 when the path isn't ignored.
      if (!m.ignored) process.exitCode = 1;
    },
  },
  {
    name: "sync",
    summary: "Sync once: bring down, send up",
    group: FOLDERS,
    args: [DIR],
    flags: [
      {
        name: "allow-deletes",
        type: "boolean",
        description: "Delete in the workspace every file deleted here, also when so many went at once that sync holds them back",
      },
      { name: "restore", type: "boolean", description: "Bring back here the files deleted here that the workspace still has, instead of deleting them there" },
    ],
    async run(rc) {
      const allowDeletes = rc.parsed.flags["allow-deletes"] === true;
      const restore = rc.parsed.flags.restore === true;
      if (allowDeletes && restore) throw new UsageError("Give either --allow-deletes or --restore, not both.");
      const { root, engine, release } = await lockedFolder(rc, rc.parsed.args.DIR, "fontego sync", { allowDeletes });
      try {
        const restored = restore ? await engine.restoreDeleted() : [];
        const r = await engine.sync();
        const restoring = restore ? [restored.length ? `Bringing back the ${restored.length} file(s) deleted here that the workspace still has.` : "Nothing deleted here to bring back."] : [];
        rc.print({ root, complete: !incomplete(r), ...(restore ? { restored } : {}), ...r }, () =>
          [...restoring, describeReport(r).join("\n") || "Up to date.", ...heldLines(root, r.held), setAsideLine(r), codeFilesLine(r)].filter((l) => l !== null).join("\n"),
        );
        if (incomplete(r)) process.exitCode = EXIT.partial;
      } finally {
        await release();
      }
    },
  },
  {
    name: "watch",
    summary: "Keep syncing: seconds after you edit, and when others commit; waits while offline",
    group: FOLDERS,
    args: [DIR],
    async run(rc) {
      const { root, state, engine, client, conn, release } = await lockedFolder(rc, rc.parsed.args.DIR, "fontego watch");
      const log = (line: string) =>
        rc.json ? console.log(JSON.stringify({ at: new Date().toISOString(), message: line })) : console.log(`${localTime()}  ${line}`);
      let lastError = "";
      // Deletions held back are said once, and again only when what is held changes.
      let lastHeld = "";
      let gone: (e: Error) => void = () => {};
      const stopped = new Promise<never>((_, reject) => (gone = reject));
      const watcher = new Watcher(engine, client, {
        onReport: (r) => {
          if (lastError) log("carrying on");
          lastError = "";
          const held = r.held.join("\n");
          const heldChanged = held !== lastHeld;
          if (rc.json && (r.pulled.length || r.pushed.length || r.conflicts.length || r.skipped.length || r.leftOnServer.length || heldChanged)) {
            console.log(JSON.stringify({ at: new Date().toISOString(), report: r }));
          } else if (!rc.json) {
            for (const l of describeReport(r)) log(l);
            if (heldChanged) for (const l of r.held.length ? heldLines(root, r.held, true) : ["nothing held back any more"]) log(l);
          }
          lastHeld = held;
        },
        // The folder is no longer a synced copy: watching has stopped, and the command fails with why and what to do.
        onGone: (e) => gone(e),
        onError: (e) => {
          // Signed out (the session ended, or the token was refused), or the keychain with the sign-in isn't open yet
          // (just after the computer starts): wait, and say so once.
          const line =
            e instanceof ClientError && e.status === 401
              ? `paused: ${e.message} Sign in again (fontego login ${conn.label}) and it carries on by itself.`
              : e instanceof ClientError && e.code === KEYCHAIN_UNAVAILABLE
                ? `waiting for the keychain: ${e.message} It carries on by itself once it opens; if the sign-in was taken out of it, sign in again (fontego login ${conn.label}).`
                : `sync failed: ${e.message}`;
          if (line !== lastError) log(line);
          lastError = line;
        },
        onEvent: log,
      });
      const stop = async () => {
        await watcher.stop();
        await release();
        process.exit(0);
      };
      process.on("SIGINT", stop);
      process.on("SIGTERM", stop);
      log(`watching ${root} (${state.workspace} on ${conn.label}); Ctrl+C to stop`);
      try {
        await watcher.start();
        await stopped;
      } finally {
        await watcher.stop();
        await release();
      }
    },
  },
  {
    name: "conflicts",
    summary: "Conflict copies waiting to be merged by hand (works offline)",
    group: FOLDERS,
    args: [DIR],
    async run(rc) {
      const { root, state } = await folder(rc.parsed.args.DIR);
      const scanned = await scan(root, await loadIgnoreRules(root), state.files);
      const copies = [...scanned.files.keys()].filter(isConflictCopy).sort();
      rc.print({ root, conflicts: copies }, () => (copies.length ? copies.join("\n") : "No conflict copies."));
    },
  },
];
