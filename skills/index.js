// f skills — manage skill entries in f.config.json's `skills` array.
//
// A skill is a named pointer to a local markdown file:
//   { "name": "git-flow", "path": "~/.f/skills/git-flow.md" }
//
// Skills are config entries (like ucks), but the content stays a plain .md
// on disk. `f skills show <name>` prints that file so an LLM can read it on
// demand without loading it into context up front.
//
// A default skill (default.md, shipped in this uck) is registered into the
// global config on first install — just like every other skill, but seeded
// automatically. `f skills` (no op) shows it.
//
// `f skills search <query>` ranks your configured skills by relevance to the
// query (name + file content). Local and offline.
//
// Targeting matches the config uck: project f.config.json by default, `-g`
// for global ~/.f/f.config.json.
//
// Zero deps (node:fs, node:path, node:url).

import { existsSync, readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { join, dirname, isAbsolute } from "node:path";
import { homedir } from "node:os";
import { fileURLToPath } from "node:url";

/** Absolute dir of this uck (where default.md lives in the store). */
const here = dirname(fileURLToPath(import.meta.url));
const DEFAULT_MD = join(here, "default.md");

/**
 * The store home — `<absolute home>/.f` — resolved by core's own rule, and
 * never relative to the cwd.
 *
 * This used to be `join(process.env.HOME ?? "", ".f")` at three sites. With HOME
 * unset or empty that is the RELATIVE path ".f", so every write landed inside
 * whatever directory `f` happened to be run from — and core reads an
 * f.config.json found by walking up from cwd as the PROJECT config, so one
 * command in a source tree planted a config that silently changed which ucks
 * every later command under that tree loads. Core fixed the same fault in
 * src/config.ts (`fHome()` — absolute or throw); this is the uck-side half.
 *
 * It re-implements the rule rather than importing it because there is nothing to
 * import: core's published bundle is a CLI with no exports (tsup builds
 * src/index.ts, which exports nothing), and CONTRACT N4 forbids reaching into
 * core's or another bucket's source tree by path. F_HOME is honoured first, so
 * `F_HOME=<store> f …` selects the store for the uck exactly as it does for
 * core, which is also what makes this testable.
 */
function storeDir() {
  const override = process.env.F_HOME;
  if (override) {
    if (!isAbsolute(override)) {
      throw new Error(`F_HOME must be an absolute path (got ${JSON.stringify(override)})`);
    }
    return override;
  }
  const rawHome = process.env.HOME;
  if (rawHome !== undefined && rawHome.trim() === "") {
    throw new Error(
      "cannot resolve the home directory: $HOME is set but empty and the passwd " +
        "entry is unavailable. Set HOME (or F_HOME) to an absolute path.",
    );
  }
  let home = "";
  try {
    home = (homedir() ?? "").trim();
  } catch {
    home = "";
  }
  if (!home || !isAbsolute(home)) {
    throw new Error(
      `cannot resolve the home directory (got ${JSON.stringify(home)}); ` +
        "set HOME or F_HOME to an absolute path",
    );
  }
  return join(home, ".f");
}

/** The global config path, or null when no store home can be resolved.
 *  null is a REASON, not a default: a caller must never fall back to a path
 *  relative to the cwd, which is the fault this replaces. */
function globalConfigPath() {
  try {
    return join(storeDir(), "f.config.json");
  } catch {
    return null;
  }
}

/** Expand a leading ~ to the resolved home. Returns null if ~ cannot be
 *  expanded — a relative result would be resolved against the cwd, which is
 *  what this whole file used to do to the store. */
function expandTilde(p) {
  if (typeof p === "string" && (p === "~" || p.startsWith("~/"))) {
    try {
      const home = dirname(storeDir());
      return p === "~" ? home : join(home, p.slice(2));
    } catch {
      return null;
    }
  }
  return p;
}

/** Expand a leading ~ to $HOME. */
function resolve(p) {
  return expandTilde(p);
}

/** Resolve the config file for a target: "project" | "global".
 *  "global" returns null when the store home is unresolvable. */
function resolveTarget(target) {
  if (target === "global") return globalConfigPath();
  let dir = process.cwd();
  for (let i = 0; i < 6; i++) {
    const p = join(dir, "f.config.json");
    if (existsSync(p)) return p;
    dir = join(dir, "..");
  }
  return join(process.cwd(), "f.config.json");
}

function readDoc(path) {
  // null = no store home (see globalConfigPath). Treat it as an absent doc; the
  // important part is that no caller turns it into a path under the cwd.
  if (!path || !existsSync(path)) return {};
  return JSON.parse(readFileSync(path, "utf8"));
}
function writeDoc(path, doc) {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, JSON.stringify(doc, null, 2) + "\n");
}

/** Get the skills array from a doc (creating it if absent). */
function skillsOf(doc) {
  if (!Array.isArray(doc.skills)) doc.skills = [];
  return doc.skills;
}
function findSkill(doc, name) {
  return skillsOf(doc).find((s) => s.name === name) ?? null;
}

