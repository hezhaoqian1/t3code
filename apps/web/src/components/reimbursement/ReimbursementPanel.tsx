/**
 * The 「报销单」 tab of a 钉钉报销 task's right panel: the live claim the employee
 * and the AI both edit, and the confirm card that only the employee submits.
 */
import { LoaderIcon, ReceiptTextIcon } from "lucide-react";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts";

import { claimStage } from "../../reimbursement/claimView";
import { useReimbursementLauncher } from "../../reimbursement/reimbursementLaunch";
import { useReimbursementClaim } from "../../state/reimbursement";
import { ScrollArea } from "../ui/scroll-area";
import {
  ClaimConfirmCard,
  ClaimFields,
  ClaimFiles,
  ClaimProblems,
  ClaimSubmitFailure,
  ClaimRows,
  ClaimSubmittedCard,
  InvoiceDropzone,
  ReviewButton,
} from "./ClaimEditor";

const STAGE_LABEL = {
  editing: "实时更新 · 可以直接改",
  checked: "已检查，等你确认",
  submitting: "正在提交…",
  submitted: "已提交",
  dry_run: "预演完成",
} as const;

function Section(props: { readonly title: string; readonly children: React.ReactNode }) {
  return (
    <section className="flex flex-col gap-2">
      <h3 className="text-xs font-medium text-muted-foreground">{props.title}</h3>
      {props.children}
    </section>
  );
}

export function ReimbursementPanel(props: {
  readonly environmentId: EnvironmentId | null;
  readonly threadId: ThreadId | null;
}) {
  const { claim, loaded } = useReimbursementClaim(props.environmentId, props.threadId);
  const launch = useReimbursementLauncher();
  if (!claim || !props.environmentId) {
    return (
      <div className="flex h-full flex-col items-center justify-center gap-2 p-6 text-center text-sm text-muted-foreground">
        {loaded ? (
          <>
            <ReceiptTextIcon className="size-6" />
            这个任务没有报销单。要报销，请在「FD Skills」里选「钉钉报销」。
          </>
        ) : (
          <LoaderIcon className="size-5 animate-spin" />
        )}
      </div>
    );
  }
  const context = { environmentId: props.environmentId, claim };
  const stage = claimStage(claim);
  return (
    <div className="flex h-full min-h-0 flex-col">
      <header className="flex items-center justify-between gap-3 border-b border-border px-4 py-2.5">
        <div className="min-w-0">
          <h2 className="flex items-center gap-1.5 text-sm font-semibold text-foreground">
            <ReceiptTextIcon className="size-4 shrink-0 text-primary" />
            报销单
          </h2>
          <p className="truncate text-[11px] text-muted-foreground">
            钉钉「{claim.form.processName}」
            {claim.form.applicantName ? ` · ${claim.form.applicantName}` : ""}
          </p>
        </div>
        <span className="shrink-0 rounded-full bg-muted px-2 py-0.5 text-[11px] text-muted-foreground">
          {STAGE_LABEL[stage]}
        </span>
      </header>
      <ScrollArea className="min-h-0 flex-1">
        <div className="flex flex-col gap-5 p-4">
          {stage === "submitted" || stage === "dry_run" ? (
            <ClaimSubmittedCard claim={claim} onNext={() => void launch(null)} />
          ) : null}
          <Section title={claim.form.table.label}>
            <ClaimRows {...context} />
          </Section>
          <Section title={claim.form.attachmentLabel}>
            <ClaimFiles {...context} />
            <InvoiceDropzone {...context} compact />
          </Section>
          <Section title="报销信息">
            <ClaimFields {...context} />
          </Section>
          {stage === "editing" || stage === "dry_run" ? (
            <div className="flex flex-col gap-2">
              {stage === "editing" ? <ClaimSubmitFailure claim={claim} /> : null}
              <ClaimProblems claim={claim} />
              <ReviewButton {...context} />
            </div>
          ) : null}
          {stage === "checked" || stage === "submitting" ? <ClaimConfirmCard {...context} /> : null}
          <p className="text-[11px] leading-5 text-muted-foreground">
            金额只来自发票和你给的数字（在这里填，或在对话里告诉 AI），AI 不会自己算或改。发给 AI
            的银行账号是打码的。
          </p>
        </div>
      </ScrollArea>
    </div>
  );
}
