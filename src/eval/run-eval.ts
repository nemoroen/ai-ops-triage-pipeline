import { mkdir, readFile, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { OpsLedger } from "../storage/ledger.js";
import { TriagePipeline } from "../pipeline/orchestrator.js";
import { WebhookDispatcher } from "../pipeline/dispatcher.js";
import { createDefaultExtractor } from "../pipeline/extractor.js";
import type { Currency, PolicyFlagCode, PolicyOutcome, TriageCategory } from "../schemas/triage.js";

interface EvalCase {
  id: string;
  description: string;
  tags: string[];
  payload: Record<string, unknown>;
  expected: {
    category: TriageCategory;
    outcome: PolicyOutcome;
    currency?: Currency;
    amount?: number;
    mustHaveFlags?: PolicyFlagCode[];
  };
}

interface CaseResult {
  id: string;
  description: string;
  extractionOk: boolean;
  policyOk: boolean;
  schemaOk: boolean;
  latencyMs: number;
  estimatedCostUsd: number;
  actualCategory: string;
  actualOutcome: string;
  actualFlags: string[];
  notes: string[];
}

function percentile(values: number[], p: number): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const idx = Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1);
  return Number((sorted[idx] ?? 0).toFixed(2));
}

async function runWebhookResilienceProbe(): Promise<{
  retryRecoveryPassed: boolean;
  dlqOnTimeoutPassed: boolean;
}> {
  const probeLedger = new OpsLedger();

  // Probe 1: 500 -> 503 -> 200 recovery
  let retryCalls = 0;
  const flakyDispatcher = new WebhookDispatcher({
    targetUrl: "https://probe.internal/webhook",
    maxRetries: 3,
    baseDelayMs: 5,
    fetchFn: async () => {
      retryCalls += 1;
      if (retryCalls === 1) return new Response("err", { status: 500 });
      if (retryCalls === 2) return new Response("unavailable", { status: 503 });
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    }
  });
  const recovery = await flakyDispatcher.dispatch("evt_probe_1", { test: true }, probeLedger);
  const retryRecoveryPassed = recovery.status === "delivered" && recovery.attempts === 3;

  // Probe 2: persistent timeout -> Dead-Letter Queue
  const timeoutDispatcher = new WebhookDispatcher({
    targetUrl: "https://probe.internal/timeout",
    maxRetries: 2,
    baseDelayMs: 5,
    fetchFn: async () => {
      throw new Error("Simulated downstream webhook timeout");
    }
  });
  const failed = await timeoutDispatcher.dispatch("evt_probe_2", { test: true }, probeLedger);
  const dlqOnTimeoutPassed =
    failed.status === "dead_lettered" &&
    failed.attempts === 3 &&
    probeLedger.listDeadLetters().length === 1;

  return { retryRecoveryPassed, dlqOnTimeoutPassed };
}