/**
 * First install: if the global config has no 'default' skill, seed one
 * pointing at this uck's default.md. Idempotent — never clobbers existing
 * skills. Runs at register() (store is already populated by then).
 */
function ensureDefaultSkill() {
  if (!existsSync(DEFAULT_MD)) return;
  try {
    const file = globalConfigPath();
    // No store home means no global config to seed. Say so on stderr and write
    // NOTHING: before, this resolved to the relative ".f/f.config.json" and
    // seeded the CURRENT WORKING DIRECTORY, on every command, which core then
    // read back as the project config for that tree.
    if (!file) {
      console.error(
        "f: skills: no store home (HOME unset or empty); skipping the default skill",
      );
      return;
    }
    const doc = readDoc(file);
    const arr = skillsOf(doc);
    if (!arr.some((s) => s.name === "default")) {
      arr.push({ name: "default", path: DEFAULT_MD });
      writeDoc(file, doc);
    }
  } catch (e) {
    console.error(`f: skills: default skill not seeded (${e.message})`);
  }
}

/** Read a skill's content string, or null if absent/missing.
 *  Supports both `path` (file pointer) and inline `content` strings. */
function readSkillContent(s) {
  if (typeof s.content === "string") return s.content;
  const p = expandTilde(s.path);
  if (!p || !existsSync(p)) return null;
  try {
    return readFileSync(p, "utf8");
  } catch {
    return null;
  }
}

/**
 * Skills exported by registered ucks. A uck can export `skills: [...]` in its
 * register() return value; each entry is { name, path? , content? } (or a bare
 * name). Read off ctx.registry at run time (after all ucks are loaded).
 * Returns a map name -> skill entry, preserving each uck's ordering.
 */
function uckExportedSkills(registry) {
  const out = new Map();
  if (!registry) return out;
  for (const uck of Object.values(registry)) {
    const skills = uck && Array.isArray(uck.skills) ? uck.skills : null;
    if (!skills) continue;
    for (const s of skills) {
      const entry = typeof s === "string" ? { name: s } : s;
      if (!entry || !entry.name) continue;
      if (!out.has(entry.name)) out.set(entry.name, entry);
    }
  }
  return out;
}

/** Rank skills (name + content) by relevance to a query. Returns scored list.
 *  Merges config-file skills (global + project) with uck-exported skills;
 *  config entries win over same-named uck skills. */
function searchSkills(query, registry) {
  const q = String(query).toLowerCase().trim();
  if (!q) return [];
  const terms = q.split(/\s+/).filter(Boolean);
  // Merge: config-file skills (global + project) + uck-exported skills.
  // Config entries win over a same-named uck skill (explicit user intent).
  const doc = { skills: [] };
  const uckSkills = uckExportedSkills(registry);
  // Seed with uck-exported skills first (lowest precedence), then overlay
  // config-file skills (project wins over global), which overwrite by name.
  for (const s of uckSkills.values()) doc.skills.push(s);
  for (const target of ["global", "project"]) {
    const d = readDoc(resolveTarget(target));
    for (const s of skillsOf(d)) {
      const i = doc.skills.findIndex((x) => x.name === s.name);
      if (i >= 0) doc.skills[i] = s;
      else doc.skills.push(s);
    }
  }
  const scored = [];
  for (const s of doc.skills) {
    const name = String(s.name ?? "").toLowerCase();
    const content = (readSkillContent(s) ?? "").toLowerCase();
    let score = 0;
    for (const t of terms) {
      // Name matches weigh more than content.
      if (name === t) score += 5;
      else if (name.includes(t)) score += 3;
      if (content.includes(t)) score += 1;
    }
    if (score > 0) scored.push({ name: s.name, path: s.path ?? "(inline)", score });
  }
  scored.sort((a, b) => b.score - a.score || a.name.localeCompare(b.name));
  return scored;
}

