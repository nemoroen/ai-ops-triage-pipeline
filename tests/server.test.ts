import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { OpsLedger } from "../src/storage/ledger.js";
import { TriagePipeline } from "../src/pipeline/orchestrator.js";
import { createApiServer } from "../src/server.js";

describe("HTTP API Server", () => {
  const ledger = new OpsLedger();
  const pipeline = new TriagePipeline({ ledger });
  const server = createApiServer(pipeline);
  let baseUrl = "";

  beforeAll(async () => {
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const addr = server.address() as AddressInfo;
    baseUrl = `http://127.0.0.1:${addr.port}`;
  });

  afterAll(async () => {
    await new Promise<void>((resolve, reject) => server.close((err) => (err ? reject(err) : resolve())));
  });

  it("responds healthy on GET /health", async () => {
    const res = await fetch(`${baseUrl}/health`);
    expect(res.status).toBe(200);
    const json = (await res.json()) as { status: string };
    expect(json.status).toBe("ok");
  });

  it("handles clean triage (200), duplicate (409), approval pause (202), and approval resolution", async () => {
    const cleanPayload = {
      channel: "invoice",
      sender: "billing@cloudscale.de",
      subject: "Invoice INV-2026-8100",
      body: "Vendor: CloudScale GmbH\nInvoice: INV-2026-8100\nAmount: EUR 950.00\nDue Date: 2027-01-15"
    };

    const r1 = await fetch(`${baseUrl}/api/triage`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(cleanPayload)
    });
    expect(r1.status).toBe(200);

    const rDup = await fetch(`${baseUrl}/api/triage`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(cleanPayload)
    });
    expect(rDup.status).toBe(409);

    const rHigh = await fetch(`${baseUrl}/api/triage`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        channel: "invoice",
        sender: "billing@cloudscale.de",
        subject: "Invoice INV-2026-8200",
        body: "Vendor: CloudScale GmbH\nInvoice: INV-2026-8200\nAmount: EUR 7,500.00\nDue Date: 2027-01-25"
      })
    });
    expect(rHigh.status).toBe(202);
    const highBody = (await rHigh.json()) as { approval: { approvalId: string } };

    const approveRes = await fetch(`${baseUrl}/api/approvals/${highBody.approval.approvalId}/approve`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ reviewer: "finance-lead", note: "Approved in Q1 budget" })
    });
    expect(approveRes.status).toBe(200);

    const metricsRes = await fetch(`${baseUrl}/api/metrics`);
    expect(metricsRes.status).toBe(200);
    const metrics = (await metricsRes.json()) as { totalProcessed: number; pendingApprovals: number };
    expect(metrics.totalProcessed).toBe(3);
    expect(metrics.pendingApprovals).toBe(0);
  });

  it("returns 400 on invalid payload schema", async () => {
    const res = await fetch(`${baseUrl}/api/triage`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ channel: "invalid" })
    });
    expect(res.status).toBe(400);
  });
});
