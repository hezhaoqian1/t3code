import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import { ThreadId, TrimmedNonEmptyString } from "../baseSchemas.ts";

/**
 * 钉钉报销: a task in which the employee drops invoices into a 报销单, the AI
 * fills in the expense details by talking with them, and the employee submits a
 * DingTalk 「报销审批」 through their own connected account. The 报销单 ("claim")
 * lives on the local service, one per task; only the employee's own click submits.
 */

/**
 * Most rows and files one claim takes. dws reads the whole claim from one command-line
 * argument, so these keep it well under Windows' 32,767-character limit.
 */
export const REIMBURSEMENT_MAX_ROWS = 30;
export const REIMBURSEMENT_MAX_FILES = 30;
export const REIMBURSEMENT_MAX_DETAIL_LENGTH = 500;

const Label = TrimmedNonEmptyString.check(Schema.isMaxLength(100));
const ShortText = Schema.String.check(Schema.isMaxLength(200));
const LongText = Schema.String.check(Schema.isMaxLength(2_000));
const Id = TrimmedNonEmptyString.check(Schema.isMaxLength(256));
/** A positive amount in 元 with at most two decimals, e.g. "675" or "12.50". */
export const ReimbursementAmount = TrimmedNonEmptyString.check(
  Schema.isPattern(/^(?:0|[1-9]\d{0,9})(?:\.\d{1,2})?$/),
);

export const ReimbursementFieldKind = Schema.Literals(["text", "textarea", "select", "relate"]);
export type ReimbursementFieldKind = typeof ReimbursementFieldKind.Type;

/** What the page fills in for a field, beyond showing it. */
export const ReimbursementFieldRole = Schema.Literals([
  "applicant",
  "bank_name",
  "bank_account",
  "other",
]);
export type ReimbursementFieldRole = typeof ReimbursementFieldRole.Type;

export const ReimbursementField = Schema.Struct({
  label: Label,
  kind: ReimbursementFieldKind,
  role: ReimbursementFieldRole,
  required: Schema.Boolean,
  options: Schema.Array(Label),
});
export type ReimbursementField = typeof ReimbursementField.Type;

/** The expense-detail table: one row per expense. */
export const ReimbursementTable = Schema.Struct({
  label: Label,
  amountLabel: Label,
  categoryLabel: Schema.NullOr(Label),
  categoryOptions: Schema.Array(Label),
  detailLabel: Schema.NullOr(Label),
  /** The form's own reminder shown under the table, if any. */
  note: Schema.NullOr(ShortText),
});
export type ReimbursementTable = typeof ReimbursementTable.Type;

export const ReimbursementRouteNode = Schema.Struct({
  name: Label,
  kind: Schema.Literals(["approver", "notifier"]),
  people: Schema.Array(Label),
});
export type ReimbursementRouteNode = typeof ReimbursementRouteNode.Type;

export const ReimbursementDepartment = Schema.Struct({ id: Id, name: Label });
export type ReimbursementDepartment = typeof ReimbursementDepartment.Type;

export const ReimbursementForm = Schema.Struct({
  processCode: Id,
  processName: Label,
  applicantName: Schema.NullOr(Label),
  departments: Schema.Array(ReimbursementDepartment),
  fields: Schema.Array(ReimbursementField),
  table: ReimbursementTable,
  attachmentLabel: Label,
  /** Values remembered from the last claim, by field label; never the bank account. */
  remembered: Schema.Array(Schema.Struct({ label: Label, value: ShortText })),
  /** The saved bank account, masked ("6222 **** 1234"); null when none is saved. */
  savedBankAccount: Schema.NullOr(ShortText),
});
export type ReimbursementForm = typeof ReimbursementForm.Type;

export const ReimbursementUnavailableReason = Schema.Literals([
  "not_connected",
  "template_missing",
  "template_unsupported",
  "dingtalk_failed",
]);
export type ReimbursementUnavailableReason = typeof ReimbursementUnavailableReason.Type;

export const ReimbursementFormResult = Schema.Union([
  Schema.Struct({ status: Schema.Literal("ready"), form: ReimbursementForm }),
  Schema.Struct({
    status: Schema.Literal("unavailable"),
    reason: ReimbursementUnavailableReason,
    message: LongText,
  }),
]);
export type ReimbursementFormResult = typeof ReimbursementFormResult.Type;

