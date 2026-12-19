import { randomUUID } from "node:crypto";
import type { DispatchOutcome, OpsLedger } from "../storage/ledger.js";

export type FetchLike = (input: string, init?: RequestInit) => Promise<Response>;

export interface DispatcherConfig {
  targetUrl: string;
  maxRetries?: number;
  baseDelayMs?: number;
  timeoutMs?: number;
  circuitBreakerThreshold?: number;
  circuitResetMs?: number;
  fetchFn?: FetchLike;
  dryRun?: boolean;
}

export class WebhookDispatcher {
  private readonly targetUrl: string;
  private readonly maxRetries: number;
  private readonly baseDelayMs: number;
  private readonly timeoutMs: number;
  private readonly circuitBreakerThreshold: number;
  private readonly circuitResetMs: number;
  private readonly fetchFn: FetchLike;
  private readonly dryRun: boolean;

  private consecutiveFailures = 0;
  private circuitOpenedAt: number | null = null;

  constructor(config: DispatcherConfig) {
    this.targetUrl = config.targetUrl;
    this.maxRetries = config.maxRetries ?? 3;
    this.baseDelayMs = config.baseDelayMs ?? 50;
    this.timeoutMs = config.timeoutMs ?? 5000;
    this.circuitBreakerThreshold = config.circuitBreakerThreshold ?? 3;
    this.circuitResetMs = config.circuitResetMs ?? 30_000;
    this.fetchFn = config.fetchFn ?? ((url, init) => fetch(url, init));
    this.dryRun = config.dryRun ?? false;
  }

  isCircuitOpen(): boolean {
    if (this.circuitOpenedAt === null) return false;
    if (Date.now() - this.circuitOpenedAt >= this.circuitResetMs) {
      // Half-open reset
      this.circuitOpenedAt = null;
      this.consecutiveFailures = 0;
      return false;
    }
    return true;
  }

  resetCircuit(): void {
    this.consecutiveFailures = 0;
    this.circuitOpenedAt = null;
  }

  async dispatch(
    eventId: string,
    payload: Record<string, unknown>,
    ledger: OpsLedger
  ): Promise<DispatchOutcome> {
    const start = performance.now();

    if (this.dryRun) {
      return {
        status: "delivered",
        targetUrl: this.targetUrl,
        attempts: 1,
        httpStatus: 200,
        latencyMs: Number((performance.now() - start).toFixed(2))
      };
    }

    if (this.isCircuitOpen()) {
      const error = "Circuit breaker is OPEN; routed directly to Dead-Letter Queue";
      ledger.pushDeadLetter({
        dlqId: `dlq_${randomUUID().slice(0, 10)}`,
        eventId,
        targetUrl: this.targetUrl,
        attempts: 0,
        lastError: error,
        payload,
        failedAt: new Date().toISOString()
      });
      return {
        status: "dead_lettered",
        targetUrl: this.targetUrl,
        attempts: 0,
        error,
        latencyMs: Number((performance.now() - start).toFixed(2))
      };
    }

    let attempts = 0;
    let lastError = "Unknown dispatch error";
    let lastStatus: number | undefined;

    for (let attempt = 1; attempt <= this.maxRetries + 1; attempt++) {
      attempts = attempt;
      try {
        const res = await this.fetchFn(this.targetUrl, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "X-Idempotency-Event-Id": eventId
          },
          body: JSON.stringify(payload),
          signal: AbortSignal.timeout(this.timeoutMs)
        });

        lastStatus = res.status;
        if (res.ok) {
          this.consecutiveFailures = 0;
          this.circuitOpenedAt = null;
          return {
            status: "delivered",
            targetUrl: this.targetUrl,
            attempts,
            httpStatus: res.status,
            latencyMs: Number((performance.now() - start).toFixed(2))
          };
        }

        // Non-retryable 4xx (except 429 Too Many Requests)
        if (res.status >= 400 && res.status < 500 && res.status !== 429) {
          lastError = `Non-retryable HTTP ${res.status}`;
          break;
        }

        lastError = `Retryable HTTP ${res.status}`;
      } catch (err: unknown) {
        lastError = err instanceof Error ? err.message : String(err);
      }

      if (attempt <= this.maxRetries) {
        const delay = this.baseDelayMs * Math.pow(2, attempt - 1);
        await new Promise((resolve) => setTimeout(resolve, delay));
      }
    }

    this.consecutiveFailures += 1;
    if (this.consecutiveFailures >= this.circuitBreakerThreshold) {
      this.circuitOpenedAt = Date.now();
    }

    ledger.pushDeadLetter({
      dlqId: `dlq_${randomUUID().slice(0, 10)}`,
      eventId,
      targetUrl: this.targetUrl,
      attempts,
      lastError,
      payload,
      failedAt: new Date().toISOString()
    });

    return {
      status: "dead_lettered",
      targetUrl: this.targetUrl,
      attempts,
      httpStatus: lastStatus,
      error: lastError,
      latencyMs: Number((performance.now() - start).toFixed(2))
    };
  }
}