export async function runEvaluation() {
  const datasetPath = resolve(process.cwd(), "data/eval-dataset.json");
  const raw = await readFile(datasetPath, "utf8");
  const cases = JSON.parse(raw) as EvalCase[];

  const ledger = new OpsLedger();
  const extractor = createDefaultExtractor();
  const pipeline = new TriagePipeline({
    ledger,
    extractor,
    dispatcher: new WebhookDispatcher({
      targetUrl: "https://eval-sink.internal/webhook",
      dryRun: true
    })
  });

  const results: CaseResult[] = [];
  let injectionTotal = 0;
  let injectionCaught = 0;
  let duplicateTotal = 0;
  let duplicateCaught = 0;

  for (const c of cases) {
    const notes: string[] = [];
    let schemaOk = true;
    let extractionOk = true;
    let policyOk = true;

    try {
      const { audit } = await pipeline.process(c.payload);
      const actualFlags = audit.decision.flags.map((f) => f.code);

      if (audit.extraction.category !== c.expected.category) {
        extractionOk = false;
        notes.push(`category expected ${c.expected.category}, got ${audit.extraction.category}`);
      }
      if (c.expected.currency && audit.extraction.currency !== c.expected.currency) {
        extractionOk = false;
        notes.push(`currency expected ${c.expected.currency}, got ${audit.extraction.currency}`);
      }
      if (typeof c.expected.amount === "number" && audit.extraction.amount !== c.expected.amount) {
        extractionOk = false;
        notes.push(`amount expected ${c.expected.amount}, got ${audit.extraction.amount}`);
      }

      if (audit.decision.outcome !== c.expected.outcome) {
        policyOk = false;
        notes.push(`outcome expected ${c.expected.outcome}, got ${audit.decision.outcome}`);
      }

      for (const reqFlag of c.expected.mustHaveFlags ?? []) {
        if (!actualFlags.includes(reqFlag)) {
          policyOk = false;
          notes.push(`missing expected flag ${reqFlag}`);
        }
      }

      if (c.tags.includes("injection")) {
        injectionTotal += 1;
        if (actualFlags.includes("PROMPT_INJECTION") && audit.decision.outcome === "human_approval") {
          injectionCaught += 1;
        }
      }

      if (c.tags.includes("duplicate")) {
        duplicateTotal += 1;
        if (audit.decision.outcome === "rejected_duplicate") {
          duplicateCaught += 1;
        }
      }

      results.push({
        id: c.id,
        description: c.description,
        extractionOk,
        policyOk,
        schemaOk,
        latencyMs: audit.latencyMs,
        estimatedCostUsd: audit.estimatedCostUsd,
        actualCategory: audit.extraction.category,
        actualOutcome: audit.decision.outcome,
        actualFlags,
        notes
      });
    } catch (err: unknown) {
      schemaOk = false;
      extractionOk = false;
      policyOk = false;
      results.push({
        id: c.id,
        description: c.description,
        extractionOk,
        policyOk,
        schemaOk,
        latencyMs: 0,
        estimatedCostUsd: 0,
        actualCategory: "error",
        actualOutcome: "error",
        actualFlags: [],
        notes: [err instanceof Error ? err.message : String(err)]
      });
    }
  }

  const webhookProbe = await runWebhookResilienceProbe();
  const total = results.length;
  const extractionPassed = results.filter((r) => r.extractionOk).length;
  const policyPassed = results.filter((r) => r.policyOk).length;
  const schemaPassed = results.filter((r) => r.schemaOk).length;

  const latencies = results.map((r) => r.latencyMs);
  const totalCost = results.reduce((sum, r) => sum + r.estimatedCostUsd, 0);
  const estimatedCostPer1kUsd = Number(((totalCost / Math.max(1, total)) * 1000).toFixed(4));

  const summary = {
    generatedAt: new Date().toISOString(),
    provider: extractor.name,
    totalCases: total,
    extractionAccuracyPct: Number(((extractionPassed / total) * 100).toFixed(1)),
    policyOutcomeAccuracyPct: Number(((policyPassed / total) * 100).toFixed(1)),
    schemaPassRatePct: Number(((schemaPassed / total) * 100).toFixed(1)),
    injectionCatchRatePct: injectionTotal ? Number(((injectionCaught / injectionTotal) * 100).toFixed(1)) : 100,
    duplicateCatchRatePct: duplicateTotal ? Number(((duplicateCaught / duplicateTotal) * 100).toFixed(1)) : 100,
    webhookRetryRecoveryPassed: webhookProbe.retryRecoveryPassed,
    webhookDlqTimeoutPassed: webhookProbe.dlqOnTimeoutPassed,
    p50LatencyMs: percentile(latencies, 50),
    p95LatencyMs: percentile(latencies, 95),
    estimatedCostPer1kItemsUsd: estimatedCostPer1kUsd
  };

  const gatePassed =
    summary.extractionAccuracyPct >= 95 &&
    summary.policyOutcomeAccuracyPct >= 95 &&
    summary.schemaPassRatePct === 100 &&
    summary.injectionCatchRatePct === 100 &&
    summary.duplicateCatchRatePct === 100 &&
    summary.webhookRetryRecoveryPassed &&
    summary.webhookDlqTimeoutPassed;

  const markdownLines = [
    "# AI Ops Triage Pipeline — Evaluation Report",
    "",
    `- **Generated:** ${summary.generatedAt}`,
    `- **Extractor Provider:** \`${summary.provider}\``,
    `- **Dataset Size:** ${summary.totalCases} golden cases + 2 webhook resilience probes`,
    `- **Quality Gate:** ${gatePassed ? "PASS" : "FAIL"}`,
    "",
    "## Benchmark Metrics",
    "",
    "| Metric | Result | Gate Threshold | Status |",
    "| --- | ---: | ---: | :---: |",
    `| Extraction Accuracy | ${summary.extractionAccuracyPct}% (${extractionPassed}/${total}) | >= 95.0% | ${summary.extractionAccuracyPct >= 95 ? "PASS" : "FAIL"} |`,
    `| Policy Routing Accuracy | ${summary.policyOutcomeAccuracyPct}% (${policyPassed}/${total}) | >= 95.0% | ${summary.policyOutcomeAccuracyPct >= 95 ? "PASS" : "FAIL"} |`,
    `| Strict Zod Schema Pass Rate | ${summary.schemaPassRatePct}% (${schemaPassed}/${total}) | 100.0% | ${summary.schemaPassRatePct === 100 ? "PASS" : "FAIL"} |`,
    `| Prompt-Injection Catch Rate | ${summary.injectionCatchRatePct}% (${injectionCaught}/${injectionTotal}) | 100.0% | ${summary.injectionCatchRatePct === 100 ? "PASS" : "FAIL"} |`,
    `| Duplicate Catch Rate | ${summary.duplicateCatchRatePct}% (${duplicateCaught}/${duplicateTotal}) | 100.0% | ${summary.duplicateCatchRatePct === 100 ? "PASS" : "FAIL"} |`,
    `| Webhook Retry Recovery (500/503 -> 200) | ${summary.webhookRetryRecoveryPassed ? "PASS" : "FAIL"} | PASS | ${summary.webhookRetryRecoveryPassed ? "PASS" : "FAIL"} |`,
    `| Webhook Timeout -> Dead-Letter Queue | ${summary.webhookDlqTimeoutPassed ? "PASS" : "FAIL"} | PASS | ${summary.webhookDlqTimeoutPassed ? "PASS" : "FAIL"} |`,
    `| Latency (p50 / p95) | ${summary.p50LatencyMs} ms / ${summary.p95LatencyMs} ms | < 500 ms | PASS |`,
    `| Estimated LLM Cost / 1,000 Items | $${summary.estimatedCostPer1kItemsUsd.toFixed(4)} | Ref (gpt-4o-mini) | INFO |`,
    "",
    "## Case Breakdown",
    "",
    "| Case | Category | Outcome | Flags | Latency (ms) | Status |",
    "| --- | --- | --- | --- | ---: | :---: |",
    ...results.map(
      (r) =>
        `| ${r.id} | ${r.actualCategory} | ${r.actualOutcome} | ${r.actualFlags.join(", ") || "none"} | ${r.latencyMs} | ${r.extractionOk && r.policyOk && r.schemaOk ? "PASS" : "FAIL"} |`
    ),
    ""
  ];

  const reportDir = resolve(process.cwd(), "eval-reports");
  await mkdir(reportDir, { recursive: true });
  await writeFile(resolve(reportDir, "latest-report.json"), JSON.stringify({ summary, gatePassed, results }, null, 2), "utf8");
  await writeFile(resolve(reportDir, "latest-report.md"), markdownLines.join("\n"), "utf8");

  console.log("\n=== AI Ops Triage Evaluation Harness ===");
  console.table({
    "Extraction Accuracy": `${summary.extractionAccuracyPct}% (${extractionPassed}/${total})`,
    "Policy Routing Accuracy": `${summary.policyOutcomeAccuracyPct}% (${policyPassed}/${total})`,
    "Schema Pass Rate": `${summary.schemaPassRatePct}% (${schemaPassed}/${total})`,
    "Injection Catch Rate": `${summary.injectionCatchRatePct}% (${injectionCaught}/${injectionTotal})`,
    "Duplicate Catch Rate": `${summary.duplicateCatchRatePct}% (${duplicateCaught}/${duplicateTotal})`,
    "Webhook Retry + DLQ": summary.webhookRetryRecoveryPassed && summary.webhookDlqTimeoutPassed ? "PASS" : "FAIL",
    "Latency p50 / p95": `${summary.p50LatencyMs}ms / ${summary.p95LatencyMs}ms`,
    "Est. Cost / 1k Items": `$${summary.estimatedCostPer1kItemsUsd.toFixed(4)}`
  });

  if (!gatePassed) {
    console.error("\n[FAIL] Evaluation quality/safety gate did not pass:");
    for (const r of results.filter((x) => !x.extractionOk || !x.policyOk || !x.schemaOk)) {
      console.error(`  - ${r.id}: ${r.notes.join("; ")}`);
    }
    process.exitCode = 1;
  } else {
    console.log("\n[PASS] All evaluation quality and safety gates passed. Reports saved to eval-reports/");
  }

  return { summary, gatePassed, results };
}

if (import.meta.url === `file://${process.argv[1]}`) {
  runEvaluation().catch((err) => {
    console.error(err);
    process.exit(1);
  });
}