export const ReimbursementFileInput = Schema.Struct({
  /** A pending upload from `attachments.createUploadUrl`. */
  attachmentId: Id,
  name: TrimmedNonEmptyString.check(Schema.isMaxLength(255)),
});
export type ReimbursementFileInput = typeof ReimbursementFileInput.Type;

export const ReimbursementInvoice = Schema.Struct({
  kind: Schema.Literals(["cn_invoice", "foreign_invoice", "foreign_receipt"]),
  title: Schema.NullOr(ShortText),
  invoiceNumber: Schema.NullOr(ShortText),
  /** YYYY-MM-DD. */
  issueDate: Schema.NullOr(ShortText),
  seller: Schema.NullOr(ShortText),
  buyer: Schema.NullOr(ShortText),
  items: Schema.Array(ShortText),
  servicePeriod: Schema.NullOr(ShortText),
  amount: Schema.NullOr(Schema.Struct({ currency: ShortText, value: ShortText })),
  amountVerified: Schema.Boolean,
  suggestedCategory: Schema.NullOr(Label),
});
export type ReimbursementInvoice = typeof ReimbursementInvoice.Type;

export const ReimbursementRelatedInstance = Schema.Struct({
  processInstanceId: Id,
  title: ShortText,
  templateName: Label,
  createdAt: Schema.Number,
  status: ShortText,
});
export type ReimbursementRelatedInstance = typeof ReimbursementRelatedInstance.Type;

export const ReimbursementThreadInput = Schema.Struct({ threadId: ThreadId });
export type ReimbursementThreadInput = typeof ReimbursementThreadInput.Type;

export const ReimbursementListRelatedResult = Schema.Struct({
  instances: Schema.Array(ReimbursementRelatedInstance),
});
export type ReimbursementListRelatedResult = typeof ReimbursementListRelatedResult.Type;

export const ReimbursementRow = Schema.Struct({
  amount: ReimbursementAmount,
  category: Schema.String.check(Schema.isMaxLength(100)),
  detail: Schema.String.check(Schema.isMaxLength(REIMBURSEMENT_MAX_DETAIL_LENGTH)),
});
export type ReimbursementRow = typeof ReimbursementRow.Type;

export const ReimbursementDraft = Schema.Struct({
  processCode: Id,
  deptId: Id,
  /** Top-level fields by label. A blank bank account means "use the saved one". */
  values: Schema.Array(Schema.Struct({ label: Label, value: ShortText })).check(
    Schema.isMaxLength(50),
  ),
  rows: Schema.Array(ReimbursementRow).check(
    Schema.isMinLength(1),
    Schema.isMaxLength(REIMBURSEMENT_MAX_ROWS),
  ),
  files: Schema.Array(ReimbursementFileInput).check(
    Schema.isMinLength(1),
    Schema.isMaxLength(REIMBURSEMENT_MAX_FILES),
  ),
});
export type ReimbursementDraft = typeof ReimbursementDraft.Type;

export const ReimbursementPreviewResult = Schema.Struct({
  route: Schema.Array(ReimbursementRouteNode),
  total: ShortText,
  totalInWords: ShortText,
  /** Ties the confirmation to exactly this draft: submit must send it back unchanged. */
  digest: Id,
  warnings: Schema.Array(LongText),
});
export type ReimbursementPreviewResult = typeof ReimbursementPreviewResult.Type;

export const ReimbursementSubmitResult = Schema.Struct({
  processInstanceId: Schema.NullOr(Id),
  title: Schema.NullOr(ShortText),
  /** True when FD ran DingTalk's preview mode and nothing was submitted (QA builds only). */
  dryRun: Schema.Boolean,
  /** What reading the new 审批 back from DingTalk showed. */
  verification: Schema.Struct({
    rowsExpected: Schema.Number,
    rowsWithAmount: Schema.Number,
    attachmentsExpected: Schema.Number,
    attachmentsSaved: Schema.Number,
  }),
  warnings: Schema.Array(LongText),
});
export type ReimbursementSubmitResult = typeof ReimbursementSubmitResult.Type;

// ---------------------------------------------------------------------------
// The 报销单 of one task
// ---------------------------------------------------------------------------

