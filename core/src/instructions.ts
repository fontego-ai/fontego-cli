// A workspace's instructions for agents: the files its admins name for any agent to read before it works there (an
// AGENTS.md, a guide), in the order to read them. Fontego knows nothing of what they say; it keeps the list, gives it
// with the workspace, and protects every file on it, so only the workspace's admins can write what agents are told.
// No dependencies but the path rules, so the web app can use it too.

import { normalizePath, PathError } from "./paths.ts";

/** How many files a workspace can name as its instructions for agents. */
export const MAX_INSTRUCTIONS = 5;

/**
 * The list as it is kept: each a workspace path (normalizePath), repeats gone, the order kept, at most
 * MAX_INSTRUCTIONS. Text is split by commas or new lines (what the CLI sends); empty is none. The first problem when
 * one can't be on it: a path that isn't one, or one with `*` or `?`, which would read as a pattern where a file is
 * meant.
 */
export function normalizeInstructions(value: readonly string[] | string): { paths: string[] } | { problem: string } {
  const items = (typeof value === "string" ? value.split(/[,\n]/) : value).map((p) => p.trim()).filter((p) => p !== "");
  const paths: string[] = [];
  for (const item of items) {
    let path: string;
    try {
      path = normalizePath(item);
    } catch (e) {
      if (e instanceof PathError) return { problem: `"${item}": ${e.message}` };
      throw e;
    }
    if (/[*?]/.test(path)) return { problem: `"${item}" names a pattern; name each file by its path` };
    if (!paths.some((p) => p.toLowerCase() === path.toLowerCase())) paths.push(path);
  }
  if (paths.length > MAX_INSTRUCTIONS) return { problem: `${paths.length} files; a workspace names ${MAX_INSTRUCTIONS} at most` };
  return { paths };
}
