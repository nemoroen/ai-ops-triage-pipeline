import { createHash, randomUUID } from "node:crypto";
import { IncomingPayloadSchema, type IncomingPayload, type SourceChannel } from "../schemas/triage.js";

export interface NormalizedEvent {
  eventId: string;
  idempotencyKey: string;
  channel: SourceChannel;
  sender: string;
  senderRedacted: string;
  subject: string;
  rawBody: string;
  redactedBody: string;
  receivedAt: string;
  metadata: Record<string, unknown>;
  redactionsApplied: string[];
}

export interface RedactionResult {
  text: string;
  redactions: string[];
}

const REDACTION_RULES: Array<{ name: string; pattern: RegExp; replacement: string | ((m: string) => string) }> = [
  {
    name: "api_secret",
    pattern: /\b(?:sk-[A-Za-z0-9_-]{16,}|gh[pousr]_[A-Za-z0-9]{20,}|Bearer\s+[A-Za-z0-9._-]{16,}|(?:api[_-]?key|secret|token)\s*[:=]\s*["']?[A-Za-z0-9._-]{12,}["']?)/gi,
    replacement: "[REDACTED_SECRET]"
  },
  {
    name: "credit_card",
    pattern: /\b(?:\d[ -]*?){13,19}\b/g,
    replacement: (match: string) => {
      const digits = match.replace(/\D/g, "");
      if (digits.length < 13 || digits.length > 19) return match;
      return `[REDACTED_CARD:****${digits.slice(-4)}]`;
    }
  },
  {
    name: "iban",
    pattern: /\b[A-Z]{2}\d{2}[\s-]?[A-Z0-9]{4}(?:[\s-]?[A-Z0-9]{4}){2,6}(?:[\s-]?[A-Z0-9]{1,4})?\b/g,
    replacement: (match: string) => {
      const compact = match.replace(/[\s-]/g, "");
      if (compact.length < 15 || compact.length > 34) return match;
      return `[REDACTED_IBAN:...${compact.slice(-4)}]`;
    }
  },
  {
    name: "email",
    pattern: /\b[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}\b/gi,
    replacement: "[REDACTED_EMAIL]"
  },
  {
    name: "phone",
    pattern: /(?<![A-Z0-9-])(?:\+\d{1,3}[\s.-]?(?:\(\d{2,4}\)[\s.-]?)?\d{3,4}[\s.-]\d{3,4}(?:[\s.-]\d{2,4})?|\(\d{2,4}\)[\s.-]?\d{3,4}[\s.-]\d{3,4}|\b\d{3}[\s.-]\d{3}[\s.-]\d{4}\b)/g,
    replacement: (match: string) => {
      const digits = match.replace(/\D/g, "");
      if (/^\d{4}-\d{2}-\d{2}$/.test(match) || digits.length < 9) return match;
      return "[REDACTED_PHONE]";
    }
  }
];

export function redactPiiAndSecrets(input: string): RedactionResult {
  let text = input;
  const applied = new Set<string>();

  for (const rule of REDACTION_RULES) {
    const before = text;
    if (typeof rule.replacement === "string") {
      text = text.replace(rule.pattern, rule.replacement);
    } else {
      text = text.replace(rule.pattern, rule.replacement);
    }
    if (text !== before) {
      applied.add(rule.name);
    }
  }

  return { text, redactions: [...applied] };
}

export function computeIdempotencyKey(payload: IncomingPayload): string {
  const canonicalBody = payload.body.trim().replace(/\s+/g, " ");
  const canonicalSubject = (payload.subject ?? "").trim().replace(/\s+/g, " ");
  const seed = JSON.stringify({
    channel: payload.channel,
    sender: payload.sender.trim().toLowerCase(),
    subject: canonicalSubject,
    body: canonicalBody
  });
  return createHash("sha256").update(seed).digest("hex");
}

export function ingestPayload(rawInput: unknown): NormalizedEvent {
  const parsed = IncomingPayloadSchema.parse(rawInput);
  const idempotencyKey = computeIdempotencyKey(parsed);
  const bodyRedaction = redactPiiAndSecrets(parsed.body);
  const senderRedaction = redactPiiAndSecrets(parsed.sender);
  const redactionsApplied = [...new Set([...bodyRedaction.redactions, ...senderRedaction.redactions])];

  return {
    eventId: `evt_${randomUUID().slice(0, 12)}`,
    idempotencyKey,
    channel: parsed.channel,
    sender: parsed.sender.trim(),
    senderRedacted: senderRedaction.text,
    subject: parsed.subject.trim(),
    rawBody: parsed.body,
    redactedBody: bodyRedaction.text,
    receivedAt: parsed.receivedAt ?? new Date().toISOString(),
    metadata: parsed.metadata,
    redactionsApplied
  };
}
