/**
 * Read-only web console, mounted by the daemon's request router.
 *
 * Observation only: no spawn, stop, commit, merge or message action, so a leaked
 * URL cannot change the orchestration. All routes are GET:
 *
 *   /dashboard                         HTML shell + auto refresh
 *   /dashboard/api/health              liveness
 *   /dashboard/api/sessions            one row per session
 *   /dashboard/api/sessions/:id        one session
 *   /dashboard/api/sessions/:id/diff   Coordinator.diff
 *   /dashboard/api/sessions/:id/tail   Coordinator.tail
 *
 * With a token configured every route requires `x-pi-coord-token` or a bearer
 * token. Responses come from an explicit field allowlist, so key hashes, worker
 * process identities and the token never reach HTML or JSON.
 */
import { tokenUsage } from "./scheduler.js";
import { workerPricing } from "./cost-evidence.js";
import { randomBytes } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import type { IntegrationRecord, Verification } from "./integration.js";
import type { Coordinator, Outcome, SessionMeta } from "./manager.js";
import type { DelegationSpec } from "./types.js";
import { constantTimeEquals } from "./lib/crypto.js";
import { sendJson } from "./lib/http.js";

/** Tail entries a dashboard page may request in one call (matches the MCP cap). */
const MAX_TAIL_ENTRIES = 200;

/** Longest worker report excerpt echoed back; transcripts go through /tail. */
const MAX_TEXT_CHARS = 4_000;

const HTML_ESCAPES: Record<string, string> = {
  "&": "&amp;",
  "<": "&lt;",
  ">": "&gt;",
  '"': "&quot;",
  "'": "&#39;",
};

interface DashboardDeps {
  coord: Coordinator;
  /** When set, every dashboard request must present this token. */
  token?: string;
  /** Opt-in write actions (finish/send/merge/stop). Requires a token. */
  actions?: boolean;
}

/** Verification fields a console row needs; the raw command output stays out. */
type VerificationView = Pick<Verification,
  "passed" | "verifiedAt" | "command" | "codeChanged" | "changedFiles" | "existingValidationChanges">;

type IntegrationView = Pick<IntegrationRecord,
  "targetBranch" | "previousTargetSha" | "mergedSha" | "integratedAt">;

interface SessionSummary {
  resources?: SessionMeta["resources"];
  usage?: ReturnType<typeof tokenUsage>;
  limits?: { work?: number; cache?: number; total?: number; usd?: number; turns?: number };
  next?: string;
  priority?: number;
  ci?: string;
  failure?: string;
  budgetStop?: string;
  retries?: number;
  taskType: string;
  id: string;
  name: string;
  status: string;
  purpose: string;
  outcome: string;
  provider?: string;
  model?: string;
  thinking?: string;
  cost?: number;
  turns: number;
  outputTokens: number;
  branch: string;
  worktree: string;
  createdAt: number;
  lastActivity: number;
  statsAt: number | null;
  pendingQuestions: number;
  verified: boolean;
  integrated: boolean;
  reviewAccepted: boolean;
  verification: VerificationView | null;
  integration: IntegrationView | null;
  error?: string;
}

interface SessionDetail extends SessionSummary {
  repo: string;
  baseRef: string;
  instructionsSent: number;
  tokens?: { input?: number; output?: number; cacheRead?: number; cacheWrite?: number; total?: number };
  context?: { tokens: number | null; contextWindow: number; percent: number | null };
  testsOwnedByCodex: boolean | null;
  extension: boolean;
  lastEntryId?: string;
  lastText: string | null;
  lastTextTruncated: boolean;
  acceptance: { files: string[]; command?: string } | null;
  spec: DelegationSpec | null;
}

// ---------------------------------------------------------------------------
// Small helpers
// ---------------------------------------------------------------------------

