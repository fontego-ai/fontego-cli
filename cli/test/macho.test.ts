// The macOS executables of a release: arm64 signed ad hoc by Bun, x64 without the runtime's signature, which no longer
// matches it (scripts/macho.ts). Built from this machine, whatever it is: Bun cross-compiles. With FONTEGO_DIST (see
// build.test.ts), the ones of that build. On a Mac, macOS itself checks the one for it.

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { readFileSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";
import { badPages, codeSignature, stripSignature } from "../../scripts/macho.ts";
import { tempDir } from "./server.ts";

const ROOT = resolve(import.meta.dir, "../..");

/** A Mach-O with only what stripSignature reads: a __LINKEDIT segment that ends with a code signature. */
function fakeMacho(): Buffer {
  const lcs = 72 + 16 + 24;
  const linkedit = 32 + lcs;
  const data = Buffer.from("symbols.");
  // The signature: a superblob holding one CodeDirectory, signed ad hoc
  const superblob = Buffer.alloc(36);
  superblob.writeUInt32BE(0xfade0cc0, 0);
  superblob.writeUInt32BE(36, 4);
  superblob.writeUInt32BE(1, 8); // one blob: type 0, at 20
  superblob.writeUInt32BE(0, 12);
  superblob.writeUInt32BE(20, 16);
  superblob.writeUInt32BE(0xfade0c02, 20);
  superblob.writeUInt32BE(16, 24);
  superblob.writeUInt32BE(0x20400, 28);
  superblob.writeUInt32BE(0x2, 32); // CS_ADHOC
  const b = Buffer.alloc(linkedit + data.length + superblob.length);
  b.writeUInt32LE(0xfeedfacf, 0);
  b.writeUInt32LE(3, 16);
  b.writeUInt32LE(lcs, 20);
  let at = 32;
  b.writeUInt32LE(0x19, at); // LC_SEGMENT_64 __LINKEDIT
  b.writeUInt32LE(72, at + 4);
  b.write("__LINKEDIT", at + 8, "latin1");
  b.writeBigUInt64LE(16384n * 4n, at + 24);
  b.writeBigUInt64LE(32768n, at + 32);
  b.writeBigUInt64LE(BigInt(linkedit), at + 40);
  b.writeBigUInt64LE(BigInt(data.length + superblob.length), at + 48);
  at += 72;
  b.writeUInt32LE(0x1d, at); // LC_CODE_SIGNATURE
  b.writeUInt32LE(16, at + 4);
  b.writeUInt32LE(linkedit + data.length, at + 8);
  b.writeUInt32LE(superblob.length, at + 12);
  at += 16;
  b.writeUInt32LE(0x2a, at); // LC_SOURCE_VERSION, after it: it must move up
  b.writeUInt32LE(24, at + 4);
  b.writeBigUInt64LE(7n, at + 8);
  data.copy(b, linkedit);
  superblob.copy(b, linkedit + data.length);
  return b;
}

describe("stripSignature", () => {
  test("takes out the signature, its load command and its bytes, and moves the commands after it up", () => {
    const b = fakeMacho();
    expect(codeSignature(b)).toEqual({ offset: 32 + 112 + 8, size: 36, adhoc: true });
    const s = stripSignature(b);
    expect(codeSignature(s)).toBeNull();
    expect(s.length).toBe(32 + 112 + 8);
    expect(s.toString("latin1", s.length - 8)).toBe("symbols.");
    expect(s.readUInt32LE(16)).toBe(2);
    expect(s.readUInt32LE(20)).toBe(96);
    expect(s.readUInt32LE(32 + 72)).toBe(0x2a); // LC_SOURCE_VERSION, where the signature's command was
    expect(s.readBigUInt64LE(32 + 72 + 8)).toBe(7n);
    expect(s.subarray(32 + 96, 32 + 112).every((x) => x === 0)).toBe(true);
    expect(s.readBigUInt64LE(32 + 48)).toBe(8n); // __LINKEDIT's filesize, and its vmsize in whole 16 KB pages
    expect(s.readBigUInt64LE(32 + 32)).toBe(16384n);
    expect(stripSignature(s)).toBe(s);
  });

  test("refuses a file laid out otherwise, rather than guess", () => {
    const b = Buffer.concat([fakeMacho(), Buffer.from("more")]);
    expect(() => stripSignature(b)).toThrow("isn't at the end of the file");
    expect(() => stripSignature(Buffer.from("MZ not a Mach-O at all, just text"))).toThrow("not a 64-bit Mach-O");
  });
});

/**
 * A Mach-O signed ad hoc: 10000 bytes of code in pages of 4 KB, hashed with SHA-256. The last page ends at 10000,
 * partway through it: macOS hashes it up to there, and Bun 1.3 hashed it as a whole page, with the signature taken as
 * zeros (`wholeLastPage`).
 */
function adhocSigned(wholeLastPage: boolean): Buffer {
  const codeLimit = 10_000;
  const slots = 3;
  const ident = Buffer.from("a.out\0");
  const cdHeader = 52; // a CodeDirectory of version 0x20100: up to its scatter offset
  const cdLength = cdHeader + ident.length + slots * 32;
  const sigLength = 20 + cdLength;
  const b = Buffer.alloc(codeLimit + sigLength);
  b.writeUInt32LE(0xfeedfacf, 0);
  b.writeUInt32LE(1, 16);
  b.writeUInt32LE(16, 20);
  b.writeUInt32LE(0x1d, 32); // LC_CODE_SIGNATURE
  b.writeUInt32LE(16, 36);
  b.writeUInt32LE(codeLimit, 40);
  b.writeUInt32LE(sigLength, 44);
  for (let i = 48; i < codeLimit; i++) b[i] = (i * 7) % 251;
  const sig = codeLimit;
  b.writeUInt32BE(0xfade0cc0, sig);
  b.writeUInt32BE(sigLength, sig + 4);
  b.writeUInt32BE(1, sig + 8);
  b.writeUInt32BE(0, sig + 12);
  b.writeUInt32BE(20, sig + 16);
  const cd = sig + 20;
  b.writeUInt32BE(0xfade0c02, cd);
  b.writeUInt32BE(cdLength, cd + 4);
  b.writeUInt32BE(0x20100, cd + 8);
  b.writeUInt32BE(0x20002, cd + 12); // linker-signed, ad hoc
  b.writeUInt32BE(cdHeader + ident.length, cd + 16); // the hashes
  b.writeUInt32BE(cdHeader, cd + 20); // the identifier
  b.writeUInt32BE(0, cd + 24);
  b.writeUInt32BE(slots, cd + 28);
  b.writeUInt32BE(codeLimit, cd + 32);
  b[cd + 36] = 32;
  b[cd + 37] = 2; // SHA-256
  b[cd + 39] = 12; // pages of 4 KB
  ident.copy(b, cd + cdHeader);
  const sha = (x: Buffer) => new Bun.CryptoHasher("sha256").update(x).digest();
  for (let p = 0; p < slots; p++) {
    const end = Math.min((p + 1) * 4096, codeLimit);
    const page = wholeLastPage ? Buffer.alloc(4096) : Buffer.alloc(end - p * 4096);
    b.copy(page, 0, p * 4096, end);
    sha(page).copy(b, cd + cdHeader + ident.length + p * 32);
  }
  return b;
}

describe("badPages", () => {
  test("finds a page whose hash isn't the one macOS computes, up to the end of the code, and only that one", () => {
    expect(codeSignature(adhocSigned(false))).toEqual({ offset: 10_000, size: 20 + 52 + 6 + 3 * 32, adhoc: true });
    expect(badPages(adhocSigned(false))).toEqual([]);
    expect(badPages(adhocSigned(true))).toEqual([2]);
    const changed = adhocSigned(false);
    changed[5000] = changed[5000]! ^ 1; // a byte of the code changed after signing
    expect(badPages(changed)).toEqual([1]);
  });
});

describe("the macOS executables of a release", () => {
  const DIST = process.env.FONTEGO_DIST;
  let out: string;
  beforeAll(() => {
    if (DIST) return void (out = resolve(DIST));
    out = tempDir("fontego-build-macos-");
    const r = Bun.spawnSync([process.execPath, join(ROOT, "scripts/build.ts"), "--only", "darwin-x64,darwin-arm64", "--out", out], { stderr: "pipe" });
    if (r.exitCode !== 0) throw new Error(r.stderr.toString());
  }, 120_000);
  afterAll(() => {
    if (!DIST) rmSync(out, { recursive: true, force: true });
  });

  test("arm64 is signed ad hoc, x64 isn't signed, and npm has the same files as the release", () => {
    for (const [id, signed] of [["darwin-arm64", true], ["darwin-x64", false]] as const) {
      const bin = readFileSync(join(out, "release", `fontego-${id}`));
      const sig = codeSignature(bin);
      if (signed) {
        expect(sig?.adhoc).toBe(true);
        expect(badPages(bin)).toEqual([]); // what macOS checks: codesign --verify, below
      } else expect(sig).toBeNull();
      expect(readFileSync(join(out, "npm", `cli-${id}`, "bin", "fontego")).equals(bin)).toBe(true);
      const hash = new Bun.CryptoHasher("sha256").update(bin).digest("hex");
      expect(readFileSync(join(out, "release", "SHA256SUMS"), "utf8")).toContain(`${hash}  fontego-${id}\n`);
    }
  });

  test.if(process.platform === "darwin")("on a Mac, the one for it passes macOS's own check of its signature, and runs", () => {
    const bin = join(out, "release", `fontego-darwin-${process.arch}`);
    const said = Bun.spawnSync(["codesign", "--display", "--verbose=2", bin], { stderr: "pipe" });
    if (process.arch === "arm64") {
      expect(said.stderr.toString()).toContain("Signature=adhoc");
      const verify = Bun.spawnSync(["codesign", "--verify", "--strict", "--verbose=2", bin], { stderr: "pipe" });
      expect([verify.exitCode, verify.stderr.toString()]).toEqual([0, expect.stringContaining("valid on disk")]);
    } else {
      expect(said.stderr.toString()).toContain("code object is not signed at all");
    }
    const version = Bun.spawnSync([bin, "version"], { stdout: "pipe", stderr: "pipe" });
    expect([version.exitCode, version.stderr.toString()]).toEqual([0, ""]);
  });

  // npm under an x64 Node on Apple silicon installs the x64 executable, which Rosetta runs, unsigned. Bun has one
  // runtime for macOS on x64 (its "baseline" is the same file); Bun 1.3's warned there at every command that the CPU
  // lacked AVX, and Bun 1.4's says nothing. Rosetta translates a program whole the first time it runs, before it
  // starts: GitHub's virtual Mac took over 30 s for Bun 1.4's (about 100 MB), so that first run gets its time.
  const rosetta = process.platform === "darwin" && process.arch === "arm64" && Bun.spawnSync(["arch", "-x86_64", "/usr/bin/true"]).exitCode === 0;
  test.if(rosetta)(
    "on Apple silicon, Rosetta runs the x64 one, and it says nothing else",
    () => {
      const t0 = performance.now();
      const version = Bun.spawnSync(["arch", "-x86_64", join(out, "release", "fontego-darwin-x64"), "version"], { stdout: "pipe", stderr: "pipe", timeout: 240_000 });
      console.log(`Rosetta: the first run took ${((performance.now() - t0) / 1000).toFixed(1)} s`);
      expect([version.exitCode, version.stderr.toString(), version.stdout.toString().trim()]).toEqual([0, "", expect.stringMatching(/^\d+\.\d+\.\d+/)]);
    },
    300_000,
  );
});
