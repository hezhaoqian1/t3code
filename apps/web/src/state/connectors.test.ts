import type { FdConnectorId, FdConnectorState } from "@t3tools/contracts";
import { describe, expect, it, vi } from "vite-plus/test";

import {
  connectedConnectorNames,
  createConnectorController,
  isConnectorConnected,
  resolveConnectorConnectionStatus,
  type ConnectorBridge,
} from "./connectors";

const connectorState = (overrides: Partial<FdConnectorState> = {}): FdConnectorState => ({
  id: "feishu",
  displayName: "飞书",
  enabled: false,
  busy: false,
  installState: "installed",
  authState: "not_authenticated",
  accountLabel: null,
  cliVersion: "1.0.86",
  installedCliPath: "/connectors/feishu/lark-cli",
  skillsRoot: "/connectors/skills/connector-feishu",
  skillCount: 27,
  installedSkillNames: ["lark-docs"],
  lastError: null,
  message: null,
  authAction: null,
  ...overrides,
});

const dingtalkState = (overrides: Partial<FdConnectorState> = {}): FdConnectorState =>
  connectorState({
    id: "dingtalk",
    displayName: "钉钉",
    cliVersion: "v1.0.72",
    installedCliPath: "/connectors/dingtalk/bin/dws",
    skillsRoot: "/connectors/skills/connector-dingtalk",
    skillCount: 16,
    installedSkillNames: ["dingtalk-misc"],
    ...overrides,
  });

const settle = async () => {
  for (let index = 0; index < 4; index += 1) await Promise.resolve();
};

describe("connector controller", () => {
  it("publishes the desktop-only fallback for every connector when the bridge is unavailable", () => {
    const publish = vi.fn();

    const stop = createConnectorController(undefined, publish).start();

    expect(publish).toHaveBeenCalledTimes(2);
    expect(publish).toHaveBeenCalledWith(
      expect.objectContaining({ id: "feishu", installState: "not_installed", enabled: false }),
    );
    expect(publish).toHaveBeenCalledWith(
      expect.objectContaining({ id: "dingtalk", displayName: "钉钉", enabled: false }),
    );
    stop();
  });

  it("reads each connector's initial desktop state", async () => {
    const feishu = connectorState({ enabled: true, authState: "authenticated" });
    const dingtalk = dingtalkState();
    const publish = vi.fn();
    const bridge: ConnectorBridge = {
      getConnectorState: vi.fn(async (id: FdConnectorId) => (id === "feishu" ? feishu : dingtalk)),
    };

    const stop = createConnectorController(bridge, publish).start();
    await settle();

    expect(bridge.getConnectorState).toHaveBeenCalledWith("feishu");
    expect(bridge.getConnectorState).toHaveBeenCalledWith("dingtalk");
    expect(publish).toHaveBeenCalledWith(feishu);
    expect(publish).toHaveBeenCalledWith(dingtalk);
    stop();
  });

  it("drops a stale initial read only for the connector that broadcast newer state", async () => {
    const staleDingtalk = dingtalkState();
    const connectedDingtalk = dingtalkState({ enabled: true, authState: "authenticated" });
    const feishu = connectorState();
    let resolveDingtalk!: (state: FdConnectorState) => void;
    let emitState!: (state: FdConnectorState) => void;
    const dingtalkRead = new Promise<FdConnectorState>((resolve) => {
      resolveDingtalk = resolve;
    });
    const publish = vi.fn();
    const unsubscribe = vi.fn();
    const bridge: ConnectorBridge = {
      getConnectorState: (id) => (id === "dingtalk" ? dingtalkRead : Promise.resolve(feishu)),
      onConnectorState: (listener) => {
        emitState = listener;
        return unsubscribe;
      },
    };

    const stop = createConnectorController(bridge, publish).start();
    emitState(connectedDingtalk);
    resolveDingtalk(staleDingtalk);
    await settle();

    expect(publish).toHaveBeenCalledWith(connectedDingtalk);
    expect(publish).toHaveBeenCalledWith(feishu);
    expect(publish).not.toHaveBeenCalledWith(staleDingtalk);
    stop();
    expect(unsubscribe).toHaveBeenCalledOnce();
  });

  it("publishes a recoverable state when an initial read fails", async () => {
    const publish = vi.fn();
    const bridge: ConnectorBridge = {
      getConnectorState: vi.fn(async (id: FdConnectorId) => {
        if (id === "dingtalk") throw new Error("connector unavailable");
        return connectorState();
      }),
    };

    const stop = createConnectorController(bridge, publish).start();
    await settle();

    expect(publish).toHaveBeenCalledWith(
      expect.objectContaining({
        id: "dingtalk",
        authState: "unknown",
        lastError: "读取钉钉连接器状态失败。",
      }),
    );
    stop();
  });

  it("does not publish an initial read after the provider stops", async () => {
    let resolveInitialRead!: (state: FdConnectorState) => void;
    const initialRead = new Promise<FdConnectorState>((resolve) => {
      resolveInitialRead = resolve;
    });
    const publish = vi.fn();
    const unsubscribe = vi.fn();
    const bridge: ConnectorBridge = {
      getConnectorState: () => initialRead,
      onConnectorState: () => unsubscribe,
    };

    const stop = createConnectorController(bridge, publish).start();
    stop();
    resolveInitialRead(connectorState({ enabled: true, authState: "authenticated" }));
    await settle();

    expect(publish).not.toHaveBeenCalled();
    expect(unsubscribe).toHaveBeenCalledOnce();
  });
});

describe("connector presentation state", () => {
  it("distinguishes status detection from a disconnected account", () => {
    expect(
      resolveConnectorConnectionStatus(connectorState({ busy: true, authState: "unknown" })),
    ).toBe("checking");
    expect(resolveConnectorConnectionStatus(connectorState())).toBe("disconnected");
  });

  it("requires enablement, authentication, and installed skills for connected state", () => {
    const connected = connectorState({ enabled: true, authState: "authenticated" });

    expect(isConnectorConnected(connected)).toBe(true);
    expect(resolveConnectorConnectionStatus(connected)).toBe("connected");
    expect(isConnectorConnected({ ...connected, skillCount: 0 })).toBe(false);
  });

  it("names the connected connectors in display order", () => {
    expect(
      connectedConnectorNames({
        feishu: connectorState(),
        dingtalk: dingtalkState({ enabled: true, authState: "authenticated" }),
      }),
    ).toEqual(["钉钉"]);
    expect(
      connectedConnectorNames({
        feishu: connectorState({ enabled: true, authState: "authenticated" }),
        dingtalk: dingtalkState({ enabled: true, authState: "authenticated" }),
      }),
    ).toEqual(["飞书", "钉钉"]);
  });
});
