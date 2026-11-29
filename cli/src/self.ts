// This very fontego, as another program runs it: for one keychain operation in a process of its own (config.ts), and
// for the agents' MCP set-up (mcp/configs.ts).

import { join } from "node:path";

/**
 * What Bun is given to run fontego from its source as the executable runs: with nothing of the folder it runs in, no
 * bunfig.toml and no .env files (scripts/build.ts). An agent runs it in folders whose files other people write.
 */
export const BUN_ALONE = ["--no-env-file", `--config=${process.platform === "win32" ? "NUL" : "/dev/null"}`];

/** Whether this is a compiled fontego, whose modules live in Bun's own file system, rather than the source run by Bun */
export const compiled = /^\/\$bunfs\/|~BUN/.test(import.meta.path);

/** This fontego as a command: the executable, or Bun with the source's main.ts, as the executable would run. */
export const thisFontego = (): string[] => (compiled ? [process.execPath] : [process.execPath, ...BUN_ALONE, join(import.meta.dir, "main.ts")]);
