import {
  type FdConnectorId,
  FdConnectorConnectPayload,
  FdConnectorConnectResponse,
  FdConnectorDisconnectPayload,
  FdConnectorDisconnectResponse,
  FdConnectorGetStatePayload,
  FdConnectorGetStateResponse,
  FdConnectorRefreshPayload,
  FdConnectorRefreshResponse,
  FdConnectorSetEnabledPayload,
  FdConnectorSetEnabledResponse,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";

import type { ConnectorService } from "../../connectors/ConnectorRuntime.ts";
import * as DingtalkConnector from "../../connectors/DingtalkConnector.ts";
import * as FeishuConnector from "../../connectors/FeishuConnector.ts";
import * as ElectronWindow from "../../electron/ElectronWindow.ts";
import * as IpcChannels from "../channels.ts";
import * as DesktopIpc from "../DesktopIpc.ts";

const connectorFor = Effect.fn("desktop.ipc.connectors.resolve")(function* (id: FdConnectorId) {
  const connector: ConnectorService =
    id === "dingtalk"
      ? yield* DingtalkConnector.DingtalkConnector
      : yield* FeishuConnector.FeishuConnector;
  return connector;
});

export const installConnectorStateForwarding = Effect.fn(
  "desktop.ipc.connectors.installStateForwarding",
)(function* () {
  const electronWindow = yield* ElectronWindow.ElectronWindow;
  for (const connector of [
    yield* FeishuConnector.FeishuConnector,
    yield* DingtalkConnector.DingtalkConnector,
  ]) {
    yield* connector.subscribe((state) =>
      electronWindow.sendAll(IpcChannels.CONNECTOR_STATE_CHANGED_CHANNEL, state),
    );
  }
});

export const getState = DesktopIpc.makeIpcMethod({
  channel: IpcChannels.CONNECTOR_GET_STATE_CHANNEL,
  payload: FdConnectorGetStatePayload,
  result: FdConnectorGetStateResponse,
  handler: Effect.fn("desktop.ipc.connectors.getState")(function* ({ id }) {
    return yield* (yield* connectorFor(id)).getState;
  }),
});

export const refresh = DesktopIpc.makeIpcMethod({
  channel: IpcChannels.CONNECTOR_REFRESH_CHANNEL,
  payload: FdConnectorRefreshPayload,
  result: FdConnectorRefreshResponse,
  handler: Effect.fn("desktop.ipc.connectors.refresh")(function* ({ id }) {
    return yield* (yield* connectorFor(id)).refresh;
  }),
});

export const connect = DesktopIpc.makeIpcMethod({
  channel: IpcChannels.CONNECTOR_CONNECT_CHANNEL,
  payload: FdConnectorConnectPayload,
  result: FdConnectorConnectResponse,
  handler: Effect.fn("desktop.ipc.connectors.connect")(function* ({ id }) {
    return yield* (yield* connectorFor(id)).connect;
  }),
});

export const disconnect = DesktopIpc.makeIpcMethod({
  channel: IpcChannels.CONNECTOR_DISCONNECT_CHANNEL,
  payload: FdConnectorDisconnectPayload,
  result: FdConnectorDisconnectResponse,
  handler: Effect.fn("desktop.ipc.connectors.disconnect")(function* ({ id }) {
    return yield* (yield* connectorFor(id)).disconnect;
  }),
});

export const setEnabled = DesktopIpc.makeIpcMethod({
  channel: IpcChannels.CONNECTOR_SET_ENABLED_CHANNEL,
  payload: FdConnectorSetEnabledPayload,
  result: FdConnectorSetEnabledResponse,
  handler: Effect.fn("desktop.ipc.connectors.setEnabled")(function* ({ id, enabled }) {
    return yield* (yield* connectorFor(id)).setEnabled(enabled);
  }),
});

export const methods = [getState, refresh, connect, disconnect, setEnabled] as const;
