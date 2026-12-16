import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Path from "effect/Path";

import { resolveDingtalkConnectorResources } from "./DingtalkConnectorResources.ts";

it.layer(NodeServices.layer)("DingtalkConnectorResources", (it) => {
  it.effect("runs a private copy of the packaged dws, outside the app bundle", () =>
    Effect.gen(function* () {
      const path = yield* Path.Path;
      const resources = resolveDingtalkConnectorResources({
        path,
        platform: "darwin",
        isPackaged: true,
        resourcesPath: "/Applications/Fangde AI.app/Contents/Resources",
        rootDir: "/source",
        stateDir: "/Users/test/.t3/userdata",
      });

      assert.equal(
        resources.bundledCliPath,
        "/Applications/Fangde AI.app/Contents/Resources/connectors/dingtalk/bin/dws",
      );
      assert.equal(resources.cliPath, "/Users/test/.t3/userdata/connectors/dingtalk/bin/dws");
      assert.equal(resources.cliBinDir, "/Users/test/.t3/userdata/connectors/dingtalk/bin");
      assert.equal(
        resources.skillsSourceRoot,
        "/Applications/Fangde AI.app/Contents/Resources/connectors/dingtalk/skills",
      );
    }),
  );

  it.effect("resolves the Windows executable and the dev staging folder", () =>
    Effect.gen(function* () {
      const path = yield* Path.Path;
      const packaged = resolveDingtalkConnectorResources({
        path,
        platform: "win32",
        isPackaged: true,
        resourcesPath: "/Program Files/Fangde AI/resources",
        rootDir: "/source",
        stateDir: "/state",
      });
      assert.match(packaged.bundledCliPath, /dws\.exe$/);
      assert.equal(packaged.cliPath, "/state/connectors/dingtalk/bin/dws.exe");

      const dev = resolveDingtalkConnectorResources({
        path,
        platform: "linux",
        isPackaged: false,
        resourcesPath: "/unused",
        rootDir: "/source",
        stateDir: "/state",
      });
      assert.equal(dev.bundledCliPath, "/source/apps/desktop/.connectors/dingtalk/bin/dws");
      assert.equal(
        dev.skillsSourceRoot,
        "/source/apps/desktop/resources/connectors/dingtalk/skills",
      );
    }),
  );
});
