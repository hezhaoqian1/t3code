import type * as Path from "effect/Path";

export interface DingtalkConnectorResourceEnvironment {
  readonly path: Path.Path;
  readonly platform: NodeJS.Platform;
  readonly isPackaged: boolean;
  readonly resourcesPath: string;
  readonly rootDir: string;
  readonly stateDir: string;
}

/**
 * The installer carries the pinned `dws` binary under resources/connectors/dingtalk/bin
 * (staged by scripts/stage-dingtalk-cli.ts). A dev checkout stages the same binary
 * into apps/desktop/.connectors so it never lands in git.
 *
 * FD never runs that copy in place: on first run dws unpacks a runtime library beside
 * its executable, which would write into the signed macOS app bundle. The connector
 * copies the binary into its private state folder (`cliPath`) and runs it, and puts
 * on the Agent's PATH, from there.
 */
export function resolveDingtalkConnectorResources(
  environment: DingtalkConnectorResourceEnvironment,
): {
  readonly bundledCliPath: string;
  readonly cliPath: string;
  readonly cliBinDir: string;
  readonly skillsSourceRoot: string;
} {
  const binaryName = environment.platform === "win32" ? "dws.exe" : "dws";
  const desktopRoot = environment.path.join(environment.rootDir, "apps", "desktop");
  const bundledBinDir = environment.isPackaged
    ? environment.path.join(environment.resourcesPath, "connectors", "dingtalk", "bin")
    : environment.path.join(desktopRoot, ".connectors", "dingtalk", "bin");
  const cliBinDir = environment.path.join(environment.stateDir, "connectors", "dingtalk", "bin");

  return {
    bundledCliPath: environment.path.join(bundledBinDir, binaryName),
    cliPath: environment.path.join(cliBinDir, binaryName),
    cliBinDir,
    skillsSourceRoot: environment.isPackaged
      ? environment.path.join(environment.resourcesPath, "connectors", "dingtalk", "skills")
      : environment.path.join(desktopRoot, "resources", "connectors", "dingtalk", "skills"),
  };
}
