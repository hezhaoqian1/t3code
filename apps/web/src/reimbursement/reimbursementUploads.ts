/**
 * Invoices on their way into a task's 报销单: each uploads in the background,
 * then the batch goes to the local service in the order it was dropped, so
 * rows follow the files.
 *
 * @module reimbursement/reimbursementUploads
 */
import { runAtomCommand, squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts";
import { create } from "zustand";

import {
  awaitAttachmentUploads,
  forgetAttachmentUpload,
  readAttachmentUpload,
  releaseAttachmentUpload,
  startAttachmentUpload,
} from "../lib/attachmentUploadQueue";
import { randomUUID } from "../lib/utils";
import { appAtomRegistry } from "../rpc/atomRegistry";
import { describeActionError } from "../rpc/transportError";
import { reimbursementAddFilesCommand } from "../state/reimbursement";
import { fileTypeOf, MAX_FILE_BYTES } from "./claimView";

export interface PendingInvoice {
  readonly key: string;
  readonly name: string;
  /** Uploading, being read by the local service, or refused with a reason. */
  readonly status: "uploading" | "reading" | "failed";
  readonly reason: string | null;
}

interface ReimbursementUploadStore {
  readonly byThread: Readonly<Record<string, ReadonlyArray<PendingInvoice>>>;
}

const EMPTY: ReadonlyArray<PendingInvoice> = [];

export const useReimbursementUploadStore = create<ReimbursementUploadStore>(() => ({
  byThread: {},
}));

function update(
  threadId: string,
  change: (list: ReadonlyArray<PendingInvoice>) => PendingInvoice[],
) {
  useReimbursementUploadStore.setState((state) => {
    const next = change(state.byThread[threadId] ?? EMPTY);
    const { [threadId]: _previous, ...rest } = state.byThread;
    return { byThread: next.length > 0 ? { ...rest, [threadId]: next } : rest };
  });
}

/** The invoices of one task still uploading or refused. */
export function usePendingInvoices(threadId: string | null): ReadonlyArray<PendingInvoice> {
  return useReimbursementUploadStore((state) =>
    threadId ? (state.byThread[threadId] ?? EMPTY) : EMPTY,
  );
}

/** Whether a task still has invoices on the way: sending waits for them. */
export function hasInvoicesInFlight(list: ReadonlyArray<PendingInvoice>): boolean {
  return list.some((entry) => entry.status !== "failed");
}

export function dismissPendingInvoice(threadId: string, key: string): void {
  releaseAttachmentUpload(key);
  update(threadId, (list) => list.filter((entry) => entry.key !== key));
}

/**
 * Uploads the files and adds them to the claim. Files that are not PDFs or
 * pictures, or are too large, are refused at once with a reason.
 */
export async function addReimbursementFiles(input: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly files: ReadonlyArray<File>;
}): Promise<void> {
  const accepted: Array<{ key: string; name: string }> = [];
  const refused: PendingInvoice[] = [];
  for (const file of input.files) {
    const type = fileTypeOf(file);
    const key = randomUUID();
    if (!type) {
      refused.push({ key, name: file.name, status: "failed", reason: "不是 PDF 或图片" });
      continue;
    }
    if (file.size > MAX_FILE_BYTES[type]) {
      refused.push({
        key,
        name: file.name,
        status: "failed",
        reason: type === "image" ? "图片不能超过 10MB" : "PDF 不能超过 25MB",
      });
      continue;
    }
    accepted.push({ key, name: file.name });
    startAttachmentUpload({
      environmentId: input.environmentId,
      attachment: {
        id: key,
        type,
        name: file.name,
        mimeType: file.type || (type === "document" ? "application/pdf" : "image/png"),
        sizeBytes: file.size,
        file,
      },
    });
  }
  update(input.threadId, (list) => [
    ...list,
    ...accepted.map((entry) => ({ ...entry, status: "uploading" as const, reason: null })),
    ...refused,
  ]);
  if (accepted.length === 0) return;

  await awaitAttachmentUploads(accepted.map((entry) => entry.key));
  const stillWanted = new Set(
    (useReimbursementUploadStore.getState().byThread[input.threadId] ?? EMPTY).map(
      (entry) => entry.key,
    ),
  );
  const ready: Array<{ key: string; attachmentId: string; name: string }> = [];
  const failed = new Map<string, string>();
  for (const entry of accepted) {
    if (!stillWanted.has(entry.key)) continue;
    const upload = readAttachmentUpload(entry.key);
    if (upload?.status === "ready") {
      ready.push({ key: entry.key, attachmentId: upload.attachmentId, name: entry.name });
    } else {
      failed.set(entry.key, upload?.status === "failed" ? upload.reason : "上传失败");
    }
  }
  const readyKeys = new Set(ready.map((entry) => entry.key));
  update(input.threadId, (list) =>
    list.map((entry) =>
      readyKeys.has(entry.key)
        ? { ...entry, status: "reading" }
        : failed.has(entry.key)
          ? { ...entry, status: "failed", reason: failed.get(entry.key) ?? null }
          : entry,
    ),
  );
  if (ready.length === 0) return;

  const result = await runAtomCommand(
    appAtomRegistry,
    reimbursementAddFilesCommand,
    {
      environmentId: input.environmentId,
      input: {
        threadId: input.threadId,
        files: ready.map((entry) => ({ attachmentId: entry.attachmentId, name: entry.name })),
      },
    },
    { reportFailure: false, reportDefect: false },
  );
  if (result._tag === "Success") {
    for (const entry of ready) forgetAttachmentUpload(entry.key);
    update(input.threadId, (list) => list.filter((entry) => !readyKeys.has(entry.key)));
    return;
  }
  const reason = describeActionError(squashAtomCommandFailure(result));
  update(input.threadId, (list) =>
    list.map((entry) =>
      readyKeys.has(entry.key) ? { ...entry, status: "failed", reason } : entry,
    ),
  );
}
