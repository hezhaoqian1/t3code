/**
 * Step 1 of a 钉钉报销 task: the 报销单 above a new task's composer. The employee
 * drops invoices here, writes one sentence below, and hands it to the AI.
 */
import { ChevronDownIcon, ChevronUpIcon, LoaderIcon, ReceiptTextIcon, XIcon } from "lucide-react";
import type { EnvironmentId, ReimbursementClaim } from "@t3tools/contracts";
import { useState } from "react";

import { claimSummary } from "../../reimbursement/claimView";
import { discardReimbursementClaim } from "../../reimbursement/reimbursementLaunch";
import {
  ClaimFields,
  ClaimFiles,
  ClaimHeaderLine,
  ClaimRows,
  InvoiceDropzone,
} from "./ClaimEditor";

/** Shown the moment 钉钉报销 is picked, while FD reads the template from DingTalk. */
export function ReimbursementStartingCard() {
  return (
    <section
      aria-label="报销单"
      aria-busy="true"
      className="mx-2 mt-2 flex flex-col gap-2 rounded-xl border border-border bg-muted/30 px-3 py-2.5"
    >
      <div className="flex items-center gap-1.5">
        <ReceiptTextIcon className="size-4 shrink-0 text-primary" />
        <span className="text-sm font-medium text-foreground">报销单</span>
      </div>
      <div className="flex items-center gap-2 rounded-lg border border-dashed border-border px-3 py-4 text-xs text-muted-foreground">
        <LoaderIcon className="size-3.5 shrink-0 animate-spin" />
        正在从钉钉读取「报销审批」模板…
      </div>
    </section>
  );
}

export function ReimbursementComposerCard(props: {
  readonly environmentId: EnvironmentId;
  readonly claim: ReimbursementClaim;
}) {
  const { claim } = props;
  const context = { environmentId: props.environmentId, claim };
  // A first claim has no bank account or other remembered values yet: show the fields.
  const [editingHeader, setEditingHeader] = useState(() =>
    claim.problems.some(
      (problem) => problem.startsWith("请填写「") || problem === "请选择提交部门",
    ),
  );
  const onDiscard = () =>
    void discardReimbursementClaim({ environmentId: props.environmentId, claim });
  return (
    <section
      aria-label="报销单"
      className="mx-2 mt-2 flex max-h-[48vh] flex-col overflow-hidden rounded-xl border border-border bg-muted/30"
    >
      <header className="flex items-center justify-between gap-2 px-3 pt-2.5 pb-1.5">
        <div className="flex min-w-0 items-center gap-1.5">
          <ReceiptTextIcon className="size-4 shrink-0 text-primary" />
          <span className="text-sm font-medium text-foreground">报销单</span>
          <span className="truncate text-[11px] text-muted-foreground">
            提交到钉钉「{claim.form.processName}」
            {claim.form.applicantName ? ` · 以${claim.form.applicantName}的名义` : ""}
          </span>
        </div>
        <button
          type="button"
          aria-label="不报销了，移除报销单"
          title="不报销了，移除报销单"
          className="flex shrink-0 items-center gap-0.5 rounded px-1.5 py-0.5 text-[11px] text-muted-foreground hover:bg-muted hover:text-foreground"
          onClick={onDiscard}
        >
          <XIcon className="size-3.5" />
          移除
        </button>
      </header>
      <div className="flex min-h-0 flex-col gap-2.5 overflow-y-auto px-3 pb-3">
        <InvoiceDropzone {...context} compact={claim.files.length > 0} />
        <ClaimFiles {...context} />
        {claim.rows.length > 0 ? <ClaimRows {...context} /> : null}
        <p className="text-xs text-muted-foreground">{claimSummary(claim)}</p>
        <div className="flex flex-col gap-2 border-t border-border/60 pt-2">
          <div className="flex items-start justify-between gap-2">
            <ClaimHeaderLine claim={claim} />
            <button
              type="button"
              className="inline-flex shrink-0 items-center gap-0.5 text-[11px] text-primary hover:underline"
              onClick={() => setEditingHeader((value) => !value)}
            >
              {editingHeader ? "收起" : "修改"}
              {editingHeader ? (
                <ChevronUpIcon className="size-3" />
              ) : (
                <ChevronDownIcon className="size-3" />
              )}
            </button>
          </div>
          {editingHeader ? <ClaimFields {...context} /> : null}
        </div>
      </div>
    </section>
  );
}