const RowAmountText = Schema.String.check(Schema.isMaxLength(20));
const CategoryText = Schema.String.check(Schema.isMaxLength(100));
const DetailText = Schema.String.check(Schema.isMaxLength(REIMBURSEMENT_MAX_DETAIL_LENGTH));
const FileName = TrimmedNonEmptyString.check(Schema.isMaxLength(255));

export const ReimbursementClaimFile = Schema.Struct({
  id: Id,
  name: FileName,
  kind: Schema.Literals(["pdf", "image"]),
  /** What FD read from the file; null for pictures and unreadable PDFs. */
  invoice: Schema.NullOr(ReimbursementInvoice),
  /** Why no amount was read from it, in words for the employee; null when one was. */
  note: Schema.NullOr(ShortText),
});
export type ReimbursementClaimFile = typeof ReimbursementClaimFile.Type;

/**
 * Where a row's amount came from. `invoice`: read from the file by FD, never by
 * the AI. `employee`: typed into the 报销单 by the employee. `chat`: a number the
 * employee wrote in the conversation, which the AI put into the row.
 */
export const ReimbursementAmountSource = Schema.Literals(["invoice", "employee", "chat"]);
export type ReimbursementAmountSource = typeof ReimbursementAmountSource.Type;

export const ReimbursementClaimRow = Schema.Struct({
  id: Id,
  /** 元 with at most two decimals; empty while still to be filled. */
  amount: RowAmountText,
  amountSource: Schema.NullOr(ReimbursementAmountSource),
  category: CategoryText,
  /** The employee picked this category: the AI may not change it. */
  categoryByEmployee: Schema.Boolean,
  detail: DetailText,
  /** The file this row was read from; removing that file removes the row. */
  fileId: Schema.NullOr(Id),
  /**
   * A merged row's invoices, in order: 业务招待费, 办公用品 and 采购用品 take one row per
   * category, its amount their total and its 费用明细 in the company's format. Empty for
   * an ordinary row.
   */
  groupFileIds: Schema.Array(Id).pipe(Schema.withDecodingDefault(Effect.succeed([]))),
  /** The invoice's own amount when it is not in 元, e.g. "US$50.00". */
  foreignAmount: Schema.NullOr(ShortText),
  invoiceNumber: Schema.NullOr(ShortText),
});
export type ReimbursementClaimRow = typeof ReimbursementClaimRow.Type;

export const ReimbursementClaimChange = Schema.Struct({
  by: Schema.Literals(["employee", "assistant"]),
  /** Rows the change touched. */
  rowIds: Schema.Array(Id),
  /** Header fields the change touched, by label. */
  labels: Schema.Array(Label),
  at: Schema.Number,
});
export type ReimbursementClaimChange = typeof ReimbursementClaimChange.Type;

/** A checked 报销单 waiting for the employee's 「确认提交」. Any later change drops it. */
export const ReimbursementClaimReview = Schema.Struct({
  ...ReimbursementPreviewResult.fields,
  /** The claim version this check is for. */
  version: Schema.Number,
  requestedBy: Schema.Literals(["employee", "assistant"]),
  at: Schema.Number,
});
export type ReimbursementClaimReview = typeof ReimbursementClaimReview.Type;

export const ReimbursementClaimSubmission = Schema.Struct({
  ...ReimbursementSubmitResult.fields,
  at: Schema.Number,
});
export type ReimbursementClaimSubmission = typeof ReimbursementClaimSubmission.Type;

/**
 * A 「确认提交」 that failed once DingTalk had been asked to create the 审批. The confirm
 * card is gone by then, so the claim keeps the reason. `inDingTalk`: FD looked afterwards
 * and found nothing (`none`), or could not tell (`unknown`).
 */
export const ReimbursementClaimSubmitFailure = Schema.Struct({
  message: LongText,
  inDingTalk: Schema.Literals(["none", "unknown"]),
  at: Schema.Number,
});
export type ReimbursementClaimSubmitFailure = typeof ReimbursementClaimSubmitFailure.Type;

export const ReimbursementBankAccount = Schema.Struct({
  /** "6222 **** 1234": neither the page nor the AI ever gets the full number. */
  masked: ShortText,
  /** `saved`: the one used last time. `entered`: typed for this claim. */
  source: Schema.Literals(["saved", "entered"]),
});
export type ReimbursementBankAccount = typeof ReimbursementBankAccount.Type;

