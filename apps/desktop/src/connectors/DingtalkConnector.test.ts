import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Fiber from "effect/Fiber";
import * as Option from "effect/Option";
import * as Path from "effect/Path";

import * as DesktopEnvironment from "../app/DesktopEnvironment.ts";
import * as DesktopBackendPool from "../backend/DesktopBackendPool.ts";
import * as ElectronShell from "../electron/ElectronShell.ts";
import * as DingtalkConnector from "./DingtalkConnector.ts";

const AUTH_URL = "https://login.dingtalk.com/oauth2/auth?client_id=test&redirect_uri=x";

describe("DingTalk CLI reports", () => {
  it("labels the signed-in organization and employee", () => {
    const report = {
      code: 0,
      stdout: JSON.stringify({
        success: true,
        authenticated: true,
        token_valid: true,
        corp_name: "示例公司",
        user_name: "测试员工",
      }),
      stderr: "",
    };
    assert.deepEqual(DingtalkConnector.parseDingtalkAuthStatus(report), {
      authState: "authenticated",
      accountLabel: "示例公司 · 测试员工",
    });
  });

  it("treats a logged-out or expired login as not authenticated", () => {
    for (const body of [
      { success: true, authenticated: false, message: "未登录" },
      { success: true, authenticated: true, token_valid: false },
    ]) {
      assert.equal(
        DingtalkConnector.parseDingtalkAuthStatus({
          code: 0,
          stdout: JSON.stringify(body),
          stderr: "",
        }).authState,
        "not_authenticated",
      );
    }
    assert.equal(
      DingtalkConnector.parseDingtalkAuthStatus({ code: 2, stdout: "", stderr: "boom" }).authState,
      "failed",
    );
  });

  it("explains a login timeout, naming the admin switch when access was pending", () => {
    const timedOut = {
      code: 2,
      stdout: `⏳ 等待提交申请中 (330s/600s)\n${JSON.stringify({
        error: {
          category: "auth",
          code: 2,
          message: "dingtalk login failed: context deadline exceeded",
        },
      })}\n`,
      stderr: "",
    };
    assert.include(DingtalkConnector.describeDingtalkLoginFailure(timedOut, true), "CLI 接入管理");
    assert.include(
      DingtalkConnector.describeDingtalkLoginFailure(timedOut, false),
      "重新点「连接」",
    );
    assert.equal(
      DingtalkConnector.describeDingtalkLoginFailure(
        { code: 2, stdout: JSON.stringify({ error: { message: "denied" } }), stderr: "" },
        false,
      ),
      "钉钉授权失败：denied",
    );
  });
});

