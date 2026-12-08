// The code signature of a macOS executable (a 64-bit Mach-O), for the release build.
//
// Bun cross-compiles a macOS executable by adding the program to its own runtime. For arm64 it signs the result ad
// hoc, as macOS requires there, but hashes the last page of the code wrong (`rehashPages`), so the release writes those
// hashes again. For x64 it keeps the runtime's own signature (Oven's, with the hardened runtime), which no longer
// matches the file: macOS would kill the program as soon as it ran a page that doesn't match. An Intel Mac, or Rosetta
// on Apple silicon, runs an unsigned program, so the release takes that signature out (as Apple's
// `codesign --remove-signature` does, and as Go leaves its own x64 binaries).

import { createHash } from "node:crypto";

const MH_MAGIC_64 = 0xfeedfacf;
const LC_SEGMENT_64 = 0x19;
const LC_CODE_SIGNATURE = 0x1d;
const CSMAGIC_EMBEDDED_SIGNATURE = 0xfade0cc0;
const CSMAGIC_CODEDIRECTORY = 0xfade0c02;
const CS_ADHOC = 0x2;
const HEADER = 32;

export interface CodeSignature {
  /** Where the signature is in the file, and its size */
  offset: number;
  size: number;
  /** Signed ad hoc (no certificate), as Bun signs an arm64 executable */
  adhoc: boolean;
}

interface LoadCommand {
  at: number;
  cmd: number;
  size: number;
}

function loadCommands(b: Buffer): LoadCommand[] {
  if (b.length < HEADER || b.readUInt32LE(0) !== MH_MAGIC_64) throw new Error("not a 64-bit Mach-O executable");
  const count = b.readUInt32LE(16);
  const end = HEADER + b.readUInt32LE(20);
  if (end > b.length) throw new Error("its load commands run past the end of the file");
  const out: LoadCommand[] = [];
  let at = HEADER;
  for (let i = 0; i < count; i++) {
    const cmd = b.readUInt32LE(at);
    const size = b.readUInt32LE(at + 4);
    if (size < 8 || at + size > end) throw new Error(`load command ${i} doesn't fit`);
    out.push({ at, cmd, size });
    at += size;
  }
  return out;
}

const segmentName = (b: Buffer, lc: LoadCommand) => b.toString("latin1", lc.at + 8, lc.at + 24).replace(/\0+$/, "");

/** The executable's code signature, or null when it has none. */
export function codeSignature(b: Buffer): CodeSignature | null {
  const lc = loadCommands(b).find((c) => c.cmd === LC_CODE_SIGNATURE);
  if (!lc) return null;
  const offset = b.readUInt32LE(lc.at + 8);
  const size = b.readUInt32LE(lc.at + 12);
  if (offset + size > b.length || b.readUInt32BE(offset) !== CSMAGIC_EMBEDDED_SIGNATURE) throw new Error("its code signature isn't where it says");
  let adhoc = false;
  const blobs = b.readUInt32BE(offset + 8);
  for (let i = 0; i < blobs; i++) {
    const blob = offset + b.readUInt32BE(offset + 12 + i * 8 + 4);
    if (b.readUInt32BE(blob) === CSMAGIC_CODEDIRECTORY) adhoc = (b.readUInt32BE(blob + 12) & CS_ADHOC) !== 0;
  }
  return { offset, size, adhoc };
}

/**
 * The same executable without its code signature: the signature's load command goes (the ones after it move up), the
 * file ends where the signature began, and `__LINKEDIT`, the segment that held it, ends there too. Refuses a file laid
 * out otherwise (the signature not at the very end, inside `__LINKEDIT`), rather than guess.
 */
export function stripSignature(b: Buffer): Buffer {
  const cmds = loadCommands(b);
  const sig = cmds.find((c) => c.cmd === LC_CODE_SIGNATURE);
  if (!sig) return b;
  const offset = b.readUInt32LE(sig.at + 8);
  const size = b.readUInt32LE(sig.at + 12);
  if (offset + size !== b.length) throw new Error("the code signature isn't at the end of the file");
  const linkedit = cmds.find((c) => c.cmd === LC_SEGMENT_64 && segmentName(b, c) === "__LINKEDIT");
  if (!linkedit) throw new Error("no __LINKEDIT segment");
  const fileoff = Number(b.readBigUInt64LE(linkedit.at + 40));
  const filesize = Number(b.readBigUInt64LE(linkedit.at + 48));
  if (fileoff + filesize !== b.length || offset < fileoff) throw new Error("the code signature isn't at the end of __LINKEDIT");

  const out = Buffer.from(b.subarray(0, offset));
  // __LINKEDIT shrinks in the file and in memory, by whole 16 KB pages (a page on arm64, four on x64)
  const vmsize = Number(out.readBigUInt64LE(linkedit.at + 32));
  out.writeBigUInt64LE(BigInt(offset - fileoff), linkedit.at + 48);
  out.writeBigUInt64LE(BigInt(Math.min(vmsize, Math.ceil((offset - fileoff) / 16384) * 16384)), linkedit.at + 32);
  const end = HEADER + out.readUInt32LE(20);
  out.copy(out, sig.at, sig.at + sig.size, end);
  out.fill(0, end - sig.size, end);
  out.writeUInt32LE(out.readUInt32LE(16) - 1, 16);
  out.writeUInt32LE(out.readUInt32LE(20) - sig.size, 20);
  return out;
}

