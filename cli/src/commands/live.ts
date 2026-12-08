// `fontego events`: what happens in your workspaces, as it happens. The same stream the web app listens to (GET
// /v1/events): commits, who is in each workspace when that changes, changes in the workspaces you see and in the lines
// of their top folders. It connects again by itself when the line drops; a script or an agent can wait on it for the
// next change.

import { localTime, type ClosedEvent, type CommitEvent, type ConversationEvent, type FoldersEvent, type HistoryEvent, type PresenceEntry, type PresenceEvent, type ReadyEvent, type WorkspacesEvent } from "@fontego/core";
import { ClientError } from "../client.ts";
import type { Builtin } from "./command.ts";

const who = (e: { user: { name: string; email: string }; agent: string | null }) => {
  const name = e.user.name || e.user.email;
  return e.agent ? `${name}'s agent (${e.agent})` : name;
};

const here = (list: PresenceEntry[]) => list.map((e) => `${who(e)}, ${e.doing}`).join("; ");

/** One line for a person, without the time. */
export function describeEvent(type: string, data: unknown): string | null {
  if (type === "ready") {
    const r = data as Omit<ReadyEvent, "type">;
    // Everyone, you too: what you write, or say with fontego here, shows you around
    const people = new Set(r.presence.map((e) => `${e.user.id} ${e.agent ?? ""}`)).size;
    return `connected; ${people === 0 ? "nobody is around" : `${people} around in your workspaces (fontego who lists them)`}`;
  }
  if (type === "commit") {
    const c = data as CommitEvent;
    const name = c.author.name || c.author.email;
    const by = c.agent ? `${name}'s agent (${c.agent})` : name;
    return `${c.workspace}  ${by}: ${c.message} (${c.changes.length} ${c.changes.length === 1 ? "file" : "files"})`;
  }
  if (type === "presence") {
    const p = data as PresenceEvent;
    return `${p.workspace}  ${p.here.length ? `here now: ${here(p.here)}` : "nobody here now"}`;
  }
  if (type === "workspaces") {
    const w = data as WorkspacesEvent;
    return `your workspaces changed${w.workspace ? ` (${w.workspace})` : ""}: fontego workspaces`;
  }
  if (type === "folders") {
    const f = data as FoldersEvent;
    return `${f.workspace}  what goes in its top folders changed: fontego workspace folders ${f.workspace}`;
  }
  if (type === "conversation") {
    const c = data as ConversationEvent;
    const what = { started: "was opened", message: `got message ${c.messageCount}`, closed: "was closed", reopened: "was opened again", deleted: "was deleted" }[c.change] ?? "changed";
    return `${c.workspace}  conversation ${c.id} (${c.title}) ${what}${c.change === "deleted" ? "" : `: fontego conversations show ${c.workspace} ${c.id}`}`;
  }
  if (type === "history") {
    const h = data as HistoryEvent;
    const paths = `${h.paths.slice(0, 3).join(", ")}${h.paths.length > 3 ? ` and ${h.paths.length - 3} more` : ""}`;
    const what = {
      running: `a server admin is taking ${paths} out of its whole history; writes wait until it ends`,
      freeing: `${paths} went from its history; freeing the space`,
      done: `${paths} went from its whole history: its commits have new ids, and copies here keep their files of it, unsent`,
      failed: `taking ${paths} out of its history failed; nothing changed`,
      undoing: `a server admin is putting ${paths} back in its history; writes wait until it ends`,
      undone: `${paths} is back in its history`,
    }[h.status] ?? "its history changed";
    return `${h.workspace}  ${what}`;
  }
  // These two say only what to read again
  if (type === "preferences") return "your preferences changed: fontego preferences";
  if (type === "people") return "an account changed (someone new, a name, an email, a photo...): fontego people";
  if (type === "closed") return (data as Omit<ClosedEvent, "type">).message;
  return null;
}

export const liveCommands: Builtin[] = [
  {
    name: "events",
    summary: "What happens in your workspaces as it happens: changes, who is in each, conversations and your list; Ctrl+C to stop",
    group: "Live",
    async run(rc) {
      const conn = await rc.connect();
      const client = conn.client;
      const abort = new AbortController();
      let stopped = false;
      const stop = () => {
        stopped = true;
        abort.abort();
        process.exit(0);
      };
      process.on("SIGINT", stop);
      process.on("SIGTERM", stop);
      // With --json, stdout carries only events, one JSON object per line; what fontego itself says goes to stderr.
      const say = (line: string) => (rc.json ? console.error(line) : console.log(`${localTime()}  ${line}`));
      if (!rc.json) say(`listening on ${conn.label}; Ctrl+C to stop`);
      let backoff = 1000;
      for (;;) {
        const opened = Date.now();
        let closed: ClosedEvent | null = null;
        try {
          await client.personEvents((type, data) => {
            if (type === "closed") closed = { type, ...(data as Omit<ClosedEvent, "type">) };
            if (rc.json) return console.log(JSON.stringify({ type, ...(data as object) }));
            const line = describeEvent(type, data);
            if (line) say(line);
          }, abort.signal);
          if (stopped) return;
          // Too many streams of this person: coming back would close another one, so it ends here and says why.
          if (closed) {
            const c = closed as ClosedEvent;
            throw new ClientError(429, c.reason, c.message, "Close the tabs or fontego events you don't use, then run it again.");
          }
          say("the server closed the stream");
        } catch (e) {
          if (stopped) return;
          // Signed out, or refused: that doesn't fix itself, so it ends here with what to do.
          if (e instanceof ClientError && e.status >= 400 && e.status < 500) throw e;
          say((e as Error).message);
        }
        // The wait starts over only after a stream that lasted: one cut again and again waits longer each time.
        if (Date.now() - opened > 60_000) backoff = 1000;
        const wait = Math.round(backoff * (0.75 + Math.random() / 2));
        say(`connecting again in ${Math.max(1, Math.round(wait / 1000))} s`);
        await new Promise((r) => setTimeout(r, wait));
        backoff = Math.min(backoff * 2, 30_000);
      }
    },
  },
];
