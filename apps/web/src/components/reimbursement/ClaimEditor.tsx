/**
 * The pieces of a 钉钉报销 task's 报销单, shared by the card above a new task's
 * composer and the 「报销单」 tab of the right panel. Every change goes to the
 * local service, which checks it and sends the claim back to both.
 */
import {
  CheckCircle2Icon,
  FileTextIcon,
  ImageIcon,
  LoaderIcon,
  PlusIcon,
  TriangleAlertIcon,
  UploadIcon,
  XIcon,
} from "lucide-react";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import type {
  EnvironmentId,
  ReimbursementClaim,
  ReimbursementClaimEdit,
  ReimbursementClaimRow,
  ReimbursementField,
  ReimbursementRelatedInstance,
} from "@t3tools/contracts";
import { useEffect, useRef, useState, type DragEvent, type ReactNode } from "react";

import { cn } from "../../lib/utils";
import {
  amountSourceLabel,
  changedByAssistant,
  claimStage,
  claimTotal,
  confirmLines,
  describeClaimFile,
  formatYuan,
  normalizeAmountInput,
  routeNodeLabel,
  shownAmount,
} from "../../reimbursement/claimView";
import {
  addReimbursementFiles,
  dismissPendingInvoice,
  usePendingInvoices,
} from "../../reimbursement/reimbursementUploads";
import { describeActionError } from "../../rpc/transportError";
import {
  reimbursementEditCommand,
  reimbursementListRelatedCommand,
  reimbursementReviewCommand,
  reimbursementSubmitCommand,
} from "../../state/reimbursement";
import { useAtomCommand } from "../../state/use-atom-command";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "../ui/select";
import { Textarea } from "../ui/textarea";
import { stackedThreadToast, toastManager } from "../ui/toast";

const QUIET = { reportFailure: false, reportDefect: false } as const;
const NO_RELATION = "__none__";
const HIGHLIGHT =
  "bg-amber-100/80 ring-1 ring-amber-300/70 dark:bg-amber-500/15 dark:ring-amber-500/30";

export interface ClaimContext {
  readonly environmentId: EnvironmentId;
  readonly claim: ReimbursementClaim;
}

function failureText(result: Parameters<typeof squashAtomCommandFailure>[0]): string {
  return describeActionError(squashAtomCommandFailure(result));
}

function failureReason(result: Parameters<typeof squashAtomCommandFailure>[0]): string | null {
  const error = squashAtomCommandFailure(result) as { readonly reason?: unknown } | null;
  return typeof error?.reason === "string" ? error.reason : null;
}

/** Whether the employee can still change the claim. */
export function claimEditable(claim: ReimbursementClaim): boolean {
  const stage = claimStage(claim);
  return stage !== "submitting" && stage !== "submitted";
}

/** Sends the employee's edits; a refusal shows what to fix. */
export function useClaimEdit(context: ClaimContext) {
  const edit = useAtomCommand(reimbursementEditCommand, QUIET);
  return async (edits: ReimbursementClaimEdit[]): Promise<boolean> => {
    const result = await edit({
      environmentId: context.environmentId,
      input: { threadId: context.claim.threadId, edits },
    });
    if (result._tag === "Success") return true;
    if (!isAtomCommandInterrupted(result)) {
      toastManager.add(
        stackedThreadToast({ type: "error", title: "没改成", description: failureText(result) }),
      );
    }
    return false;
  };
}

/** A text box that keeps its own text while focused and sends it on blur. */
function CommitText(props: {
  readonly value: string;
  readonly multiline?: boolean;
  readonly disabled?: boolean;
  readonly placeholder?: string;
  readonly maxLength: number;
  readonly inputMode?: "decimal" | "numeric";
  readonly ariaLabel: string;
  readonly className?: string;
  readonly validate?: (text: string) => string | null;
  readonly onCommit: (text: string) => void;
}) {
  const [text, setText] = useState(props.value);
  const [invalid, setInvalid] = useState(false);
  useEffect(() => {
    setText(props.value);
    setInvalid(false);
  }, [props.value]);
  const commit = () => {
    if (text === props.value) return;
    const next = props.validate ? props.validate(text) : text;
    if (next === null) {
      setInvalid(true);
      return;
    }
    setInvalid(false);
    if (next !== props.value) props.onCommit(next);
    else setText(props.value);
  };
  if (props.multiline) {
    return (
      <Textarea
        aria-label={props.ariaLabel}
        value={text}
        disabled={props.disabled}
        placeholder={props.placeholder}
        maxLength={props.maxLength}
        className={cn("min-h-0 [&_textarea]:min-h-9", props.className)}
        onChange={(event) => setText(event.target.value)}
        onBlur={commit}
      />
    );
  }
  return (
    <Input
      aria-label={props.ariaLabel}
      value={text}
      disabled={props.disabled}
      placeholder={props.placeholder}
      maxLength={props.maxLength}
      inputMode={props.inputMode}
      aria-invalid={invalid || undefined}
      className={props.className}
      onChange={(event) => setText(event.target.value)}
      onBlur={commit}
      onKeyDown={(event) => {
        if (event.key === "Enter") event.currentTarget.blur();
      }}
    />
  );
}

