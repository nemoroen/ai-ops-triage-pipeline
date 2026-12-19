import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import type {
  ApprovalStatus,
  PolicyDecision,
  SourceChannel,
  TriageExtraction
} from "../schemas/triage.js";

export interface DispatchOutcome {
  status: "delivered" | "dead_lettered" | "skipped";
  targetUrl: string;
  attempts: number;
  httpStatus?: number;
  error?: string;
  latencyMs: number;
}

export interface AuditRecord {
  eventId: string;
  idempotencyKey: string;
  channel: SourceChannel;
  senderRedacted: string;
  subject: string;
  redactedBodyPreview: string;
  redactionsApplied: string[];
  extraction: TriageExtraction;
  decision: PolicyDecision;
  dispatch?: DispatchOutcome;
  approvalId?: string;
  provider: string;
  latencyMs: number;
  estimatedCostUsd: number;
  processedAt: string;
}

export interface ApprovalItem {
  approvalId: string;
  eventId: string;
  createdAt: string;
  status: ApprovalStatus;
  decidedAt?: string;
  decidedBy?: string;
  reviewerNote?: string;
  extraction: TriageExtraction;
  decision: PolicyDecision;
  redactedBodyPreview: string;
}

export interface DeadLetterItem {
  dlqId: string;
  eventId: string;
  targetUrl: string;
  attempts: number;
  lastError: string;
  payload: Record<string, unknown>;
  failedAt: string;
}

interface PersistedState {
  idempotencyIndex: [string, string][];
  invoiceIndex: [string, string][];
  auditLog: AuditRecord[];
  approvals: [string, ApprovalItem][];
  deadLetters: DeadLetterItem[];
}

export class OpsLedger {
  private idempotencyIndex = new Map<string, string>();
  private invoiceIndex = new Map<string, string>();
  private auditLog: AuditRecord[] = [];
  private approvals = new Map<string, ApprovalItem>();
  private deadLetters: DeadLetterItem[] = [];
  private readonly filePath?: string;

  constructor(options?: { filePath?: string }) {
    this.filePath = options?.filePath;
  }

  async load(): Promise<void> {
    if (!this.filePath) return;
    try {
      const raw = await readFile(this.filePath, "utf8");
      const parsed = JSON.parse(raw) as PersistedState;
      this.idempotencyIndex = new Map(parsed.idempotencyIndex ?? []);
      this.invoiceIndex = new Map(parsed.invoiceIndex ?? []);
      this.auditLog = parsed.auditLog ?? [];
      this.approvals = new Map(parsed.approvals ?? []);
      this.deadLetters = parsed.deadLetters ?? [];
    } catch (err: unknown) {
      if ((err as NodeJS.ErrnoException)?.code !== "ENOENT") {
        throw err;
      }
    }
  }

  async save(): Promise<void> {
    if (!this.filePath) return;
    await mkdir(dirname(this.filePath), { recursive: true });
    const state: PersistedState = {
      idempotencyIndex: [...this.idempotencyIndex.entries()],
      invoiceIndex: [...this.invoiceIndex.entries()],
      auditLog: this.auditLog,
      approvals: [...this.approvals.entries()],
      deadLetters: this.deadLetters
    };
    await writeFile(this.filePath, JSON.stringify(state, null, 2), "utf8");
  }

  hasIdempotencyKey(key: string): boolean {
    return this.idempotencyIndex.has(key);
  }

  getEventByIdempotencyKey(key: string): string | undefined {
    return this.idempotencyIndex.get(key);
  }

  recordIdempotencyKey(key: string, eventId: string): void {
    this.idempotencyIndex.set(key, eventId);
  }

  private static invoiceCompositeKey(counterparty: string, invoiceNumber: string): string {
    return `${counterparty.trim().toLowerCase()}::${invoiceNumber.trim().toUpperCase()}`;
  }

  hasInvoice(counterparty: string, invoiceNumber: string): boolean {
    return this.invoiceIndex.has(OpsLedger.invoiceCompositeKey(counterparty, invoiceNumber));
  }

  recordInvoice(counterparty: string, invoiceNumber: string, eventId: string): void {
    this.invoiceIndex.set(OpsLedger.invoiceCompositeKey(counterparty, invoiceNumber), eventId);
  }

  appendAudit(record: AuditRecord): void {
    this.auditLog.push(record);
  }

  getAuditLog(): readonly AuditRecord[] {
    return this.auditLog;
  }

  enqueueApproval(item: ApprovalItem): void {
    this.approvals.set(item.approvalId, item);
  }

  getApproval(approvalId: string): ApprovalItem | undefined {
    return this.approvals.get(approvalId);
  }

  listApprovals(status?: ApprovalStatus): ApprovalItem[] {
    const all = [...this.approvals.values()];
    return status ? all.filter((item) => item.status === status) : all;
  }

  resolveApproval(
    approvalId: string,
    status: "approved" | "rejected",
    decidedBy: string,
    reviewerNote?: string
  ): ApprovalItem {
    const existing = this.approvals.get(approvalId);
    if (!existing) {
      throw new Error(`Approval item not found: ${approvalId}`);
    }
    if (existing.status !== "pending") {
      throw new Error(`Approval item ${approvalId} is already ${existing.status}`);
    }
    const updated: ApprovalItem = {
      ...existing,
      status,
      decidedAt: new Date().toISOString(),
      decidedBy,
      reviewerNote
    };
    this.approvals.set(approvalId, updated);
    return updated;
  }

  pushDeadLetter(item: DeadLetterItem): void {
    this.deadLetters.push(item);
  }

  listDeadLetters(): readonly DeadLetterItem[] {
    return this.deadLetters;
  }

  getMetrics() {
    const total = this.auditLog.length;
    const autoDispatched = this.auditLog.filter((r) => r.decision.outcome === "auto_dispatch").length;
    const queuedForApproval = this.auditLog.filter((r) => r.decision.outcome === "human_approval").length;
    const rejectedDuplicates = this.auditLog.filter((r) => r.decision.outcome === "rejected_duplicate").length;
    const pendingApprovals = this.listApprovals("pending").length;
    const deadLetters = this.deadLetters.length;
    const totalCostUsd = this.auditLog.reduce((sum, r) => sum + r.estimatedCostUsd, 0);

    return {
      totalProcessed: total,
      autoDispatched,
      queuedForApproval,
      rejectedDuplicates,
      pendingApprovals,
      deadLetters,
      totalEstimatedCostUsd: Number(totalCostUsd.toFixed(6))
    };
  }
}
