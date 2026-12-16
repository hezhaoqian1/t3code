// @effect-diagnostics nodeBuiltinImport:off globalConsole:off - a plain Node script the Effect build also imports.
// Stages DingTalk's official `dws` CLI for the desktop 钉钉 connector.
//
// The pinned `dingtalk-workspace-cli` npm package (apps/desktop devDependency)
// carries every platform's archive plus checksums.txt. Its own postinstall is
// disabled (it would write Skills into ~/.agents), so this script verifies the
// archive for one target and unpacks only that binary.
//
//   node scripts/stage-dingtalk-cli.ts                 # dev: apps/desktop/.connectors/dingtalk/bin
//   node scripts/stage-dingtalk-cli.ts --update-skills # after bumping the version: refresh vendored Skills
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { HostProcessArchitecture, HostProcessPlatform } from "@t3tools/shared/hostProcess";
import * as Effect from "effect/Effect";

export type DingtalkCliPlatform = "win" | "mac" | "linux";
export type DingtalkCliArch = "x64" | "arm64";

const repoRoot = NodePath.resolve(import.meta.dirname, "..");
export const DINGTALK_CLI_PACKAGE_ROOT = NodePath.join(
  repoRoot,
  "apps/desktop/node_modules/dingtalk-workspace-cli",
);
export const DINGTALK_SKILLS_ROOT = NodePath.join(
  repoRoot,
  "apps/desktop/resources/connectors/dingtalk",
);
export const DINGTALK_DEV_BIN_DIR = NodePath.join(
  repoRoot,
  "apps/desktop/.connectors/dingtalk/bin",
);

export function dingtalkCliAsset(platform: DingtalkCliPlatform, arch: DingtalkCliArch) {
  const os = platform === "win" ? "windows" : platform === "mac" ? "darwin" : "linux";
  const cpu = arch === "x64" ? "amd64" : "arm64";
  return {
    archiveName: `dws-${os}-${cpu}.${platform === "win" ? "zip" : "tar.gz"}`,
    binaryName: platform === "win" ? "dws.exe" : "dws",
  };
}

/** Reads `sha256  name` lines (GNU or BSD `*name` form). */
export function parseChecksums(text: string): ReadonlyMap<string, string> {
  const entries = new Map<string, string>();
  for (const line of text.split(/\r?\n/)) {
    const match = /^([0-9a-f]{64})\s+\*?(\S+)$/i.exec(line.trim());
    if (match) entries.set(match[2]!, match[1]!.toLowerCase());
  }
  return entries;
}

async function sha256(path: string): Promise<string> {
  const hash = NodeCrypto.createHash("sha256");
  for await (const chunk of NodeFS.createReadStream(path)) hash.update(chunk);
  return hash.digest("hex");
}

async function verifiedAsset(packageRoot: string, archiveName: string): Promise<string> {
  const assets = NodePath.join(packageRoot, "assets");
  const checksums = parseChecksums(
    await NodeFSP.readFile(NodePath.join(assets, "checksums.txt"), "utf8"),
  );
  const expected = checksums.get(archiveName);
  if (!expected) throw new Error(`checksums.txt has no entry for ${archiveName}`);
  const archivePath = NodePath.join(assets, archiveName);
  const actual = await sha256(archivePath);
  if (actual !== expected) {
    throw new Error(`${archiveName} checksum mismatch: expected ${expected}, got ${actual}`);
  }
  return archivePath;
}

/** bsdtar reads both zip and tar.gz; Git Bash's GNU tar shadows it on Windows. */
function extractArchive(
  archivePath: string,
  destination: string,
  hostPlatform: NodeJS.Platform,
): void {
  const tar =
    hostPlatform === "win32"
      ? NodePath.join(process.env.SystemRoot ?? "C:\\Windows", "System32", "tar.exe")
      : "tar";
  const result = NodeChildProcess.spawnSync(tar, ["-xf", archivePath, "-C", destination], {
    stdio: "inherit",
  });
  if (result.status === 0) return;
  if (archivePath.endsWith(".zip") && hostPlatform !== "win32") {
    const unzip = NodeChildProcess.spawnSync("unzip", ["-q", archivePath, "-d", destination], {
      stdio: "inherit",
    });
    if (unzip.status === 0) return;
  }
  throw new Error(`Could not extract ${NodePath.basename(archivePath)}`);
}

async function findFile(root: string, name: string): Promise<string | null> {
  for (const entry of await NodeFSP.readdir(root, { withFileTypes: true })) {
    const path = NodePath.join(root, entry.name);
    if (entry.isFile() && entry.name === name) return path;
    if (entry.isDirectory()) {
      const nested = await findFile(path, name);
      if (nested) return nested;
    }
  }
  return null;
}

async function withTemporaryDirectory<A>(run: (directory: string) => Promise<A>): Promise<A> {
  const directory = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "fd-dws-"));
  try {
    return await run(directory);
  } finally {
    await NodeFSP.rm(directory, { recursive: true, force: true });
  }
}

/**
 * Puts the verified `dws` binary for one target into `destinationBinDir`.
 * Returns the staged binary path.
 */
