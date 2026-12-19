import { describe, expect, it } from "vitest";
import { OpsLedger } from "../src/storage/ledger.js";
import { WebhookDispatcher } from "../src/pipeline/dispatcher.js";

describe("Webhook Dispatcher: Retry, Circuit Breaker & Dead-Letter Queue", () => {
  it("retries transient 500/503 errors with backoff and succeeds when receiver recovers", async () => {
    const ledger = new OpsLedger();
    let calls = 0;
    const dispatcher = new WebhookDispatcher({
      targetUrl: "https://downstream.internal/hook",
      maxRetries: 3,
      baseDelayMs: 5,
      fetchFn: async () => {
        calls += 1;
        if (calls < 3) return new Response("server error", { status: 500 });
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      }
    });

    const outcome = await dispatcher.dispatch("evt_retry_ok", { hello: "world" }, ledger);
    expect(outcome.status).toBe("delivered");
    expect(outcome.attempts).toBe(3);
    expect(ledger.listDeadLetters()).toHaveLength(0);
  });

  it("does not retry non-retryable 400 errors and routes to DLQ immediately", async () => {
    const ledger = new OpsLedger();
    const dispatcher = new WebhookDispatcher({
      targetUrl: "https://downstream.internal/hook",
      maxRetries: 3,
      baseDelayMs: 5,
      fetchFn: async () => new Response("bad request", { status: 400 })
    });

    const outcome = await dispatcher.dispatch("evt_400", { bad: true }, ledger);
    expect(outcome.status).toBe("dead_lettered");
    expect(outcome.attempts).toBe(1);
    expect(ledger.listDeadLetters()).toHaveLength(1);
  });

  it("opens circuit breaker after consecutive failures and short-circuits to DLQ", async () => {
    const ledger = new OpsLedger();
    let fetchCount = 0;
    const dispatcher = new WebhookDispatcher({
      targetUrl: "https://downstream.internal/down",
      maxRetries: 1,
      baseDelayMs: 5,
      circuitBreakerThreshold: 2,
      circuitResetMs: 60_000,
      fetchFn: async () => {
        fetchCount += 1;
        throw new Error("Connection timed out");
      }
    });

    await dispatcher.dispatch("evt_1", {}, ledger);
    await dispatcher.dispatch("evt_2", {}, ledger);
    expect(dispatcher.isCircuitOpen()).toBe(true);

    const callsBeforeOpen = fetchCount;
    const outcome3 = await dispatcher.dispatch("evt_3", {}, ledger);
    expect(outcome3.status).toBe("dead_lettered");
    expect(outcome3.attempts).toBe(0);
    expect(fetchCount).toBe(callsBeforeOpen);
    expect(ledger.listDeadLetters()).toHaveLength(3);
  });
});
