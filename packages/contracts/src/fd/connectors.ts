import * as Schema from "effect/Schema";

import { TrimmedNonEmptyString } from "../baseSchemas.ts";

const strict = { parseOptions: { onExcessProperty: "error" as const } };

export const FD_CONNECTOR_IDS = ["feishu", "dingtalk"] as const;
export const FdConnectorId = Schema.Literals(FD_CONNECTOR_IDS);
export type FdConnectorId = typeof FdConnectorId.Type;

export const FD_CONNECTOR_DISPLAY_NAMES = {
  feishu: "飞书",
  dingtalk: "钉钉",
} as const satisfies Record<FdConnectorId, string>;
export const FdConnectorDisplayName = Schema.Literals(["飞书", "钉钉"]);
export type FdConnectorDisplayName = typeof FdConnectorDisplayName.Type;

export const FdConnectorInstallState = Schema.Literals([
  "not_installed",
  "installing",
  "installed",
  "failed",
]);
export type FdConnectorInstallState = typeof FdConnectorInstallState.Type;

export const FdConnectorAuthState = Schema.Literals([
  "unknown",
  "not_configured",
  "not_authenticated",
  "authenticating",
  "authenticated",
  "failed",
]);
export type FdConnectorAuthState = typeof FdConnectorAuthState.Type;

export const FdConnectorPath = TrimmedNonEmptyString.check(Schema.isMaxLength(4_096));
const ConnectorMessage = TrimmedNonEmptyString.check(Schema.isMaxLength(800));
const ConnectorVersion = TrimmedNonEmptyString.check(Schema.isMaxLength(128));
const ConnectorSkillName = TrimmedNonEmptyString.check(Schema.isMaxLength(128));
const ConnectorAccountLabel = TrimmedNonEmptyString.check(Schema.isMaxLength(200));

export const FdConnectorAuthAction = Schema.Struct({
  verificationUrl: Schema.String.check(Schema.isMaxLength(2_048)),
  userCode: Schema.NullOr(Schema.String.check(Schema.isMaxLength(256))),
}).annotate(strict);
export type FdConnectorAuthAction = typeof FdConnectorAuthAction.Type;

export const FdConnectorState = Schema.Struct({
  id: FdConnectorId,
  displayName: FdConnectorDisplayName,
  enabled: Schema.Boolean,
  busy: Schema.Boolean,
  installState: FdConnectorInstallState,
  authState: FdConnectorAuthState,
  /** Who the CLI is signed in as, e.g. "示例公司 · 张三". */
  accountLabel: Schema.NullOr(ConnectorAccountLabel),
  cliVersion: Schema.NullOr(ConnectorVersion),
  installedCliPath: Schema.NullOr(FdConnectorPath),
  skillsRoot: Schema.NullOr(FdConnectorPath),
  skillCount: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  installedSkillNames: Schema.Array(ConnectorSkillName),
  lastError: Schema.NullOr(ConnectorMessage),
  message: Schema.NullOr(ConnectorMessage),
  authAction: Schema.NullOr(FdConnectorAuthAction),
}).annotate(strict);
export type FdConnectorState = typeof FdConnectorState.Type;

export const FdConnectorActionResult = Schema.Struct({
  state: FdConnectorState,
}).annotate(strict);
export type FdConnectorActionResult = typeof FdConnectorActionResult.Type;

export const FdConnectorTarget = Schema.Struct({
  id: FdConnectorId,
}).annotate(strict);
export type FdConnectorTarget = typeof FdConnectorTarget.Type;

export const FdConnectorSetEnabledInput = Schema.Struct({
  id: FdConnectorId,
  enabled: Schema.Boolean,
}).annotate(strict);
export type FdConnectorSetEnabledInput = typeof FdConnectorSetEnabledInput.Type;

export const FdConnectorGetStatePayload = FdConnectorTarget;
export const FdConnectorGetStateResponse = FdConnectorState;
export const FdConnectorRefreshPayload = FdConnectorTarget;
export const FdConnectorRefreshResponse = FdConnectorActionResult;
export const FdConnectorConnectPayload = FdConnectorTarget;
export const FdConnectorConnectResponse = FdConnectorActionResult;
export const FdConnectorDisconnectPayload = FdConnectorTarget;
export const FdConnectorDisconnectResponse = FdConnectorActionResult;
export const FdConnectorSetEnabledPayload = FdConnectorSetEnabledInput;
export const FdConnectorSetEnabledResponse = FdConnectorActionResult;
export const FdConnectorStateChangedPayload = FdConnectorState;
