// Reading the command line. A command is one or more words (`members set`), then its arguments and flags; which flags
// take a value depends on the command, so the words are resolved first and the rest is read with that command's
// flags. --json, --help, -h and --instance ALIAS work anywhere.

import type { Connection } from "./connect.ts";
import type { Choice } from "./picker.ts";

export class UsageError extends Error {}

/** Where a built-in command's argument is picked from when a person leaves it out (ask.ts). */
export interface ArgPick {
  /** Read on this machine, with no call to a server: the list can go into an error when nobody can be asked */
  local?: boolean;
  load(connect: () => Promise<Connection>): Promise<Choice[]>;
}

export interface UsageArg {
  name: string;
  optional?: boolean;
  /** The last argument may take every remaining word, as one text joined by spaces */
  rest?: boolean;
  /** The last argument may take every remaining word, each a value of its own: a list (`fontego rm WORKSPACE PATH...`) */
  list?: boolean;
  description?: string;
  /** Left out at a terminal, a person picks it from this list */
  pick?: ArgPick;
}

export interface UsageFlag {
  name: string;
  short?: string;
  type: "string" | "number" | "boolean";
  value?: string;
  default?: string | number | boolean;
  description: string;
}

/** What help needs to know about a command, built-in or declared by the server. */
export interface Usage {
  name: string;
  aliases?: string[];
  summary: string;
  group: string;
  admin?: boolean;
  /** The part in beta it belongs to: help marks its summary "(beta)" */
  beta?: string;
  args?: UsageArg[];
  flags?: UsageFlag[];
}

export interface Globals {
  json: boolean;
  help: boolean;
  /** --instance ALIAS: which Fontego this command goes to */
  instance?: string;
  /** Everything else, in order */
  tokens: string[];
}

export function readGlobals(argv: string[]): Globals {
  const tokens: string[] = [];
  let json = false;
  let help = false;
  let instance: string | undefined;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    if (a === "--") {
      tokens.push(...argv.slice(i));
      break;
    }
    if (a === "--json") json = true;
    else if (a === "--help" || a === "-h") help = true;
    else if (a === "--instance") {
      instance = argv[++i];
      if (!instance) throw new UsageError("--instance needs an alias: --instance ALIAS");
    } else if (a.startsWith("--instance=")) instance = a.slice("--instance=".length);
    else tokens.push(a);
  }
  return { json, help, instance, tokens };
}

/**
 * Whether a word is an option: -x or --word. A word that starts with "-" and a digit, or "-." and a digit, is a
 * negative number (`settings set sessions.web.idleDays -3`), since an option's letter is never a digit; "-" alone is
 * stdin's name, a value too.
 */
export const isFlag = (t: string) => t.startsWith("-") && t !== "-" && !/^-\.?\d/.test(t);

/** The words before the first flag: the command and, after it, its first arguments. */
export function leadingWords(tokens: string[]): string[] {
  const out: string[] = [];
  for (const t of tokens) {
    if (isFlag(t)) break;
    out.push(t);
  }
  return out;
}

/** The longest command name (up to three words) that the leading words start with. */
export function resolveName(words: string[], names: Iterable<string>): string | null {
  const known = new Set(names);
  for (let n = Math.min(3, words.length); n >= 1; n--) {
    const candidate = words.slice(0, n).join(" ");
    if (known.has(candidate)) return candidate;
  }
  return null;
}

export const usageLine = (u: Usage): string =>
  [
    `fontego ${u.name}`,
    ...(u.args ?? []).map((a) => {
      const name = a.rest || a.list ? `${a.name}...` : a.name;
      return a.optional ? `[${name}]` : name;
    }),
    ...(u.flags ?? []).map((f) => {
      const flag = f.short ? `-${f.short}` : `--${f.name}`;
      return f.type === "boolean" ? `[${flag}]` : `[--${f.name} ${f.value ?? f.name.toUpperCase()}]`;
    }),
  ].join(" ");

export interface Parsed {
  /** Positional values by argument name */
  args: Record<string, string>;
  /** The values of an argument that takes a list, by its name: one or more */
  lists?: Record<string, string[]>;
  /** Flag values by flag name; only flags that were given */
  flags: Record<string, string | number | boolean>;
  /** Required arguments left out, when the caller asks for them instead of an error (allowMissing) */
  missing?: string[];
}

/**
 * Reads what follows the command's words, with the command's own flags. A required argument left out is a usage
 * error, or, with allowMissing, goes into `missing` (so a person can be asked for it).
 */
export function parseCommand(u: Usage, tokens: string[], opts: { allowMissing?: boolean } = {}): Parsed {
  const positional: string[] = [];
  const flags: Record<string, string | number | boolean> = {};
  const byName = new Map((u.flags ?? []).map((f) => [f.name, f]));
  const byShort = new Map((u.flags ?? []).filter((f) => f.short).map((f) => [f.short!, f]));
  const known = () => ((u.flags ?? []).length ? ` Options: ${(u.flags ?? []).map((f) => `--${f.name}`).join(", ")}.` : "");

  for (let i = 0; i < tokens.length; i++) {
    const t = tokens[i]!;
    if (t === "--") {
      positional.push(...tokens.slice(i + 1));
      break;
    }
    if (!isFlag(t)) {
      positional.push(t);
      continue;
    }
    const long = t.startsWith("--");
    const [key, inline] = long ? (t.slice(2).split(/=(.*)/s) as [string, string | undefined]) : [t.slice(1), undefined];
    const flag = long ? byName.get(key) : byShort.get(key);
    if (!flag) throw new UsageError(`fontego ${u.name} has no option ${t}.${known()}`);
    if (flag.type === "boolean") {
      if (inline !== undefined) throw new UsageError(`--${flag.name} takes no value.`);
      flags[flag.name] = true;
      continue;
    }
    const value = inline ?? tokens[++i];
    if (value === undefined) throw new UsageError(`--${flag.name} needs a value: ${usageLine(u)}`);
    if (flag.type === "number") {
      const n = Number(value);
      if (!Number.isFinite(n)) throw new UsageError(`--${flag.name} needs a number, not "${value}".`);
      flags[flag.name] = n;
    } else flags[flag.name] = value;
  }

  const specs = u.args ?? [];
  const last = specs.at(-1);
  if (last?.rest && positional.length > specs.length) positional.splice(specs.length - 1, Infinity, positional.slice(specs.length - 1).join(" "));
  // An argument that takes a list takes every word from its place on
  const lists: Record<string, string[]> = {};
  if (last?.list && positional.length >= specs.length) lists[last.name] = positional.splice(specs.length - 1, Infinity);
  if (positional.length > specs.length) throw new UsageError(`Too many arguments: ${usageLine(u)}`);
  const args: Record<string, string> = {};
  const missing: string[] = [];
  specs.forEach((a, i) => {
    const v = positional[i];
    if (v !== undefined) args[a.name] = v;
    else if (!a.optional && !(a.name in lists)) missing.push(a.name);
  });
  if (missing.length && !opts.allowMissing) throw new UsageError(usageLine(u));
  return { args, flags, ...(Object.keys(lists).length ? { lists } : {}), ...(missing.length ? { missing } : {}) };
}
