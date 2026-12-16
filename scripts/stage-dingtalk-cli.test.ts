// @effect-diagnostics nodeBuiltinImport:off - reads the vendored Skills on disk.
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { describe, expect, it } from "vite-plus/test";

import desktopPackageJson from "../apps/desktop/package.json" with { type: "json" };
import {
  DINGTALK_SKILLS_ROOT,
  dingtalkCliAsset,
  parseChecksums,
  pruneDingtalkBinDir,
} from "./stage-dingtalk-cli.ts";

describe("stage-dingtalk-cli", () => {
  it("maps desktop build targets to dws release archives", () => {
    expect(dingtalkCliAsset("win", "x64")).toEqual({
      archiveName: "dws-windows-amd64.zip",
      binaryName: "dws.exe",
    });
    expect(dingtalkCliAsset("mac", "arm64")).toEqual({
      archiveName: "dws-darwin-arm64.tar.gz",
      binaryName: "dws",
    });
    expect(dingtalkCliAsset("mac", "x64").archiveName).toBe("dws-darwin-amd64.tar.gz");
    expect(dingtalkCliAsset("linux", "arm64").archiveName).toBe("dws-linux-arm64.tar.gz");
  });

  it("reads sha256 checksum lines in GNU and BSD form", () => {
    const checksums = parseChecksums(
      [
        `${"a".repeat(64)}  dws-windows-amd64.zip`,
        `${"B".repeat(64)} *dws-skills.zip`,
        "not a checksum line",
      ].join("\n"),
    );
    expect(checksums.get("dws-windows-amd64.zip")).toBe("a".repeat(64));
    expect(checksums.get("dws-skills.zip")).toBe("b".repeat(64));
    expect(checksums.size).toBe(2);
  });

  it("keeps the vendored Skills on the same dws version as the pinned CLI", async () => {
    const pinned = desktopPackageJson.devDependencies["dingtalk-workspace-cli"];
    const source = await NodeFSP.readFile(NodePath.join(DINGTALK_SKILLS_ROOT, "SOURCE.md"), "utf8");
    expect(source).toContain(`dingtalk-workspace-cli@${pinned}`);
    const skills = await NodeFSP.readdir(NodePath.join(DINGTALK_SKILLS_ROOT, "skills"));
    expect(skills).toContain("dingtalk-shared");
    expect(skills).toContain("dingtalk-misc");
  });

  it("ships only the binary, not the runtime files dws unpacks beside it", async () => {
    const binDir = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "fd-dws-prune-"));
    try {
      for (const name of [
        "dws.exe",
        ".dws-runtime-manifest.json",
        ".dws-runtime.lock",
        "skt.bin",
        "x7k2m9p4q1w864.dll",
      ]) {
        await NodeFSP.writeFile(NodePath.join(binDir, name), "x");
      }
      await NodeFSP.mkdir(NodePath.join(binDir, ".dws-runtime-stage-1"));
      await pruneDingtalkBinDir(binDir, "dws.exe");
      expect(await NodeFSP.readdir(binDir)).toEqual(["dws.exe"]);
    } finally {
      await NodeFSP.rm(binDir, { recursive: true, force: true });
    }
  });
});
