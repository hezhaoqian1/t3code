import {
  FD_CONNECTOR_DISPLAY_NAMES,
  FD_CONNECTOR_IDS,
  type DesktopBridge,
  type FdConnectorId,
  type FdConnectorState,
} from "@t3tools/contracts";
import {
  createContext,
  createElement,
  useContext,
  useEffect,
  useMemo,
  useState,
  type ReactNode,
} from "react";

export type ConnectorBridge = Pick<DesktopBridge, "getConnectorState" | "onConnectorState">;
export type ConnectorStates = Readonly<Record<FdConnectorId, FdConnectorState>>;

function unavailableState(id: FdConnectorId): FdConnectorState {
  return {
    id,
    displayName: FD_CONNECTOR_DISPLAY_NAMES[id],
    enabled: false,
    busy: false,
    installState: "not_installed",
    authState: "unknown",
    accountLabel: null,
    cliVersion: null,
    installedCliPath: null,
    skillsRoot: null,
    skillCount: 0,
    installedSkillNames: [],
    lastError: null,
    message: "连接器只在桌面端可用。",
    authAction: null,
  };
}

function loadingState(id: FdConnectorId): FdConnectorState {
  return {
    ...unavailableState(id),
    busy: true,
    installState: "installing",
    message: `正在读取${FD_CONNECTOR_DISPLAY_NAMES[id]}连接状态…`,
  };
}

function readFailureState(id: FdConnectorId): FdConnectorState {
  const message = `读取${FD_CONNECTOR_DISPLAY_NAMES[id]}连接器状态失败。`;
  return { ...unavailableState(id), message, lastError: message };
}

const statesFor = (make: (id: FdConnectorId) => FdConnectorState): ConnectorStates =>
  Object.fromEntries(FD_CONNECTOR_IDS.map((id) => [id, make(id)])) as Record<
    FdConnectorId,
    FdConnectorState
  >;

export interface ConnectorController {
  readonly start: () => () => void;
}

/**
 * Reads every connector once and then follows the desktop's state broadcasts.
 * A broadcast that lands before a slow initial read wins: the read is dropped.
 */
export function createConnectorController(
  bridge: ConnectorBridge | undefined,
  publish: (state: FdConnectorState) => void,
): ConnectorController {
  const revisions = new Map<FdConnectorId, number>(FD_CONNECTOR_IDS.map((id) => [id, 0]));
  const bump = (id: FdConnectorId) => revisions.set(id, (revisions.get(id) ?? 0) + 1);

  return {
    start: () => {
      FD_CONNECTOR_IDS.forEach(bump);
      const getConnectorState = bridge?.getConnectorState;
      if (getConnectorState === undefined) {
        FD_CONNECTOR_IDS.forEach((id) => publish(unavailableState(id)));
        return () => FD_CONNECTOR_IDS.forEach(bump);
      }

      const unsubscribe = bridge?.onConnectorState?.((next) => {
        bump(next.id);
        publish(next);
      });
      for (const id of FD_CONNECTOR_IDS) {
        const requestedAtRevision = revisions.get(id);
        void getConnectorState(id).then(
          (next) => {
            if (revisions.get(id) === requestedAtRevision) publish(next);
          },
          () => {
            if (revisions.get(id) === requestedAtRevision) publish(readFailureState(id));
          },
        );
      }

      return () => {
        FD_CONNECTOR_IDS.forEach(bump);
        unsubscribe?.();
      };
    },
  };
}

const ConnectorStatesContext = createContext<ConnectorStates | null>(null);

export function ConnectorProvider({ children }: { readonly children: ReactNode }) {
  const bridge =
    typeof window === "undefined"
      ? undefined
      : window.desktopBridge?.getConnectorState
        ? window.desktopBridge
        : undefined;
  const [states, setStates] = useState<ConnectorStates>(() =>
    statesFor(bridge === undefined ? unavailableState : loadingState),
  );
  const controller = useMemo(
    () =>
      createConnectorController(bridge, (next) =>
        setStates((current) => ({ ...current, [next.id]: next })),
      ),
    [bridge],
  );

  useEffect(() => controller.start(), [controller]);

  return createElement(ConnectorStatesContext.Provider, { value: states }, children);
}

export function useConnectorStates(): ConnectorStates {
  const states = useContext(ConnectorStatesContext);
  if (states === null) {
    throw new Error("useConnectorStates must be used within ConnectorProvider");
  }
  return states;
}

export function useConnectorState(id: FdConnectorId): FdConnectorState {
  return useConnectorStates()[id];
}

export function isConnectorConnected(state: FdConnectorState): boolean {
  return state.enabled && state.authState === "authenticated" && state.skillCount > 0;
}

export type ConnectorConnectionStatus = "checking" | "connected" | "disconnected";

export function resolveConnectorConnectionStatus(
  state: FdConnectorState,
): ConnectorConnectionStatus {
  if (state.busy || state.authState === "unknown" || state.authState === "authenticating") {
    return "checking";
  }
  return isConnectorConnected(state) ? "connected" : "disconnected";
}

/** Names of connected connectors, for one-line summaries such as the composer menu. */
export function connectedConnectorNames(states: ConnectorStates): ReadonlyArray<string> {
  return FD_CONNECTOR_IDS.filter((id) => isConnectorConnected(states[id])).map(
    (id) => FD_CONNECTOR_DISPLAY_NAMES[id],
  );
}
