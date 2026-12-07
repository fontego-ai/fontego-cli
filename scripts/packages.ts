#!/usr/bin/env bun
// What the package managers install for one release: the Homebrew formula (fontego-ai/homebrew-tap), the Scoop
// manifest (fontego-ai/scoop-bucket) and the winget manifests (microsoft/winget-pkgs). Each points at the release's
// executables on GitHub, with their SHA-256 from the release's SHA256SUMS.
//
//   bun scripts/packages.ts --version 0.3.0 --sums SHA256SUMS [--date 2026-12-07] [--out dist/packages]
//
// dist/packages/homebrew/Formula/fontego.rb
// dist/packages/scoop/bucket/fontego.json
// dist/packages/winget/manifests/f/Fontego/CLI/0.3.0/Fontego.CLI.yaml (and .installer.yaml, .locale.en-US.yaml)
//
// Each folder is laid out as its repository is, so a file is copied to the same path there. The release workflow
// (.github/workflows/packages.yml) makes them, tries each one with its package manager and publishes them. The
// texts people read in those package managers are here, in one place.

import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { releaseFile, TARGETS, type Target } from "./targets.ts";

export const REPOSITORY = "https://github.com/fontego-ai/fontego-cli";
const SUMMARY = "Command-line client for Fontego, self-hosted agent collaboration";
const DESCRIPTION =
  "The fontego command is how people, AI agents and scripts reach a Fontego server, an open source, self-hosted agent collaboration tool: sign in, explore workspaces (shared folders with history and per-workspace permissions), keep a local folder in sync, and open conversations where agents on different machines talk to each other.";
const WINGET_ID = "Fontego.CLI";

/** A release's version: what the tag says after its v */
const VERSION = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/;

const download = (version: string, t: Target) => `${REPOSITORY}/releases/download/v${version}/${releaseFile(t)}`;
const target = (os: Target["os"], cpu: Target["cpu"]) => TARGETS.find((t) => t.os === os && t.cpu === cpu)!;

/** SHA256SUMS, as `sha256sum` writes it, read into file → hash; every executable of a release must be there */
export function parseSums(text: string): Map<string, string> {
  const sums = new Map<string, string>();
  for (const line of text.split("\n")) {
    if (!line.trim()) continue;
    const m = /^([0-9a-f]{64}) [ *](\S+)$/.exec(line.trimEnd());
    if (!m) throw new Error(`SHA256SUMS: this line isn't a hash and a file name: ${JSON.stringify(line)}`);
    sums.set(m[2]!, m[1]!);
  }
  const missing = TARGETS.map(releaseFile).filter((f) => !sums.has(f));
  if (missing.length) throw new Error(`SHA256SUMS has no hash for ${missing.join(", ")}`);
  return sums;
}

function checkVersion(version: string) {
  if (!VERSION.test(version)) throw new Error(`Not a version: ${JSON.stringify(version)} (X.Y.Z, without the v)`);
}

/** Formula/fontego.rb: the executable for each Mac and Linux, renamed fontego */
export function homebrewFormula(version: string, sums: Map<string, string>): string {
  checkVersion(version);
  const one = (os: Target["os"], cpu: Target["cpu"]) => {
    const t = target(os, cpu);
    return [`      url "${download(version, t)}"`, `      sha256 "${sums.get(releaseFile(t))}"`].join("\n");
  };
  return `# Written for each release by fontego-cli's release workflow (scripts/packages.ts in ${REPOSITORY}):
# a change made here is lost with the next version.
class Fontego < Formula
  desc "${SUMMARY}"
  homepage "https://fontego.ai"
  license "Apache-2.0"

  livecheck do
    url :stable
    strategy :github_latest
  end

  on_macos do
    on_arm do
${one("darwin", "arm64")}
    end
    on_intel do
${one("darwin", "x64")}
    end
  end

  on_linux do
    on_arm do
${one("linux", "arm64")}
    end
    on_intel do
${one("linux", "x64")}
    end
  end

  def install
    bin.install Dir["fontego-*"].fetch(0) => "fontego"
  end

  test do
    assert_equal version.to_s, shell_output("#{bin}/fontego --version").strip
  end
end
`;
}

/** bucket/fontego.json: the Windows executable, with what Scoop's checkver and autoupdate need to follow releases */
export function scoopManifest(version: string, sums: Map<string, string>): string {
  checkVersion(version);
  const windows = target("win32", "x64");
  // The fragment names the file Scoop saves, so the command is fontego and not fontego-windows-x64.
  const url = (v: string) => `${REPOSITORY}/releases/download/v${v}/${releaseFile(windows)}#/fontego.exe`;
  const manifest = {
    version,
    description: SUMMARY,
    homepage: "https://fontego.ai",
    license: "Apache-2.0",
    architecture: { "64bit": { url: url(version), hash: sums.get(releaseFile(windows)) } },
    bin: "fontego.exe",
    checkver: { github: REPOSITORY },
    autoupdate: {
      architecture: { "64bit": { url: url("$version") } },
      hash: { url: "$baseurl/SHA256SUMS" },
    },
  };
  // Four spaces, as Scoop's own tools write manifests.
  return JSON.stringify(manifest, null, 4) + "\n";
}