interface CodeDirectory {
  /** Where the hash of the first page is */
  hashes: number;
  slots: number;
  /** The code ends here: what the page hashes cover */
  codeLimit: number;
  hashSize: number;
  algorithm: string;
  pageSize: number;
  adhoc: boolean;
}

const HASHES: Record<number, string> = { 1: "sha1", 2: "sha256", 3: "sha256", 4: "sha384" };

/** Every CodeDirectory of the signature (one per hash algorithm) */
function codeDirectories(b: Buffer): CodeDirectory[] {
  const sig = codeSignature(b);
  if (!sig) return [];
  const out: CodeDirectory[] = [];
  const blobs = b.readUInt32BE(sig.offset + 8);
  for (let i = 0; i < blobs; i++) {
    const at = sig.offset + b.readUInt32BE(sig.offset + 12 + i * 8 + 4);
    if (b.readUInt32BE(at) !== CSMAGIC_CODEDIRECTORY) continue;
    const version = b.readUInt32BE(at + 8);
    const codeLimit64 = version >= 0x20300 ? Number(b.readBigUInt64BE(at + 56)) : 0;
    const type = b[at + 37]!;
    const algorithm = HASHES[type];
    if (!algorithm) throw new Error(`a code directory hashes with type ${type}, which this doesn't know`);
    const log = b[at + 39]!;
    out.push({
      hashes: at + b.readUInt32BE(at + 16),
      slots: b.readUInt32BE(at + 28),
      codeLimit: codeLimit64 || b.readUInt32BE(at + 32),
      hashSize: b[at + 36]!,
      algorithm,
      pageSize: log ? 2 ** log : Infinity,
      adhoc: (b.readUInt32BE(at + 12) & CS_ADHOC) !== 0,
    });
  }
  return out;
}

/** The hash macOS expects for a page of the code: of its bytes up to the end of the code, never past it */
function pageHash(b: Buffer, cd: CodeDirectory, page: number): Buffer {
  const start = page * cd.pageSize;
  const end = Math.min(start + cd.pageSize, cd.codeLimit);
  return createHash(cd.algorithm).update(b.subarray(start, end)).digest().subarray(0, cd.hashSize);
}

/** The pages whose hash in the signature isn't the one macOS computes: none, in a signature macOS takes as valid */
export function badPages(b: Buffer): number[] {
  const bad = new Set<number>();
  for (const cd of codeDirectories(b)) {
    for (let p = 0; p < cd.slots; p++) {
      if (!pageHash(b, cd, p).equals(b.subarray(cd.hashes + p * cd.hashSize, cd.hashes + (p + 1) * cd.hashSize))) bad.add(p);
    }
  }
  return [...bad].sort((x, y) => x - y);
}

/**
 * The same executable with the hash of every page of its ad hoc signature as macOS computes it. Bun 1.3.14 hashes the
 * last page of the code, which ends partway through it, as a whole page, with the signature's bytes taken as zeros;
 * macOS hashes only up to the end of the code. A Mac still runs it (the page is never run), but `codesign --verify`
 * and Gatekeeper call the signature invalid ("code or signature have been modified"). An ad hoc signature has nothing
 * else that depends on those hashes (no certificate signs them), so writing them again makes it whole. Refuses a
 * signature made with a certificate, which this would break.
 */
export function rehashPages(b: Buffer): Buffer {
  const cds = codeDirectories(b);
  if (cds.some((cd) => !cd.adhoc)) throw new Error("its signature isn't ad hoc: a certificate signs its hashes");
  const out = Buffer.from(b);
  for (const cd of cds) {
    if (cd.codeLimit > codeSignature(b)!.offset) throw new Error("its code runs into its signature");
    for (let p = 0; p < cd.slots; p++) pageHash(out, cd, p).copy(out, cd.hashes + p * cd.hashSize);
  }
  return out;
}