const validateAmount = (text: string) => (text.trim() === "" ? "" : normalizeAmountInput(text));

/** Drop zone and file picker for invoices. */
export function InvoiceDropzone(props: ClaimContext & { readonly compact?: boolean }) {
  const inputRef = useRef<HTMLInputElement>(null);
  const [dragging, setDragging] = useState(false);
  const disabled = !claimEditable(props.claim);
  const add = (files: FileList | null) => {
    if (!files || files.length === 0) return;
    void addReimbursementFiles({
      environmentId: props.environmentId,
      threadId: props.claim.threadId,
      files: [...files],
    });
  };
  const onDrop = (event: DragEvent<HTMLElement>) => {
    event.preventDefault();
    event.stopPropagation();
    setDragging(false);
    if (!disabled) add(event.dataTransfer.files);
  };
  return (
    <>
      <input
        ref={inputRef}
        type="file"
        multiple
        hidden
        accept="application/pdf,.pdf,image/png,image/jpeg,image/gif,image/webp,image/bmp,.heic"
        onChange={(event) => {
          add(event.target.files);
          event.target.value = "";
        }}
      />
      <button
        type="button"
        disabled={disabled}
        onClick={() => inputRef.current?.click()}
        onDragOver={(event) => {
          event.preventDefault();
          event.stopPropagation();
          if (!disabled) setDragging(true);
        }}
        onDragLeave={() => setDragging(false)}
        onDrop={onDrop}
        className={cn(
          "flex w-full items-center justify-center gap-2 rounded-lg border border-dashed border-border text-muted-foreground transition-colors hover:border-primary/50 hover:bg-primary/5 hover:text-foreground disabled:cursor-not-allowed disabled:opacity-50",
          props.compact ? "px-3 py-2 text-xs" : "px-4 py-5 text-sm",
          dragging && "border-primary bg-primary/10 text-foreground",
        )}
      >
        <UploadIcon className="size-4 shrink-0" />
        {props.compact
          ? "添加发票"
          : "把发票 PDF 或截图拖到这里，或点击选择（PDF 自动读出金额和日期，图片手动填）"}
      </button>
    </>
  );
}

/** The claim's files and those still uploading. */
export function ClaimFiles(props: ClaimContext) {
  const { claim } = props;
  const pending = usePendingInvoices(claim.threadId);
  const edit = useClaimEdit(props);
  const editable = claimEditable(claim);
  if (claim.files.length === 0 && pending.length === 0) return null;
  return (
    <ul className="flex flex-wrap gap-1.5">
      {claim.files.map((file) => (
        <li
          key={file.id}
          className={cn(
            "flex max-w-full items-center gap-1.5 rounded-md border border-border bg-background px-2 py-1 text-xs",
            file.note && "border-amber-300/70 dark:border-amber-500/40",
          )}
          title={file.note ?? file.name}
        >
          {file.kind === "pdf" ? (
            <FileTextIcon className="size-3.5 shrink-0 text-muted-foreground" />
          ) : (
            <ImageIcon className="size-3.5 shrink-0 text-muted-foreground" />
          )}
          <span className="max-w-40 truncate text-foreground">{file.name}</span>
          <span className="max-w-56 truncate text-muted-foreground">{describeClaimFile(file)}</span>
          {editable ? (
            <button
              type="button"
              aria-label={`移除 ${file.name}`}
              className="rounded p-0.5 text-muted-foreground hover:bg-muted hover:text-foreground"
              onClick={() => void edit([{ type: "remove_file", fileId: file.id }])}
            >
              <XIcon className="size-3" />
            </button>
          ) : null}
        </li>
      ))}
      {pending.map((entry) => (
        <li
          key={entry.key}
          className={cn(
            "flex max-w-full items-center gap-1.5 rounded-md border border-border bg-muted/40 px-2 py-1 text-xs",
            entry.status === "failed" && "border-destructive/40 text-destructive",
          )}
        >
          {entry.status === "failed" ? (
            <TriangleAlertIcon className="size-3.5 shrink-0" />
          ) : (
            <LoaderIcon className="size-3.5 shrink-0 animate-spin text-muted-foreground" />
          )}
          <span className="max-w-40 truncate">{entry.name}</span>
          <span className="max-w-56 truncate text-muted-foreground">
            {entry.status === "uploading"
              ? "上传中…"
              : entry.status === "reading"
                ? "读取发票…"
                : entry.reason}
          </span>
          {entry.status === "failed" ? (
            <button
              type="button"
              aria-label={`不再添加 ${entry.name}`}
              className="rounded p-0.5 hover:bg-muted"
              onClick={() => dismissPendingInvoice(claim.threadId, entry.key)}
            >
              <XIcon className="size-3" />
            </button>
          ) : null}
        </li>
      ))}
    </ul>
  );
}

