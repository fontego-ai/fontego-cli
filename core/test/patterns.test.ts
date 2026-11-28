// Path patterns: the server and every client must agree on which paths a workspace protects or rejects.

import { describe, expect, test } from "bun:test";
import { matchPath, pathPatternError, patternReachesBelow } from "../src/paths.ts";

describe("path patterns", () => {
  test("whole paths from the top; ** for any number of folders, none included", () => {
    expect(matchPath("**/AGENTS.md", "AGENTS.md")).toBe(true);
    expect(matchPath("**/AGENTS.md", "docs/team/AGENTS.md")).toBe(true);
    expect(matchPath("**/AGENTS.md", "docs/AGENTS.md.bak")).toBe(false);
    expect(matchPath("AGENTS.md", "docs/AGENTS.md")).toBe(false);
    expect(matchPath(".claude/**", ".claude/skills/a/SKILL.md")).toBe(true);
    expect(matchPath(".claude/**", "notes/.claude/x")).toBe(false);
    expect(matchPath("**/.claude/**", "notes/.claude/x")).toBe(true);
    expect(matchPath("a/**/b.md", "a/b.md")).toBe(true);
    expect(matchPath("a/**/b.md", "a/x/y/b.md")).toBe(true);
  });

  test("* and ? stay within one name", () => {
    expect(matchPath("**/.claude/settings*.json", ".claude/settings.local.json")).toBe(true);
    expect(matchPath("**/.claude/settings*.json", ".claude/settings/x.json")).toBe(false);
    expect(matchPath("notes/?.md", "notes/a.md")).toBe(true);
    expect(matchPath("notes/?.md", "notes/ab.md")).toBe(false);
    expect(matchPath("notes/a.md", "notes/a+md")).toBe(false); // the dot is a dot
  });

  test("case doesn't count, as on macOS and Windows", () => {
    expect(matchPath("**/AGENTS.md", "docs/Agents.md")).toBe(true);
    expect(matchPath("**/.mcp.json", ".MCP.json")).toBe(true);
  });

  test("a symlink is checked for what it would bring in below it", () => {
    expect(patternReachesBelow("**/.claude/settings*.json", ".claude")).toBe(true);
    expect(patternReachesBelow("**/.claude/settings*.json", "notes/.claude")).toBe(true);
    expect(patternReachesBelow("**/.claude/settings*.json", "notes")).toBe(false);
    expect(patternReachesBelow("**/AGENTS.md", "notes")).toBe(false);
    expect(patternReachesBelow(".opencode/plugins/**", ".opencode")).toBe(true);
    expect(patternReachesBelow(".opencode/plugins/**", ".opencode/plugins")).toBe(true);
  });

  test("bad patterns say why", () => {
    for (const bad of ["", "/AGENTS.md", "docs/", "a//b", "../x", "a/**b", "a\\b"]) expect(pathPatternError(bad)).not.toBeNull();
    expect(pathPatternError("**/.claude/settings*.json")).toBeNull();
  });
});

describe("patterns, as the file systems that sync a path read it (2026-11-28)", () => {
  test("a name another file system opens as a protected or rejected one matches its pattern", () => {
    // Windows upcases ı to I; HFS+ skips invisible code points; Windows drops trailing dots and reads a stream after ':'
    expect(matchPath("**/.github/instructions/**", ".github/ınstructions/a.md")).toBe(true);
    expect(matchPath("**/.claude/settings*.json", ".claude/settıngs.json")).toBe(true);
    expect(matchPath("**/.claude/settings*.json", ".cl\u200caude/settings.json")).toBe(true);
    expect(matchPath("**/AGENTS.md", "docs/AGENTS.md.")).toBe(true);
    expect(matchPath("**/.mcp.json", ".mcp.json:x")).toBe(true);
    // What is only like them stays apart
    expect(matchPath("**/.claude/settings*.json", ".claudex/settings.json")).toBe(false);
    expect(matchPath("**/AGENTS.md", "docs/AGENTS.mdx")).toBe(false);
  });

  test("no pattern takes long, whatever a workspace's admin writes (one froze the server 17 s)", () => {
    const t0 = performance.now();
    expect(matchPath("*a*a*a*a*a*a*a*a*a*a*ab", "a".repeat(255))).toBe(false);
    expect(matchPath("**/**/**/**/**/**/**/**/x/**/y", Array(500).fill("d").join("/"))).toBe(false);
    expect(matchPath("?*?*?*?*?*?*?*?*?*?*?*?*?*?*?*?*?*?*?*?*?*?*?*?*?*?*?*?*?*?*?*?*?*?*?*?*?*?*?*?*?*?*?*?*?*?*?*?*?*?*b", "a".repeat(255))).toBe(false);
    expect(performance.now() - t0).toBeLessThan(100);
  });

  test("* and ? still mean what they did", () => {
    expect(matchPath("a*b*c", "abc")).toBe(true);
    expect(matchPath("a*b*c", "axxbyyc")).toBe(true);
    expect(matchPath("a*b*c", "acb")).toBe(false);
    expect(matchPath("*.md", ".md")).toBe(true);
    expect(matchPath("a*a", "a")).toBe(false);
    expect(matchPath("?*", "")).toBe(false);
    expect(matchPath("**", "any/depth/at/all")).toBe(true);
    expect(matchPath("x/**", "x")).toBe(true);
  });
});
