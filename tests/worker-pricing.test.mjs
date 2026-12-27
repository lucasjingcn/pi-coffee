import test from "node:test";
import assert from "node:assert/strict";
import { summarizeCostEvidence, workerPricing } from "../dist/cost-evidence.js";

const session = (id, cost, extra = {}) => ({ id, cost, ...extra });
const usage = (extra = {}) => ({ tokens: { input: 10, output: 20 }, ...extra });
const record = (id, amount, session_ids, extra = {}) => ({ id, amount, session_ids, currency: "USD", source: "provider", reference: `invoice:${id}`, ...extra });

test("workerPricing keeps reported and declared positive amounts with provenance", () => {
  assert.deepEqual(workerPricing(session("a", 2.5)), { amount: 2.5, source: "reported" });
  for (const source of ["reported", "estimate", "manual", "provider"]) {
    assert.deepEqual(workerPricing(session("a", 1, { costSource: source, costReference: `ref:${source}` })), {
      amount: 1, source, reference: `ref:${source}`,
    });
  }
  assert.deepEqual(workerPricing(session("a", 1, { costSource: "auto", costReference: "  " })), { amount: 1, source: "reported" });
  assert.deepEqual(workerPricing(session("a", 1, { costReference: "ledger:7" })), { amount: 1, source: "reported", reference: "ledger:7" });
});

test("workerPricing treats zero after actual token usage as unpriced without explicit sourced evidence", () => {
  assert.deepEqual(workerPricing(session("a", 0, usage())), { amount: null, source: "unpriced" });
  assert.deepEqual(workerPricing(session("a", 0, usage({ costSource: "provider" }))), { amount: null, source: "unpriced" });
  assert.deepEqual(workerPricing(session("a", 0, usage({ costSource: "provider", costReference: "   " }))), { amount: null, source: "unpriced" });
  assert.deepEqual(workerPricing(session("a", 0, usage({ costSource: "manual" }))), { amount: null, source: "unpriced" });
  for (const source of ["reported", "estimate", "auto"]) {
    assert.deepEqual(workerPricing(session("a", 0, usage({ costSource: source, costReference: "quote:1" }))), {
      amount: null, source: "unpriced", reference: "quote:1",
    });
  }
  for (const costSource of ["provider", "manual"]) {
    assert.deepEqual(workerPricing(session("a", 0, usage({ costSource, costReference: "invoice:0" }))), {
      amount: 0, source: costSource, reference: "invoice:0",
    });
  }
});

test("workerPricing detects actual usage across token fields and ignores empty usage", () => {
  for (const field of ["input", "output", "cacheRead", "cacheWrite", "total"]) {
    assert.deepEqual(workerPricing(session("a", 0, { tokens: { [field]: 1 } })), { amount: null, source: "unpriced" });
  }
  for (const tokens of [undefined, {}, { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 }, { total: NaN }, { output: -1 }]) {
    assert.deepEqual(workerPricing(session("a", 0, { tokens })), { amount: 0, source: "reported" });
  }
  assert.deepEqual(workerPricing(session("a", 0, { tokens: {}, costSource: "provider" })), { amount: 0, source: "provider" });
});

test("workerPricing keeps missing and invalid costs unknown", () => {
  for (const cost of [undefined, null, NaN, Infinity, -1, -0.01, "0"]) {
    assert.deepEqual(workerPricing(session("a", cost)), { amount: null, source: "unknown" });
  }
  assert.deepEqual(workerPricing(session("a", NaN, usage({ costReference: "attempt:1" }))), {
    amount: null, source: "unknown", reference: "attempt:1",
  });
  assert.deepEqual(workerPricing(undefined), { amount: null, source: "unknown" });
});

test("summarize treats unpriced zero as unknown while preserving raw cost and provenance", () => {
  const result = summarizeCostEvidence({
    active: [
      session("unpriced", 0, usage({ costReference: "   " })),
      session("provider-zero", 0, usage({ costSource: "provider", costReference: "invoice:zero" })),
      session("manual-zero", 0, usage({ costSource: "manual", costReference: "ledger:zero" })),
      session("idle-zero", 0),
      session("estimated", 3, { costSource: "estimate", costReference: "estimate:3" }),
      session("missing", undefined),
    ],
    history: [],
    orchestrator_records: [record("all", 0, ["unpriced", "provider-zero", "manual-zero", "idle-zero", "estimated", "missing"])],
  });
  assert.equal(result.worker.total, null);
  assert.equal(result.worker.known_subtotal, 3);
  assert.equal(result.worker.complete, false);
  assert.deepEqual(result.worker.missing_session_ids, ["unpriced", "missing"]);
  assert.deepEqual(result.worker.sources, { unpriced: 1, provider: 1, manual: 1, reported: 1, estimate: 1, unknown: 1 });
  assert.equal(result.combined.total, null);
  assert.match(result.combined.reasons.join(" "), /Worker cost is unknown/);

  const byId = Object.fromEntries(result.sessions.map((entry) => [entry.id, entry]));
  assert.equal(byId.unpriced.cost, null);
  assert.equal(byId.unpriced.rawCost, 0);
  assert.equal(byId.unpriced.costSource, "unpriced");
  assert.equal("costReference" in byId.unpriced, false);
  assert.equal(byId["provider-zero"].cost, 0);
  assert.equal(byId["provider-zero"].rawCost, 0);
  assert.equal(byId["provider-zero"].costSource, "provider");
  assert.equal(byId["provider-zero"].costReference, "invoice:zero");
  assert.equal(byId["manual-zero"].costSource, "manual");
  assert.equal(byId["manual-zero"].costReference, "ledger:zero");
  assert.equal(byId["idle-zero"].cost, 0);
  assert.equal(byId["idle-zero"].costSource, "reported");
  assert.equal(byId.estimated.cost, 3);
  assert.equal(byId.estimated.costSource, "estimate");
  assert.equal(byId.estimated.costReference, "estimate:3");
  assert.equal(byId.missing.cost, null);
  assert.equal(byId.missing.rawCost, null);
  assert.equal(byId.missing.costSource, "unknown");
});

