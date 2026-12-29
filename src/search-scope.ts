import { existsSync, realpathSync } from "node:fs";
import { basename, dirname, isAbsolute, relative, resolve, sep } from "node:path";
import { commandWords } from "./bash-paths.js";

export const searchWarning = "Search within the assigned worktree. Use a local path such as . or src, not a parent, sibling, or unresolved directory.";

function inside(root: string, path: string) {
  const rel = relative(root, path);
  return rel !== ".." && !rel.startsWith(".." + sep) && !isAbsolute(rel);
}

export function localSearch(root: string, raw: string, cwd = root) {
  root = resolve(root);
  if (raw.startsWith("~") || raw.includes("$") || raw.includes("\x60")) return false;
  let path = resolve(cwd, raw);
  if (!inside(root, path)) return false;
  try {
    while (path !== root && !existsSync(path)) {
      const parent = dirname(path);
      if (parent === path) return false;
      path = parent;
    }
    return inside(realpathSync(root), realpathSync(path));
  } catch { return false; }
}

// Guard common literal searches. Arbitrary shell programs still need an OS
// sandbox for isolation. Reject ambiguous roots, never rewrite a regex.
export function unsafeSearch(root: string, cmd: string, depth = 0): boolean {
  let cwd = root;
  for (const group of commandWords(cmd)) {
    let at = 0;
    while (/^(?:\w+=|env$|command$|time$|nice$|builtin$)/.test(group[at] ?? "")) at++;
    const tool = basename(group[at] ?? "");
    const args = group.slice(at+1);
    if (["sh","bash","zsh"].includes(tool) && /^-[a-z]*c$/.test(args[0]) && args[1]) {
      if (!localSearch(root,cwd) || depth >= 3 || unsafeSearch(cwd, args[1], depth + 1)) return true;
    }
    if (tool === "cd" || tool === "pushd") {
      cwd = resolve(cwd, args.filter(x=>x!=="--")[0] ?? "~");
      if (args.some(x=>/[$~]/.test(x)) || !args.length) cwd = dirname(root);
      continue;
    }
    if (!/^(?:grep|egrep|fgrep|rg|find|fd|ag|ack|fdfind)$/.test(tool)) continue;
    if (!localSearch(root,cwd)) return true;
    let pattern = tool === "find" || args.includes("--files") || args.includes("-l") && tool === "fd";
    let flags = true;
    for (let i=0; i<args.length; i++) {
      const word = args[i];
      if (flags && word === "--") { flags = false; continue; }
      if (flags && word.startsWith("-")) {
        if (tool === "find" && !["-P","-H","-L"].includes(word)) break;
        if (word === "-e" || word === "--regexp") { i++; pattern = true; }
        else if (/^(?:--regexp=|-e.)/.test(word)) pattern = true;
        else if (/^(?:-g|--glob|-t|--type|-A|-B|-C|-m|-j|--threads|--max-depth|--include|--exclude|--exclude-dir|--type-not|--iglob|--max-count)$/.test(word)) i++;
        continue;
      }
      if (!pattern) { pattern = true; continue; }
      if (!localSearch(root,word,cwd)) return true;
    }
  }
  return false;
}
