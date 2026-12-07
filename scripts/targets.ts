// The systems a release has an executable for, and what each is called: shared by the build (build.ts) and by the
// package managers' files (packages.ts), so the two never disagree.

export interface Target {
  /** Name in files and npm packages */
  id: string;
  /** Bun's --target */
  bun: string;
  os: "linux" | "darwin" | "win32";
  cpu: "x64" | "arm64";
}

// x64 builds use Bun's baseline (no AVX2), so they run on older processors too; for a CLI the speed is the same.
export const TARGETS: Target[] = [
  { id: "linux-x64", bun: "bun-linux-x64-baseline", os: "linux", cpu: "x64" },
  { id: "linux-arm64", bun: "bun-linux-arm64", os: "linux", cpu: "arm64" },
  { id: "darwin-x64", bun: "bun-darwin-x64", os: "darwin", cpu: "x64" },
  { id: "darwin-arm64", bun: "bun-darwin-arm64", os: "darwin", cpu: "arm64" },
  { id: "windows-x64", bun: "bun-windows-x64-baseline", os: "win32", cpu: "x64" },
];

/** The target's file in a GitHub release, and in SHA256SUMS */
export const releaseFile = (t: Target) => `fontego-${t.id}${t.os === "win32" ? ".exe" : ""}`;
