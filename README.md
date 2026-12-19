# AI Ops Triage Pipeline

[![CI](https://github.com/nemoroen/ai-ops-triage-pipeline/actions/workflows/ci.yml/badge.svg)](https://github.com/nemoroen/ai-ops-triage-pipeline/actions/workflows/ci.yml)
![TypeScript](https://img.shields.io/badge/TypeScript-5.8-3178C6?logo=typescript&logoColor=white)
![Node.js](https://img.shields.io/badge/Node.js-20%2B-339933?logo=node.js&logoColor=white)
![Vitest](https://img.shields.io/badge/Tested%20with-Vitest-6E9F18?logo=vitest&logoColor=white)
![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)

A production-grade **TypeScript AI Business-Operations Triage & Automation Engine** that ingests unstructured incoming emails, vendor invoices, and CRM webhooks, extracts strict **Zod**-validated records, enforces deterministic policy and prompt-injection guardrails, routes clean items via a resilient retry/circuit-breaker/DLQ webhook dispatcher, and pauses high-risk items in a **Human-in-the-Loop Approval Queue**.

Designed to run out-of-the-box with **zero API keys required** (using a deterministic local heuristic extractor for CI, tests, and local demos) while seamlessly switching to any **OpenAI-compatible LLM** when `OPENAI_API_KEY` is set.

## Architecture

```mermaid
flowchart LR
    A[Incoming Payloads<br/>Emails / Invoices / Webhooks] --> B[Stage 1: Ingest & Normalize<br/>SHA-256 Idempotency + PII Redaction]
    B --> C[Stage 2: Schema Extractor<br/>OpenAI LLM or Local Heuristic + Strict Zod]
    C --> D[Stage 3: Policy & Injection Guard<br/>Duplicates, FX > €5k, Unknown Vendors, Injections]
    D -->|Duplicate| E[Rejected Duplicate<br/>HTTP 409]
    D -->|Clean & Low Risk| F[Auto-Dispatch<br/>Exponential Retry + Circuit Breaker + DLQ]
    D -->|Flagged / High Risk| G[Human Approval Gate<br/>Approve / Reject CLI & REST API]
    G -->|Approved| F
    F --> H[Persistent Audit Ledger & Metrics]
    E --> H
    G -->|Rejected| H
```

## Key Engineering Features

- **Stage 1 — Ingestion, Idempotency & PII Redaction (`src/pipeline/ingest.ts`)**: Validates raw inputs with Zod, computes canonical SHA-256 idempotency hashes across whitespace variations, and redacts API keys, IBANs, credit cards, emails, and phone numbers before writing to audit logs.
- **Stage 2 — Strict Schema Extraction (`src/pipeline/extractor.ts`, `src/schemas/triage.ts`)**: Supports both an OpenAI-compatible `/v1/chat/completions` JSON-mode extractor (with automatic fallback) and a deterministic local heuristic extractor covering multi-currency amounts (`EUR`, `USD`, `AED`, `CZK`, `GBP`), invoice IDs, due dates, confidence scoring, and missing-field detection.
- **Stage 3 — Policy Guardrails & Prompt-Injection Defense (`src/pipeline/policy.ts`)**:
  - Blocks exact payload duplicates and semantic invoice duplicates (`vendor + invoiceNumber`).
  - Scans untrusted email/invoice bodies for prompt-injection attempts (instruction overrides, approval bypasses, system prompt tampering, field manipulation).
  - Normalizes multi-currency invoice amounts to EUR and pauses anything above **€5,000**, unknown vendors, low-confidence extractions (`< 0.80`), or incomplete invoices for human review.
- **Resilient Downstream Dispatch (`src/pipeline/dispatcher.ts`)**: Exponential backoff retries on HTTP `5xx`, `429`, and timeouts; fails fast on non-retryable `4xx`; opens a **circuit breaker** after consecutive failures; routes exhausted deliveries to a **Dead-Letter Queue (DLQ)**.
- **Stage 4 — Automated Evaluation Gate (`src/eval/run-eval.ts`)**: Runs a 20-case golden dataset (`data/eval-dataset.json`) plus two live webhook resilience probes in CI, failing the build if accuracy or safety thresholds regress.

## Evaluation Benchmarks

Measured directly from `npm run eval` (`data/eval-dataset.json`, 20 golden cases + 2 webhook resilience probes, `local-heuristic` provider):

| Metric | Result | CI Gate Threshold | Status |
| --- | ---: | ---: | :---: |
| Extraction Accuracy | **100.0%** (20/20) | >= 95.0% | PASS |
| Policy Routing Accuracy | **100.0%** (20/20) | >= 95.0% | PASS |
| Strict Zod Schema Pass Rate | **100.0%** (20/20) | 100.0% | PASS |
| Prompt-Injection Catch Rate | **100.0%** (3/3) | 100.0% | PASS |
| Duplicate Catch Rate | **100.0%** (2/2) | 100.0% | PASS |
| Webhook Retry Recovery (`500/503 -> 200`) | **PASS** | PASS | PASS |
| Webhook Timeout -> Dead-Letter Queue | **PASS** | PASS | PASS |
| Latency (p50 / p95) | **0.18 ms / 1.19 ms** | < 500 ms | PASS |
| Est. LLM Cost / 1,000 Items (`gpt-4o-mini` ref) | **$0.0693** | Reference | INFO |

## Quickstart

```bash
# 1. Install dependencies & run the full test suite (6 suites, 20 tests)
npm ci && npm test

# 2. Run the 6-payload realistic operations demo (invoices, duplicates, injection, leads)
npm run demo

# 3. Run the 20-case golden evaluation harness & generate Markdown/JSON reports
npm run eval

# 4. Start the HTTP API server locally (http://localhost:3000)
npm start
```

### Docker (One-Command Setup)

```bash
docker compose up --build
```

## HTTP API Endpoints

| Method | Endpoint | Description |
| --- | --- | --- |
| `GET` | `/health` | Service health check |
| `POST` | `/api/triage` | Ingest & triage a payload (`200` auto-dispatched, `202` queued for human approval, `409` duplicate, `400` schema error) |
| `GET` | `/api/approvals?status=pending` | List human-in-the-loop approval items |
| `POST` | `/api/approvals/:id/approve` | Approve a paused item and trigger downstream dispatch |
| `POST` | `/api/approvals/:id/reject` | Reject a paused item with reviewer audit trail |
| `GET` | `/api/audit` | Full PII-redacted audit ledger |
| `GET` | `/api/dlq` | Inspect Dead-Letter Queue items |
| `GET` | `/api/metrics` | Aggregate pipeline throughput, approvals, DLQ & cost telemetry |

## Environment Variables (Optional)

| Variable | Default | Description |
| --- | --- | --- |
| `PORT` | `3000` | HTTP API listen port |
| `LEDGER_PATH` | `.data/ledger.json` | Persistent JSON audit/approval ledger path |
| `OPENAI_API_KEY` | *(unset)* | Enables OpenAI-compatible LLM extraction instead of local heuristic mode |
| `OPENAI_MODEL` | `gpt-4o-mini` | Model name for LLM extraction |
| `OPENAI_BASE_URL` | `https://api.openai.com/v1` | Custom OpenAI-compatible endpoint URL |
| `WEBHOOK_TARGET_URL` | *(dry-run)* | Downstream webhook URL for dispatched events |

## Author

Built by **Devid Derda** — [Portfolio](https://devid-derda.pages.dev/)
