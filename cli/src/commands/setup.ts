// `fontego setup`: teaches the coding agents of this machine to use fontego, with one short user-level skill (the
// open Agent Skills format) in the folders they read. The skill only says when to reach for fontego and to run
// `fontego help --agent`, which knows this CLI's version and the commands of the Fontego in use; so it stays right
// when either changes, and setup never needs to run again for that.

/// <reference path="../skills/text.d.ts" />

import { existsSync, lstatSync, mkdirSync, readFileSync, renameSync, rmdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { AGENTS, homeOf, installed, skillsFolders, type SkillsFolder } from "../agents.ts";
import type { Builtin } from "./command.ts";
import SKILL_SOURCE from "../skills/fontego/SKILL.md" with { type: "text" };

export const SKILL_NAME = "fontego";
/** Marks a skill setup wrote, so it never overwrites or removes someone else's `fontego` skill */
const MARK = "<!-- Written by `fontego setup`: run it again to rewrite this file, or `fontego setup --remove`. -->";

/**
 * The skill, as setup writes it: its source, `skills/fontego/SKILL.md`, with the mark after the front matter. That
 * file is also the skill of Fontego's plugin for agents (fontego-ai/fontego-plugin), which copies it from each
 * fontego-cli release: change the skill in that file, and only there.
 */
export const SKILL = SKILL_SOURCE.replace(/^(---\n[\s\S]*?\n---\n)\n/, `$1\n${MARK}\n\n`);

type Status = "written" | "unchanged" | "removed" | "absent" | "kept";

interface Result {
  path: string;
  agents: string[];
  status: Status;
  reason?: string;
}

/** A `fontego` skill in this folder that setup didn't write (or a link to one): never touched. */
function foreign(skillDir: string): string | null {
  const st = lstatSync(skillDir, { throwIfNoEntry: false });
  if (!st) return null;
  if (st.isSymbolicLink()) return "it is a link to another folder";
  const file = join(skillDir, "SKILL.md");
  if (!existsSync(file)) return "there is already a folder named fontego there";
  return readFileSync(file, "utf8").includes(MARK) ? null : "there is already a fontego skill there that setup didn't write";
}

function install(f: SkillsFolder, names: string[]): Result {
  const dir = join(f.dir, SKILL_NAME);
  const file = join(dir, "SKILL.md");
  const base = { path: file, agents: names };
  const other = foreign(dir);
  if (other) return { ...base, status: "kept", reason: `${other}: move it away and run fontego setup again` };
  if (existsSync(file) && readFileSync(file, "utf8") === SKILL) return { ...base, status: "unchanged" };
  mkdirSync(dir, { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  writeFileSync(tmp, SKILL);
  renameSync(tmp, file);
  return { ...base, status: "written" };
}

function remove(f: SkillsFolder, names: string[]): Result {
  const dir = join(f.dir, SKILL_NAME);
  const file = join(dir, "SKILL.md");
  const base = { path: file, agents: names };
  if (!lstatSync(dir, { throwIfNoEntry: false })) return { ...base, status: "absent" };
  const other = foreign(dir);
  if (other) return { ...base, status: "kept", reason: other };
  rmSync(file);
  // Only the folder setup made: if someone added files next to the skill, they stay.
  try {
    rmdirSync(dir);
  } catch {}
  return { ...base, status: "removed" };
}

/** Whether setup's skill is in at least one of the folders the agents here read (for the hint after login). */
export function skillInstalled(env = process.env): boolean {
  return skillsFolders(env).some((f) => {
    const file = join(f.dir, SKILL_NAME, "SKILL.md");
    return existsSync(file) && readFileSync(file, "utf8").includes(MARK);
  });
}

const tilde = (p: string, home: string) => (p.startsWith(home + "/") ? `~${p.slice(home.length)}` : p);

export const setupCommands: Builtin[] = [
  {
    name: "setup",
    summary: "Teach the AI agents on this machine to use fontego: a short skill in the folders they read",
    group: "This machine",
    flags: [
      { name: "remove", type: "boolean", description: "Take the skill away again" },
      { name: "print", type: "boolean", description: "Print the skill (SKILL.md) instead, to put it somewhere else" },
    ],
    async run({ parsed, json, print }) {
      if (parsed.flags.print === true) return void process.stdout.write(SKILL);
      const removing = parsed.flags.remove === true;
      const home = homeOf();
      const here = AGENTS.filter((a) => installed(a));
      const results: Result[] = [];
      for (const f of skillsFolders()) {
        const names = f.agents.filter((a) => here.includes(a)).map((a) => a.name);
        // Removing looks everywhere; installing writes only where an agent here will read it.
        if (removing) results.push(remove(f, f.agents.map((a) => a.name)));
        else if (names.length) results.push(install(f, names));
      }
      const missing = AGENTS.filter((a) => !here.includes(a)).map((a) => a.name);
      const data = { ok: true, skill: SKILL_NAME, action: removing ? "remove" : "install", results, ...(removing ? {} : { missing }) };
      print(data, () => {
        const w = Math.max(0, ...results.map((r) => tilde(r.path, home).length)) + 2;
        const line = (r: Result) => `  ${tilde(r.path, home).padEnd(w)}${r.status === "kept" ? `kept: ${r.reason}` : r.status}${removing ? "" : ` (${r.agents.join(", ")})`}`;
        if (removing) {
          const shown = results.filter((r) => r.status !== "absent");
          return shown.length ? ["The fontego skill:", ...shown.map(line)].join("\n") : "The fontego skill wasn't installed for any agent here.";
        }
        if (!results.length) {
          return [
            "No AI agent found on this machine (looked for " + AGENTS.map((a) => a.name).join(", ") + ").",
            "Install one and run fontego setup again, or put the skill where yours reads it: fontego setup --print",
          ].join("\n");
        }
        return [
          "The fontego skill, for the agents on this machine:",
          ...results.map(line),
          "",
          "It tells them to run fontego help --agent, which follows this CLI and your Fontego, so it doesn't go stale.",
          "To give them Fontego's tools by MCP too, with this machine's session: fontego mcp add",
          ...(missing.length ? [`Not found here: ${missing.join(", ")}. If you install one later, run fontego setup again.`] : []),
          "Undo: fontego setup --remove",
        ].join("\n");
      });
    },
  },
];