function RowEditor(
  props: ClaimContext & { readonly row: ReimbursementClaimRow; readonly index: number },
) {
  const { claim, row } = props;
  const { table } = claim.form;
  const edit = useClaimEdit(props);
  const editable = claimEditable(claim);
  const source = amountSourceLabel(row);
  const file = row.fileId ? claim.files.find((entry) => entry.id === row.fileId) : undefined;
  // 业务招待费, 办公用品, 采购用品: several invoices in one row, totalled by FD.
  const merged = row.groupFileIds.length > 0;
  const mergedNames = row.groupFileIds.map(
    (fileId) => claim.files.find((entry) => entry.id === fileId)?.name ?? fileId,
  );
  const update = (change: { amount?: string; category?: string; detail?: string }) =>
    void edit([{ type: "update_row", rowId: row.id, ...change }]);
  return (
    <div
      className={cn(
        "flex flex-col gap-2 rounded-lg border border-border p-2.5 transition-colors",
        changedByAssistant(claim, { rowId: row.id }) && HIGHLIGHT,
      )}
    >
      <div className="flex items-center justify-between gap-2 text-[11px] text-muted-foreground">
        <span className="min-w-0 truncate" title={merged ? mergedNames.join("\n") : undefined}>
          第 {props.index + 1} 行
          {merged
            ? ` · ${String(row.groupFileIds.length)} 张发票合计`
            : file
              ? ` · ${file.name}`
              : ""}
          {source ? ` · 金额来自${source}` : ""}
        </span>
        {editable ? (
          <button
            type="button"
            className="shrink-0 rounded px-1 hover:bg-muted hover:text-foreground"
            onClick={() => void edit([{ type: "remove_row", rowId: row.id }])}
          >
            删除
          </button>
        ) : null}
      </div>
      <div className="grid gap-2 sm:grid-cols-[7.5rem_9rem_minmax(0,1fr)]">
        <CommitText
          ariaLabel={`第 ${props.index + 1} 行${table.amountLabel}`}
          value={shownAmount(row.amount)}
          placeholder="金额待填"
          inputMode="decimal"
          maxLength={20}
          disabled={!editable || merged}
          validate={(text) => {
            const amount = validateAmount(text);
            return amount === null ? null : amount === "" ? "" : amount;
          }}
          onCommit={(amount) => {
            if (normalizeAmountInput(amount) !== normalizeAmountInput(row.amount))
              update({ amount });
          }}
        />
        {table.categoryLabel ? (
          <Select
            value={row.category || null}
            disabled={!editable}
            onValueChange={(value) => {
              if (typeof value === "string" && value !== row.category) update({ category: value });
            }}
          >
            <SelectTrigger aria-label={`第 ${props.index + 1} 行${table.categoryLabel}`}>
              <SelectValue placeholder={`请选择${table.categoryLabel}`} />
            </SelectTrigger>
            <SelectContent>
              {table.categoryOptions.map((option) => (
                <SelectItem key={option} value={option}>
                  {option}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        ) : null}
        {table.detailLabel ? (
          <CommitText
            multiline
            ariaLabel={`第 ${props.index + 1} 行${table.detailLabel}`}
            value={row.detail}
            placeholder="写清楚这笔钱花在哪、为什么花"
            maxLength={500}
            disabled={!editable}
            onCommit={(detail) => update({ detail })}
          />
        ) : null}
      </div>
      {merged ? (
        <p className="text-[11px] leading-5 text-muted-foreground">
          合并了 {mergedNames.join("、")}
          。金额按发票自动合计；费用明细按公司格式生成，增减发票时会重新生成。
        </p>
      ) : null}
      {row.foreignAmount && row.amount === "" ? (
        <p className="text-[11px] text-amber-700 dark:text-amber-400">
          外币 {row.foreignAmount}：请填卡上实际扣的人民币，或在对话里告诉 AI。
        </p>
      ) : null}
    </div>
  );
}

/** The 报销明细 rows, editable, with the total. */
export function ClaimRows(props: ClaimContext) {
  const { claim } = props;
  const edit = useClaimEdit(props);
  const { total, missing } = claimTotal(claim.rows);
  return (
    <div className="flex flex-col gap-2">
      {claim.rows.map((row, index) => (
        <RowEditor key={row.id} {...props} row={row} index={index} />
      ))}
      <div className="flex items-center justify-between gap-3 text-sm">
        {claimEditable(claim) ? (
          <Button size="xs" variant="outline" onClick={() => void edit([{ type: "add_row" }])}>
            <PlusIcon />
            添加一行
          </Button>
        ) : (
          <span />
        )}
        {claim.rows.length > 0 ? (
          <span className="text-muted-foreground">
            合计{missing > 0 ? `（${String(missing)} 行待填）` : ""}
            <span className="ml-2 font-semibold text-foreground">¥{formatYuan(total)}</span>
          </span>
        ) : null}
      </div>
    </div>
  );
}

function FieldLabel(props: { readonly field: ReimbursementField; readonly children?: ReactNode }) {
  return (
    <span className="text-[11px] text-muted-foreground">
      {props.field.label}
      {props.field.required ? <span className="ml-0.5 text-destructive">*</span> : null}
      {props.children}
    </span>
  );
}

function RelateField(props: ClaimContext & { readonly field: ReimbursementField }) {
  const { claim, field } = props;
  const edit = useClaimEdit(props);
  const listRelated = useAtomCommand(reimbursementListRelatedCommand, QUIET);
  const [instances, setInstances] = useState<ReadonlyArray<ReimbursementRelatedInstance> | null>(
    null,
  );
  const [error, setError] = useState<string | null>(null);
  const loading = useRef(false);
  const value = claim.values.find((entry) => entry.label === field.label)?.value ?? "";
  const load = async () => {
    if (instances !== null || loading.current) return;
    loading.current = true;
    const result = await listRelated({
      environmentId: props.environmentId,
      input: { threadId: claim.threadId },
    });
    loading.current = false;
    if (result._tag === "Success") setInstances(result.value.instances);
    else if (!isAtomCommandInterrupted(result)) setError(failureText(result));
  };
  const selected = instances?.find((instance) => instance.processInstanceId === value);
  return (
    <label className="flex flex-col gap-1">
      <FieldLabel field={field}>{field.required ? null : "（选填）"}</FieldLabel>
      <Select
        value={value || NO_RELATION}
        disabled={!claimEditable(claim)}
        onOpenChange={(open) => {
          if (open) void load();
        }}
        onValueChange={(next) => {
          const chosen = next === NO_RELATION || typeof next !== "string" ? "" : next;
          if (chosen !== value)
            void edit([{ type: "set_value", label: field.label, value: chosen }]);
        }}
      >
        <SelectTrigger aria-label={field.label}>
          <SelectValue>{value ? (selected ? selected.title : "已关联") : "不关联"}</SelectValue>
        </SelectTrigger>
        <SelectContent>
          <SelectItem value={NO_RELATION}>不关联</SelectItem>
          {instances === null && !error ? (
            <div className="px-2 py-1.5 text-xs text-muted-foreground">正在读取你发起的审批…</div>
          ) : null}
          {error ? <div className="px-2 py-1.5 text-xs text-destructive">{error}</div> : null}
          {instances?.length === 0 ? (
            <div className="px-2 py-1.5 text-xs text-muted-foreground">
              近 4 个月没有可关联的审批
            </div>
          ) : null}
          {instances?.map((instance) => (
            <SelectItem key={instance.processInstanceId} value={instance.processInstanceId}>
              {instance.templateName} · {instance.title} · {instance.status}
            </SelectItem>
          ))}
        </SelectContent>
      </Select>
    </label>
  );
}

function BankAccountField(props: ClaimContext & { readonly field: ReimbursementField }) {
  const { claim, field } = props;
  const edit = useClaimEdit(props);
  const [editing, setEditing] = useState(claim.bankAccount === null);
  useEffect(() => {
    if (claim.bankAccount === null) setEditing(true);
  }, [claim.bankAccount]);
  const editable = claimEditable(claim);
  if (!editing && claim.bankAccount) {
    return (
      <div className="flex flex-col gap-1">
        <FieldLabel field={field} />
        <div className="flex h-9 items-center justify-between gap-2 rounded-lg border border-border px-3 text-sm">
          <span className="truncate">
            {claim.bankAccount.masked}
            <span className="ml-2 text-[11px] text-muted-foreground">
              {claim.bankAccount.source === "saved" ? "上次用的" : "这次填的"}
            </span>
          </span>
          {editable ? (
            <button
              type="button"
              className="text-xs text-primary hover:underline"
              onClick={() => setEditing(true)}
            >
              修改
            </button>
          ) : null}
        </div>
      </div>
    );
  }
  return (
    <label className="flex flex-col gap-1">
      <FieldLabel field={field} />
      <CommitText
        ariaLabel={field.label}
        value=""
        inputMode="numeric"
        maxLength={40}
        placeholder="银行卡号，只保存在这台电脑上"
        disabled={!editable}
        onCommit={(account) => {
          void edit([{ type: "set_bank_account", account }]).then((ok) => {
            if (ok) setEditing(false);
          });
        }}
      />
    </label>
  );
}

/** 报销信息: department and the header fields. */
export function ClaimFields(props: ClaimContext) {
  const { claim } = props;
  const edit = useClaimEdit(props);
  const editable = claimEditable(claim);
  const setValue = (label: string, value: string) =>
    void edit([{ type: "set_value", label, value }]);
  return (
    <div className="grid gap-3 sm:grid-cols-2">
      {claim.form.departments.length > 1 ? (
        <label className="flex flex-col gap-1">
          <span className="text-[11px] text-muted-foreground">提交部门</span>
          <Select
            value={claim.deptId || null}
            disabled={!editable}
            onValueChange={(value) => {
              if (typeof value === "string" && value !== claim.deptId) {
                void edit([{ type: "set_department", deptId: value }]);
              }
            }}
          >
            <SelectTrigger aria-label="提交部门">
              <SelectValue placeholder="请选择" />
            </SelectTrigger>
            <SelectContent>
              {claim.form.departments.map((department) => (
                <SelectItem key={department.id} value={department.id}>
                  {department.name}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        </label>
      ) : null}
      {claim.form.fields.map((field) => {
        if (field.role === "applicant") return null;
        if (field.role === "bank_account") {
          return <BankAccountField key={field.label} {...props} field={field} />;
        }
        if (field.kind === "relate") {
          return <RelateField key={field.label} {...props} field={field} />;
        }
        const value = claim.values.find((entry) => entry.label === field.label)?.value ?? "";
        const highlighted = changedByAssistant(claim, { label: field.label });
        if (field.kind === "select") {
          return (
            <label
              key={field.label}
              className={cn("flex flex-col gap-1 rounded-lg", highlighted && HIGHLIGHT)}
            >
              <FieldLabel field={field} />
              <Select
                value={value || null}
                disabled={!editable}
                onValueChange={(next) => {
                  if (typeof next === "string" && next !== value) setValue(field.label, next);
                }}
              >
                <SelectTrigger aria-label={field.label}>
                  <SelectValue placeholder="请选择" />
                </SelectTrigger>
                <SelectContent>
                  {field.options.map((option) => (
                    <SelectItem key={option} value={option}>
                      {option}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </label>
          );
        }
        return (
          <label
            key={field.label}
            className={cn(
              "flex flex-col gap-1 rounded-lg",
              field.kind === "textarea" && "sm:col-span-2",
              highlighted && HIGHLIGHT,
            )}
          >
            <FieldLabel field={field} />
            <CommitText
              ariaLabel={field.label}
              multiline={field.kind === "textarea"}
              value={value}
              maxLength={200}
              disabled={!editable}
              onCommit={(next) => setValue(field.label, next)}
            />
          </label>
        );
      })}
    </div>
  );
}

/** One line per header value, for the compact card: "部门 示例部门 · 报销主体 …". */
export function ClaimHeaderLine(props: { readonly claim: ReimbursementClaim }) {
  const lines = confirmLines(props.claim);
  if (lines.length === 0) return null;
  return (
    <p className="flex flex-wrap gap-x-3 gap-y-1 text-[11px] text-muted-foreground">
      {lines.map(([label, value]) => (
        <span key={label}>
          {label} <span className="text-foreground">{value}</span>
        </span>
      ))}
    </p>
  );
}

/** Why the last 「确认提交」 failed: the confirm card is gone by then, so this stays. */
export function ClaimSubmitFailure(props: { readonly claim: ReimbursementClaim }) {
  const failure = props.claim.submitFailure;
  if (!failure) return null;
  return (
    <div
      role="alert"
      className="flex gap-2 rounded-lg border border-destructive/30 bg-destructive/5 px-3 py-2 text-xs text-destructive"
    >
      <TriangleAlertIcon className="mt-0.5 size-3.5 shrink-0" />
      <div className="min-w-0">
        <p className="font-medium">上次提交没有成功</p>
        <p className="mt-0.5 whitespace-pre-line text-destructive/90">{failure.message}</p>
      </div>
    </div>
  );
}

export function ClaimProblems(props: { readonly claim: ReimbursementClaim }) {
  if (props.claim.problems.length === 0) return null;
  return (
    <div className="rounded-lg bg-muted/50 px-3 py-2 text-xs text-muted-foreground">
      <p className="mb-1 font-medium text-foreground">提交前还要：</p>
      <ul className="list-inside list-disc space-y-0.5">
        {props.claim.problems.map((problem) => (
          <li key={problem}>{problem}</li>
        ))}
      </ul>
    </div>
  );
}

/** 「检查并提交」: asks DingTalk who will approve, then shows the confirm card. */
export function ReviewButton(props: ClaimContext) {
  const review = useAtomCommand(reimbursementReviewCommand, QUIET);
  const [busy, setBusy] = useState(false);
  const onClick = async () => {
    setBusy(true);
    const result = await review({
      environmentId: props.environmentId,
      input: { threadId: props.claim.threadId },
    });
    setBusy(false);
    if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
      toastManager.add(
        stackedThreadToast({
          type: "error",
          title: "还不能提交",
          description: failureText(result),
        }),
      );
    }
  };
  return (
    <Button
      className="w-full"
      disabled={busy || props.claim.problems.length > 0}
      onClick={() => void onClick()}
    >
      {busy ? <LoaderIcon className="animate-spin" /> : null}
      {busy ? "正在向钉钉确认审批流程…" : "检查并提交"}
    </Button>
  );
}

function Warning(props: { readonly children: ReactNode }) {
  return (
    <p className="flex gap-2 rounded-lg bg-amber-50 px-3 py-2 text-xs leading-5 text-amber-800 dark:bg-amber-950/40 dark:text-amber-300">
      <TriangleAlertIcon className="mt-0.5 size-3.5 shrink-0" />
      {props.children}
    </p>
  );
}

/** The confirm card: only the employee's click submits. */
export function ClaimConfirmCard(props: ClaimContext) {
  const { claim } = props;
  const review = claim.review;
  const submit = useAtomCommand(reimbursementSubmitCommand, QUIET);
  const [error, setError] = useState<string | null>(null);
  const [collapsed, setCollapsed] = useState(false);
  useEffect(() => {
    setError(null);
    setCollapsed(false);
  }, [review?.digest]);
  if (!review) return null;
  const submitting = claim.submitting;
  if (collapsed) {
    return (
      <Button variant="outline" className="w-full" onClick={() => setCollapsed(false)}>
        打开确认卡
      </Button>
    );
  }
  const onConfirm = async () => {
    setError(null);
    const result = await submit({
      environmentId: props.environmentId,
      input: { threadId: claim.threadId, digest: review.digest },
    });
    if (result._tag === "Success" || isAtomCommandInterrupted(result)) return;
    setError(
      failureReason(result) === "stale_confirmation"
        ? "报销单有变化或确认已过期，请重新点「检查并提交」。"
        : failureText(result),
    );
  };
  const applicant = claim.form.applicantName;
  return (
    <section className="flex flex-col gap-3 rounded-xl border border-primary/40 bg-card p-4 shadow-sm">
      <div>
        <h3 className="text-sm font-semibold text-foreground">确认提交报销</h3>
        <p className="mt-0.5 text-xs text-muted-foreground">
          {applicant ? `以${applicant}的名义` : "用你的钉钉账号"}提交到钉钉「
          {claim.form.processName}
          」，审批人会收到通知
        </p>
      </div>
      <dl className="grid grid-cols-[5.5rem_1fr] gap-x-3 gap-y-1.5 text-xs">
        {confirmLines(claim).map(([label, value]) => (
          <div key={label} className="contents">
            <dt className="text-muted-foreground">{label}</dt>
            <dd className="min-w-0 break-words text-foreground">{value}</dd>
          </div>
        ))}
        <dt className="text-muted-foreground">明细</dt>
        <dd className="text-foreground">
          {claim.rows.length} 条，合计{" "}
          <span className="font-semibold">¥{formatYuan(Number(review.total))}</span>（
          {review.totalInWords}）
        </dd>
        <dt className="text-muted-foreground">{claim.form.attachmentLabel}</dt>
        <dd className="text-foreground">{claim.files.length} 个文件</dd>
      </dl>
      <div className="space-y-1.5">
        <h4 className="text-xs font-medium text-foreground">审批流程</h4>
        <ol className="space-y-1">
          {review.route.map((node, index) => (
            <li key={`${node.name}-${String(index)}`} className="flex gap-2 text-xs">
              <span className="flex size-4 shrink-0 items-center justify-center rounded-full bg-muted text-[10px] text-muted-foreground">
                {index + 1}
              </span>
              <span className="text-foreground">{routeNodeLabel(node)}</span>
            </li>
          ))}
        </ol>
      </div>
      {review.warnings.map((warning) => (
        <Warning key={warning}>{warning}</Warning>
      ))}
      {error ? <p className="whitespace-pre-line text-xs text-destructive">{error}</p> : null}
      <div className="flex gap-2">
        <Button
          className="flex-1"
          disabled={submitting || error !== null}
          onClick={() => void onConfirm()}
        >
          {submitting ? <LoaderIcon className="animate-spin" /> : null}
          {submitting ? "正在上传附件并提交…" : "确认提交"}
        </Button>
        <Button variant="outline" disabled={submitting} onClick={() => setCollapsed(true)}>
          再改改
        </Button>
      </div>
      <p className="text-center text-[11px] text-muted-foreground">
        只有你点「确认提交」才会提交，AI 不能替你提交
      </p>
    </section>
  );
}

/** After 确认提交: what DingTalk saved. */
export function ClaimSubmittedCard(props: {
  readonly claim: ReimbursementClaim;
  readonly onNext: () => void;
}) {
  const submission = props.claim.submission;
  if (!submission) return null;
  const { verification } = submission;
  const allSaved =
    verification.rowsWithAmount === verification.rowsExpected &&
    verification.attachmentsSaved === verification.attachmentsExpected;
  return (
    <section className="flex flex-col gap-3 rounded-xl border border-border bg-card p-4 shadow-sm">
      <div className="flex items-start gap-2.5">
        <CheckCircle2Icon className="mt-0.5 size-5 shrink-0 text-emerald-600" />
        <div className="min-w-0 space-y-1">
          <h3 className="text-sm font-semibold text-foreground">
            {submission.dryRun ? "预演完成，没有真的提交" : "已提交到钉钉"}
          </h3>
          {submission.title ? <p className="text-xs text-foreground">{submission.title}</p> : null}
          {!submission.dryRun && allSaved ? (
            <p className="text-xs leading-5 text-muted-foreground">
              已核对：{verification.rowsExpected} 条金额、{verification.attachmentsExpected}{" "}
              个附件都已保存。可以在钉钉「工作台 → OA审批 → 我发起的」里看进度。
            </p>
          ) : null}
          {submission.dryRun ? (
            <p className="text-xs leading-5 text-muted-foreground">
              现在是预演模式，报销单还可以继续修改。
            </p>
          ) : null}
        </div>
      </div>
      {submission.warnings.map((warning) => (
        <Warning key={warning}>{warning}</Warning>
      ))}
      {submission.dryRun ? null : (
        <div>
          <Button size="sm" onClick={props.onNext}>
            再报一笔
          </Button>
        </div>
      )}
    </section>
  );
}
