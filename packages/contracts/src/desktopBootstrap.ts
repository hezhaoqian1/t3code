import * as Schema from "effect/Schema";

import { PortSchema, PositiveInt, TrimmedNonEmptyString } from "./baseSchemas.ts";
import { FdConnectorId } from "./fd/connectors.ts";

/**
 * Where the desktop shell keeps one connector's CLI, Skills, config and
 * on/off state. The server reads `statePath` before each session so a
 * disabled connector contributes nothing to the Agent.
 */
export const DesktopBackendConnector = Schema.Struct({
  id: FdConnectorId,
  skillsRoot: TrimmedNonEmptyString,
  binPath: TrimmedNonEmptyString,
  configDir: TrimmedNonEmptyString,
  statePath: TrimmedNonEmptyString,
}).annotate({ parseOptions: { onExcessProperty: "error" } });
export type DesktopBackendConnector = typeof DesktopBackendConnector.Type;

export const DesktopBackendBootstrap = Schema.Struct({
  mode: Schema.Literal("desktop"),
  noBrowser: Schema.Boolean,
  port: PortSchema,
  t3Home: Schema.String,
  taskWorkspaceRoot: Schema.optional(TrimmedNonEmptyString),
  host: Schema.Literal("127.0.0.1"),
  desktopBootstrapToken: Schema.String,
  otlpTracesUrl: Schema.optional(Schema.String),
  otlpMetricsUrl: Schema.optional(Schema.String),
  desktopTelemetryFd: Schema.optionalKey(PositiveInt),
  desktopTelemetryControlFd: Schema.optionalKey(PositiveInt),
  fdRuntimeCredentialFd: Schema.optionalKey(Schema.Literal(6)),
  resourceMonitorPath: Schema.optionalKey(TrimmedNonEmptyString),
  fdConnectors: Schema.optionalKey(Schema.Array(DesktopBackendConnector)),
  fdPresentationSkillRoot: Schema.optionalKey(TrimmedNonEmptyString),
}).annotate({ parseOptions: { onExcessProperty: "error" } });

export type DesktopBackendBootstrap = typeof DesktopBackendBootstrap.Type;
