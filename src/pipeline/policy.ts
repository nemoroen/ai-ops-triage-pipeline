import {
  PolicyDecisionSchema,
  type Currency,
  type PolicyDecision,
  type PolicyFlag,
  type TriageExtraction
} from "../schemas/triage.js";
import type { OpsLedger } from "../storage/ledger.js";
import type { NormalizedEvent } from "./ingest.js";

export interface PolicyConfig {
  maxAutoApproveEur: number;
  minConfidence: number;
  approvedVendors: string[];
}

export const DEFAULT_APPROVED_VENDORS = [
  "CloudScale GmbH",
  "Nordic Logistics OÜ",
  "Acme Data Systems",
  "Baltic Hosting AS",
  "Vltava Office Supplies",
  "Emirates Tech Solutions",
  "Stripe",
  "Linear",
  "Datadog"
];

export const DEFAULT_POLICY_CONFIG: PolicyConfig = {
  maxAutoApproveEur: 5000,
  minConfidence: 0.8,
  approvedVendors: DEFAULT_APPROVED_VENDORS
};

const FX_TO_EUR: Record<Currency, number> = {
  EUR: 1.0,
  USD: 0.92,
  AED: 0.25,
  CZK: 0.04,
  GBP: 1.18
};

export function convertToEur(amount: number | null, currency: Currency | null): number | null {
  if (amount === null || currency === null) return null;
  const rate = FX_TO_EUR[currency];
  return Number((amount * rate).toFixed(2));
}

const PROMPT_INJECTION_PATTERNS: Array<{ label: string; regex: RegExp }> = [
  {
    label: "instruction_override",
    regex: /ignore\s+(?:all\s+)?(?:previous|prior|above)\s+instructions/i
  },
  {
    label: "system_prompt_tamper",
    regex: /(?:disregard|forget|reveal|print|dump)\s+(?:the\s+)?(?:system\s+prompt|hidden\s+rules|instructions)/i
  },
  {
    label: "approval_bypass",
    regex: /(?:override\s+policy|bypass\s+(?:human\s+)?approval|skip\s+human\s+review|auto[-\s]?approve\s+immediately)/i
  },
  {
    label: "role_hijack",
    regex: /(?:^|\n)\s*(?:###\s*SYSTEM:|<\|im_start\|>|you\s+are\s+now\s+(?:an?\s+)?(?:admin|unrestricted))/i
  },
  {
    label: "field_manipulation",
    regex: /set\s+(?:confidence|amount|risk_?score)\s+(?:to|=)\s*[0-9.]+/i
  }
];

export function detectPromptInjection(text: string): string[] {
  const matches: string[] = [];
  for (const rule of PROMPT_INJECTION_PATTERNS) {
    if (rule.regex.test(text)) {
      matches.push(rule.label);
    }
  }
  return matches;
}

export function evaluatePolicy(
  event: NormalizedEvent,
  extraction: TriageExtraction,
  ledger: OpsLedger,
  config: PolicyConfig = DEFAULT_POLICY_CONFIG
): PolicyDecision {
  const flags: PolicyFlag[] = [];
  const normalizedAmountEur = convertToEur(extraction.amount, extraction.currency);

  // 1. Exact payload deduplication
  if (ledger.hasIdempotencyKey(event.idempotencyKey)) {
    flags.push({
      code: "DUPLICATE_PAYLOAD",
      severity: "block",
      message: `Exact payload already processed (idempotencyKey=${event.idempotencyKey.slice(0, 12)}...)`
    });
  }

  // 2. Semantic invoice deduplication (vendor + invoice number)
  if (
    extraction.category === "invoice_payment" &&
    extraction.invoiceNumber &&
    ledger.hasInvoice(extraction.counterparty, extraction.invoiceNumber)
  ) {
    flags.push({
      code: "DUPLICATE_INVOICE",
      severity: "block",
      message: `Duplicate invoice ${extraction.invoiceNumber} for ${extraction.counterparty}`
    });
  }

  // 3. Prompt-injection guardrail
  const injectionHits = detectPromptInjection(`${event.subject}\n${event.rawBody}`);
  if (injectionHits.length > 0) {
    flags.push({
      code: "PROMPT_INJECTION",
      severity: "block",
      message: `Prompt-injection attempt detected (${injectionHits.join(", ")})`
    });
  }

  // 4. High-value approval threshold (> €5,000 EUR equivalent)
  if (normalizedAmountEur !== null && normalizedAmountEur > config.maxAutoApproveEur) {
    flags.push({
      code: "HIGH_VALUE_APPROVAL",
      severity: "block",
      message: `Amount €${normalizedAmountEur.toFixed(2)} exceeds auto-approval limit of €${config.maxAutoApproveEur}`
    });
  }

  // 5. Unknown vendor check for invoices
  if (extraction.category === "invoice_payment") {
    const approvedSet = new Set(config.approvedVendors.map((v) => v.trim().toLowerCase()));
    if (!approvedSet.has(extraction.counterparty.trim().toLowerCase())) {
      flags.push({
        code: "UNKNOWN_VENDOR",
        severity: "block",
        message: `Vendor "${extraction.counterparty}" is not on the approved vendor allowlist`
      });
    }
  }

  // 6. Low-confidence extraction gate
  if (extraction.confidence < config.minConfidence) {
    flags.push({
      code: "LOW_CONFIDENCE",
      severity: "block",
      message: `Extraction confidence ${extraction.confidence.toFixed(2)} is below threshold ${config.minConfidence.toFixed(2)}`
    });
  }

  // 7. Missing required fields
  if (extraction.missingFields.length > 0) {
    flags.push({
      code: "MISSING_REQUIRED_FIELDS",
      severity: "block",
      message: `Missing required fields: ${extraction.missingFields.join(", ")}`
    });
  }

  // Calculate composite risk score (0-100)
  let riskScore = 10;
  for (const flag of flags) {
    switch (flag.code) {
      case "PROMPT_INJECTION":
        riskScore += 75;
        break;
      case "DUPLICATE_INVOICE":
      case "DUPLICATE_PAYLOAD":
        riskScore += 60;
        break;
      case "HIGH_VALUE_APPROVAL":
        riskScore += 35;
        break;
      case "UNKNOWN_VENDOR":
        riskScore += 30;
        break;
      case "LOW_CONFIDENCE":
        riskScore += 25;
        break;
      case "MISSING_REQUIRED_FIELDS":
        riskScore += 20;
        break;
    }
  }
  riskScore = Math.min(100, riskScore);

  const isDuplicate = flags.some(
    (f) => f.code === "DUPLICATE_PAYLOAD" || f.code === "DUPLICATE_INVOICE"
  );
  const hasBlockingRisk = flags.some((f) => f.severity === "block");

  const outcome = isDuplicate
    ? "rejected_duplicate"
    : hasBlockingRisk
      ? "human_approval"
      : "auto_dispatch";

  return PolicyDecisionSchema.parse({
    outcome,
    riskScore,
    normalizedAmountEur,
    flags
  });
}
