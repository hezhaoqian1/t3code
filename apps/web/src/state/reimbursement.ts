/**
 * RPC commands and the live 报销单 of a 钉钉报销 task. Every one acts through the
 * employee's own DingTalk login on the local service.
 *
 * @module state/reimbursement
 */
import {
  createEnvironmentRpcCommand,
  createEnvironmentRpcSubscriptionAtomFamily,
} from "@t3tools/client-runtime/state/runtime";
import {
  WS_METHODS,
  type EnvironmentId,
  type ReimbursementClaim,
  type ThreadId,
} from "@t3tools/contracts";

import { connectionAtomRuntime } from "../connection/runtime";
import { useEnvironmentQuery } from "./query";

const perThread = {
  mode: "serial" as const,
  key: ({ environmentId, input }: { environmentId: string; input: { threadId: string } }) =>
    JSON.stringify([environmentId, input.threadId]),
};

export const reimbursementStartCommand = createEnvironmentRpcCommand(connectionAtomRuntime, {
  label: "打开报销单",
  tag: WS_METHODS.fdReimbursementStart,
  concurrency: perThread,
});

export const reimbursementDiscardCommand = createEnvironmentRpcCommand(connectionAtomRuntime, {
  label: "移除报销单",
  tag: WS_METHODS.fdReimbursementDiscard,
  concurrency: perThread,
});

export const reimbursementAddFilesCommand = createEnvironmentRpcCommand(connectionAtomRuntime, {
  label: "添加报销附件",
  tag: WS_METHODS.fdReimbursementAddFiles,
  concurrency: perThread,
});

export const reimbursementEditCommand = createEnvironmentRpcCommand(connectionAtomRuntime, {
  label: "修改报销单",
  tag: WS_METHODS.fdReimbursementEdit,
  concurrency: perThread,
});

export const reimbursementListRelatedCommand = createEnvironmentRpcCommand(connectionAtomRuntime, {
  label: "读取可关联的审批",
  tag: WS_METHODS.fdReimbursementListRelated,
});

export const reimbursementReviewCommand = createEnvironmentRpcCommand(connectionAtomRuntime, {
  label: "检查报销单",
  tag: WS_METHODS.fdReimbursementReview,
  concurrency: perThread,
});

export const reimbursementSubmitCommand = createEnvironmentRpcCommand(connectionAtomRuntime, {
  label: "提交报销",
  tag: WS_METHODS.fdReimbursementSubmit,
  // A second click waits for the first submission instead of racing it.
  concurrency: { mode: "singleFlight", key: ({ input }) => input.digest },
});

export const reimbursementClaimEvents = createEnvironmentRpcSubscriptionAtomFamily(
  connectionAtomRuntime,
  {
    label: "environment-data:fd-reimbursement:claim",
    tag: WS_METHODS.subscribeFdReimbursementClaim,
  },
);

export interface ReimbursementClaimView {
  /** The task's 报销单; null when it has none (or before the first update arrives). */
  readonly claim: ReimbursementClaim | null;
  /** False until the local service has said whether the task has one. */
  readonly loaded: boolean;
}

/** The live 报销单 of a task. */
export function useReimbursementClaim(
  environmentId: EnvironmentId | null,
  threadId: ThreadId | null,
): ReimbursementClaimView {
  const query = useEnvironmentQuery(
    environmentId && threadId
      ? reimbursementClaimEvents({ environmentId, input: { threadId } })
      : null,
  );
  return { claim: query.data?.claim ?? null, loaded: query.data !== null };
}