/** Escape a dynamic value for element text and for quoted attribute values. */
function escapeHtml(value: unknown): string {
  if (value === undefined || value === null) return "";
  return String(value).replace(/[&<>"']/g, (ch) => HTML_ESCAPES[ch] as string);
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** Accept either the custom header or a standard bearer token. */
function presentedToken(req: IncomingMessage): string | undefined {
  const header = req.headers["x-pi-coord-token"];
  if (typeof header === "string" && header) return header;
  const auth = req.headers.authorization;
  if (typeof auth === "string" && auth.startsWith("Bearer ")) return auth.slice(7);
  return undefined;
}

function authorized(req: IncomingMessage, token: string | undefined): boolean {
  if (!token) return true;
  const presented = presentedToken(req);
  return presented !== undefined && constantTimeEquals(presented, token);
}

/** True when the coordinator does not know this session id. */
function isUnknownSession(error: unknown): boolean {
  return errorText(error).startsWith("unknown session");
}

// ---------------------------------------------------------------------------
// Session projection (allowlist: nothing secret is ever copied)
// ---------------------------------------------------------------------------

/** File lists a single session may contribute to the console payload. */
const MAX_LISTED_FILES = 50;
/** Characters of patch text the diff route returns before truncating. */
const MAX_DIFF_CHARS = 2 * 1024 * 1024;

function verificationView(meta: SessionMeta): VerificationView | null {
  const verification = meta.verification;
  if (!verification) return null;
  return {
    passed: verification.passed,
    verifiedAt: verification.verifiedAt,
    command: verification.command,
    codeChanged: verification.codeChanged,
    // The list is polled every 5 s for up to 200 sessions and the table only
    // shows counts; a thousand-entry file list per session was pure bandwidth.
    changedFiles: verification.changedFiles.slice(0, MAX_LISTED_FILES),
    existingValidationChanges: verification.existingValidationChanges.slice(0, MAX_LISTED_FILES),
  };
}

function integrationView(meta: SessionMeta): IntegrationView | null {
  const integration = meta.integration;
  if (!integration) return null;
  return {
    targetBranch: integration.targetBranch,
    previousTargetSha: integration.previousTargetSha,
    mergedSha: integration.mergedSha,
    integratedAt: integration.integratedAt,
  };
}

function nextAction(meta: SessionMeta): [number, string] | undefined {
  if (meta.status === "error" && meta.shutdownUnconfirmed) return [0, "Confirm shutdown"];
  if (meta.outcome) return;
  if (meta.pendingQuestions.length) return [1, "Answer worker"];
  if (meta.budgetStop) return [2, "Review budget stop"];
  if (meta.handoff?.safeToTakeOver || meta.status === "error") return [2, "Inspect handoff"];
  if (meta.ci && ["failed","stale","unavailable"].includes(meta.ci.state)) return [3, "Check CI"];
  if (meta.status !== "idle") return;
  if (meta.integration || meta.reviewAcceptance) return [4, "Record outcome"];
  if (meta.verification && !meta.verification.passed) return [4, "Inspect failed checks"];
  if (meta.verification?.passed && meta.candidateReview?.verificationId === meta.verification.id) return [5, "Check delivery"];
  if (meta.verification?.passed) return [5, "Review candidate"];
  if (meta.lastText || meta.handoff?.kind === "awaiting_acceptance") return [6, "Review report"];
}

function summarize(meta: SessionMeta): SessionSummary {
  const action = nextAction(meta);
  const limits = meta.schedule;
  const summary: SessionSummary = {
    resources: meta.resources,
    usage: meta.tokens && tokenUsage(meta.tokens),
    limits: limits && {work: limits.max_work_tokens, cache: limits.max_cache_read_tokens,
      total: limits.max_tokens, usd: limits.max_usd, turns: limits.max_turns},
    next: action?.[1], priority: action?.[0], ci: meta.ci?.state,
    failure: meta.failureClass, retries: meta.retryCount, budgetStop: meta.budgetStop,
    taskType: meta.spec?.task_type ?? "unspecified",
    id: meta.id,
    name: meta.name,
    status: meta.status,
    purpose: meta.spec?.purpose ?? "unspecified",
    outcome: meta.outcome ?? "unrecorded",
    provider: meta.provider,
    model: meta.model,
    thinking: meta.thinking,
    cost: workerPricing(meta).amount ?? undefined,
    turns: meta.turns ?? 0,
    outputTokens: meta.tokens?.output ?? 0,
    branch: meta.branch,
    worktree: meta.worktree,
    createdAt: meta.createdAt,
    lastActivity: meta.lastActivity,
    statsAt: meta.statsAt ?? null,
    pendingQuestions: meta.pendingQuestions.length,
    verified: meta.verification?.passed ?? false,
    integrated: meta.integration !== undefined,
    reviewAccepted: meta.reviewAcceptance !== undefined,
    verification: verificationView(meta),
    integration: integrationView(meta),
  };
  if (meta.error) summary.error = meta.error;
  return summary;
}

function detailOf(meta: SessionMeta): SessionDetail {
  const lastText = typeof meta.lastText === "string" ? meta.lastText : null;
  const truncated = lastText !== null && lastText.length > MAX_TEXT_CHARS;
  return {
    ...summarize(meta),
    repo: meta.repo,
    baseRef: meta.baseRef,
    instructionsSent: meta.instructionsSent ?? 0,
    tokens: meta.tokens,
    context: meta.context,
    testsOwnedByCodex: meta.testsOwnedByCodex ?? null,
    extension: meta.extension ?? false,
    lastEntryId: meta.lastEntryId,
    lastText: lastText === null ? null : truncated ? `${lastText.slice(0, MAX_TEXT_CHARS)}...` : lastText,
    lastTextTruncated: truncated,
    acceptance: meta.acceptance ? { files: [...meta.acceptance.files], command: meta.acceptance.command } : null,
    spec: meta.spec ?? null,
  };
}

// ---------------------------------------------------------------------------
// HTML page (single file, no external assets, nonce-based CSP)
// ---------------------------------------------------------------------------

function modelLabel(session: SessionSummary): string {
  const provider = session.provider ?? "n/a";
  const model = session.model ?? "n/a";
  return `${provider}/${model}`;
}

function costLabel(cost: number | undefined): string {
  return typeof cost === "number" && Number.isFinite(cost) ? `$${cost.toFixed(4)}` : "n/a";
}

function proofLabel(session: SessionSummary): string {
  const parts = [session.outcome, session.verified ? "verified" : "unverified"];
  if (session.reviewAccepted) parts.push("review-accepted");
  if (session.integrated) parts.push("integrated");
  if (session.pendingQuestions > 0) parts.push(`${session.pendingQuestions} question(s)`);
  return parts.join(" | ");
}

/** Client script: rebuilt rows use textContent, so refreshed data stays inert. */
const ACTION_SCRIPT = `
(function () {
  const kind = document.getElementById("act-kind");
  const run = document.getElementById("act-run");
  if (!kind || !run) return;
  function token() {
    let value = sessionStorage.getItem("pi-coffee-token");
    if (!value) {
      value = prompt("PI_COFFEE_TOKEN") || "";
      if (value) sessionStorage.setItem("pi-coffee-token", value);
    }
    return value;
  }
  run.addEventListener("click", async () => {
    const session = document.getElementById("act-session").value.trim();
    const action = kind.value === "finish_second" ? "finish" : kind.value;
    const text = document.getElementById("act-text").value;
    const out = document.getElementById("act-result");
    if (!session) { out.textContent = "session is required"; return; }
    if ((action === "finish" || action === "merge" || action === "stop") && !confirm(action + " " + session + "?")) return;
    const headers = {
      "content-type": "application/json",
      "x-pi-coffee-action": "1",
      "x-pi-coffee-confirm": session,
      "authorization": "Bearer " + token(),
    };
    const body = action === "send" ? { message: text }
      : action === "finish" ? { note: text, outcome: kind.value === "finish_second" ? "success_second" : "success_first" }
      : {};
    try {
      const response = await fetch("/dashboard/api/actions/sessions/" + encodeURIComponent(session) + "/" + action, {
        method: "POST", headers, body: JSON.stringify(body),
      });
      out.textContent = (response.status + " " + await response.text()).slice(0, 4000);
    } catch (error) {
      out.textContent = String(error);
    }
  });
})();
`;
const CLIENT_SCRIPT = `
(function () {
  "use strict";
  var REFRESH_MS = 5000;
  var tbody = document.getElementById("sessions");
  var status = document.getElementById("status");
  var panel = document.getElementById("detail");
  var output = document.getElementById("detail-body");
  var selected = null;

  function setStatus(text) { status.textContent = text; }

  function cell(text, className) {
    var td = document.createElement("td");
    if (className) td.className = className;
    td.textContent = text === undefined || text === null ? "n/a" : String(text);
    return td;
  }

  function model(session) {
    return (session.provider || "n/a") + "/" + (session.model || "n/a");
  }

  function cost(value) {
    return typeof value === "number" && isFinite(value) ? "$" + value.toFixed(4) : "n/a";
  }

  function proof(session) {
    var parts = [session.outcome, session.verified ? "verified" : "unverified"];
    if (session.reviewAccepted) parts.push("review-accepted");
    if (session.ci) parts.push("CI " + session.ci);
    if (session.failure) parts.push(session.failure);
    if (session.integrated) parts.push("integrated");
    if (session.pendingQuestions > 0) parts.push(session.pendingQuestions + " question(s)");
    return parts.join(" | ");
  }

  function row(session) {
    var tr = document.createElement("tr");
    tr.setAttribute("data-session", session.id);
    tr.appendChild(cell(session.id, "id"));
    tr.appendChild(cell(session.name));
    tr.appendChild(cell(session.status));
    tr.appendChild(cell(session.purpose));
    tr.appendChild(cell(model(session)));
    tr.appendChild(cell(cost(session.cost), "num"));
    tr.appendChild(cell(session.turns, "num"));
    tr.appendChild(cell(session.branch, "id"));
    tr.appendChild(cell(proof(session)));
    tr.tabIndex = 0;
    tr.addEventListener("keydown", event => {
      if (event.key === "Enter" || event.key === " ") { event.preventDefault(); select(session.id); }
    });
    tr.addEventListener("click", function () { select(session.id); });
    return tr;
  }

  let current = [];
  const filter = document.getElementById("filter");
  const inbox = document.getElementById("review");
  const groups = document.getElementById("groups");
  const counter = document.getElementById("counts");
  function matches(s) {
    const query = filter.value.trim().toLowerCase();
    return [s.id,s.name,s.branch,s.status,s.model,s.taskType,s.purpose,s.next,s.ci,s.failure].join(" ").toLowerCase().includes(query);
  }

  function summarizeRows(rows) {
    const done = rows.filter(s => s.outcome !== "unrecorded" && s.outcome !== "handed_off");
    const first = done.filter(s => s.outcome === "success_first").length;
    const second = done.filter(s => s.outcome === "success_second").length;
    const known = rows.filter(s => typeof s.cost === "number");
    const total = known.reduce((sum, s) => sum + s.cost, 0);
    return [rows.length, done.length, first, second, done.length - first - second,
      known.length ? cost(total) : "n/a", rows.length - known.length];
  }

  function renderResources(sessions) {
    const wrap = document.getElementById("resources");
    const items = sessions.filter(s => ["starting","working","idle","stopping"].includes(s.status));
    const label = document.getElementById("resourceCount");
    label.textContent = items.length + " active";
    wrap.replaceChildren();
    if (!items.length) wrap.textContent = "No active workers.";
    function pair(value, limit) {
      return (value == null ? "—" : value.toLocaleString("en-US")) + (limit ? " / " + limit.toLocaleString("en-US") : "");
    }
    for (const s of items) {
      const card = document.createElement("article");
      const r = s.resources || {}, l = r.load, u = s.usage || {}, b = s.limits || {};
      const title = document.createElement("strong");
      title.textContent = s.id + " · " + s.name + " · " + s.status;
      card.append(title);
      function metric(name, value) {
        const line = document.createElement("div");
        const number = document.createElement("b");
        number.textContent = value;
        line.append(name,number);
        card.append(line);
      }
      metric("CPU", l ? l.cpuPercent + "%" : "—");
      metric("Resident memory", l ? (l.rssKiB / 1024).toFixed(1) + " MiB" : "—");
      metric("Child processes", l ? l.descendants : "—");
      metric("Test parallelism", r.parallelism || "default");
      metric("Work tokens", pair(u.work, b.work));
      metric("Cache reads", pair(u.cacheRead, b.cache));
      if (b.total) metric("Total tokens", pair(u.total, b.total));
      metric("Turns", pair(s.turns,b.turns));
      metric("Cost", cost(s.cost) + (b.usd ? " / " + cost(b.usd) : ""));
      const note = document.createElement("small");
      note.className = r.slow ? "slow" : "muted";
      note.textContent = (r.slow ? "Long-running tool · " : "") +
        (r.activeTools ? Math.floor(r.longestToolMs / 1000) + "s in tool · " : "") +
        (l ? "Sampled " + new Date(l.sampledAt).toLocaleTimeString() : "Process sample unavailable");
      card.append(note);
      wrap.append(card);
    }
  }

  function render(sessions) {
    current = sessions;
    sessions = sessions.filter(matches);
    renderResources(sessions);
    const tasks = sessions.filter(s => s.next).sort((a,b) => a.priority-b.priority || a.lastActivity-b.lastActivity);
    const focus = document.activeElement?.dataset?.worker;
    inbox.replaceChildren();
    for (const s of tasks) {
      const button = document.createElement("button");
      button.type = "button";
      button.dataset.worker = s.id;
      button.textContent = s.id + "  ·  " + s.next + "  ·  " + s.name;
      button.addEventListener("click", () => select(s.id));
      inbox.append(button);
      if (focus === s.id) button.focus({ preventScroll: true });
    }
    if (!tasks.length) inbox.textContent = "Nothing needs review.";
    counter.textContent = tasks.length + " to review · " + sessions.length + " sessions";
    groups.replaceChildren();
    const field = document.getElementById("groupBy").value;
    const by = new Map();
    for (const s of sessions) {
      const key = s[field] || "unspecified";
      if (!by.has(key)) by.set(key, []);
      by.get(key).push(s);
    }
    for (const [name,rows] of [["All",sessions], ...by]) {
      const tr = document.createElement("tr");
      tr.append(cell(name), ...summarizeRows(rows).map(value => cell(value, "num")));
      groups.append(tr);
    }
    tbody.textContent = "";
    if (!sessions.length) {
      var empty = document.createElement("tr");
      var td = cell("No sessions.", "empty");
      td.colSpan = 9;
      empty.appendChild(td);
      tbody.appendChild(empty);
      return;
    }
    for (var i = 0; i < sessions.length; i++) tbody.appendChild(row(sessions[i]));
    for (const body of [groups,tbody]) {
      const heads = body.closest("table").querySelectorAll("th");
      for (const row of body.rows) for (const cell of row.cells) cell.dataset.label = heads[cell.cellIndex].textContent;
    }
  }

  filter.addEventListener("input", () => render(current));
  document.getElementById("groupBy").addEventListener("change", () => render(current));
  function getJson(path) {
    return fetch(path, { headers: { accept: "application/json" }, cache: "no-store" }).then(function (response) {
      if (!response.ok) throw new Error(path + " -> " + response.status);
      return response.json();
    });
  }

  function select(id) {
    selected = id;
    panel.hidden = false;
    document.getElementById("detail-title").textContent = "Evidence · " + id;
    panel.scrollIntoView({ block: "nearest" });
    output.textContent = "loading " + id + " ...";
    var base = "/dashboard/api/sessions/" + encodeURIComponent(id);
    const read = path => getJson(path).catch(() => ({ unavailable: true }));
    Promise.all([getJson(base), read(base + "/diff"), read(base + "/tail?max=20")]).then(function (parts) {
      if (selected !== id) return;
      output.textContent = JSON.stringify({ session: parts[0], diff: parts[1], tail: parts[2] }, null, 2);
    }).catch(function (error) {
      if (selected !== id) return;
      output.textContent = String(error && error.message ? error.message : error);
    });
  }

  function refresh() {
    // A hidden tab does not need a 5 s poll: skip it and pick up on visibility.
    if (document.hidden) { setStatus("paused while the tab is hidden"); return; }
    getJson("/dashboard/api/sessions").then(function (body) {
      render(body.sessions || []);
      setStatus("updated " + new Date().toLocaleTimeString() + " - " + (body.sessions || []).length + " session(s)");
    }).catch(function (error) {
      setStatus("refresh failed: " + (error && error.message ? error.message : error));
    });
  }

  var initial = tbody.querySelectorAll("tr[data-session]");
  for (var i = 0; i < initial.length; i++) {
    (function (tr) {
      tr.addEventListener("click", function () { select(tr.getAttribute("data-session")); });
    })(initial[i]);
  }

  refresh();
  setInterval(refresh, REFRESH_MS);
  document.addEventListener("visibilitychange", function () { if (!document.hidden) refresh(); });
})();
`;

function renderPage(sessions: SessionSummary[], nonce: string, actions: boolean): string {
  const body = sessions.length === 0
    ? `        <tr><td class="empty" colspan="9">No sessions.</td></tr>`
    : sessions.map((session) => `        <tr data-session="${escapeHtml(session.id)}">
          <td class="id">${escapeHtml(session.id)}</td>
          <td>${escapeHtml(session.name)}</td>
          <td>${escapeHtml(session.status)}</td>
          <td>${escapeHtml(session.purpose)}</td>
          <td>${escapeHtml(modelLabel(session))}</td>
          <td class="num">${escapeHtml(costLabel(session.cost))}</td>
          <td class="num">${escapeHtml(session.turns)}</td>
          <td class="id">${escapeHtml(session.branch)}</td>
          <td>${escapeHtml(proofLabel(session))}</td>
        </tr>`).join("\n");

  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>pi-coffee - orchestrator console</title>
<style nonce="${escapeHtml(nonce)}">
  :root { color-scheme: dark; }
  * { box-sizing: border-box; }
  body { margin: 0; padding: 24px; font: 14px/1.5 ui-monospace, SFMono-Regular, Menlo, monospace;
    background: #101418; color: #e6edf3; }
  header { display: flex; align-items: baseline; gap: 12px; margin-bottom: 16px; }
  h1 { font-size: 18px; margin: 0; }
  .muted { color: #8b949e; }
  table { width: 100%; border-collapse: collapse; }
  th, td { text-align: left; padding: 6px 8px; border-bottom: 1px solid #212a33; vertical-align: top; }
  th { color: #8b949e; font-weight: 500; }
  td.num { text-align: right; }
  td.id { color: #9ecbff; }
  td.empty { text-align: center; color: #8b949e; }
  #sessions tr { cursor: pointer; }
  body { max-width: 1500px; margin: auto; }
  header, .toolbar { display:flex; flex-wrap:wrap; align-items:center; justify-content:space-between; gap:12px; }
  .scroll { overflow:auto; }
  #resources { display:grid; grid-template-columns:repeat(auto-fit,minmax(min(100%,290px),1fr)); gap:12px; margin:12px 0; }
  #resources article { background:#151e27; border:1px solid #31404d; border-radius:10px; padding:14px; min-width:0; overflow-wrap:anywhere; }
  #resources article > div { display:flex; flex-wrap:wrap; justify-content:space-between; gap:4px; font-size:13px; color:#b6c6d6; }
  #resources b { color:#e6edf3; font-variant-numeric:tabular-nums; }
  #resources strong, #resources small { display:block; padding:5px 0; }
  #resources .slow { color:#ffbd72; }
  details, #review { margin:12px 0; padding:14px; border:1px solid #303943; border-radius:10px; background:#151c22; }
  summary { cursor:pointer; font-weight:600; color:#9ecbff; }
  button, input, select { color:inherit; background:#101418; border:1px solid #405367; border-radius:6px; padding:10px; font:inherit; max-width:100%; }
  button { cursor:pointer; text-align:left; overflow-wrap:anywhere; }
  button:hover, button:focus-visible { border-color:#65dcbb; }
  #review { display:grid; grid-template-columns:repeat(auto-fit,minmax(min(300px,100%),1fr)); gap:8px; max-height:260px; overflow:auto; }
  #counts { color:#65dcbb; }
  h2 { font-size:16px; }
  #detail-body { max-height:50vh; }
  @media (max-width: 640px) {
    body { padding:12px; }
    .toolbar label, #filter { width:100%; }
    thead { position:absolute; clip-path:inset(50%); width:1px; height:1px; overflow:hidden; }
    table, tbody { display:block; }
    tbody tr { display:grid; grid-template-columns:repeat(2,minmax(0,1fr)); padding:8px 0; border-bottom:1px solid #405367; }
    tbody td, tbody td.num { text-align:left; border:0; overflow-wrap:anywhere; }
    tbody td:first-child, #sessions td:last-child { grid-column:1 / -1; color:#65dcbb; }
    tbody td[data-label]::before { content:attr(data-label); display:block; color:#9caeba; font-size:12px; }
  }
  tbody tr:hover { background: #171e26; }
  #detail { margin-top: 24px; }
  pre { margin: 0; padding: 12px; overflow-x: auto; background: #0b0f13; border: 1px solid #212a33; border-radius: 6px; }
  footer { margin-top: 24px; color: #8b949e; }
</style>
</head>
<body>
<header>
  <h1>pi-coffee orchestrator console</h1>
  <span class="muted">${actions ? "actions enabled" : "read-only"}</span>
</header>
<div class="toolbar"><strong id="counts">Review inbox</strong>
<label>Filter <input id="filter" type="search" placeholder="Session, task, CI or model"></label></div>
<div id="review" aria-label="Review inbox"></div>
<details open><summary>Worker resources · <span id="resourceCount">loading</span></summary>
<div id="resources"></div>
<small class="muted">Worker and descendants · CPU may exceed 100% across cores · RSS includes shared pages · Work tokens exclude cache reads.</small></details>
<details open><summary>Quality and worker cost</summary>
<p><label>Group by <select id="groupBy"><option value="taskType">Task</option><option value="purpose">Purpose</option><option value="model">Model</option></select></label></p>
<div class="scroll"><table><thead><tr><th>Group</th><th>Sessions</th><th>Finished</th><th>First pass</th><th>Second pass</th><th>Taken over / abandoned</th><th>Known USD</th><th>Unpriced</th></tr></thead><tbody id="groups"></tbody></table></div>
<p class="muted">Finished excludes pending and jointly handed-off work. USD excludes unpriced sessions and orchestrator usage.</p></details>
<details><summary>Acceptance templates</summary><p>Choose a fixed command with pi_spawn.template. Review it before dispatch. Custom validators take precedence only when you omit the template.</p>
<p>node · npm test &nbsp; go · go test ./... &nbsp; python · python3 -m unittest discover</p></details>
${actions ? `<section id="actions">
  <h2>Actions</h2>
  <p class="muted">Token stays in this tab's sessionStorage. Every action is audited.</p>
  <label>session <input id="act-session" placeholder="s1"></label>
  <label>action <select id="act-kind">
    <option value="send">send</option>
    <option value="finish">finish (first-try acceptance)</option>
    <option value="finish_second">finish (second-try acceptance)</option>
    <option value="merge">merge</option>
    <option value="stop">stop (keep worktree)</option>
  </select></label>
  <label>message / note <input id="act-text" placeholder="message or acceptance note"></label>
  <button id="act-run">Run</button>
  <pre id="act-result"></pre>
</section>` : ""}
<div class="scroll"><table>
  <thead>
    <tr>
      <th>session</th><th>name</th><th>status</th><th>purpose</th><th>model</th>
      <th class="num">cost</th><th class="num">turns</th><th>branch</th><th>proof</th>
    </tr>
  </thead>
  <tbody id="sessions">
${body}
  </tbody>
</table></div>
<section id="detail" hidden>
  <h2 id="detail-title">Session detail</h2>
  <pre id="detail-body"></pre>
</section>
<footer>
  <span id="status">starting</span> - auto refresh every 5s.${actions ? " Write actions are opt-in and audited." : " This console never mutates sessions."}
</footer>
<script nonce="${escapeHtml(nonce)}">${CLIENT_SCRIPT}${actions ? ACTION_SCRIPT : ""}</script>
</body>
</html>
`;
}

function sendHtml(res: ServerResponse, html: string, nonce: string): void {
  res.writeHead(200, {
    "content-type": "text/html; charset=utf-8",
    "content-length": Buffer.byteLength(html),
    "cache-control": "no-store",
    "x-content-type-options": "nosniff",
    "referrer-policy": "no-referrer",
    "content-security-policy": `default-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'; img-src 'self'; connect-src 'self'; style-src 'nonce-${nonce}'; script-src 'nonce-${nonce}'`,
  });
  res.end(html);
}

// ---------------------------------------------------------------------------
// Routing
// ---------------------------------------------------------------------------

/**
 * Split a dashboard path into decoded segments. `undefined` means the path is
 * malformed (empty segment, encoded separator, bad percent-encoding).
 */
function pathSegments(pathname: string): string[] | undefined {
  const rest = pathname.slice("/dashboard".length);
  // `/dashboard` and the conventional `/dashboard/` are the same page.
  if (rest === "" || rest === "/") return [];
  const parts = rest.slice(1).split("/");
  const segments: string[] = [];
  for (const part of parts) {
    if (!part) return undefined;
    let decoded: string;
    try {
      decoded = decodeURIComponent(part);
    } catch {
      return undefined;
    }
    // A %2F would let one segment address two resources; NUL is never valid here.
    if (decoded.includes("/") || decoded.includes("\0")) return undefined;
    segments.push(decoded);
  }
  return segments;
}

function findSession(coord: Coordinator, id: string): SessionMeta | undefined {
  try {
    return coord.snapshot(id);
  } catch (error) {
    // snapshot() only throws for an unknown id; anything else is a real failure.
    if (isUnknownSession(error)) return undefined;
    throw error;
  }
}

function tailLimit(url: URL): { ok: true; max?: number } | { ok: false } {
  const raw = url.searchParams.get("max");
  if (raw === null) return { ok: true };
  if (!/^\d+$/.test(raw)) return { ok: false };
  const max = Number(raw);
  if (!Number.isInteger(max) || max < 1 || max > MAX_TAIL_ENTRIES) return { ok: false };
  return { ok: true, max };
}

/** Write actions exposed only when the dashboard is started with `actions: true`. */
const DASHBOARD_ACTIONS = new Set(["send", "finish", "merge", "stop"]);

/** Outcomes the console may record; `abandoned` goes through pi_stop. */
const DASHBOARD_OUTCOMES = new Map<string, Outcome>([
  ["success_first", "success_first"],
  ["success_second", "success_second"],
  ["taken_over", "taken_over"],
]);
const ACTION_HEADER = "x-pi-coffee-action";
const CONFIRM_HEADER = "x-pi-coffee-confirm";
const MAX_ACTION_BODY = 64 * 1024;

async function readActionBody(req: IncomingMessage): Promise<Record<string, unknown> | undefined> {
  const chunks: Buffer[] = [];
  let size = 0;
  let tooLarge = false;
  for await (const chunk of req) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    size += buffer.length;
    if (size > MAX_ACTION_BODY) {
      tooLarge = true;
      continue; // drain the remainder so a proper 400 can still be written
    }
    chunks.push(buffer);
  }
  if (tooLarge) return undefined;
  if (size === 0) return {};
  try {
    const parsed: unknown = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return undefined;
    return parsed as Record<string, unknown>;
  } catch {
    return undefined;
  }
}

function auditDashboardDenial(coord: Coordinator, url: URL, reason: string): void {
  const id = pathSegments(url.pathname)?.[3] ?? "";
  try {
    const audit = (coord as unknown as { audit?: { append?: (...args: any[]) => Promise<unknown> } }).audit;
    void audit?.append?.("dashboard", "dashboard_denied", id, { reason, path: url.pathname }).catch(() => undefined);
  } catch {
    /* denial audit is diagnostic; never turn it into an action */
  }
}

async function handleAction(coord: Coordinator, req: IncomingMessage, res: ServerResponse, url: URL): Promise<void> {
  const segments = pathSegments(url.pathname);
  if (!segments || segments.length !== 5 || segments[0] !== "api" || segments[1] !== "actions" || segments[2] !== "sessions") {
    return sendJson(res, 404, { error: "not found", path: url.pathname });
  }
  const id = segments[3] as string;
  const action = segments[4] as string;
  if (!DASHBOARD_ACTIONS.has(action)) return sendJson(res, 404, { error: "not found", path: url.pathname });
  if (req.headers[ACTION_HEADER] !== "1") {
    auditDashboardDenial(coord, url, "missing action header");
    return sendJson(res, 403, { error: "missing x-pi-coffee-action header" });
  }
  const contentType = String(req.headers["content-type"] ?? "").toLowerCase();
  if (!contentType.startsWith("application/json")) {
    auditDashboardDenial(coord, url, "invalid content type");
    return sendJson(res, 415, { error: "content-type must be application/json" });
  }
  const origin = req.headers.origin;
  if (origin) {
    let host: string | undefined;
    try { host = new URL(String(origin)).host; } catch { host = undefined; }
    if (!host || host !== req.headers.host) {
      auditDashboardDenial(coord, url, "cross-origin");
      return sendJson(res, 403, { error: "cross-origin action rejected" });
    }
  }
  if (action !== "send" && String(req.headers[CONFIRM_HEADER] ?? "") !== id) {
    auditDashboardDenial(coord, url, "missing confirmation");
    return sendJson(res, 400, { error: "confirmation required: set x-pi-coffee-confirm to the session id" });
  }
  const body = await readActionBody(req);
  if (body === undefined) {
    auditDashboardDenial(coord, url, "invalid body");
    return sendJson(res, 400, { error: "invalid or oversized JSON body" });
  }
  try {
    if (action === "send") {
      const message = typeof body.message === "string" ? body.message.trim() : "";
      if (!message) return sendJson(res, 400, { error: "message is required" });
      // The gate is enforced (and reserved) inside the coordinator: checking
      // `instructionsSent` here and sending afterwards let a double-click pass
      // twice and deliver the same instruction two times.
      await coord.send(id, message, "prompt", true, { maxInstructions: 2 });
    } else if (action === "finish") {
      const note = typeof body.note === "string" ? body.note : undefined;
      // A retried or taken-over session is not a first-try success; without this
      // the console could only ever record success_first, which polluted the
      // first_try_rate the scoreboard reads.
      const requested = typeof body.outcome === "string" ? body.outcome : "success_first";
      const outcome = DASHBOARD_OUTCOMES.get(requested);
      if (!outcome) return sendJson(res, 400, { error: `outcome must be one of ${[...DASHBOARD_OUTCOMES.keys()].join(", ")}` });
      await coord.setOutcome(id, outcome, note);
    } else if (action === "merge") {
      const result = await coord.merge(id);
      // A git-level merge failure is not a malformed request, but answering
      // 200 {"ok":true} told the operator the merge landed when it did not (and
      // skipped the merge_complete audit). Surface the real result.
      if (result && result.ok === false) {
        return sendJson(res, 409, { ...result, action, session: id });
      }
    } else {
      await coord.stop(id, { preserveWorktree: true });
    }
    return sendJson(res, 200, { ok: true, action, session: id });
  } catch (error) {
    const message = errorText(error);
    const status = /unknown session/i.test(message) ? 404 : 400;
    return sendJson(res, status, { error: message });
  }
}

async function serve(coord: Coordinator, url: URL, res: ServerResponse, actions = false): Promise<void> {
  const segments = pathSegments(url.pathname);
  if (!segments) return sendJson(res, 400, { error: "malformed path", path: url.pathname });

  if (segments.length === 0) {
    // Fresh CSP nonce per response; the shell carries no other dynamic value.
    const nonce = randomBytes(16).toString("hex");
    return sendHtml(res, renderPage(coord.allSessions().map(summarize), nonce, actions), nonce);
  }

  if (segments[0] !== "api" || segments.length < 2) {
    return sendJson(res, 404, { error: "not found", path: url.pathname });
  }

  const [, resource, ...rest] = segments;

  if (resource === "health") {
    if (rest.length !== 0) return sendJson(res, 400, { error: "malformed path", path: url.pathname });
    return sendJson(res, 200, {
      ok: true,
      service: "pi-coffee-dashboard",
      readOnly: true,
      sessions: coord.allSessions().length,
      time: new Date().toISOString(),
    });
  }

  if (resource !== "sessions") {
    return sendJson(res, 404, { error: "not found", path: url.pathname });
  }

  if (rest.length === 0) {
    const sessions = coord.allSessions().map(summarize);
    return sendJson(res, 200, { sessions, count: sessions.length, generatedAt: new Date().toISOString() });
  }

  const id = rest[0] as string;
  const action = rest.length > 1 ? rest[1] : undefined;

  if (rest.length > 2) return sendJson(res, 400, { error: "malformed path", path: url.pathname });
  if (action !== undefined && action !== "diff" && action !== "tail") {
    return sendJson(res, 400, { error: `unknown session view: ${action}`, path: url.pathname });
  }

  const meta = findSession(coord, id);
  if (!meta) return sendJson(res, 404, { error: "unknown session", session: id });

  if (action === undefined) return sendJson(res, 200, { session: detailOf(meta) });

  if (action === "diff") {
    try {
      const diff = await coord.diff(id);
      // A whole-repo patch can be tens of megabytes and this route is rendered in
      // a browser; keep a bounded head and say so instead of streaming it all.
      let truncated = false;
      const bound = (text: string): string => {
        if (text.length <= MAX_DIFF_CHARS) return text;
        truncated = true;
        return `${text.slice(0, MAX_DIFF_CHARS)}\n… diff truncated at ${MAX_DIFF_CHARS} characters`;
      };
      const payload = typeof diff === "string"
        ? bound(diff)
        : {
            ...diff,
            stat: bound(diff.stat ?? ""),
            committed: bound(diff.committed ?? ""),
            uncommitted: bound(diff.uncommitted ?? ""),
            untracked: (diff.untracked ?? []).slice(0, MAX_LISTED_FILES),
          };
      return sendJson(res, 200, { session: id, diff: payload, ...(truncated ? { diffTruncated: true } : {}) });
    } catch (error) {
      if (isUnknownSession(error)) return sendJson(res, 404, { error: "unknown session", session: id });
      throw error;
    }
  }

  const limit = tailLimit(url);
  if (!limit.ok) return sendJson(res, 400, { error: `invalid max (1-${MAX_TAIL_ENTRIES})`, path: url.pathname });

  const sinceRaw = url.searchParams.get("since");
  const since = sinceRaw && sinceRaw.trim() ? sinceRaw : undefined;
  let tailed: { entries: unknown[]; leafId: string | null; lastEntryId?: string | null; nextCursor?: string | null; hasMore?: boolean; truncatedBefore?: boolean };
  try {
    tailed = limit.max === undefined ? await coord.tail(id, since) : await coord.tail(id, since, limit.max);
  } catch (error) {
    if (isUnknownSession(error)) return sendJson(res, 404, { error: "unknown session", session: id });
    throw error;
  }
  return sendJson(res, 200, { session: id, since: since ?? null, max: limit.max ?? null,
    entries: tailed.entries, leafId: tailed.leafId,
    ...(tailed.lastEntryId === undefined ? {} : { lastEntryId: tailed.lastEntryId }),
    ...(tailed.nextCursor === undefined ? {} : { nextCursor: tailed.nextCursor }),
    ...(tailed.hasMore === undefined ? {} : { hasMore: tailed.hasMore }),
    ...(tailed.truncatedBefore === undefined ? {} : { truncatedBefore: tailed.truncatedBefore }) });
}

/**
 * Build the dashboard request handler. Returns `true` when the request belonged
 * to the dashboard (including error responses) and `false` when the caller must
 * keep routing it.
 */
export function createDashboardHandler(
  deps: DashboardDeps,
): (req: IncomingMessage, res: ServerResponse) => Promise<boolean> {
  const coord = deps.coord;
  const token = deps.token;
  if (!coord) throw new Error("createDashboardHandler requires a coordinator");

  return async function dashboardHandler(req: IncomingMessage, res: ServerResponse): Promise<boolean> {
    let url: URL;
    try {
      // Fixed base: never trust the Host header.
      url = new URL(req.url ?? "/", "http://localhost");
    } catch {
      return false;
    }

    const path = url.pathname;
    if (path !== "/dashboard" && !path.startsWith("/dashboard/")) return false;

    if (deps.actions && req.method === "POST" && path.startsWith("/dashboard/api/actions/")) {
      if (!token) {
        auditDashboardDenial(coord, url, "no token configured");
        sendJson(res, 403, { error: "dashboard actions require PI_COFFEE_TOKEN" });
        return true;
      }
      if (!authorized(req, token)) {
        auditDashboardDenial(coord, url, "unauthorized");
        sendJson(res, 401, { error: "unauthorized" });
        return true;
      }
      try {
        await handleAction(coord, req, res, url);
      } catch (error) {
        if (!res.headersSent) sendJson(res, 500, { error: errorText(error) });
        else res.end();
      }
      return true;
    }

    // Authenticate before reading any state or parsing the path shape.
    if (!authorized(req, token)) {
      sendJson(res, 401, { error: "unauthorized" });
      return true;
    }

    // HEAD is a health-probe-friendly alias for GET: same status/headers, no body.
    if (req.method === "HEAD") {
      res.writeHead(200, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" });
      res.end();
      return true;
    }
    if (req.method !== "GET") {
      sendJson(res, 405, { error: "method not allowed" }, { allow: "GET" });
      return true;
    }

    try {
      await serve(coord, url, res, deps.actions === true);
    } catch (error) {
      if (!res.headersSent) sendJson(res, 500, { error: errorText(error) });
      else res.end();
    }
    return true;
  };
}
