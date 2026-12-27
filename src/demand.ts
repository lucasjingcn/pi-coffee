import { adopted, demandKey, type Batch } from "./batch.js";
import { summarizeCostEvidence, workerPricing, type OrchestratorCostRecord } from "./cost-evidence.js";
import type { SessionMeta } from "./manager.js";

/** Attempts are session IDs. Reopening a worker and refreshing its stats never creates an attempt. */
export function demandReport(
  history: SessionMeta[],
  selected: SessionMeta[],
  batches: Batch[],
  costs: OrchestratorCostRecord[],
) {
  const included = new Set(selected.map((s) => s.id));
  const groups = new Map<string, SessionMeta[]>();
  const byMember = new Map(
    batches.filter((b) => !b.cancelledAt).flatMap((b) => b.members.map((m) => [m.session_id, b] as const)),
  );
  for (const s of history) {
    if (!s.spec?.demand_id) continue;
    const key = demandKey(s);
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key)!.push(s);
  }
  const demands = [];
  for (const group of groups.values()) {
    const members = group
      .filter((s) => included.has(s.id))
      .sort((a, b) => a.createdAt - b.createdAt || a.id.localeCompare(b.id, "en", { numeric: true }));
    if (!members.length) continue;
    const complete = members.length === group.length;
    const batch = members.map((m) => byMember.get(m.id)).find(Boolean);
    const delivered = complete && !!batch?.receipt;
    const items = new Map<string, SessionMeta[]>();
    for (const s of members) {
      const item = s.spec!.work_item!;
      if (!items.has(item)) items.set(item, []);
      items.get(item)!.push(s);
    }
    const { worker, orchestrator, combined, activity } = summarizeCostEvidence({
      active: [],
      history: members,
      orchestrator_records: costs,
    });
    const { records: _, ...coverage } = orchestrator;
    demands.push({
      demand_id: members[0].spec!.demand_id,
      repo: members[0].repo,
      complete_selection: complete,
      status: !complete
        ? "partial_selection"
        : delivered
          ? "delivered"
          : batch?.observed
            ? "pending_verification"
            : batch?.review
              ? "reviewed"
              : batch?.verification
                ? batch.verification.passed
                  ? "verified"
                  : "failed"
                : batch
                  ? "handed_off"
                  : "unconfirmed",
      batch_id: complete ? batch?.id : undefined,
      receipt: complete ? batch?.receipt : undefined,
      deliveries: Number(delivered),
      contributions: delivered ? batch!.members.filter(adopted).length : 0,
      attempts: members.length,
      takeovers: members.filter((m) => m.outcome === "taken_over").length,
      work_items: [...items].map(([work_item, entries]) => ({
        work_item,
        attempts: entries.map((s) => {
          const price = workerPricing(s);
          const member = batch?.members.find((m) => m.session_id === s.id);
          return {
            session_id: s.id,
            outcome: s.outcome ?? "unrecorded",
            status: s.status,
            cost: price.amount,
            cost_source: price.source,
            adoption: member?.adoption,
            credited: delivered && !!member && adopted(member),
          };
        }),
      })),
      cost_evidence: { worker, orchestrator: coverage, combined, activity },
    });
  }
  return { demands, delivered_demands: demands.filter((d) => d.deliveries).length };
}
