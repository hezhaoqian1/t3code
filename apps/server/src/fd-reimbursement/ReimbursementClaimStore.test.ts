// @effect-diagnostics nodeBuiltinImport:off
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { ThreadId, type ReimbursementClaim, type ReimbursementForm } from "@t3tools/contracts";
import { describe, expect, it } from "@effect/vitest";

import { createClaim, type StoredClaim } from "./ReimbursementClaim.ts";
import {
  CLAIM_MAX_IDLE_MS,
  ReimbursementClaimStore,
  SUBMITTED_FILES_MAX_AGE_MS,
} from "./ReimbursementClaimStore.ts";

const FORM: ReimbursementForm = {
  processCode: "PROC-EXAMPLE",
  processName: "报销审批",
  applicantName: null,
  departments: [{ id: "42", name: "示例部门" }],
  fields: [],
  table: {
    label: "报销明细",
    amountLabel: "报销金额(元)",
    categoryLabel: null,
    categoryOptions: [],
    detailLabel: null,
    note: null,
  },
  attachmentLabel: "附件",
  remembered: [],
  savedBankAccount: null,
};

const tempDir = () => NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-reimbursement-store-"));
const storedFor = (threadId: string, now = 0): StoredClaim => ({
  claim: createClaim({ threadId: ThreadId.make(threadId), form: FORM, bankAccount: null, now }),
  employeeAmounts: ["3"],
});

describe("ReimbursementClaimStore", () => {
  it("keeps a claim across restarts and tells subscribers about changes", async () => {
    const stateDir = tempDir();
    const store = new ReimbursementClaimStore(stateDir);
    const thread = ThreadId.make("thread-a");
    expect(await store.get(thread)).toBeNull();
    const seen: Array<ReimbursementClaim | null> = [];
    const unsubscribe = store.subscribe(thread, (stored) => seen.push(stored?.claim ?? null));
    const stored = storedFor("thread-a");
    await store.put(stored);
    expect(await new ReimbursementClaimStore(stateDir).get(thread)).toEqual(stored);
    await store.delete(thread);
    unsubscribe();
    await store.put(stored);
    expect(seen).toEqual([stored.claim, null]);
    // Another task never reads this one's claim.
    expect(await store.get(ThreadId.make("thread-b"))).toBeNull();
  });

  it("copies files into the task and finds them by id only", async () => {
    const stateDir = tempDir();
    const store = new ReimbursementClaimStore(stateDir);
    const thread = ThreadId.make("thread-a");
    const source = NodePath.join(stateDir, "upload.PDF");
    NodeFS.writeFileSync(source, "%PDF-1.4");
    const { id, path } = await store.importFile(thread, source);
    expect(NodePath.extname(path)).toBe(".pdf");
    expect(await store.filePath(thread, id)).toBe(path);
    expect(await store.filePath(ThreadId.make("thread-b"), id)).toBeNull();
    expect(await store.filePath(thread, "../upload")).toBeNull();
    await store.pruneFiles(storedFor("thread-a"));
    expect(await store.filePath(thread, id)).toBeNull();
  });

  it("deletes idle claims and the files of long-submitted ones", async () => {
    const stateDir = tempDir();
    const store = new ReimbursementClaimStore(stateDir);
    const now = CLAIM_MAX_IDLE_MS * 2;
    const idle = storedFor("thread-idle", now - CLAIM_MAX_IDLE_MS - 1);
    const fresh = storedFor("thread-fresh", now);
    const submitted: StoredClaim = {
      ...storedFor("thread-done", now),
      claim: {
        ...storedFor("thread-done", now).claim,
        submission: {
          processInstanceId: "inst-1",
          title: null,
          dryRun: false,
          verification: {
            rowsExpected: 1,
            rowsWithAmount: 1,
            attachmentsExpected: 1,
            attachmentsSaved: 1,
          },
          warnings: [],
          at: now - SUBMITTED_FILES_MAX_AGE_MS - 1,
        },
      },
    };
    for (const entry of [idle, fresh, submitted]) await store.put(entry);
    const source = NodePath.join(stateDir, "a.pdf");
    NodeFS.writeFileSync(source, "%PDF-1.4");
    const doneFile = await store.importFile(submitted.claim.threadId, source);
    const freshFile = await store.importFile(fresh.claim.threadId, source);

    expect(await store.sweep(now)).toBe(1);
    expect(await new ReimbursementClaimStore(stateDir).get(idle.claim.threadId)).toBeNull();
    expect(await store.get(fresh.claim.threadId)).toEqual(fresh);
    expect(await store.filePath(fresh.claim.threadId, freshFile.id)).toBe(freshFile.path);
    expect(await store.get(submitted.claim.threadId)).toEqual(submitted);
    expect(await store.filePath(submitted.claim.threadId, doneFile.id)).toBeNull();
  });
});
