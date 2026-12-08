// The synced copies of this machine. A copy's .fontego/state.json says which server and workspace its folder syncs
// with, and sync sends up what the folder holds. A state copied from someone else's copy (in a zip, a Git repository,
// a shared drive) would send the folder it lands in to their workspace, signed in as you, the first time anything ran
// sync there: a person, or an agent told that a folder with .fontego/ is one to sync.
//
// So this machine keeps its own record of its copies: the ones its clone and link made, and the ones its person
// accepted (fontego copies accept). One small file per copy, in $XDG_CONFIG_HOME/fontego/copies/, named after the
// folder, so that two commands that record two copies at once never write the same file. sync and watch run only in a
// folder that has one, saying the same server and workspace as its state, and the same id (SyncState.copy): a state
// copied elsewhere carries its id to a folder the record doesn't name, and one put where a copy of yours used to be
// carries another id. The state alone, which anyone can copy, never says a folder is yours.

import { createHash } from "node:crypto";
import { readdirSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { join } from "node:path";
import { agentName } from "../agents.ts";
import { quote } from "../ask.ts";
import { configDir, normalizeUrl, writePrivate } from "../config.ts";
import { newCopyId, saveState, StateError, type SyncState } from "./state.ts";

export interface CopyRecord {
  /** The folder, as the system names it (realFolder): the same folder by any path or link to it */
  path: string;
  url: string;
  workspace: string;
  /** The copy's id (SyncState.copy); null for one accepted while it had none, until its first sync gives it one */
  id: string | null;
  /** How it became one of this machine's copies */
  how: "clone" | "link" | "accept";
  /** When (ISO 8601) */
  since: string;
}

export const copiesDir = (env = process.env) => join(configDir(env), "copies");

/** The record's file: named after the folder, so each copy has its own. */
const fileOf = (real: string, env = process.env) => join(copiesDir(env), `${createHash("sha256").update(real).digest("hex").slice(0, 32)}.json`);

/**
 * A folder as the system names it: one name for it however it is reached, through a link, or in other capitals where
 * case doesn't count (macOS, Windows). Throws if it isn't there.
 */
export const realFolder = (root: string) => realpathSync.native(root);

const HOW = ["clone", "link", "accept"];

function parseRecord(text: string): CopyRecord | null {
  try {
    const r = JSON.parse(text) as CopyRecord;
    const str = (v: unknown) => typeof v === "string" && v.length > 0;
    if (!r || !str(r.path) || !str(r.url) || !str(r.workspace) || !str(r.since) || !HOW.includes(r.how)) return null;
    if (r.id !== null && !str(r.id)) return null;
    return r;
  } catch {
    return null;
  }
}

const readRecord = (file: string): CopyRecord | null => {
  try {
    return parseRecord(readFileSync(file, "utf8"));
  } catch {
    return null;
  }
};

/** This machine's record of the copy in this folder, or null. */
export function recordOf(root: string, env = process.env): CopyRecord | null {
  let real: string;
  try {
    real = realFolder(root);
  } catch {
    return null;
  }
  const r = readRecord(fileOf(real, env));
  return r?.path === real ? r : null;
}

/** Notes the copy in this folder as one of this machine's, as its state is now. Keeps `since` when given. */
export function saveRecord(root: string, state: SyncState, how: CopyRecord["how"], env = process.env, since = new Date().toISOString()): CopyRecord {
  const real = realFolder(root);
  const record: CopyRecord = { path: real, url: normalizeUrl(state.url), workspace: state.workspace, id: state.copy ?? null, how, since };
  writePrivate(fileOf(real, env), record);
  return record;
}

/** Every copy this machine has a record of, by folder. */
export function listRecords(env = process.env): CopyRecord[] {
  let names: string[];
  try {
    names = readdirSync(copiesDir(env));
  } catch {
    return [];
  }
  return names
    .filter((n) => /^[0-9a-f]{32}\.json$/.test(n))
    .flatMap((n) => {
      const r = readRecord(join(copiesDir(env), n));
      return r ? [r] : [];
    })
    .sort((a, b) => a.path.localeCompare(b.path));
}

/** Takes a record off this machine's list; the folder stays as it is. */
export function forgetRecord(record: CopyRecord, env = process.env) {
  rmSync(fileOf(record.path, env), { force: true });
}

/** Whether a record says the same copy as this state: its server, its workspace and its id (any, while it has none). */
const fits = (r: CopyRecord, state: SyncState) =>
  r.url === normalizeUrl(state.url) && r.workspace === state.workspace && (r.id === null || r.id === state.copy);

export type Verdict = { accepted: true; record: CopyRecord } | { accepted: false; why: string };

/** Whether the folder is a copy of this machine's (its record fits its state), and if not, why, in words. */
export function verdict(root: string, state: SyncState, env = process.env): Verdict {
  const record = recordOf(root, env);
  if (record && fits(record, state)) return { accepted: true, record };
  if (record) {
    if (record.url !== normalizeUrl(state.url) || record.workspace !== state.workspace) {
      return { accepted: false, why: `This machine's copy here synced "${record.workspace}" on ${record.url}, but its state now says "${state.workspace}" on ${state.url}.` };
    }
    return { accepted: false, why: "Its .fontego/state.json isn't the one this machine's copy here had: it came from another copy." };
  }
  const elsewhere = state.copy ? listRecords(env).find((r) => r.id === state.copy) : undefined;
  if (elsewhere) return { accepted: false, why: `It is the copy in ${elsewhere.path}, moved or copied here.` };
  return {
    accepted: false,
    why: "This machine has no record of a copy here: its .fontego/state.json came with the folder (from another copy, a zip, a repository or another computer), or it was made by an earlier fontego.",
  };
}

/**
 * A folder whose state this machine didn't make, or that its person hasn't accepted: sync and watch won't run there,
 * since what it holds would go to the workspace its state names. The hint says how to accept it, and an agent is told
 * to ask its person first: only they know whether the folder is theirs.
 */
export class NotAcceptedError extends StateError {
  constructor(root: string, state: SyncState, why: string) {
    const accept = `fontego copies accept ${quote(root)}`;
    super(
      `${root} isn't one of this machine's synced copies, so fontego won't sync it: what it holds would go to "${state.workspace}" on ${state.url}. ${why}`,
      agentName()
        ? `Ask the person you work for whether this folder is their copy of "${state.workspace}"; never accept it on your own. If it is, they accept it once with: ${accept}`
        : `If it is your copy of "${state.workspace}", accept it once: ${accept}. If it isn't, remove its .fontego folder.`,
    );
  }
}

/**
 * Binds an accepted copy to its record, under the folder's lock, at its first sync: a state without an id gets one,
 * and a record without it (accepted while the state had none) takes it, so that from then on a state put in its place
 * is told apart.
 */
export async function bindCopy(root: string, state: SyncState, record: CopyRecord, env = process.env) {
  if (!state.copy) {
    state.copy = newCopyId();
    await saveState(root, state);
  }
  if (record.id !== state.copy) saveRecord(root, state, record.how, env, record.since);
}