it.layer(NodeServices.layer)("DingtalkConnector", (it) => {
  it.effect("connects through the browser, switches accounts, and cancels a pending login", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fileSystem.makeTempDirectoryScoped({
        prefix: "fd-dingtalk-connector-test-",
      });
      const stateDir = path.join(root, "state");
      const cliPath = path.join(root, "apps", "desktop", ".connectors", "dingtalk", "bin", "dws");
      const skillRoot = path.join(
        root,
        "apps",
        "desktop",
        "resources",
        "connectors",
        "dingtalk",
        "skills",
        "dingtalk-test",
      );
      const commandLog = path.join(root, "commands.log");
      const readyMarker = path.join(root, "account-ready");
      const blockLoginMarker = path.join(root, "block-login");
      const accessPendingMarker = path.join(root, "org-access-pending");
      const timeoutMarker = path.join(root, "login-times-out");
      const releaseLoginMarker = path.join(root, "release-login");
      const configDir = path.join(stateDir, "connectors", "dingtalk", "config");

      yield* Effect.all(
        [path.dirname(cliPath), skillRoot].map((directory) =>
          fileSystem.makeDirectory(directory, { recursive: true }),
        ),
      );
      yield* Effect.all([
        fileSystem.writeFileString(
          cliPath,
          [
            "#!/bin/sh",
            `printf '%s|%s|%s|%s\\n' "$DWS_CONFIG_DIR" "$DWS_KEYCHAIN_DIR" "$DWS_NO_UPDATE_CHECK" "$*" >> '${commandLog}'`,
            `if [ "$1" = "version" ]; then echo '{"version":"v1.0.72"}'; exit 0; fi # bundled-version`,
            `if [ "$1 $2" = "auth status" ] && [ -f '${readyMarker}' ]; then echo '{"success":true,"authenticated":true,"token_valid":true,"corp_name":"示例公司","user_name":"测试员工"}'; exit 0; fi`,
            `if [ "$1 $2" = "auth status" ]; then echo '{"success":true,"authenticated":false,"message":"未登录"}'; exit 0; fi`,
            `if [ "$1 $2" = "auth logout" ]; then rm -f '${readyMarker}'; exit 0; fi`,
            `if [ "$1 $2 $3" = "auth login --no-browser" ]; then`,
            `  echo '请在浏览器中完成扫码授权。'; echo '  ${AUTH_URL}'`,
            // Like the real CLI, keep waiting after the notice until the test lets it finish.
            `  if [ -f '${accessPendingMarker}' ]; then echo '⏳ 该组织尚未开启CLI数据访问权限，请在浏览器中提交授权申请...' >&2; while [ ! -f '${releaseLoginMarker}' ]; do sleep 0.05; done; fi`,
            `  if [ -f '${blockLoginMarker}' ]; then exec sleep 30; fi`,
            `  if [ -f '${timeoutMarker}' ]; then echo '{"error":{"category":"auth","code":2,"message":"dingtalk login failed: context deadline exceeded"}}'; exit 2; fi`,
            `  touch '${readyMarker}'; echo '{"corp_name":"示例公司","user_name":"测试员工"}'; exit 0`,
            "fi",
            "exit 9",
            "",
          ].join("\n"),
        ),
        fileSystem.writeFileString(
          path.join(skillRoot, "SKILL.md"),
          "---\nname: dingtalk-test\n---\n",
        ),
        fileSystem.writeFileString(
          path.join(path.dirname(path.dirname(skillRoot)), "SOURCE.md"),
          "dingtalk-workspace-cli@1.0.72",
        ),
      ]);
      yield* fileSystem.chmod(cliPath, 0o755);

      const environment = DesktopEnvironment.DesktopEnvironment.of({
        path,
        platform: "darwin",
        isPackaged: false,
        appPath: path.join(root, "app.asar"),
        resourcesPath: path.join(root, "resources"),
        rootDir: root,
        stateDir,
        homeDirectory: root,
      } as DesktopEnvironment.DesktopEnvironment["Service"]);
      const openedUrls: string[] = [];
      const shell = ElectronShell.ElectronShell.of({
        openExternal: (url: unknown) =>
          Effect.sync(() => {
            openedUrls.push(String(url));
            return true;
          }),
        openPath: () => Effect.succeed(true),
        copyText: () => Effect.void,
      });
      const backendActions: string[] = [];
      const backend = {
        id: DesktopBackendPool.PRIMARY_INSTANCE_ID,
        label: Effect.succeed("Local"),
        start: Effect.sync(() => backendActions.push("start")).pipe(Effect.asVoid),
        stop: () => Effect.sync(() => backendActions.push("stop")).pipe(Effect.asVoid),
        currentConfig: Effect.succeed(Option.none()),
        snapshot: Effect.succeed({
          desiredRunning: true,
          ready: true,
          activePid: Option.none(),
          restartAttempt: 0,
          restartScheduled: false,
        }),
        waitForReady: () => Effect.succeed(true),
      } satisfies DesktopBackendPool.DesktopBackendInstance;
      const backendPool = DesktopBackendPool.DesktopBackendPool.of({
        primary: Effect.succeed(backend),
        list: Effect.succeed([backend]),
      });
      const connector = yield* DingtalkConnector.make().pipe(
        Effect.provideService(DesktopEnvironment.DesktopEnvironment, environment),
        Effect.provideService(DesktopBackendPool.DesktopBackendPool, backendPool),
        Effect.provideService(ElectronShell.ElectronShell, shell),
      );

      const initial = yield* connector.getState;
      assert.equal(initial.enabled, false);
      assert.equal(initial.authState, "not_authenticated");
      assert.equal(initial.cliVersion, "v1.0.72");
      // dws runs from FD's private copy, never from inside the installed app.
      const privateCliPath = path.join(stateDir, "connectors", "dingtalk", "bin", "dws");
      assert.equal(initial.installedCliPath, privateCliPath);
      assert.equal(
        yield* fileSystem.readFileString(privateCliPath),
        yield* fileSystem.readFileString(cliPath),
      );

      // First connection: the login URL opens in the browser and the account is labelled.
      const connected = yield* connector.connect;
      assert.equal(connected.state.authState, "authenticated");
      assert.equal(connected.state.accountLabel, "示例公司 · 测试员工");
      assert.equal(connected.state.enabled, true);
      assert.equal(connected.state.skillCount, 1);
      assert.equal(connected.state.authAction, null);
      assert.deepEqual(openedUrls, [AUTH_URL]);
      assert.deepEqual(backendActions, ["stop", "start"]);
      let commands = yield* fileSystem.readFileString(commandLog);
      assert.include(
        commands,
        `${configDir}|${path.join(configDir, "keychain")}|1|auth login --no-browser`,
      );
      assert.notInclude(commands, "auth logout");
      assert.isTrue(
        yield* fileSystem.exists(
          path.join(stateDir, "connectors", "skills", "connector-dingtalk", "dingtalk-test"),
        ),
      );

      // Connecting again switches accounts: log out before the new login.
      yield* connector.connect;
      commands = yield* fileSystem.readFileString(commandLog);
      assert.isBelow(
        commands.indexOf("auth logout"),
        commands.lastIndexOf("auth login --no-browser"),
      );

      // An app update ships a different dws bundle: the next start re-syncs the Skills
      // and removes ones the new release dropped.
      const bundleRoot = path.dirname(skillRoot);
      yield* fileSystem.makeDirectory(path.join(bundleRoot, "dingtalk-renamed"), {
        recursive: true,
      });
      yield* fileSystem.writeFileString(
        path.join(bundleRoot, "dingtalk-renamed", "SKILL.md"),
        "---\nname: dingtalk-renamed\n---\n",
      );
      yield* fileSystem.remove(skillRoot, { recursive: true });
      yield* fileSystem.writeFileString(
        path.join(path.dirname(bundleRoot), "SOURCE.md"),
        "dingtalk-workspace-cli@1.0.80",
      );
      // ...and a new binary, which replaces FD's private copy.
      yield* fileSystem.writeFileString(
        cliPath,
        (yield* fileSystem.readFileString(cliPath)).replace(
          `echo '{"version":"v1.0.72"}'; exit 0; fi # bundled-version`,
          `echo '{"version":"v1.0.80"}'; exit 0; fi # bundled-version`,
        ),
      );
      const updatedApp = yield* DingtalkConnector.make().pipe(
        Effect.provideService(DesktopEnvironment.DesktopEnvironment, environment),
        Effect.provideService(DesktopBackendPool.DesktopBackendPool, backendPool),
        Effect.provideService(ElectronShell.ElectronShell, shell),
      );
      const afterUpdate = yield* updatedApp.getState;
      assert.deepEqual(afterUpdate.installedSkillNames, ["dingtalk-renamed"]);
      assert.equal(afterUpdate.cliVersion, "v1.0.80");
      assert.equal(
        yield* fileSystem.readFileString(
          path.join(stateDir, "connectors", "skills", "connector-dingtalk", ".fd-skills-source.md"),
        ),
        "dingtalk-workspace-cli@1.0.80",
      );

      // An organization that has not enabled CLI access times out with admin guidance.
      yield* fileSystem.remove(readyMarker);
      yield* fileSystem.writeFileString(accessPendingMarker, "pending");
      yield* fileSystem.writeFileString(timeoutMarker, "timeout");
      const pendingShown = yield* Deferred.make<void>();
      yield* connector.subscribe((state) =>
        state.busy && state.message === DingtalkConnector.ORG_ACCESS_PENDING_MESSAGE
          ? Deferred.succeed(pendingShown, undefined).pipe(Effect.asVoid)
          : Effect.void,
      );
      const pendingLogin = yield* connector.connect.pipe(Effect.exit, Effect.forkScoped);
      yield* Deferred.await(pendingShown);
      yield* fileSystem.writeFileString(releaseLoginMarker, "release");
      const timedOut = yield* Fiber.join(pendingLogin);
      assert.equal(timedOut._tag, "Failure");
      const afterTimeout = yield* connector.getState;
      assert.include(afterTimeout.lastError ?? "", "CLI 接入管理");
      assert.equal(afterTimeout.authState, "not_authenticated");

      // Disconnecting while the browser login waits cancels it without an error.
      yield* fileSystem.remove(timeoutMarker);
      yield* fileSystem.remove(accessPendingMarker);
      yield* fileSystem.writeFileString(blockLoginMarker, "block");
      const authStarted = yield* Deferred.make<void>();
      yield* connector.subscribe((state) =>
        state.authAction?.verificationUrl === AUTH_URL
          ? Deferred.succeed(authStarted, undefined).pipe(Effect.asVoid)
          : Effect.void,
      );
      const pendingConnect = yield* connector.connect.pipe(Effect.exit, Effect.forkScoped);
      yield* Deferred.await(authStarted);
      const disconnected = yield* connector.disconnect;
      assert.equal(disconnected.state.enabled, false);
      assert.equal(disconnected.state.authState, "not_authenticated");
      assert.equal(disconnected.state.accountLabel, null);
      const cancelled = yield* Fiber.join(pendingConnect);
      assert.equal(cancelled._tag, "Success");
      if (cancelled._tag === "Success") {
        assert.equal(cancelled.value.state.enabled, false);
        assert.equal(cancelled.value.state.lastError, null);
      }

      const disabled = yield* connector.setEnabled(false);
      assert.equal(disabled.state.enabled, false);
      // Turning it back on re-copies the bundled Skills even without a new login.
      yield* fileSystem.remove(path.join(stateDir, "connectors", "skills"), { recursive: true });
      const reenabled = yield* connector.setEnabled(true);
      assert.equal(reenabled.state.enabled, true);
      assert.deepEqual(reenabled.state.installedSkillNames, ["dingtalk-renamed"]);
    }).pipe(Effect.scoped),
  );
});
