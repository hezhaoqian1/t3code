/**
 * Starting a 钉钉报销 task: from 「FD Skills」, `$报销` or the 钉钉 connector's
 * 「报销」 button. A fresh task gets its 报销单 at once; anywhere else a new task
 * opens and picks the request up when its composer mounts.
 *
 * @module reimbursement/reimbursementLaunch
 */
import { useNavigate } from "@tanstack/react-router";
import {
  isAtomCommandInterrupted,
  runAtomCommand,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentId, ReimbursementClaim, ThreadId } from "@t3tools/contracts";
import { useCallback, useEffect } from "react";
import { create } from "zustand";

import { scopeThreadRef } from "@t3tools/client-runtime/environment";

import { stackedThreadToast, toastManager } from "../components/ui/toast";
import { useRightPanelStore } from "../rightPanelStore";
import { useHandleNewThread } from "../hooks/useHandleNewThread";
import { appAtomRegistry } from "../rpc/atomRegistry";
import { describeActionError } from "../rpc/transportError";
import { isConnectorConnected, useConnectorState } from "../state/connectors";
import { reimbursementDiscardCommand, reimbursementStartCommand } from "../state/reimbursement";

/** A request older than this is stale: the new task never showed up. */
const LAUNCH_WINDOW_MS = 15_000;
const QUIET = { reportFailure: false, reportDefect: false } as const;

export const REIMBURSEMENT_SKILL_LABEL = "钉钉报销";
export const REIMBURSEMENT_SKILL_DESCRIPTION = "拖入发票，AI 帮你整理好再提交到钉钉";

const useReimbursementLaunchStore = create<{
  readonly requestedAt: number | null;
  /** Tasks whose 报销单 is being read from DingTalk: their card shows it is on its way. */
  readonly starting: ReadonlyArray<string>;
}>(() => ({
  requestedAt: null,
  starting: [],
}));

function setStarting(threadId: ThreadId, starting: boolean): void {
  useReimbursementLaunchStore.setState((state) => ({
    starting: starting
      ? [...state.starting.filter((id) => id !== threadId), threadId]
      : state.starting.filter((id) => id !== threadId),
  }));
}

/** Whether this task's 报销单 is being read from DingTalk right now. */
export function useReimbursementStarting(threadId: ThreadId | null): boolean {
  return useReimbursementLaunchStore(
    (state) => threadId !== null && state.starting.includes(threadId),
  );
}

function connectToast(navigate: () => void, description: string) {
  toastManager.add(
    stackedThreadToast({
      type: "info",
      title: "先连接钉钉",
      description,
      actionProps: { children: "去连接", onClick: navigate },
    }),
  );
}

/** Opens the 报销单 of a task that has none yet. */
async function startClaim(input: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly openConnectors: () => void;
}): Promise<void> {
  setStarting(input.threadId, true);
  const result = await runAtomCommand(
    appAtomRegistry,
    reimbursementStartCommand,
    { environmentId: input.environmentId, input: { threadId: input.threadId } },
    QUIET,
  ).finally(() => setStarting(input.threadId, false));
  if (result._tag !== "Success") {
    toastManager.add(
      stackedThreadToast({
        type: "error",
        title: "打不开报销单",
        description: describeActionError(squashAtomCommandFailure(result)),
      }),
    );
    return;
  }
  if (result.value.status === "ready") return;
  if (result.value.reason === "not_connected") {
    connectToast(input.openConnectors, result.value.message);
    return;
  }
  toastManager.add(
    stackedThreadToast({ type: "error", title: "打不开报销单", description: result.value.message }),
  );
}

/**
 * 不报销了: removes a task's 报销单, asking first when something would be lost.
 * Resolves whether it is gone.
 */
export async function discardReimbursementClaim(input: {
  readonly environmentId: EnvironmentId;
  readonly claim: ReimbursementClaim;
}): Promise<boolean> {
  const { claim } = input;
  const submitted = claim.submission !== null && !claim.submission.dryRun;
  const question = submitted
    ? "移除这张报销单？已经提交到钉钉的报销不受影响。"
    : claim.files.length > 0 || claim.rows.length > 0
      ? "不报销了？已添加的发票和填好的内容会一起移除。"
      : null;
  if (question && !window.confirm(question)) return false;
  const result = await runAtomCommand(
    appAtomRegistry,
    reimbursementDiscardCommand,
    { environmentId: input.environmentId, input: { threadId: claim.threadId } },
    QUIET,
  );
  if (result._tag === "Success") return true;
  if (!isAtomCommandInterrupted(result)) {
    toastManager.add(
      stackedThreadToast({
        type: "error",
        title: "没能移除报销单",
        description: describeActionError(squashAtomCommandFailure(result)),
      }),
    );
  }
  return false;
}

export interface ReimbursementLaunchTarget {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  /** A new task nobody has sent anything in: the 报销单 opens right here. */
  readonly fresh: boolean;
  /** The task already has a 报销单: picking 钉钉报销 again shows it. */
  readonly hasClaim?: boolean;
}

/** Starts 钉钉报销: here when the task is fresh, otherwise in a new task. */
export function useReimbursementLauncher() {
  const navigate = useNavigate();
  const dingtalk = useConnectorState("dingtalk");
  const { canStartTask, defaultProjectRef, handleNewTask, handleNewThread } = useHandleNewThread();
  const openConnectors = useCallback(
    () => void navigate({ to: "/settings/connectors" }),
    [navigate],
  );

  return useCallback(
    async (current?: ReimbursementLaunchTarget | null): Promise<void> => {
      if (!isConnectorConnected(dingtalk)) {
        connectToast(openConnectors, "连接后就能用自己的钉钉账号提交报销。");
        return;
      }
      if (current?.hasClaim && !current.fresh) {
        useRightPanelStore
          .getState()
          .open(scopeThreadRef(current.environmentId, current.threadId), "reimbursement");
        return;
      }
      if (current?.fresh) {
        await startClaim({ ...current, openConnectors });
        return;
      }
      useReimbursementLaunchStore.setState({ requestedAt: Date.now() });
      try {
        if (canStartTask) await handleNewTask();
        else if (defaultProjectRef) await handleNewThread(defaultProjectRef);
        else throw new Error("没有可以新建任务的空间。");
      } catch (error) {
        useReimbursementLaunchStore.setState({ requestedAt: null });
        toastManager.add(
          stackedThreadToast({
            type: "error",
            title: "没能新建报销任务",
            description: describeActionError(error),
          }),
        );
      }
    },
    [canStartTask, defaultProjectRef, dingtalk, handleNewTask, handleNewThread, openConnectors],
  );
}

/** In a fresh task's composer: opens the 报销单 a launcher asked for elsewhere. */
export function useReimbursementLaunchRequest(target: ReimbursementLaunchTarget | null): void {
  const requestedAt = useReimbursementLaunchStore((state) => state.requestedAt);
  const navigate = useNavigate();
  const environmentId = target?.environmentId ?? null;
  const threadId = target?.threadId ?? null;
  const fresh = target?.fresh ?? false;
  useEffect(() => {
    if (requestedAt === null || !fresh || !environmentId || !threadId) return;
    useReimbursementLaunchStore.setState({ requestedAt: null });
    if (Date.now() - requestedAt > LAUNCH_WINDOW_MS) return;
    void startClaim({
      environmentId,
      threadId,
      openConnectors: () => void navigate({ to: "/settings/connectors" }),
    });
  }, [environmentId, fresh, navigate, requestedAt, threadId]);
}
