// @effect-diagnostics nodeBuiltinImport:off - reads the desktop's connector-state.json like the adapter.
import type { DesktopBackendConnector, FdConnectorId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as NodeFSP from "node:fs/promises";

import type { CodexSessionRuntimeOptions } from "../provider/Layers/CodexSessionRuntime.ts";

type SessionRuntime = Pick<
  CodexSessionRuntimeOptions,
  "developerInstructions" | "dynamicTools" | "dynamicToolExecutor"
>;

/**
 * FD's own rules for a connector, added to the session's developer instructions
 * while that connector is switched on. The vendored official Skills stay unchanged.
 *
 * DingTalk: `dws` marks `oa approval approve|reject|redirect-task` as needing no
 * confirmation (only revoke and create-instance ask), so without this rule
 * "把待审批都同意了" would approve every pending item in the employee's name.
 */
const CONNECTOR_DEVELOPER_INSTRUCTIONS: Partial<Record<FdConnectorId, string>> = {
  dingtalk: [
    '<fd_connector name="钉钉">',
    "钉钉连接器已开启：dws 命令以当前员工本人的身份读写钉钉。以下规则优先于 dingtalk-* Skill 里的确认规则。",
    "1. 查询类操作（待审批列表、审批详情、审批记录、表单）可以直接执行。",
    "2. 同意、拒绝、转交、撤销、评论、追加抄送、发起审批、上传审批附件，都会以员工本人名义写入钉钉。执行任何一项之前：",
    "   - 先用 detail / tasks 读出每条审批的名称、发起人、金额或事由要点、当前节点；",
    "   - 把这些内容连同准备执行的动作和审批意见一起列给员工；",
    "   - 等员工在之后的消息里明确确认（例如“确认”“执行”）再执行。即使员工在同一条消息里已经点名要处理哪条审批，也先列出再确认。",
    "3. 一次处理多条时逐条列出，确认后逐条执行、逐条回报结果；不要顺带处理没有列出的审批。",
    "4. 执行后用 detail 或 records 回读，按回读结果告诉员工是否成功，不要只凭命令退出码下结论。",
    "</fd_connector>",
  ].join("\n"),
};

/** Connectors the employee has switched on; read before every session and turn. */
export async function enabledConnectors(
  connectors: ReadonlyArray<DesktopBackendConnector> | undefined,
): Promise<ReadonlyArray<DesktopBackendConnector>> {
  const enabled = await Promise.all(
    (connectors ?? []).map((connector) => readConnectorEnabled(connector.statePath)),
  );
  return (connectors ?? []).filter((_, index) => enabled[index]);
}

async function readConnectorEnabled(statePath: string): Promise<boolean> {
  try {
    const parsed = JSON.parse(await NodeFSP.readFile(statePath, "utf8")) as { enabled?: unknown };
    return parsed.enabled === true;
  } catch {
    return false;
  }
}

export async function fdConnectorDeveloperInstructions(
  connectors: ReadonlyArray<DesktopBackendConnector> | undefined,
): Promise<string | undefined> {
  const rules = (await enabledConnectors(connectors)).flatMap((connector) => {
    const text = CONNECTOR_DEVELOPER_INSTRUCTIONS[connector.id];
    return text ? [text] : [];
  });
  return rules.length > 0 ? rules.join("\n\n") : undefined;
}

/** Appends the enabled connectors' rules to whatever runtime the session resolved. */
export function withFdConnectorInstructions<E>(
  runtime: Effect.Effect<SessionRuntime, E>,
  connectors: ReadonlyArray<DesktopBackendConnector> | undefined,
): Effect.Effect<SessionRuntime, E> {
  return Effect.flatMap(runtime, (resolved) =>
    Effect.promise(() => fdConnectorDeveloperInstructions(connectors)).pipe(
      Effect.map((rules): SessionRuntime => {
        if (!rules) return resolved;
        return {
          ...resolved,
          developerInstructions: resolved.developerInstructions
            ? `${resolved.developerInstructions}\n\n${rules}`
            : rules,
        };
      }),
    ),
  );
}