export async function stageDingtalkCli(input: {
  readonly platform: DingtalkCliPlatform;
  readonly arch: DingtalkCliArch;
  readonly destinationBinDir: string;
  /** The machine running the build, which may differ from the target platform. */
  readonly hostPlatform: NodeJS.Platform;
  readonly packageRoot?: string;
}): Promise<string> {
  const { archiveName, binaryName } = dingtalkCliAsset(input.platform, input.arch);
  const archivePath = await verifiedAsset(
    input.packageRoot ?? DINGTALK_CLI_PACKAGE_ROOT,
    archiveName,
  );
  return await withTemporaryDirectory(async (directory) => {
    extractArchive(archivePath, directory, input.hostPlatform);
    const extracted = await findFile(directory, binaryName);
    if (!extracted) throw new Error(`${archiveName} does not contain ${binaryName}`);
    await NodeFSP.mkdir(input.destinationBinDir, { recursive: true });
    const destination = NodePath.join(input.destinationBinDir, binaryName);
    await NodeFSP.copyFile(extracted, destination);
    if (input.platform !== "win") await NodeFSP.chmod(destination, 0o755);
    return destination;
  });
}

/**
 * Leaves only the dws binary in `binDir`. Running dws unpacks its runtime library
 * (`.dws-runtime-manifest.json`, `skt.bin`, a .dll/.dylib/.so) beside the binary;
 * a build-time copy must not ship, since signing would change the library and dws
 * unpacks a fresh one on the employee's machine anyway.
 */
export async function pruneDingtalkBinDir(binDir: string, binaryName: string): Promise<void> {
  for (const entry of await NodeFSP.readdir(binDir)) {
    if (entry !== binaryName) {
      await NodeFSP.rm(NodePath.join(binDir, entry), { recursive: true, force: true });
    }
  }
}

/**
 * Replaces the vendored `dingtalk-*` Skills with the ones shipped in the pinned
 * package, so a version bump keeps the CLI and its Skills in step.
 */
export async function updateVendoredDingtalkSkills(input: {
  readonly hostPlatform: NodeJS.Platform;
  readonly packageRoot?: string;
  readonly destinationRoot?: string;
}): Promise<string> {
  const packageRoot = input.packageRoot ?? DINGTALK_CLI_PACKAGE_ROOT;
  const destinationRoot = input.destinationRoot ?? DINGTALK_SKILLS_ROOT;
  const version = JSON.parse(
    await NodeFSP.readFile(NodePath.join(packageRoot, "package.json"), "utf8"),
  ).version as string;
  const archivePath = await verifiedAsset(packageRoot, "dws-skills.zip");
  await withTemporaryDirectory(async (directory) => {
    extractArchive(archivePath, directory, input.hostPlatform);
    const multi = NodePath.join(directory, "multi");
    const skillsDestination = NodePath.join(destinationRoot, "skills");
    await NodeFSP.rm(skillsDestination, { recursive: true, force: true });
    await NodeFSP.mkdir(skillsDestination, { recursive: true });
    for (const entry of await NodeFSP.readdir(multi, { withFileTypes: true })) {
      if (!entry.isDirectory() || !entry.name.startsWith("dingtalk-")) continue;
      await NodeFSP.cp(
        NodePath.join(multi, entry.name),
        NodePath.join(skillsDestination, entry.name),
        {
          recursive: true,
        },
      );
    }
    for (const notice of ["LICENSE", "NOTICE"]) {
      await NodeFSP.copyFile(
        NodePath.join(directory, notice),
        NodePath.join(destinationRoot, notice),
      );
    }
  });
  await NodeFSP.writeFile(
    NodePath.join(destinationRoot, "SOURCE.md"),
    [
      "# DingTalk connector resources",
      "",
      `The bundled \`dingtalk-*\` Skills are copied unchanged from the \`multi\` layout of`,
      `\`dws-skills.zip\` in the npm package \`dingtalk-workspace-cli@${version}\`.`,
      "",
      "- Source: `https://github.com/DingTalk-Real-AI/dingtalk-workspace-cli`",
      "- License: Apache-2.0 (see LICENSE and NOTICE in this folder)",
      "",
      "The `dws` binary is not committed: `scripts/stage-dingtalk-cli.ts` verifies the",
      "matching platform archive against the package's checksums.txt and stages it into",
      "the desktop package (or `apps/desktop/.connectors` for development).",
      "",
      "To bump: change the version in apps/desktop/package.json, run `pnpm install`, then",
      "`node scripts/stage-dingtalk-cli.ts --update-skills`.",
      "",
    ].join("\n"),
  );
  return version;
}

if (import.meta.main) {
  const [hostPlatform, hostArch] = Effect.runSync(
    Effect.all([HostProcessPlatform, HostProcessArchitecture]),
  );
  if (process.argv.includes("--update-skills")) {
    const version = await updateVendoredDingtalkSkills({ hostPlatform });
    console.log(`[dingtalk] vendored Skills from dingtalk-workspace-cli@${version}`);
  }
  const staged = await stageDingtalkCli({
    platform: hostPlatform === "win32" ? "win" : hostPlatform === "darwin" ? "mac" : "linux",
    arch: hostArch === "arm64" ? "arm64" : "x64",
    destinationBinDir: DINGTALK_DEV_BIN_DIR,
    hostPlatform,
  });
  console.log(`[dingtalk] staged ${staged}`);
}
