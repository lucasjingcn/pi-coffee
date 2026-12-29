import { execFile } from "node:child_process";
import { accessSync, constants } from "node:fs";
import { fileURLToPath } from "node:url";
import { join } from "node:path";
import type { WorkerProcessIdentity } from "./worker-process.js";

export type WorkerLoad = { cpuPercent: number; rssKiB: number; descendants: number; sampledAt: number };
export type ResourceView = { load?: WorkerLoad; activeTools: number; longestToolMs: number; slow: boolean; parallelism: number };

interface Row { pid: number; parent: number; group: number; cpu: number; rss: number; start: string }

/** No command lines, arguments or environments in the sample. Match the same
 * live process-group leader captured at worker launch, even on PID reuse. */
export function processLoads(table: string, roots: WorkerProcessIdentity[], sampledAt = Date.now()) {
  const rows = new Map<number, Row>(), children = new Map<number, Row[]>();
  for (const line of table.split("\n")) {
    const m = line.trim().match(/^(\d+)\s+(\d+)\s+(\d+)\s+(\S+)\s+([\d.,]+)\s+(\d+)\s+(.+)$/);
    if (!m || m[4].startsWith("Z")) continue;
    const row = {pid:+m[1], parent:+m[2], group:+m[3], cpu:Number(m[5].replace(",", ".")), rss:+m[6], start:m[7]};
    if (!Number.isFinite(row.cpu) || !Number.isFinite(row.rss)) continue;
    rows.set(row.pid, row);
    const bucket = children.get(row.parent) ?? [];
    bucket.push(row);
    children.set(row.parent, bucket);
  }
  const result = new Map<number, WorkerLoad>();
  for (const root of roots) {
    const leader = rows.get(root.pid);
    if (!leader || leader.group !== root.pid || root.started !== leader.start || root.platform !== process.platform) continue;
    const stack = [leader], seen = new Set<number>();
    let cpu = 0, rssKiB = 0;
    while (stack.length) {
      const row = stack.pop()!;
      if (seen.has(row.pid)) continue;
      seen.add(row.pid);
      cpu += row.cpu;
      rssKiB += row.rss;
      for (const child of children.get(row.pid) ?? []) stack.push(child);
    }
    result.set(root.pid, {cpuPercent: Math.round(cpu * 10) / 10, rssKiB, descendants: seen.size - 1, sampledAt});
  }
  return result;
}

export async function sampleWorkers(roots: WorkerProcessIdentity[]) {
  if (!roots.length || process.platform === "win32") return new Map<number, WorkerLoad>();
  return new Promise<Map<number, WorkerLoad>>((resolve) => {
    execFile("ps", ["-Ao", "pid=,ppid=,pgid=,stat=,%cpu=,rss=,lstart="],
      {timeout: 2500, maxBuffer: 4 * 1024 * 1024}, (err, stdout) => {
        resolve(err ? new Map() : processLoads(stdout, roots));
      });
  });
}

const bin = fileURLToPath(new URL("../scripts/worker-bin", import.meta.url));

/** Applied only to managed child processes. Keep lower caller limits. */
export function testEnv(limit: number, env: NodeJS.ProcessEnv = process.env): Record<string,string> {
  if (!limit) return {};
  const out: Record<string,string> = {};
  for (const key of ["GOMAXPROCS","RAYON_NUM_THREADS","CARGO_BUILD_JOBS","VITEST_MAX_THREADS","VITEST_MAX_FORKS"]) {
    const existing = Number(env[key]);
    out[key] = String(Number.isInteger(existing) && existing > 0 ? Math.min(existing, limit) : limit);
  }
  if (process.platform !== "win32" && env.PATH) {
    try {
      accessSync(join(bin, "node"), constants.X_OK);
      out.PATH = bin + ":" + env.PATH;
      out.PI_COFFEE_NODE_REAL = process.execPath;
      out.PI_COFFEE_NODE_JOBS = String(limit);
    } catch { /* A partial install still gets the native environment limits. */ }
  }
  return out;
}