export const ReimbursementClaim = Schema.Struct({
  threadId: ThreadId,
  /** Goes up by one with every change. */
  version: Schema.Number,
  createdAt: Schema.Number,
  updatedAt: Schema.Number,
  form: ReimbursementForm,
  deptId: Schema.String.check(Schema.isMaxLength(256)),
  /** Header fields by label, except the bank account. */
  values: Schema.Array(Schema.Struct({ label: Label, value: ShortText })),
  bankAccount: Schema.NullOr(ReimbursementBankAccount),
  files: Schema.Array(ReimbursementClaimFile),
  rows: Schema.Array(ReimbursementClaimRow),
  /** What still has to be filled in before it can be submitted, in words for the employee. */
  problems: Schema.Array(LongText),
  lastChange: Schema.NullOr(ReimbursementClaimChange),
  review: Schema.NullOr(ReimbursementClaimReview),
  submission: Schema.NullOr(ReimbursementClaimSubmission),
  /** True while FD is sending it to DingTalk. */
  submitting: Schema.Boolean,
  /** The last failed 「确认提交」, until the next check or a successful one. */
  submitFailure: Schema.NullOr(ReimbursementClaimSubmitFailure).pipe(
    Schema.withDecodingDefault(Effect.succeed(null)),
  ),
});
export type ReimbursementClaim = typeof ReimbursementClaim.Type;

export const ReimbursementStartResult = Schema.Union([
  Schema.Struct({ status: Schema.Literal("ready"), claim: ReimbursementClaim }),
  Schema.Struct({
    status: Schema.Literal("unavailable"),
    reason: ReimbursementUnavailableReason,
    message: LongText,
  }),
]);
export type ReimbursementStartResult = typeof ReimbursementStartResult.Type;

/** What the 报销单 of a task looks like now; null when the task has none. */
export const ReimbursementClaimEvent = Schema.Struct({
  claim: Schema.NullOr(ReimbursementClaim),
});
export type ReimbursementClaimEvent = typeof ReimbursementClaimEvent.Type;

export const ReimbursementAddFilesInput = Schema.Struct({
  threadId: ThreadId,
  files: Schema.Array(ReimbursementFileInput).check(
    Schema.isMinLength(1),
    Schema.isMaxLength(REIMBURSEMENT_MAX_FILES),
  ),
});
export type ReimbursementAddFilesInput = typeof ReimbursementAddFilesInput.Type;

/** One edit the employee makes in the 报销单. */
export const ReimbursementClaimEdit = Schema.Union([
  Schema.Struct({ type: Schema.Literal("set_department"), deptId: Id }),
  Schema.Struct({ type: Schema.Literal("set_value"), label: Label, value: ShortText }),
  Schema.Struct({
    type: Schema.Literal("set_bank_account"),
    account: Schema.String.check(Schema.isMaxLength(64)),
  }),
  Schema.Struct({ type: Schema.Literal("add_row") }),
  Schema.Struct({
    type: Schema.Literal("update_row"),
    rowId: Id,
    amount: Schema.optional(RowAmountText),
    category: Schema.optional(CategoryText),
    detail: Schema.optional(DetailText),
  }),
  Schema.Struct({ type: Schema.Literal("remove_row"), rowId: Id }),
  Schema.Struct({ type: Schema.Literal("remove_file"), fileId: Id }),
]);
export type ReimbursementClaimEdit = typeof ReimbursementClaimEdit.Type;

export const ReimbursementEditInput = Schema.Struct({
  threadId: ThreadId,
  edits: Schema.Array(ReimbursementClaimEdit).check(Schema.isMinLength(1), Schema.isMaxLength(20)),
});
export type ReimbursementEditInput = typeof ReimbursementEditInput.Type;

export const ReimbursementSubmitInput = Schema.Struct({
  threadId: ThreadId,
  /** The digest of the review the employee confirmed. */
  digest: Id,
});
export type ReimbursementSubmitInput = typeof ReimbursementSubmitInput.Type;

export class ReimbursementError extends Schema.TaggedErrorClass<ReimbursementError>()(
  "ReimbursementError",
  {
    reason: Schema.Literals([
      "not_connected",
      "no_claim",
      "invalid_draft",
      "stale_confirmation",
      "already_submitted",
      "file_missing",
      "dingtalk_failed",
    ]),
    /** Shown to the employee as is. */
    detail: TrimmedNonEmptyString,
  },
) {
  override get message(): string {
    return this.detail;
  }
}
