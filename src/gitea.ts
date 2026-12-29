import { mergeEvidenceBody, type CreatePrInput, type ForgeClient, type MergeMethod, type PrDetails, type PullRequest } from "./forge.js";
import { git } from "./worktree.js";

type FetchLike = (input: string | URL | Request, init?: RequestInit) => Promise<Response>;

interface GiteaOptions {
  /** Web/API origin of the Gitea instance, without the /api/v1 suffix required here. */
  baseUrl: string;
  /** Personal access token. It is sent only in the Authorization header. */
  token: string;
  /** Optional username for an operator-selected, origin-matched Git credential. */
  basicUser?: string;
  /** Git remote whose owner/repository identifies the API target for each checkout. */
  remote: string;
  fetch?: FetchLike;
  timeoutMs?: number;
}

interface Location {
  api: string;
  web: string;
}

function record(value: unknown): Record<string, any> | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value) ? value as Record<string, any> : undefined;
}

function nonempty(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value : undefined;
}

export class GiteaClient implements ForgeClient {
  private readonly base: URL;
  private readonly basePath: string;
  #token: string;
  #authorization: string;
  private readonly remote: string;
  private readonly fetchImpl: FetchLike;
  private readonly timeoutMs: number;

  constructor(options: GiteaOptions) {
    this.base = new URL(options.baseUrl);
    if (this.base.protocol !== "http:" && this.base.protocol !== "https:") throw new Error("Gitea URL must use http or https");
    if (this.base.username || this.base.password) throw new Error("Gitea URL must not contain credentials");
    this.basePath = this.base.pathname.replace(/\/+$/, "").replace(/\/api\/v1$/, "");
    this.base.pathname = this.basePath || "/";
    this.base.search = "";
    this.base.hash = "";
    if (!options.token.trim()) throw new Error("PI_COFFEE_GITEA_TOKEN is required when PI_COFFEE_FORGE=gitea");
    this.#token = options.token.trim();
    this.#authorization = options.basicUser
      ? "Basic " + Buffer.from(options.basicUser + ":" + this.#token).toString("base64")
      : "token " + this.#token;
    this.remote = options.remote;
    this.fetchImpl = options.fetch ?? fetch;
    this.timeoutMs = options.timeoutMs ?? 30_000;
  }

  private redact(message: string): string {
    return message.split(this.#authorization.slice(6)).join("[redacted]").split(this.#token).join("[redacted]");
  }

  /** Resolve the API repository from the selected Git remote, not from a caller-supplied URL. */
  private async locate(repo: string): Promise<Location> {
    const raw = await git(repo, ["remote", "get-url", this.remote], 20_000);
    let parsed: URL;
    try {
      const scp = /^([^@\s]+)@([^:\s]+):([^\s]+)$/.exec(raw);
      const normalized = /^[a-z][a-z0-9+.-]*:\/\//i.test(raw) ? raw : scp ? `ssh://${scp[1]}@${scp[2]}/${scp[3]}` : "";
      parsed = new URL(normalized);
    } catch {
      throw new Error(`Gitea remote ${this.remote} is not a supported repository URL`);
    }
    if (!["http:", "https:", "ssh:"].includes(parsed.protocol)) throw new Error("Gitea remote must use HTTP(S) or SSH");
    if (parsed.hostname !== this.base.hostname) throw new Error(`Gitea remote ${this.remote} does not match PI_COFFEE_GITEA_URL host`);
    if (parsed.protocol !== "ssh:" && (parsed.protocol !== this.base.protocol || parsed.host !== this.base.host)) {
      throw new Error(`Gitea remote ${this.remote} does not match PI_COFFEE_GITEA_URL`);
    }
    let path: string;
    try {
      path = decodeURIComponent(parsed.pathname).replace(/^\/+|\/+$/g, "");
    } catch {
      throw new Error(`Gitea remote ${this.remote} is not a supported repository URL`);
    }
    const prefix = this.basePath.replace(/^\/+|\/+$/g, "");
    if (prefix) {
      if (!path.startsWith(`${prefix}/`)) throw new Error(`Gitea remote ${this.remote} is outside the configured Gitea base path`);
      path = path.slice(prefix.length + 1);
    }
    const parts = path.split("/").filter(Boolean);
    if (parts.length !== 2) throw new Error("Gitea remote must identify one owner/repository");
    const owner = parts[0];
    const name = parts[1].replace(/\.git$/i, "");
    if (!owner || !name) throw new Error("Gitea remote must identify one owner/repository");
    const web = `${this.base.origin}${this.basePath}/${encodeURIComponent(owner)}/${encodeURIComponent(name)}`;
    return { web, api: `${this.base.origin}${this.basePath}/api/v1/repos/${encodeURIComponent(owner)}/${encodeURIComponent(name)}` };
  }

  private async request<T>(location: Location, method: string, path: string, body?: unknown): Promise<T> {
    let response: Response;
    try {
      response = await this.fetchImpl(location.api + path, {
        method,
        headers: {
          accept: "application/json",
          authorization: this.#authorization,
          ...(body === undefined ? {} : { "content-type": "application/json" }),
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        redirect: "error",
        signal: AbortSignal.timeout(this.timeoutMs),
      });
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      throw new Error(this.redact(`Gitea ${method} ${path.split("?")[0]} failed: ${detail}`));
    }
    const text = await response.text();
    let parsed: unknown;
    if (text) {
      try { parsed = JSON.parse(text); } catch { parsed = undefined; }
    }
    if (!response.ok) {
      const detail = nonempty(record(parsed)?.message) ?? nonempty(record(parsed)?.error)
        ?? (text.replace(/\s+/g, " ").trim().slice(0, 400) || `HTTP ${response.status}`);
      throw new Error(this.redact(`Gitea ${method} ${path.split("?")[0]} failed (HTTP ${response.status}): ${detail}`));
    }
    if (response.status === 204 || !text.trim()) return undefined as T;
    if (parsed === undefined) throw new Error(`Gitea ${method} ${path.split("?")[0]} returned invalid JSON`);
    return parsed as T;
  }

  /** Read every page of a Gitea list response, rejecting malformed totals or rows. */
  private async pageItems(location: Location, path: string, key: string, limit: number): Promise<Record<string, any>[]> {
    const rows: Record<string, any>[] = [];
    for (let page = 1; page <= 1000; page += 1) {
      const separator = path.includes("?") ? "&" : "?";
      const document = record(await this.request<unknown>(
        location, "GET", `${path}${separator}page=${page}&limit=${limit}`));
      const items = document?.[key];
      if (!document || !Array.isArray(items)) throw new Error(`Gitea returned an invalid ${key} list`);
      for (const item of items) {
        const row = record(item);
        if (!row) throw new Error(`Gitea returned an invalid ${key} record`);
        rows.push(row);
      }
      const total = typeof document.total_count === "number" && Number.isSafeInteger(document.total_count)
        ? document.total_count : undefined;
      if (total !== undefined) {
        if (rows.length >= total) return rows;
        if (items.length === 0) throw new Error(`Gitea ${key} list ended before total_count (${rows.length}/${total})`);
        // Some Gitea endpoints cap the effective page size below the requested
        // limit. total_count is authoritative, so do not stop on a short page.
        continue;
      }
      if (items.length === 0 || items.length < limit) return rows;
    }
    throw new Error(`Gitea ${key} list exceeded 1000 pages`);
  }

  private mapPr(value: unknown): PrDetails {
    const raw = record(value);
    if (!raw || !Number.isSafeInteger(raw.number) || raw.number <= 0 || !nonempty(raw.html_url)) {
      throw new Error("Gitea returned an invalid pull request record");
    }
    const state = raw.merged === true ? "MERGED" : typeof raw.state === "string" ? raw.state.toUpperCase() : undefined;
    const base = record(raw.base);
    const head = record(raw.head);
    const baseRepo = record(base?.repo);
    const headRepo = record(head?.repo);
    const baseRef = nonempty(base?.ref);
    const headRef = nonempty(head?.ref);
    const headSha = nonempty(head?.sha);
    const baseId = typeof base?.repo_id === "number" ? base.repo_id : typeof baseRepo?.id === "number" ? baseRepo.id : undefined;
    const headId = typeof head?.repo_id === "number" ? head.repo_id : typeof headRepo?.id === "number" ? headRepo.id : undefined;
    const isCrossRepository = baseId !== undefined && headId !== undefined
      ? baseId !== headId
      : nonempty(baseRepo?.full_name) && nonempty(headRepo?.full_name)
        ? baseRepo!.full_name !== headRepo!.full_name
        : undefined;
    return {
      number: raw.number,
      url: raw.html_url,
      ...(state ? { state } : {}),
      ...(baseRef ? { baseRefName: baseRef } : {}),
      ...(headRef ? { headRefName: headRef } : {}),
      ...(headSha ? { headRefOid: headSha } : {}),
      ...(nonempty(raw.merge_commit_sha) ? { mergeCommit: raw.merge_commit_sha } : {}),
      ...(typeof raw.body === "string" ? { body: raw.body } : {}),
      ...(isCrossRepository === undefined ? {} : { isCrossRepository }),
    };
  }

  private async getPull(location: Location, number: number): Promise<PrDetails> {
    return this.mapPr(await this.request(location, "GET", `/pulls/${number}`));
  }

  async findPr(repo: string, head: string, base?: string): Promise<PullRequest | undefined> {
    const location = await this.locate(repo);
    for (let page = 1; page <= 1000; page += 1) {
      const query = new URLSearchParams({ state: "open", limit: "50", page: String(page) });
      if (base) query.set("base_branch", base);
      const pulls = await this.request<unknown>(location, "GET", `/pulls?${query}`);
      if (!Array.isArray(pulls)) throw new Error("Gitea returned an invalid pull request list");
      for (const item of pulls) {
        const pr = this.mapPr(item);
        if (pr.state === "OPEN" && pr.headRefName === head
          && (!base || pr.baseRefName === base) && pr.isCrossRepository === false) {
          return { number: pr.number, url: pr.url, state: pr.state };
        }
      }
      if (pulls.length < 50) return undefined;
    }
    throw new Error("Gitea pull request list exceeded 1000 pages");
  }

  async createPr(repo: string, input: CreatePrInput): Promise<PullRequest> {
    const location = await this.locate(repo);
    const created = this.mapPr(await this.request(location, "POST", "/pulls", {
      base: input.base, head: input.head, title: input.title, body: input.body,
    }));
    if (input.label) await this.addLabel(repo, created.number, input.label);
    return { number: created.number, url: created.url, ...(created.state ? { state: created.state } : {}) };
  }

  async repoUrl(repo: string): Promise<string> {
    return (await this.locate(repo)).web;
  }

  async pullUrl(repo: string, number: number): Promise<string> {
    return `${await this.repoUrl(repo)}/pulls/${number}`;
  }

  async updateEvidence(repo: string, number: number, body: string, evidence: string): Promise<void> {
    const updated = mergeEvidenceBody(body, evidence);
    if (updated === body) return;
    const location = await this.locate(repo);
    await this.request(location, "PATCH", `/pulls/${number}`, { body: updated });
  }

  async addLabel(repo: string, number: number, label: string): Promise<void> {
    try {
      if (!label.trim()) return;
      const location = await this.locate(repo);
      await this.request(location, "POST", `/issues/${number}/labels`, { labels: [label] });
    } catch {
      // Labels are optional metadata and never gate a pull request or delivery receipt.
    }
  }

  /**
   * Read the latest status for every context on an immutable commit SHA.
   * Pagination is followed so an older failure cannot hide past page one.
   */
  private async commitStatuses(location: Location, sha: string): Promise<Record<string, any>[]> {
    const statuses: Record<string, any>[] = [];
    for (let page = 1; page <= 1000; page += 1) {
      const combined = record(await this.request(location, "GET",
        `/commits/${encodeURIComponent(sha)}/status?page=${page}&limit=50`));
      if (!combined || combined.sha !== sha || !Array.isArray(combined.statuses)) {
        throw new Error("Gitea returned an invalid commit-status record");
      }
      for (const value of combined.statuses) {
        const status = record(value);
        if (!status) throw new Error("Gitea returned an invalid commit status");
        statuses.push(status);
      }
      const total = typeof combined.total_count === "number" && Number.isSafeInteger(combined.total_count)
        ? combined.total_count : undefined;
      if (total !== undefined) {
        if (statuses.length >= total) return statuses;
        if (combined.statuses.length === 0) throw new Error(`Gitea commit status list ended before total_count (${statuses.length}/${total})`);
        continue;
      }
      if (combined.statuses.length === 0 || combined.statuses.length < 50) return statuses;
    }
    throw new Error("Gitea commit status list exceeded 1000 pages");
  }

  private async checkRequiredAt(location: Location, number: number, knownPr?: PrDetails): Promise<string[]> {
    const pr = knownPr ?? await this.getPull(location, number);
    const sha = pr.headRefOid;
    if (!sha) throw new Error("Gitea PR has no head commit to verify");
    const statuses = await this.commitStatuses(location, sha);
    const latest = new Map<string, Record<string, any>>();
    const time = (status: Record<string, any>) => Date.parse(String(status.updated_at || status.created_at || "")) || 0;
    for (const status of statuses) {
      if (!nonempty(status.context) || !nonempty(status.status)) throw new Error("Gitea returned an invalid commit status");
      const previous = latest.get(status.context);
      if (!previous || time(status) > time(previous)
        || (time(status) === time(previous) && Number(status.id) >= Number(previous.id))) {
        latest.set(status.context, status);
      }
    }
    if (latest.size === 0) throw new Error("Gitea required PR checks pending, failed or unavailable: no commit status reported yet");
    const failed = [...latest.values()].filter((status) => status.status !== "success");
    if (failed.length > 0) {
      const detail = failed.map((status) => `${status.context}:${status.status}`).join(", ");
      throw new Error(`Gitea required PR checks pending, failed or unavailable: ${detail}`);
    }

    const allRuns = await this.pageItems(location, `/actions/runs?head_sha=${encodeURIComponent(sha)}`, "workflow_runs", 50);
    const matching = allRuns.filter((run) =>
      (run.event === "pull_request" || run.event === "pull_request_target") && run.head_sha === sha);
    if (matching.length === 0) throw new Error(`Gitea Actions checks pending or unavailable for ${sha}`);
    // A rerun creates another run for the same workflow and immutable SHA. Only
    // the newest attempt for each workflow may decide the current result.
    const latestRun = new Map<string, Record<string, any>>();
    const stamp = (run: Record<string, any>) => Date.parse(String(run.created_at || "")) || 0;
    for (const run of matching) {
      const workflow = nonempty(run.path) ?? nonempty(run.workflow_id) ?? nonempty(run.display_title) ?? "default";
      const previous = latestRun.get(workflow);
      if (!previous || stamp(run) > stamp(previous)
        || (stamp(run) === stamp(previous) && Number(run.id) >= Number(previous.id))) {
        latestRun.set(workflow, run);
      }
    }
    const runs = [...latestRun.values()];
    const pending = runs.filter((run) => run.status !== "completed");
    if (pending.length > 0) throw new Error(`Gitea Actions checks pending: ${pending.map((run) => `${run.path ?? run.id}:${run.status}`).join(", ")}`);
    const unsuccessful = runs.filter((run) => run.conclusion !== "success");
    if (unsuccessful.length > 0) {
      throw new Error(`Gitea required PR checks pending, failed or unavailable: ${unsuccessful.map((run) => `${run.path ?? run.id}:${run.conclusion ?? "unknown"}`).join(", ")}`);
    }
    for (const run of runs) {
      if (!Number.isSafeInteger(run.id)) throw new Error("Gitea Actions run has no numeric id");
      const jobs = await this.pageItems(location, `/actions/runs/${run.id}/jobs`, "jobs", 50);
      if (!jobs.some((job) => job.status === "completed" && job.conclusion === "success")) {
        throw new Error(`Gitea Actions run ${run.id} has no successful completed job`);
      }
    }
    return [...latest.keys()];
  }

  async checkRequired(repo: string, number: number): Promise<string[]> {
    const location = await this.locate(repo);
    return this.checkRequiredAt(location, number);
  }

  async viewPr(repo: string, number: number): Promise<PrDetails> {
    return this.getPull(await this.locate(repo), number);
  }

  async queueMerge(repo: string, number: number, method: MergeMethod, head?: string): Promise<unknown> {
    const location = await this.locate(repo);
    const pr = await this.getPull(location, number);
    if (pr.state !== "OPEN") throw new Error("only an open PR can be queued");
    if (head && pr.headRefOid !== head) throw new Error("Gitea PR head does not match verified worker");
    if (!pr.headRefOid) throw new Error("Gitea PR has no head commit to merge");
    // Gitea treats an unprotected branch as having satisfied its checks. Always
    // prove exact-head CI success before sending the merge request.
    await this.checkRequiredAt(location, number, pr);
    return this.request(location, "POST", `/pulls/${number}/merge`, {
      do: method,
      merge_when_checks_succeed: true,
      head_commit_id: pr.headRefOid,
    });
  }
}
