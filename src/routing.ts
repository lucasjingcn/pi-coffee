import { constants } from "node:fs";
import { open } from "node:fs/promises";
import { isAbsolute } from "node:path";
import type { Config } from "./config.js";
import { git } from "./worktree.js";
import { GhClient, createGhRunner } from "./gh.js";
import { GiteaClient } from "./gitea.js";
import type { ForgeClient } from "./forge.js";

export interface Route {
  kind: "github" | "gitea";
  remote: string;
  web: string;
  project: string;
}

function identify(raw: string, giteaUrl: string) {
  const scp = /^git@([a-zA-Z0-9.-]+):([^\s]+)$/.exec(raw);
  const url = new URL(scp ? "ssh://git@" + scp[1] + "/" + scp[2] : raw);
  const ssh = url.protocol === "ssh:";
  if ((!ssh && (url.username || !["https:", "http:"].includes(url.protocol))) || url.password ||
      url.search || url.hash || /[\\%]|(?:^|\/)\.{1,2}(?:\/|$)/.test(raw)) throw Error();
  const base = giteaUrl ? new URL(giteaUrl) : undefined;
  let path = url.pathname.replace(/\/$/, "").replace(/\.git$/i, "");
  let kind: Route["kind"], site: string;
  if (url.hostname === "github.com" && (ssh ? !url.port || url.port === "22" : url.origin === "https://github.com")) {
    kind = "github";
    site = "https://github.com";
  } else if (base && (ssh ? url.hostname === base.hostname : url.origin === base.origin)) {
    kind = "gitea";
    const prefix = base.pathname.replace(/\/+$/, "").replace(/\/api\/v1$/, "");
    if (!path.startsWith(prefix + "/")) throw Error();
    path = path.slice(prefix.length);
    site = base.origin + prefix;
  } else throw Error();
  if (!/^\/[\w.-]+\/[\w.-]+$/.test(path)) throw Error();
  return { kind, web: site + path, project: path.slice(1) };
}

/** Always resolve against this repository. No credentials, network or fallback to a different forge. */
export async function resolveRoute(repo: string, branch: string, giteaUrl: string, explicit?: string): Promise<Route> {
  const read = (key: string) => git(repo, ["config", "--default", "", "--get", key], 10000);
  const names = (await git(repo, ["remote"], 10000)).split(/\r?\n/).filter(Boolean);
  const authoritative = await read("syncwatch.remote");
  const selected = explicit?.trim() || authoritative || await read("branch." + branch + ".pushRemote")
    || await read("remote.pushDefault") || await read("branch." + branch + ".remote")
    || (names.length === 1 ? names[0] : "");
  if (!selected || !names.includes(selected) || !/^[\w][\w.-]*$/.test(selected))
    throw new Error("cannot select a unique delivery remote; check syncwatch.remote or Git push settings");
  if (authoritative && selected !== authoritative) throw new Error("remote differs from syncwatch.remote");
  try {
    const urls = await Promise.all([false,true].map(push => git(repo,
      ["remote", "get-url", "--all", ...(push ? ["--push"] : []), selected], 10000)));
    if (urls.some(url => /[\r\n]/.test(url))) throw Error();
    const [fetch, push] = urls.map(raw => identify(raw, giteaUrl));
    if (fetch.web !== push.web || fetch.kind !== push.kind) throw Error();
    return { ...fetch, remote: selected };
  } catch { throw new Error("unsupported forge or mismatched fetch and push URLs; check the selected remote and PI_COFFEE_GITEA_URL"); }
}

export function githubClient(cfg: Config, project?: string) {
  return new GhClient(createGhRunner(cfg.ghBin), () => {
    const env: NodeJS.ProcessEnv = { ...process.env };
    delete env.GH_REPO;
    if (project) { env.GH_REPO = project; env.GH_HOST = "github.com"; }
    if (!cfg.ghAllowEnvToken) delete env.GH_TOKEN;
    if (cfg.ghToken) env.GH_TOKEN = cfg.ghToken;
    return env;
  });
}

// Resolve only an explicitly configured private credential file, never
// repository-local helpers. Git stores may encode the colon before the port.
async function giteaAuth(cfg: Config) {
  if (cfg.giteaToken) return { token: cfg.giteaToken };
  if (!cfg.giteaCredentialFile) throw new Error("Gitea selected but no API credential configured");
  let file;
  try {
    if (!isAbsolute(cfg.giteaCredentialFile)) throw Error();
    file = await open(cfg.giteaCredentialFile, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    const stat = await file.stat();
    if (!stat.isFile() || stat.size > 65536 || stat.nlink !== 1 || (stat.mode & 0o077) ||
        (process.getuid && stat.uid !== process.getuid())) throw Error();
    const origin = new URL(cfg.giteaUrl).origin;
    const matches = [];
    for (const line of (await file.readFile("utf8")).split(/\r?\n/)) {
      const m = /^(https?):\/\/([^:@/]+):([^@/]+)@([^/?#]+)\/?$/.exec(line);
      if (!m || m[1] + "://" + decodeURIComponent(m[4]).toLowerCase() !== origin) continue;
      const basicUser = decodeURIComponent(m[2]), token = decodeURIComponent(m[3]);
      if (/[:\r\n]/.test(basicUser) || /[\r\n]/.test(token) || token.trim() !== token) throw Error();
      matches.push({ basicUser, token });
    }
    if (matches.length !== 1) throw Error();
    return matches[0];
  } catch { throw new Error("Gitea credential unavailable, unsafe or not unique for configured origin"); }
  finally { await file?.close(); }
}

export async function routedClient(cfg: Config, repo: string, branch: string, expected?: string) {
  const route = await resolveRoute(repo, branch, cfg.giteaUrl);
  if (expected && expected !== route.web) throw new Error("delivery repository changed since PR creation");
  const client: ForgeClient = route.kind === "github" ? githubClient(cfg, route.project)
    : new GiteaClient({baseUrl: cfg.giteaUrl, ...await giteaAuth(cfg), remote: route.remote});
  return { ...route, client };
}
