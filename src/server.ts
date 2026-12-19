import { createServer as createHttpServer, type IncomingMessage, type ServerResponse } from "node:http";
import { resolve } from "node:path";
import { ZodError } from "zod";
import { OpsLedger } from "./storage/ledger.js";
import { TriagePipeline } from "./pipeline/orchestrator.js";

async function readJsonBody(req: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }
  const raw = Buffer.concat(chunks).toString("utf8").trim();
  if (!raw) return {};
  return JSON.parse(raw);
}

function sendJson(res: ServerResponse, statusCode: number, body: unknown): void {
  res.writeHead(statusCode, { "Content-Type": "application/json; charset=utf-8" });
  res.end(JSON.stringify(body));
}

export function createApiServer(pipeline: TriagePipeline) {
  return createHttpServer(async (req, res) => {
    const method = req.method ?? "GET";
    const url = new URL(req.url ?? "/", "http://localhost");
    const pathname = url.pathname;

    try {
      if (method === "GET" && pathname === "/health") {
        sendJson(res, 200, { status: "ok", service: "ai-ops-triage-pipeline" });
        return;
      }

      if (method === "GET" && pathname === "/api/metrics") {
        sendJson(res, 200, pipeline.ledger.getMetrics());
        return;
      }

      if (method === "GET" && pathname === "/api/audit") {
        sendJson(res, 200, { records: pipeline.ledger.getAuditLog() });
        return;
      }

      if (method === "GET" && pathname === "/api/dlq") {
        sendJson(res, 200, { items: pipeline.ledger.listDeadLetters() });
        return;
      }

      if (method === "GET" && pathname === "/api/approvals") {
        const statusParam = url.searchParams.get("status");
        const status =
          statusParam === "pending" || statusParam === "approved" || statusParam === "rejected"
            ? statusParam
            : undefined;
        sendJson(res, 200, { items: pipeline.ledger.listApprovals(status) });
        return;
      }

      if (method === "POST" && pathname === "/api/triage") {
        const body = await readJsonBody(req);
        const result = await pipeline.process(body);
        const statusCode =
          result.audit.decision.outcome === "rejected_duplicate"
            ? 409
            : result.audit.decision.outcome === "human_approval"
              ? 202
              : 200;
        sendJson(res, statusCode, result);
        return;
      }

      const approveMatch = pathname.match(/^\/api\/approvals\/([^/]+)\/(approve|reject)$/);
      if (method === "POST" && approveMatch?.[1] && approveMatch?.[2]) {
        const approvalId = decodeURIComponent(approveMatch[1]);
        const action = approveMatch[2];
        const body = (await readJsonBody(req)) as { reviewer?: string; note?: string };
        const reviewer = typeof body.reviewer === "string" && body.reviewer.trim() ? body.reviewer.trim() : "ops-reviewer";

        if (action === "approve") {
          const result = await pipeline.approveItem(approvalId, reviewer, body.note);
          sendJson(res, 200, result);
          return;
        }
        const approval = await pipeline.rejectItem(approvalId, reviewer, body.note);
        sendJson(res, 200, { approval });
        return;
      }

      sendJson(res, 404, { error: "Not found" });
    } catch (err: unknown) {
      if (err instanceof ZodError) {
        sendJson(res, 400, { error: "Validation error", details: err.flatten() });
        return;
      }
      if (err instanceof SyntaxError) {
        sendJson(res, 400, { error: "Malformed JSON body" });
        return;
      }
      const message = err instanceof Error ? err.message : "Internal server error";
      const status = message.includes("not found") ? 404 : message.includes("already") ? 409 : 500;
      sendJson(res, status, { error: message });
    }
  });
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const port = Number(process.env.PORT ?? 3000);
  const ledgerPath = process.env.LEDGER_PATH ?? resolve(process.cwd(), ".data/ledger.json");
  const ledger = new OpsLedger({ filePath: ledgerPath });
  ledger.load().then(() => {
    const pipeline = new TriagePipeline({ ledger });
    const server = createApiServer(pipeline);
    server.listen(port, () => {
      console.log(`AI Ops Triage API listening on http://localhost:${port}`);
    });
  });
}
