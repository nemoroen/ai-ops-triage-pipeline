import { randomUUID } from "node:crypto";
import type { AuditRecord, ApprovalItem, DispatchOutcome, OpsLedger } from "../storage/ledger.js";
import { ingestPayload } from "./ingest.js";
import { createDefaultExtractor, type ExtractorProvider } from "./extractor.js";
import { DEFAULT_POLICY_CONFIG, evaluatePolicy, type PolicyConfig } from "./policy.js";
import { WebhookDispatcher } from "./dispatcher.js";

export interface PipelineOptions {
  ledger: OpsLedger;
  extractor?: ExtractorProvider;
  dispatcher?: WebhookDispatcher;
  policyConfig?: PolicyConfig;
}

export interface PipelineResult {
  audit: AuditRecord;
  approval?: ApprovalItem;
}

export class TriagePipeline {
  readonly ledger: OpsLedger;
  private readonly extractor: ExtractorProvider;
  private readonly dispatcher: WebhookDispatcher;
  private readonly policyConfig: PolicyConfig;

  constructor(options: PipelineOptions) {
    this.ledger = options.ledger;
    this.extractor = options.extractor ?? createDefaultExtractor();
    this.dispatcher =
      options.dispatcher ??
      new WebhookDispatcher({
        targetUrl: process.env.WEBHOOK_TARGET_URL ?? "https://ops-receiver.internal/webhooks/triage",
        dryRun: !process.env.WEBHOOK_TARGET_URL
      });
    this.policyConfig = options.policyConfig ?? DEFAULT_POLICY_CONFIG;
  }

  async process(rawPayload: unknown): Promise<PipelineResult> {
    const start = performance.now();

    // Stage 1: Ingest, normalize, idempotency hash & PII redaction
    const event = ingestPayload(rawPayload);

    // Stage 2: Structured extraction with strict Zod validation
    const extractionResult = await this.extractor.extract(event);

    // Stage 3: Policy guardrails, duplicate/anomaly detection & prompt-injection check
    const decision = evaluatePolicy(event, extractionResult.data, this.ledger, this.policyConfig);

    let dispatch: DispatchOutcome | undefined;
    let approval: ApprovalItem | undefined;

    if (decision.outcome === "auto_dispatch") {
      this.ledger.recordIdempotencyKey(event.idempotencyKey, event.eventId);
      if (extractionResult.data.category === "invoice_payment" && extractionResult.data.invoiceNumber) {
        this.ledger.recordInvoice(
          extractionResult.data.counterparty,
          extractionResult.data.invoiceNumber,
          event.eventId
        );
      }

      dispatch = await this.dispatcher.dispatch(
        event.eventId,
        {
          eventId: event.eventId,
          channel: event.channel,
          extraction: extractionResult.data,
          decision
        },
        this.ledger
      );
    } else if (decision.outcome === "human_approval") {
      this.ledger.recordIdempotencyKey(event.idempotencyKey, event.eventId);
      approval = {
        approvalId: `apr_${randomUUID().slice(0, 10)}`,
        eventId: event.eventId,
        createdAt: new Date().toISOString(),
        status: "pending",
        extraction: extractionResult.data,
        decision,
        redactedBodyPreview: event.redactedBody.slice(0, 240)
      };
      this.ledger.enqueueApproval(approval);
    }

    const totalLatencyMs = Number((performance.now() - start).toFixed(2));
    const audit: AuditRecord = {
      eventId: event.eventId,
      idempotencyKey: event.idempotencyKey,
      channel: event.channel,
      senderRedacted: event.senderRedacted,
      subject: event.subject,
      redactedBodyPreview: event.redactedBody.slice(0, 240),
      redactionsApplied: event.redactionsApplied,
      extraction: extractionResult.data,
      decision,
      dispatch,
      approvalId: approval?.approvalId,
      provider: extractionResult.provider,
      latencyMs: totalLatencyMs,
      estimatedCostUsd: extractionResult.estimatedCostUsd,
      processedAt: new Date().toISOString()
    };

    this.ledger.appendAudit(audit);
    await this.ledger.save();

    return { audit, approval };
  }

  async approveItem(
    approvalId: string,
    reviewer: string,
    note?: string
  ): Promise<{ approval: ApprovalItem; dispatch: DispatchOutcome }> {
    const approval = this.ledger.resolveApproval(approvalId, "approved", reviewer, note);
    if (approval.extraction.category === "invoice_payment" && approval.extraction.invoiceNumber) {
      this.ledger.recordInvoice(
        approval.extraction.counterparty,
        approval.extraction.invoiceNumber,
        approval.eventId
      );
    }

    const dispatch = await this.dispatcher.dispatch(
      approval.eventId,
      {
        eventId: approval.eventId,
        approvalId: approval.approvalId,
        approvedBy: reviewer,
        extraction: approval.extraction,
        decision: approval.decision
      },
      this.ledger
    );

    await this.ledger.save();
    return { approval, dispatch };
  }

  async rejectItem(approvalId: string, reviewer: string, note?: string): Promise<ApprovalItem> {
    const approval = this.ledger.resolveApproval(approvalId, "rejected", reviewer, note);
    await this.ledger.save();
    return approval;
  }
}