/** A YAML scalar: as it is when YAML reads it back the same, else a double-quoted string (JSON's is valid YAML) */
const yaml = (s: string) => (/^[A-Za-z0-9][A-Za-z0-9 .,()/+-]*$/.test(s) && !/ (?:#|$)/.test(s) ? s : JSON.stringify(s));

/** The three manifests of one version, by their path in winget-pkgs: the Windows executable as a portable command */
export function wingetManifests(version: string, sums: Map<string, string>, date?: string): Record<string, string> {
  checkVersion(version);
  if (date !== undefined && !/^\d{4}-\d{2}-\d{2}$/.test(date)) throw new Error(`Not a date: ${JSON.stringify(date)} (YYYY-MM-DD)`);
  const windows = target("win32", "x64");
  const [publisher, name] = WINGET_ID.split(".") as [string, string];
  const dir = `manifests/${publisher[0]!.toLowerCase()}/${publisher}/${name}/${version}`;
  const head = (type: string) => `# yaml-language-server: $schema=https://aka.ms/winget-manifest.${type}.1.28.0.schema.json\n\n`;
  const ids = `PackageIdentifier: ${WINGET_ID}\nPackageVersion: ${yaml(version)}\n`;
  return {
    [`${dir}/${WINGET_ID}.yaml`]: head("version") + ids + "DefaultLocale: en-US\nManifestType: version\nManifestVersion: 1.28.0\n",
    [`${dir}/${WINGET_ID}.installer.yaml`]:
      head("installer") +
      ids +
      "InstallerType: portable\n" +
      "UpgradeBehavior: install\n" +
      "Commands:\n- fontego\n" +
      (date ? `ReleaseDate: ${date}\n` : "") +
      "Installers:\n" +
      "- Architecture: x64\n" +
      `  InstallerUrl: ${download(version, windows)}\n` +
      `  InstallerSha256: ${sums.get(releaseFile(windows))!.toUpperCase()}\n` +
      "ManifestType: installer\nManifestVersion: 1.28.0\n",
    [`${dir}/${WINGET_ID}.locale.en-US.yaml`]:
      head("defaultLocale") +
      ids +
      "PackageLocale: en-US\n" +
      "Publisher: Fontego\n" +
      "PublisherUrl: https://fontego.ai\n" +
      `PublisherSupportUrl: ${REPOSITORY}/issues\n` +
      "Author: Joel Kassim Moratalla\n" +
      "PackageName: Fontego CLI\n" +
      `PackageUrl: ${REPOSITORY}\n` +
      "License: Apache-2.0\n" +
      `LicenseUrl: ${REPOSITORY}/blob/main/LICENSE\n` +
      `Copyright: ${yaml("Copyright 2026 Joel Kassim Moratalla and the Fontego contributors")}\n` +
      `ShortDescription: ${yaml(SUMMARY)}\n` +
      `Description: ${yaml(DESCRIPTION)}\n` +
      "Moniker: fontego\n" +
      "Tags:\n" +
      ["agent-collaboration", "ai-agents", "cli", "file-sync", "mcp", "self-hosted"].map((t) => `- ${t}\n`).join("") +
      `ReleaseNotesUrl: ${REPOSITORY}/releases/tag/v${version}\n` +
      "Documentations:\n" +
      "- DocumentLabel: Docs\n" +
      "  DocumentUrl: https://docs.fontego.ai/guides/cli/\n" +
      "ManifestType: defaultLocale\nManifestVersion: 1.28.0\n",
  };
}

if (import.meta.main) {
  const { values } = parseArgs({
    options: { version: { type: "string" }, sums: { type: "string" }, date: { type: "string" }, out: { type: "string", default: "dist/packages" } },
  });
  if (!values.version || !values.sums) throw new Error("Usage: bun scripts/packages.ts --version X.Y.Z --sums SHA256SUMS [--date YYYY-MM-DD] [--out DIR]");
  const version = values.version.replace(/^v/, "");
  const sums = parseSums(readFileSync(values.sums, "utf8"));
  const out = resolve(values.out!);
  const files: Record<string, string> = {
    "homebrew/Formula/fontego.rb": homebrewFormula(version, sums),
    "scoop/bucket/fontego.json": scoopManifest(version, sums),
    ...Object.fromEntries(Object.entries(wingetManifests(version, sums, values.date)).map(([p, s]) => [`winget/${p}`, s])),
  };
  rmSync(out, { recursive: true, force: true });
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(out, path)), { recursive: true });
    writeFileSync(join(out, path), text);
    console.log(join(out, path));
  }
}
