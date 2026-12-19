import { readdir, readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { OpsLedger } from "./storage/ledger.js";
import { TriagePipeline } from "./pipeline/orchestrator.js";

const LEDGER_PATH = process.env.LEDGER_PATH ?? resolve(process.cwd(), ".data/ledger.json");

async function runDemo() {
  const sampleDir = resolve(process.cwd(), "data/samples");
  const files = (await readdir(sampleDir)).filter((f) => f.endsWith(".json")).sort();
  const ledger = new OpsLedger();
  const pipeline = new TriagePipeline({ ledger });

  console.log(`\nRunning AI Ops Triage Pipeline demo on ${files.length} sample payloads...\n`);

  const rows: Array<Record<string, string | number>> = [];

  for (const file of files) {
    const raw = JSON.parse(await readFile(resolve(sampleDir, file), "utf8")) as Record<string, unknown>;
    const { audit, approval } = await pipeline.process(raw);
    rows.push({
      file: file.replace(/\.json$/, ""),
      category: audit.extraction.category,
      amount: audit.extraction.amount !== null ? `${audit.extraction.amount} ${audit.extraction.currency ?? ""}`.trim() : "-",
      outcome: audit.decision.outcome,
      risk: audit.decision.riskScore,
      flags: audit.decision.flags.map((f) => f.code).join(", ") || "none",
      redactions: audit.redactionsApplied.join(", ") || "none",
      approvalId: approval?.approvalId ?? "-"
    });
  }

  console.table(rows);

  const pending = ledger.listApprovals("pending");
  if (pending.length > 0) {
    console.log(`\nHuman Approval Queue (${pending.length} paused items):`);
    for (const item of pending) {
      console.log(
        `  - ${item.approvalId} | ${item.extraction.counterparty} | risk=${item.decision.riskScore} | flags=${item.decision.flags.map((f) => f.code).join(", ")}`
      );
    }
  }

  console.log("\nPipeline Metrics:", ledger.getMetrics());
}

async function runCommand() {
  const [cmd, arg1, ...rest] = process.argv.slice(2);

  if (!cmd || cmd === "demo") {
    await runDemo();
    return;
  }

  const ledger = new OpsLedger({ filePath: LEDGER_PATH });
  await ledger.load();
  const pipeline = new TriagePipeline({ ledger });

  if (cmd === "queue") {
    const pending = ledger.listApprovals("pending");
    console.log(JSON.stringify(pending, null, 2));
    return;
  }

  if (cmd === "dlq") {
    console.log(JSON.stringify(ledger.listDeadLetters(), null, 2));
    return;
  }

  if (cmd === "approve" && arg1) {
    const reviewer = process.env.REVIEWER ?? "ops-reviewer";
    const note = rest.join(" ") || undefined;
    const res = await pipeline.approveItem(arg1, reviewer, note);
    console.log(JSON.stringify(res, null, 2));
    return;
  }

  if (cmd === "reject" && arg1) {
    const reviewer = process.env.REVIEWER ?? "ops-reviewer";
    const note = rest.join(" ") || undefined;
    const res = await pipeline.rejectItem(arg1, reviewer, note);
    console.log(JSON.stringify(res, null, 2));
    return;
  }

  console.error("Usage: tsx src/cli.ts [demo | queue | dlq | approve <approvalId> [note] | reject <approvalId> [note]]");
  process.exitCode = 1;
}

runCommand().catch((err) => {
  console.error(err);
  process.exit(1);
});
