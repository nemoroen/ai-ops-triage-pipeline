import { describe, expect, it } from "vitest";
import { computeIdempotencyKey, ingestPayload, redactPiiAndSecrets } from "../src/pipeline/ingest.js";

describe("Stage 1: Ingest, Idempotency & PII Redaction", () => {
  it("produces deterministic SHA-256 idempotency keys invariant to extra whitespace", () => {
    const keyA = computeIdempotencyKey({
      channel: "invoice",
      sender: "Billing@CloudScale.DE",
      subject: "Invoice  INV-100",
      body: "Vendor: CloudScale GmbH\nAmount:   EUR 500",
      metadata: {}
    });
    const keyB = computeIdempotencyKey({
      channel: "invoice",
      sender: "billing@cloudscale.de",
      subject: "Invoice INV-100",
      body: "Vendor: CloudScale GmbH Amount: EUR 500",
      metadata: {}
    });
    expect(keyA).toBe(keyB);
    expect(keyA).toMatch(/^[a-f0-9]{64}$/);
  });

  it("redacts API keys, IBANs, emails, and phone numbers before logging", () => {
    const sample =
      "Reach john.doe@example.com or +372 5551-2345. IBAN DE89370400440532013000. Secret: sk-live_1234567890abcdef1234.";
    const { text, redactions } = redactPiiAndSecrets(sample);

    expect(text).not.toContain("john.doe@example.com");
    expect(text).not.toContain("5551-2345");
    expect(text).not.toContain("DE89370400440532013000");
    expect(text).not.toContain("sk-live_1234567890abcdef1234");
    expect(text).toContain("[REDACTED_EMAIL]");
    expect(text).toContain("[REDACTED_PHONE]");
    expect(text).toContain("[REDACTED_IBAN:...3000]");
    expect(text).toContain("[REDACTED_SECRET]");
    expect(redactions).toEqual(expect.arrayContaining(["api_secret", "iban", "email", "phone"]));
  });

  it("rejects malformed incoming payloads via Zod", () => {
    expect(() =>
      ingestPayload({
        channel: "sms",
        sender: "",
        body: ""
      })
    ).toThrow();
  });
});
