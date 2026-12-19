import { z } from "zod";

export const SourceChannelSchema = z.enum(["email", "invoice", "webhook"]);
export type SourceChannel = z.infer<typeof SourceChannelSchema>;

export const IncomingPayloadSchema = z.object({
  externalId: z.string().min(1).max(128).optional(),
  channel: SourceChannelSchema,
  sender: z.string().min(1).max(256),
  subject: z.string().max(500).optional().default(""),
  body: z.string().min(1).max(50_000),
  receivedAt: z.string().datetime().optional(),
  metadata: z.record(z.unknown()).optional().default({})
});
export type IncomingPayload = z.infer<typeof IncomingPayloadSchema>;

export const TriageCategorySchema = z.enum([
  "invoice_payment",
  "support_incident",
  "sales_lead",
  "security_alert",
  "unknown"
]);
export type TriageCategory = z.infer<typeof TriageCategorySchema>;

export const PrioritySchema = z.enum(["low", "medium", "high", "critical"]);
export type Priority = z.infer<typeof PrioritySchema>;

export const CurrencySchema = z.enum(["EUR", "USD", "AED", "CZK", "GBP"]);
export type Currency = z.infer<typeof CurrencySchema>;

export const RecommendedActionSchema = z.enum([
  "auto_pay_schedule",
  "route_support_tier1",
  "route_support_tier2",
  "create_crm_deal",
  "escalate_security",
  "manual_review"
]);
export type RecommendedAction = z.infer<typeof RecommendedActionSchema>;

export const TriageExtractionSchema = z.object({
  category: TriageCategorySchema,
  priority: PrioritySchema,
  counterparty: z.string().min(1).max(200),
  invoiceNumber: z.string().min(1).max(64).nullable(),
  currency: CurrencySchema.nullable(),
  amount: z.number().nonnegative().nullable(),
  dueDate: z
    .string()
    .regex(/^\d{4}-\d{2}-\d{2}$/, "dueDate must be YYYY-MM-DD")
    .nullable(),
  confidence: z.number().min(0).max(1),
  recommendedAction: RecommendedActionSchema,
  summary: z.string().min(1).max(300),
  missingFields: z.array(z.string()).default([])
});
export type TriageExtraction = z.infer<typeof TriageExtractionSchema>;

export const PolicyFlagCodeSchema = z.enum([
  "DUPLICATE_PAYLOAD",
  "DUPLICATE_INVOICE",
  "HIGH_VALUE_APPROVAL",
  "UNKNOWN_VENDOR",
  "LOW_CONFIDENCE",
  "PROMPT_INJECTION",
  "MISSING_REQUIRED_FIELDS"
]);
export type PolicyFlagCode = z.infer<typeof PolicyFlagCodeSchema>;

export const PolicyFlagSchema = z.object({
  code: PolicyFlagCodeSchema,
  severity: z.enum(["warn", "block"]),
  message: z.string().min(1)
});
export type PolicyFlag = z.infer<typeof PolicyFlagSchema>;

export const PolicyOutcomeSchema = z.enum([
  "auto_dispatch",
  "human_approval",
  "rejected_duplicate"
]);
export type PolicyOutcome = z.infer<typeof PolicyOutcomeSchema>;

export const PolicyDecisionSchema = z.object({
  outcome: PolicyOutcomeSchema,
  riskScore: z.number().min(0).max(100),
  normalizedAmountEur: z.number().nonnegative().nullable(),
  flags: z.array(PolicyFlagSchema)
});
export type PolicyDecision = z.infer<typeof PolicyDecisionSchema>;

export const ApprovalStatusSchema = z.enum(["pending", "approved", "rejected"]);
export type ApprovalStatus = z.infer<typeof ApprovalStatusSchema>;