/** Core ops. */
const skillsApi = {
  add(target, name, path) {
    const file = resolveTarget(target);
    if (!file) {
      throw new Error(
        "no store home for the global config (HOME unset or empty); set HOME or F_HOME",
      );
    }
    const doc = readDoc(file);
    const arr = skillsOf(doc);
    const entry = { name, path: String(path) };
    const i = arr.findIndex((s) => s.name === name);
    if (i >= 0) arr[i] = entry;
    else arr.push(entry);
    writeDoc(file, doc);
    return entry;
  },
  rm(target, name) {
    const file = resolveTarget(target);
    const doc = readDoc(file);
    const arr = skillsOf(doc);
    const i = arr.findIndex((s) => s.name === name);
    if (i < 0) return false;
    arr.splice(i, 1);
    writeDoc(file, doc);
    return true;
  },
  ls(target, registry) {
    // Project config skills, then global config skills, then uck-exported
    // skills not already listed — so the auto-seeded 'default' (global)
    // and any uck-contributed skills show up. Config wins over uck by name.
    const out = [];
    const seen = new Set();
    const uckSkills = uckExportedSkills(registry);
    const targets = target === "global" ? ["global"] : ["project", "global"];
    for (const t of targets) {
      // resolveTarget("global") is null when there is no store home; readDoc
      // turns that into an empty doc rather than a path under the cwd.
      for (const s of skillsOf(readDoc(resolveTarget(t)))) {
        if (seen.has(s.name)) continue;
        seen.add(s.name);
        out.push(s);
      }
    }
    for (const s of uckSkills.values()) {
      if (seen.has(s.name)) continue;
      seen.add(s.name);
      out.push(s);
    }
    return out;
  },
  /** Resolve a skill's content, or a status object. Project config, then
   *  global config, then uck-exported. */
  show(target, name, registry) {
    for (const t of [target, "global"]) {
      const s = findSkill(readDoc(resolveTarget(t)), name);
      if (s) {
        const content = readSkillContent(s);
        if (content == null) return { name, path: s.path, missing: true };
        return { name, path: s.path, content };
      }
    }
    const s = uckExportedSkills(registry).get(name);
    if (s) {
      const content = readSkillContent(s);
      if (content == null) return { name, path: s.path ?? "(inline)", missing: true };
      return { name, path: s.path ?? "(inline)", content };
    }
    return null;
  },
  search(query, registry) {
    return searchSkills(query, registry);
  },
};

function print(v) {
  process.stdout.write(typeof v === "string" ? v : JSON.stringify(v, null, 2) + "\n");
}
function usage(msg) {
  const line = msg ? `f: ${msg}\n` : "";
  process.stderr.write(
    line +
      "usage: f skills [-g] <op> [args]\n" +
      "  ops:\n" +
      "    (none)              list skills\n" +
      "    search <query>      find relevant skills (name + content)\n" +
      "    ls                  list skills (name + path)\n" +
      "    show <name>         print a skill's markdown content\n" +
      "    add <name> <path>   add/update a skill (path to a local .md)\n" +
      "    rm  <name>          remove a skill\n" +
      "  -g  target global ~/.f/f.config.json (default: project f.config.json)\n" +
      "  e.g. f skills search git\n" +
      "       f skills show default\n"
  );
  process.exit(1);
}

export function register(ctx) {
  ensureDefaultSkill();
  return {
    name: "skills",
    desc: "manage local skill entries (search/ls/show/add/rm) in f.config.json",
    // Core f docs, shipped in this uck and self-registered (no config entry
    // needed). A config entry of the same name still wins (override).
    // (f-creds lives with the creds uck; f-uck-creation with the uck uck.)
    skills: [
      { name: "f-cli", path: join(here, "f-cli.md") },
    ],
    skillsApi,
    run: (argv, args, ctx) => {
      const flags = [];
      const pos = [];
      for (const a of args._ ?? []) (a === "-g" ? flags : pos).push(a);
      const target = flags.includes("-g") ? "global" : "project";
      const [op, a, b] = pos;
      const registry = ctx && ctx.registry;

      // Bare `f skills` → list skills (the useful default). Reading the
      // default skill is explicit: `f skills show default`.
      if (!op) {
        const list = skillsApi.ls(target, registry);
        if (list.length === 0) return process.stdout.write("");
        for (const s of list)
          process.stdout.write(`${s.name}\t${s.path ?? "(inline)"}\n`);
        return;
      }

      switch (op) {
        case "search": {
          if (!a) return usage("search requires <query>");
          const results = skillsApi.search(a, registry);
          if (results.length === 0) return process.stdout.write("");
          for (const r of results)
            process.stdout.write(`${r.score}\t${r.name}\t${r.path}\n`);
          break;
        }
        case "ls": {
          const list = skillsApi.ls(target, registry);
          if (list.length === 0) return process.stdout.write("");
          for (const s of list)
            process.stdout.write(`${s.name}\t${s.path ?? "(inline)"}\n`);
          break;
        }
        case "show": {
          if (!a) return usage("show requires <name>");
          const r = skillsApi.show(target, a, registry);
          if (r == null) {
            process.stderr.write(`f: no skill '${a}'\n`);
            process.exit(1);
          }
          if (r.missing) {
            process.stderr.write(`f: skill '${a}' path not found: ${r.path}\n`);
            process.exit(1);
          }
          process.stdout.write(r.content);
          break;
        }
        case "add":
          if (!a || !b) return usage("add requires <name> <path>");
          skillsApi.add(target, a, b);
          break;
        case "rm":
          if (!a) return usage("rm requires <name>");
          if (!skillsApi.rm(target, a)) {
            process.stderr.write(`f: no skill '${a}'\n`);
            process.exit(1);
          }
          break;
        default:
          usage();
      }
    },
  };
}

export default { register, skillsApi };