test("explicitly sourced zero and idle zero remain complete and count as valid zero totals", () => {
  const result = summarizeCostEvidence({
    active: [
      session("provider-zero", 0, usage({ costSource: "provider", costReference: "invoice:zero" })),
      session("idle-zero", 0),
      session("positive", 2, { costSource: "manual", costReference: "ledger:2" }),
    ],
    history: [],
    orchestrator_records: [record("all", 4, ["provider-zero", "idle-zero", "positive"], { currency: "usd" })],
  });
  assert.equal(result.worker.total, 2);
  assert.equal(result.worker.complete, true);
  assert.deepEqual(result.worker.missing_session_ids, []);
  assert.deepEqual(result.worker.sources, { provider: 1, reported: 1, manual: 1 });
  assert.equal(result.orchestrator.total, 4);
  assert.equal(result.combined.total, 6);
  assert.equal(result.combined.complete, true);
  assert.equal(result.combined.currency, "USD");
});

test("unpriced zero prevents completeness even when orchestrator records cover every session", () => {
  const result = summarizeCostEvidence({
    active: [session("a", 0, usage()), session("b", 2)],
    history: [],
    orchestrator_records: [record("ab", 4, ["a", "b"])],
  });
  assert.equal(result.worker.known_subtotal, 2);
  assert.equal(result.worker.total, null);
  assert.deepEqual(result.worker.missing_session_ids, ["a"]);
  assert.equal(result.orchestrator.complete, true);
  assert.equal(result.orchestrator.total, 4);
  assert.equal(result.combined.total, null);
  assert.equal(result.combined.complete, false);
});

test("filtering, deduplication and active snapshots apply before pricing", () => {
  const filtered = summarizeCostEvidence({
    active: [
      session("selected", 0, usage({ costSource: "provider", costReference: "invoice:s" })),
      session("excluded", 0, usage()),
    ],
    history: [],
    session_ids: ["selected", "selected"],
  });
  assert.deepEqual(filtered.selected_session_ids, ["selected"]);
  assert.equal(filtered.sessions.length, 1);
  assert.equal(filtered.worker.complete, true);
  assert.equal(filtered.worker.total, 0);
  assert.deepEqual(filtered.worker.sources, { provider: 1 });

  const activeWins = summarizeCostEvidence({
    active: [session("a", 0, usage({ lastActivity: 5 }))],
    history: [session("a", 9, { lastActivity: 4, costSource: "provider", costReference: "old" })],
  });
  assert.equal(activeWins.sessions[0].cost, null);
  assert.equal(activeWins.sessions[0].costSource, "unpriced");
  assert.equal(activeWins.sessions[0].rawCost, 0);
  assert.deepEqual(activeWins.worker.missing_session_ids, ["a"]);
});

test("credential hashes stay excluded from sessions and aggregates", () => {
  const result = summarizeCostEvidence({
    active: [session("a", 1, {
      controlKeyHash: "secret-control-hash",
      scopeKeyHash: "secret-scope-hash",
      costSource: "provider",
      costReference: "invoice:a",
    })],
    history: [],
    orchestrator_records: [record("a", 1, ["a"])],
  });
  const serialized = JSON.stringify(result);
  assert.equal(serialized.includes("secret-control-hash"), false);
  assert.equal(serialized.includes("secret-scope-hash"), false);
  assert.equal("controlKeyHash" in result.sessions[0], false);
  assert.equal("scopeKeyHash" in result.sessions[0], false);
  assert.equal(result.sessions[0].costSource, "provider");
  assert.equal(result.sessions[0].costReference, "invoice:a");
});

test("currency and finite range boundaries remain enforced with priced and unpriced sessions", () => {
  const mismatched = summarizeCostEvidence({
    active: [session("a", 1)],
    history: [],
    worker_currency: "eur",
    orchestrator_records: [record("a", 2, ["a"], { currency: "CNY" })],
  });
  assert.equal(mismatched.worker.currency, "EUR");
  assert.equal(mismatched.combined.total, null);
  assert.match(mismatched.combined.reasons.join(" "), /Currencies differ/);

  assert.throws(() => summarizeCostEvidence({
    active: [session("a", Number.MAX_VALUE), session("b", Number.MAX_VALUE)],
    history: [],
  }), /Worker cost total/);
  assert.throws(() => summarizeCostEvidence({
    active: [session("a", Number.MAX_VALUE, { lastActivity: 2 }), session("b", 1)],
    history: [session("a", 0, usage({ lastActivity: 1 }))],
    orchestrator_records: [record("a", Number.MAX_VALUE, ["a", "b"])],
  }), /Combined cost total/);
});
