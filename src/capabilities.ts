/** Machine-readable daemon capability manifest shared by /internal/capabilities and tests. */
import { MCP_TOOL_ORDER } from "./mcp-server.js";
import { PI_COFFEE_VERSION } from "./version.js";

export const DAEMON_FEATURES = [
  "worker-resources", "cache-budgets", "search-scope", "test-parallelism", "proxy-lifecycle",
  "task-automation", "forge-auto", "dispatch-preview",
  "evidence-bundles",
  "validator-chain",
  "hash-chained-audit",
  "docker-sandbox",
  "acp-runner",
  "pull-requests",
  "gitea-forge",
  "merge-queue",
  "landed-verification",
  "joint-delivery",
  "historical-proofs",
  "worker-pricing",
  "dashboard-actions",
  "dependency-gate", "durable-queue", "resource-leases", "worker-budgets", "ci-watch", "acceptance-templates", "bounded-recovery",
] as const;

export function capabilitiesPayload(opts: { workerStartupPolicy: string; internalEndpoints: string[] }) {
  return {
    ok: true,
    api: "pi-coffee-internal/1",
    version: PI_COFFEE_VERSION,
    features: [...DAEMON_FEATURES],
    mcp_tools: [...MCP_TOOL_ORDER],
    internal_endpoints: [...opts.internalEndpoints],
    workerStartupPolicy: opts.workerStartupPolicy,
  };
}
