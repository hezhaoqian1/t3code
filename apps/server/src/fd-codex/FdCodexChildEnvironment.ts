// @effect-diagnostics nodeBuiltinImport:off
import * as NodePath from "node:path";

import type { FdConnectorId } from "@t3tools/contracts";

import { FD_CODEX_API_KEY_ENV } from "./FdManagedCodexHome.ts";

/** An enabled desktop connector as the Agent's shell sees it. */
export interface FdCodexConnectorEnvironment {
  readonly id: FdConnectorId;
  readonly binPath: string;
  readonly configDir: string;
}

/** Each vendor CLI reads its login from the directory named by this variable. */
/**
 * Where each vendor CLI keeps its login, pointed at FD's private connector folder.
 * Every process FD runs a vendor CLI in (the Agent, 钉钉报销) uses these values.
 */
export const CONNECTOR_ENVIRONMENT: Record<
  FdConnectorId,
  (configDir: string) => Record<string, string>
> = {
  feishu: (configDir) => ({ LARKSUITE_CLI_CONFIG_DIR: configDir }),
  // Same values as the desktop's dws commands (apps/desktop/src/connectors/DingtalkConnector.ts):
  // DWS_KEYCHAIN_DIR moves the login out of the machine-wide keychain namespace.
  dingtalk: (configDir) => ({
    DWS_CONFIG_DIR: configDir,
    DWS_KEYCHAIN_DIR: NodePath.join(configDir, "keychain"),
    DWS_NO_UPDATE_CHECK: "1",
  }),
};

const INHERITED_ENV_KEYS = [
  "HOME",
  "PATH",
  "SystemRoot",
  "ComSpec",
  "TMPDIR",
  "TEMP",
  "TMP",
  "HTTP_PROXY",
  "HTTPS_PROXY",
  "NO_PROXY",
  "SSL_CERT_FILE",
  "SSL_CERT_DIR",
] as const;

export function makeFdCodexChildEnvironment(input: {
  readonly codexHome: string;
  readonly runtimeApiKey: string;
  readonly connectors?: ReadonlyArray<FdCodexConnectorEnvironment>;
  readonly inheritedEnvironment?: Readonly<Record<string, string | undefined>>;
}): NodeJS.ProcessEnv {
  if (
    input.runtimeApiKey.length === 0 ||
    input.runtimeApiKey.length > 65_536 ||
    /[\0\r\n]/.test(input.runtimeApiKey)
  ) {
    throw new Error("FD runtime credential is invalid");
  }
  const environment = makeBaseCodexChildEnvironment(input);
  environment[FD_CODEX_API_KEY_ENV] = input.runtimeApiKey;
  return environment;
}

export function makeResponsesCodexChildEnvironment(input: {
  readonly codexHome: string;
  readonly apiKeyEnv: string;
  readonly apiKey: string;
  readonly connectors?: ReadonlyArray<FdCodexConnectorEnvironment>;
  readonly inheritedEnvironment?: Readonly<Record<string, string | undefined>>;
}): NodeJS.ProcessEnv {
  if (!/^[a-zA-Z_][a-zA-Z0-9_]*$/.test(input.apiKeyEnv)) {
    throw new Error("Responses API key environment variable is invalid");
  }
  if (input.apiKey.length === 0 || input.apiKey.length > 65_536 || /[\0\r\n]/.test(input.apiKey)) {
    throw new Error("Responses API credential is invalid");
  }
  const environment = makeBaseCodexChildEnvironment(input);
  environment[input.apiKeyEnv] = input.apiKey;
  return environment;
}

function makeBaseCodexChildEnvironment(input: {
  readonly codexHome: string;
  readonly connectors?: ReadonlyArray<FdCodexConnectorEnvironment>;
  readonly inheritedEnvironment?: Readonly<Record<string, string | undefined>>;
}): NodeJS.ProcessEnv {
  if (!NodePath.isAbsolute(input.codexHome)) {
    throw new Error("Managed CODEX_HOME must be absolute");
  }
  const source = input.inheritedEnvironment ?? process.env;
  const environment: NodeJS.ProcessEnv = { CODEX_HOME: input.codexHome };
  for (const key of INHERITED_ENV_KEYS) {
    const value = source[key];
    if (value !== undefined) environment[key] = value;
  }
  const connectors = input.connectors ?? [];
  for (const connector of connectors) {
    if (!NodePath.isAbsolute(connector.configDir)) {
      throw new Error("Connector config directory must be absolute");
    }
    Object.assign(environment, CONNECTOR_ENVIRONMENT[connector.id](connector.configDir));
  }
  const connectorBins = connectors.map((connector) => connector.binPath);
  if (connectorBins.length > 0) {
    environment.PATH = [...connectorBins, ...(environment.PATH ? [environment.PATH] : [])].join(
      NodePath.delimiter,
    );
  }
  return environment;
}
