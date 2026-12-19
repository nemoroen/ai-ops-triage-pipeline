import { describe, expect, it, vi } from "vitest";
import { ingestPayload } from "../src/pipeline/ingest.js";
import { LocalHeuristicExtractor, OpenAIExtractor } from "../src/pipeline/extractor.js";

describe("Stage 2: Structured Extraction & Zod Validation", () => {
  const extractor = new LocalHeuristicExtractor();

  it("extracts multi-currency invoice fields accurately", async () => {
    const event = ingestPayload({
      channel: "invoice",
      sender: "accounts@emiratestech.ae",
      subject: "Invoice INV-2026-3001",
      body: "Vendor: Emirates Tech Solutions\nInvoice: INV-2026-3001\nAmount: 28,000 AED\nDue Date: 2027-01-30"
    });

    const result = await extractor.extract(event);
    expect(result.data.category).toBe("invoice_payment");
    expect(result.data.counterparty).toBe("Emirates Tech Solutions");
    expect(result.data.invoiceNumber).toBe("INV-2026-3001");
    expect(result.data.currency).toBe("AED");
    expect(result.data.amount).toBe(28000);
    expect(result.data.dueDate).toBe("2027-01-30");
    expect(result.data.confidence).toBeGreaterThanOrEqual(0.85);
  });

  it("parses structured JSON webhook leads", async () => {
    const event = ingestPayload({
      channel: "webhook",
      sender: "hubspot-webhook",
      subject: "New enterprise lead",
      body: JSON.stringify({
        event: "inbound_signup",
        company: "Prague FinTech Group",
        budget: 2400,
        currency: "EUR",
        notes: "Interested in enterprise pricing quote."
      })
    });

    const result = await extractor.extract(event);
    expect(result.data.category).toBe("sales_lead");
    expect(result.data.counterparty).toBe("Prague FinTech Group");
    expect(result.data.currency).toBe("EUR");
    expect(result.data.amount).toBe(2400);
    expect(result.data.recommendedAction).toBe("create_crm_deal");
  });

  it("drops confidence and flags missing fields on incomplete invoices", async () => {
    const event = ingestPayload({
      channel: "invoice",
      sender: "billing@cloudscale.de",
      subject: "Missing PDF",
      body: "Vendor: CloudScale GmbH\nPlease pay soon."
    });

    const result = await extractor.extract(event);
    expect(result.data.missingFields).toEqual(expect.arrayContaining(["amount", "currency", "invoiceNumber", "dueDate"]));
    expect(result.data.confidence).toBeLessThan(0.8);
  });

  it("falls back to local heuristic when OpenAIExtractor encounters an API error and fallbackToLocal is true", async () => {
    const originalFetch = globalThis.fetch;
    globalThis.fetch = vi.fn().mockRejectedValue(new Error("Simulated OpenAI network error")) as typeof fetch;

    try {
      const openai = new OpenAIExtractor({ apiKey: "test-key", fallbackToLocal: true });
      const event = ingestPayload({
        channel: "invoice",
        sender: "billing@cloudscale.de",
        subject: "Invoice INV-2026-9001",
        body: "Vendor: CloudScale GmbH\nInvoice: INV-2026-9001\nAmount: EUR 900.00\nDue Date: 2027-01-11"
      });

      const result = await openai.extract(event);
      expect(result.provider).toBe("local-heuristic");
      expect(result.data.amount).toBe(900);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });
});
