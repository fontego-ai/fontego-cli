// The package managers' files for a release (scripts/packages.ts): each executable with its own hash, where each
// package manager expects it. The release workflow then tries them with Homebrew, Scoop and winget themselves.

import { describe, expect, test } from "bun:test";
import { homebrewFormula, parseSums, REPOSITORY, scoopManifest, wingetManifests } from "../../scripts/packages.ts";
import { releaseFile, TARGETS } from "../../scripts/targets.ts";

/** A made-up hash for each file, different for each */
const hashOf = (file: string) => new Bun.CryptoHasher("sha256").update(file).digest("hex");
const SUMS = TARGETS.map(releaseFile)
  .map((f) => `${hashOf(f)}  ${f}`)
  .join("\n");
const sums = parseSums(SUMS + "\n");
const url = (version: string, file: string) => `${REPOSITORY}/releases/download/v${version}/${file}`;

describe("SHA256SUMS", () => {
  test("is read as sha256sum writes it, also in binary mode", () => {
    expect(sums.get("fontego-linux-x64")).toBe(hashOf("fontego-linux-x64"));
    expect(parseSums(SUMS.replaceAll("  ", " *")).get("fontego-windows-x64.exe")).toBe(hashOf("fontego-windows-x64.exe"));
  });

  test("must have every executable, and nothing that isn't a hash and a name", () => {
    expect(() => parseSums(SUMS.split("\n").slice(1).join("\n"))).toThrow("no hash for fontego-linux-x64");
    expect(() => parseSums(SUMS + "\nnot a line")).toThrow("isn't a hash and a file name");
    expect(() => parseSums(SUMS.replace(/^[0-9a-f]{64}/, "abc"))).toThrow("isn't a hash and a file name");
  });
});

describe("the Homebrew formula", () => {
  const rb = homebrewFormula("1.2.3", sums);

  test("has each Mac and Linux executable with its own hash, in its own block", () => {
    const blocks = { "fontego-darwin-arm64": ["on_macos", "on_arm"], "fontego-darwin-x64": ["on_macos", "on_intel"], "fontego-linux-arm64": ["on_linux", "on_arm"], "fontego-linux-x64": ["on_linux", "on_intel"] };
    for (const [file, [os, cpu]] of Object.entries(blocks)) {
      const at = rb.indexOf(`url "${url("1.2.3", file)}"`);
      expect(at).toBeGreaterThan(0);
      expect(rb.slice(at).split("\n")[1]!.trim()).toBe(`sha256 "${hashOf(file)}"`);
      const before = rb.slice(0, at);
      expect(before.lastIndexOf(os!)).toBeGreaterThan(Math.max(before.lastIndexOf(os === "on_macos" ? "on_linux" : "on_macos"), -1));
      expect(before.lastIndexOf(cpu!)).toBeGreaterThan(before.lastIndexOf(cpu === "on_arm" ? "on_intel" : "on_arm"));
    }
    expect(rb).not.toContain("windows");
  });

  test("installs it as fontego, and its test asks the command its version", () => {
    expect(rb).toContain('bin.install Dir["fontego-*"].fetch(0) => "fontego"');
    expect(rb).toContain('shell_output("#{bin}/fontego --version")');
    // Homebrew reads the version from the URLs: written again, its audit fails.
    expect(rb).not.toMatch(/^\s*version /m);
  });

  test("takes only a version", () => {
    expect(() => homebrewFormula("v1.2.3", sums)).toThrow("Not a version");
    expect(() => homebrewFormula('1.2.3" ; system "x', sums)).toThrow("Not a version");
  });
});

describe("the Scoop manifest", () => {
  const m = JSON.parse(scoopManifest("1.2.3", sums));

  test("has the Windows executable, saved as fontego.exe, with its hash", () => {
    expect(m.version).toBe("1.2.3");
    expect(m.architecture["64bit"]).toEqual({ url: `${url("1.2.3", "fontego-windows-x64.exe")}#/fontego.exe`, hash: hashOf("fontego-windows-x64.exe") });
    expect(m.bin).toBe("fontego.exe");
  });

  test("follows the releases by itself: checkver finds the next, autoupdate makes its URL and takes its hash", () => {
    expect(m.checkver).toEqual({ github: REPOSITORY });
    expect(m.autoupdate.architecture["64bit"].url.replace("$version", "1.2.3")).toBe(m.architecture["64bit"].url);
    expect(m.autoupdate.hash).toEqual({ url: "$baseurl/SHA256SUMS" });
  });
});

describe("the winget manifests", () => {
  const files = wingetManifests("1.2.3", sums, "2026-12-07");
  const dir = "manifests/f/Fontego/CLI/1.2.3";
  const read = (name: string) => Bun.YAML.parse(files[`${dir}/${name}`]!) as Record<string, any>;

  test("are the three files of one version, where winget-pkgs keeps them, each with its schema", () => {
    expect(Object.keys(files).sort()).toEqual([`${dir}/Fontego.CLI.installer.yaml`, `${dir}/Fontego.CLI.locale.en-US.yaml`, `${dir}/Fontego.CLI.yaml`]);
    for (const [path, text] of Object.entries(files)) {
      const type = path.endsWith(".installer.yaml") ? "installer" : path.endsWith(".locale.en-US.yaml") ? "defaultLocale" : "version";
      expect(text.split("\n")[0]).toBe(`# yaml-language-server: $schema=https://aka.ms/winget-manifest.${type}.1.28.0.schema.json`);
      const m = Bun.YAML.parse(text) as Record<string, unknown>;
      expect(m).toMatchObject({ PackageIdentifier: "Fontego.CLI", PackageVersion: "1.2.3", ManifestType: type, ManifestVersion: "1.28.0" });
    }
  });

  test("install the Windows executable as the portable command fontego", () => {
    const m = read("Fontego.CLI.installer.yaml");
    expect(m).toMatchObject({ InstallerType: "portable", Commands: ["fontego"], ReleaseDate: "2026-12-07" });
    expect(m.Installers).toEqual([{ Architecture: "x64", InstallerUrl: url("1.2.3", "fontego-windows-x64.exe"), InstallerSha256: hashOf("fontego-windows-x64.exe").toUpperCase() }]);
    expect(Bun.YAML.parse(wingetManifests("1.2.3", sums)[`${dir}/Fontego.CLI.installer.yaml`]!)).not.toHaveProperty("ReleaseDate");
    expect(() => wingetManifests("1.2.3", sums, "7 Dec")).toThrow("Not a date");
  });

  test("say what it is, under its license, with texts YAML reads back whole", () => {
    const m = read("Fontego.CLI.locale.en-US.yaml");
    expect(m).toMatchObject({ PackageLocale: "en-US", Publisher: "Fontego", PackageName: "Fontego CLI", Moniker: "fontego", License: "Apache-2.0" });
    expect(m.Description).toContain("agent collaboration tool: sign in,");
    expect(m.ReleaseNotesUrl).toBe(`${REPOSITORY}/releases/tag/v1.2.3`);
    expect(m.ShortDescription.length).toBeLessThanOrEqual(256);
    for (const tag of m.Tags) expect(tag).toMatch(/^[a-z0-9-]{1,40}$/);
  });
});
