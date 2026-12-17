// @effect-diagnostics nodeBuiltinImport:off - keeps 报销单 files in the server's state folder.
/**
 * Where each task's 报销单 and its invoice files live: one folder per task under
 * `<state>/fd-reimbursement/claims`. Files are copied out of the upload area right
 * away, because unsent uploads there expire after a day and a claim can take longer.
 *
 * Callers serialize writes; reads come from memory after the first one.
 *
 * @module ReimbursementClaimStore
 */
import * as NodeCrypto from "node:crypto";
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";

import { ReimbursementClaim, type ThreadId } from "@t3tools/contracts";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import { toSafeThreadAttachmentSegment } from "../attachmentStore.ts";
import type { StoredClaim } from "./ReimbursementClaim.ts";

const StoredClaimJson = Schema.fromJsonString(
  Schema.Struct({
    claim: ReimbursementClaim,
    employeeAmounts: Schema.Array(Schema.String),
  }),
);
const decodeStored = Schema.decodeUnknownOption(StoredClaimJson);
const encodeStored = Schema.encodeSync(StoredClaimJson);

const DAY_MS = 24 * 60 * 60 * 1_000;
/** A claim nobody touched for this long is deleted with its files. */
export const CLAIM_MAX_IDLE_MS = 90 * DAY_MS;
/** Files of a submitted claim are kept this long, then only the record stays. */
export const SUBMITTED_FILES_MAX_AGE_MS = 7 * DAY_MS;
const FILE_ID_PATTERN = /^f-[0-9a-f-]{36}$/;

export type ClaimListener = (claim: StoredClaim | null) => void;

export class ReimbursementClaimStore {
  private readonly root: string;
  private readonly cache = new Map<string, StoredClaim | null>();
  private readonly listeners = new Map<string, Set<ClaimListener>>();

  constructor(stateDir: string) {
    this.root = NodePath.join(stateDir, "fd-reimbursement", "claims");
  }

  private folderOf(threadId: ThreadId): string | null {
    const segment = toSafeThreadAttachmentSegment(threadId);
    return segment ? NodePath.join(this.root, segment) : null;
  }

  async get(threadId: ThreadId): Promise<StoredClaim | null> {
    const folder = this.folderOf(threadId);
    if (!folder) return null;
    if (this.cache.has(folder)) return this.cache.get(folder) ?? null;
    let stored: StoredClaim | null = null;
    try {
      const decoded = decodeStored(
        await NodeFSP.readFile(NodePath.join(folder, "claim.json"), "utf8"),
      );
      stored =
        Option.isSome(decoded) && decoded.value.claim.threadId === threadId ? decoded.value : null;
    } catch {
      stored = null;
    }
    this.cache.set(folder, stored);
    return stored;
  }

  async put(stored: StoredClaim): Promise<void> {
    const folder = this.folderOf(stored.claim.threadId);
    if (!folder) throw new Error("Unsafe task id for a 报销单.");
    await NodeFSP.mkdir(folder, { recursive: true });
    const target = NodePath.join(folder, "claim.json");
    const temporary = `${target}.${NodeCrypto.randomUUID()}.tmp`;
    await NodeFSP.writeFile(temporary, `${encodeStored(stored)}\n`, "utf8");
    await NodeFSP.rename(temporary, target);
    this.cache.set(folder, stored);
    this.notify(folder, stored);
  }

  async delete(threadId: ThreadId): Promise<void> {
    const folder = this.folderOf(threadId);
    if (!folder) return;
    await NodeFSP.rm(folder, { recursive: true, force: true });
    this.cache.set(folder, null);
    this.notify(folder, null);
  }

  /** Calls `listener` on every change of the task's claim until the returned function runs. */
  subscribe(threadId: ThreadId, listener: ClaimListener): () => void {
    const folder = this.folderOf(threadId);
    if (!folder) return () => undefined;
    const set = this.listeners.get(folder) ?? new Set<ClaimListener>();
    set.add(listener);
    this.listeners.set(folder, set);
    return () => {
      set.delete(listener);
      if (set.size === 0) this.listeners.delete(folder);
    };
  }

  private notify(folder: string, stored: StoredClaim | null): void {
    for (const listener of this.listeners.get(folder) ?? []) {
      try {
        listener(stored);
      } catch {
        // One broken subscriber must not stop the others.
      }
    }
  }

  /** Copies an upload into the task's folder and returns the id it is kept under. */
  async importFile(threadId: ThreadId, sourcePath: string): Promise<{ id: string; path: string }> {
    const folder = this.folderOf(threadId);
    if (!folder) throw new Error("Unsafe task id for a 报销单.");
    const id = `f-${NodeCrypto.randomUUID()}`;
    const extension = NodePath.extname(sourcePath)
      .toLowerCase()
      .replace(/[^.a-z0-9]/g, "");
    const target = NodePath.join(folder, "files", `${id}${extension}`);
    await NodeFSP.mkdir(NodePath.dirname(target), { recursive: true });
    await NodeFSP.copyFile(sourcePath, target);
    return { id, path: target };
  }

  /** Where a claim file is, or null when it is gone. */
  async filePath(threadId: ThreadId, fileId: string): Promise<string | null> {
    const folder = this.folderOf(threadId);
    if (!folder || !FILE_ID_PATTERN.test(fileId)) return null;
    try {
      const entries = await NodeFSP.readdir(NodePath.join(folder, "files"));
      const name = entries.find((entry) => NodePath.parse(entry).name === fileId);
      return name ? NodePath.join(folder, "files", name) : null;
    } catch {
      return null;
    }
  }

  /** Deletes files no row or attachment of the claim refers to any more. */
  async pruneFiles(stored: StoredClaim): Promise<void> {
    const folder = this.folderOf(stored.claim.threadId);
    if (!folder) return;
    const kept = new Set(stored.claim.files.map((file) => file.id));
    try {
      const entries = await NodeFSP.readdir(NodePath.join(folder, "files"));
      await Promise.all(
        entries
          .filter((entry) => !kept.has(NodePath.parse(entry).name))
          .map((entry) => NodeFSP.rm(NodePath.join(folder, "files", entry), { force: true })),
      );
    } catch {
      // No files folder yet.
    }
  }

  /**
   * Deletes claims idle for 90 days, and the files of claims submitted more than
   * 7 days ago. Returns how many claim folders it removed.
   */
  async sweep(now: number): Promise<number> {
    let entries: string[];
    try {
      entries = await NodeFSP.readdir(this.root);
    } catch {
      return 0;
    }
    let removed = 0;
    for (const entry of entries) {
      const folder = NodePath.join(this.root, entry);
      let stored: StoredClaim | null = null;
      try {
        const decoded = decodeStored(
          await NodeFSP.readFile(NodePath.join(folder, "claim.json"), "utf8"),
        );
        stored = Option.getOrNull(decoded);
      } catch {
        stored = null;
      }
      const lastUse = stored
        ? stored.claim.updatedAt
        : await NodeFSP.stat(folder).then(
            (stat) => stat.mtimeMs,
            () => 0,
          );
      if (now - lastUse > CLAIM_MAX_IDLE_MS) {
        await NodeFSP.rm(folder, { recursive: true, force: true });
        this.cache.delete(folder);
        removed += 1;
        continue;
      }
      const submission = stored?.claim.submission;
      if (submission && !submission.dryRun && now - submission.at > SUBMITTED_FILES_MAX_AGE_MS) {
        await NodeFSP.rm(NodePath.join(folder, "files"), { recursive: true, force: true });
      }
    }
    return removed;
  }
}
