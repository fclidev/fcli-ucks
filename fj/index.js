// f fj — call the Forgejo/Gitea REST API against the instance the current
// directory belongs to.
//
// Wraps the @llamaduck/forgejo-ts SDK (openapi-generated, covers the full
// /api/v1 surface: 491 endpoints). Endpoints are exposed by name (e.g.
// userGetCurrent, repoGet, repoListPullRequests). For anything the SDK doesn't
// name, a raw passthrough hits the path directly.
//
// Base URL: resolved from the git origin of the current directory (or any
// parent), so `f fj ...` inside a clone talks to the right instance.
//   - explicit --url or FORGEJO_URL env win over git origin.
//
// Auth token (in order): --token, FORGEJO_TOKEN env, then the `creds` uck
// (credsApi) using a cred named after the base-URL host as-is
// (e.g. `forgejo.kensand.net`).
// So: f creds set forgejo.kensand.net <token>   then f fj call userGetCurrent
//
// Commands:
//   f fj ls [query]            list/search endpoint names + signatures
//   f fj call <name> [json]    call a named endpoint; json = merged params
//   f fj call <name> -f file   read the json body/params from a file
//   f fj <METHOD> <path> [json]  raw call, e.g. f fj GET /repos/kensand.net/fcli-ucks
//   f fj whoami                call userGetCurrent (needs auth)
//   f fj version               call getVersion (no auth needed)
//   f fj urls                  show resolved base url (+ whether a token was found)
//
// json arg shape: flat keys map to path params and query params; a "body" key
// is sent as the request body. For named endpoints that's exactly what the
// SDK's options object looks like (path/query/body).

import { execSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createRequire as _createRequire } from "node:module";

const __dirname = path.dirname(fileURLToPath(import.meta.url));

// ---- SDK (lazy; only imported when we actually make a call) ----
let _sdk = null;
let _clientMod = null;
async function sdk() {
  if (_sdk) return _sdk;
  // Resolve relative to this uck's own dir (f runs it in place), so we always
  // get the version declared in package.json next to index.js.
  const here = (p) => path.join(__dirname, p);
  // The main entry exports the 491 endpoint fns. The client helpers live in a
  // subpath that isn't in package.json "exports", so load it by absolute file.
  const sdkMod = await import(here("node_modules/@llamaduck/forgejo-ts/dist/index.mjs"));
  const cm = await import(here("node_modules/@llamaduck/forgejo-ts/dist/client/index.mjs"));
  _clientMod = cm;
  _sdk = sdkMod;
  return sdkMod;
}

// ---- config resolution ----
function gitOriginUrl(cwd) {
  try {
    const out = execSync("git remote get-url origin", { cwd, encoding: "utf8", stdio: ["pipe", "pipe", "pipe"] }).trim();
    if (!out) return null;
    // For a repo clone the origin is <host>/<org>/<repo>.git. We only want the
    // instance origin (the Forgejo host root), so drop the org/repo path.
    if (out.includes("://")) {
      // URL form: https://host/... or ssh://[user@]host/.... .origin is only
      // defined for http(s), so build the base from https:// + host (the API
      // is always https, even when the git remote is ssh://).
      try { const u = new URL(out); return u.host ? "https://" + u.host : null; } catch { return null; }
    }
    // scp-like: [user@]host:org/repo.git -> host
    const m = out.match(/^(?:[\w.]+@)?([^:]+):/);
    if (m) return "https://" + m[1];
    return null;
  } catch {
    return null;
  }
}

function hostFromUrl(u) {
  try { return new URL(u).host; } catch { return u.replace(/^https?:\/\//, "").replace(/\/.*$/, ""); }
}

/** Read fj.defaultHost from f.config.json (project then global). Returns a
 *  string or null. Used as the last-resort base when not in a repo and no
 *  --url / FORGEJO_URL was given. */
function configDefaultHost() {
  const read = (p) => {
    try { return JSON.parse(fs.readFileSync(p, "utf8")); } catch { return null; }
  };
  // project: walk up from cwd; global: ~/.f/f.config.json
  let dir = process.cwd();
  for (let i = 0; i < 8; i++) {
    const d = read(path.join(dir, "f.config.json"));
    if (d && d.fj && typeof d.fj.defaultHost === "string") return d.fj.defaultHost;
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  const g = read(path.join(process.env.HOME ?? "", ".f", "f.config.json"));
  if (g && g.fj && typeof g.fj.defaultHost === "string") return g.fj.defaultHost;
  return null;
}

/** Resolve the base API URL: --url > FORGEJO_URL > git origin (walk up from cwd)
 *  > fj.defaultHost config (last resort, when not in a repo). */
function resolveBaseUrl(flagUrl) {
  if (flagUrl) return flagUrl.replace(/\/$/, "");
  const env = process.env.FORGEJO_URL;
  if (env) return env.replace(/\/$/, "");
  let dir = process.cwd();
  for (let i = 0; i < 8; i++) {
    const o = gitOriginUrl(dir);
    if (o) return o;
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  // Last resort: config default host (only reached when not in a git repo).
  const def = configDefaultHost();
  if (def) return def.replace(/\/$/, "");
  return null;
}

function apiUrl(base) {
  // The SDK url templates are relative to /api/v1.
  return base ? base.replace(/\/$/, "") + "/api/v1" : null;
}

/**
 * The one way fj obtains a credential: ask the creds uck. There is
 * deliberately no lockfile read, no socket client and no error-message matching
 * here — those were six lines of fj's own copy of creds' internal state machine,
 * and they drifted (see resolveCred in the creds uck: a permanent unlock writes
 * ttl:null, which every copy read as "expired at t=0", so `f fj whoami` said
 * `creds are locked` while `f creds status` said `unlocked (permanent)`).
 *
 * `reason` is creds' own §7.2 vocabulary (locked | missing | provider |
 * no-store | timeout), and the remediation text is creds' `credHint`, so fj
 * cannot disagree with `f creds status` about what is wrong or what to do.
 *
 * Order is creds' order: --token, FORGEJO_TOKEN, then the store (local box,
 * provider ladder, mirrors). fj's only real job here is the base URL, which is
 * what selects the cred name.
 *
 * It never blocks unless --wait was given, because a hang is strictly worse
 * than an error: nothing prints, so "waiting for you" is indistinguishable from
 * "working", "found nothing" and "network stuck".
 */
async function resolveToken(flagToken, base, credsApi, opts = {}) {
  if (!base) return { token: null, src: null, reason: "no-base" };
  const host = hostFromUrl(base);
  // --token / FORGEJO_TOKEN are answered here rather than passed down, because
  // resolveCred reports a flag token with src "--token" and no reason: this uck
  // owns its own flag names, so it labels its own escape hatches.
  if (flagToken) return { token: flagToken, src: "--token" };
  if (process.env.FORGEJO_TOKEN) return { token: process.env.FORGEJO_TOKEN, src: "FORGEJO_TOKEN" };

  if (credsApi && typeof credsApi.resolveCred === "function") {
    // creds derives the candidate names from the base URL (host:port, then bare
    // host) — host parsing for cred naming is creds' rule, not fj's. One call
    // answers found / locked / missing / provider / no-store / timeout.
    return credsApi.resolveCred({ host: base, waitMs: opts.waitMs || 0 });
  }
  // No creds uck in this process. creds still owns the raw read (CONTRACT.md C3)
  // so this cannot re-derive locked/unlocked from the lockfile or mistake an
  // unreachable daemon for "not configured".
  if (credsApi && typeof credsApi.rawCredRead === "function") {
    return credsApi.rawCredRead(credsApi.credNamesFor ? credsApi.credNamesFor(base) : [host]);
  }
  // No creds uck at all: there is no interface to the store, so say that. Never
  // guess from the filesystem — a guess is what made six ucks disagree with
  // `f creds status`.
  return { token: null, src: null, reason: "no-store", host };
}

/**
 * A dead store or an absent cred must stop the command, not degrade it: a uck
 * that calls the API anonymously returns whatever the instance exposes publicly
 * and looks fine — `f fj whoami` reported `user does not exist [uid: 0]` for a
 * whole session in which the token was never being sent. `urls` is the
 * exception: it REPORTS token state, so an empty one is its answer, not an
 * error.
 *
 * The wording comes from creds' credHint so it cannot drift from
 * `f creds status`; fj only adds its own --token/--wait escape hatches.
 */
function needToken(tok) {
  if (tok.token) return tok.token;
  if (tok.reason === "no-base")
    err("no base url (not in a git clone; pass --url https://host or set fj.defaultHost)");
  const hint = credsHintFor(tok, tok.host);
  const extra =
    tok.reason === "locked" || tok.reason === "missing"
      ? `\n  or send one now: f fj --token <pat> ... / FORGEJO_TOKEN=...` +
        (tok.reason === "locked" ? `\n  or wait for one to be set: f fj --wait ...` : "")
      : "";
  err(`no token for ${tok.host ?? "<host>"}\n  ${hint}${extra}`);
}

/** creds' own remediation text, with a local fallback for a process that has no
 *  creds uck (the message must still name the real kind, never "other"). */
function credsHintFor(res, name) {
  if (_credsApiRef && typeof _credsApiRef.credHint === "function") return _credsApiRef.credHint(res, { credName: name });
  if (res.token != null && res.token !== "") {
    return res.localOnly ? `${res.src} (read without the creds uck; a vault value would be invisible)` : res.src;
  }
  switch (res.reason) {
    case "locked":   return `creds are locked — unlock them: f creds unlock`;
    case "missing":  return `no credential named '${name}' — store it: f creds set ${name} <pat>`;
    case "provider": return `a credential provider failed for '${name}': ${res.detail}`;
    case "no-store": return `the credential store could not be reached (no creds uck in this process) — check: f creds status`;
    case "timeout":  return `timed out waiting for '${name}' — set it elsewhere: f creds fill ${name}`;
    default:         return `credential '${name}' unavailable (${res.reason ?? "unknown"})`;
  }
}

// Set once per process by run(), so needToken() (called deep in a command) can
// ask creds for the remediation text without threading credsApi through every
// signature. Only used for wording; the resolution itself took credsApi.
let _credsApiRef = null;

async function makeClient(url, token) {
  await sdk();
  const cfg = { baseURL: url };
  // Send the credential as an explicit Authorization header.
  //
  // NOT `cfg.auth = token`, which is what this used to do and which made every
  // authenticated call fail. Two independent reasons `auth` cannot work here:
  //
  //   1. `auth` is inert unless `security` is set on the request. In
  //      dist/client/index.js, beforeRequest() calls setAuthParams() only
  //      inside `if (opts.security)`, and createConfig() never sets
  //      `security`. So the token never reaches any request and every call
  //      goes out ANONYMOUSLY. The failure looked like a creds problem --
  //      "token is malformed: token contains an invalid number of segments /
  //      access token is empty" / "user does not exist [uid: 0]" -- while
  //      `f fj version` (no auth needed) worked fine, which is exactly what
  //      made it look like the token was bad rather than unsent.
  //   2. Even with `security` set, getAuthToken() prefixes `Bearer `/`Basic `
  //      only when the auth object declares a scheme; a bare string is sent
  //      raw, and Forgejo rejects a raw personal access token.
  //
  // Forgejo accepts both `token <pat>` (the Gitea-native spelling, and the
  // form the SDK's own README documents) and `Bearer <pat>`; verified against
  // this instance with each. `token` is used.
  if (token) cfg.headers = { Authorization: "token " + token };
  return _clientMod.createClient(_clientMod.createConfig(cfg));
}

// ---- arg helpers ----
function parseJsonArg(s) {
  if (!s) return {};
  try { return JSON.parse(s); } catch { throw new Error("json arg is not valid JSON: " + s.slice(0, 80)); }
}

// Coerce a parsed param object when it came through as a single JSON string.
// Most common cause: the caller wrapped the payload in quotes, e.g.
// `f fj call ep '{"owner":...}'` or `-f "$(cat file.json)"`. The first
// JSON.parse then yields the string `{"owner":...}` rather than the object.
// Re-parsing that string restores the intended object; anything else stays
// a hard error.
function ensureJsonObject(obj, src) {
  if (obj && typeof obj === "object") return obj;
  if (typeof obj === "string") {
    try { return JSON.parse(obj); } catch {
      err("" + src + " did not yield a JSON object (got a string that is not itself valid JSON)");
    }
  }
  err("" + src + " did not yield a JSON object");
}

/** Split a flat param object into { path, query, body } for the SDK.
 *
 *  `urlTemplate` is the endpoint's path template (e.g. "/repos/{owner}/{repo}")
 *  when known. It is required, not a convenience: the SDK fills `{placeholders}`
 *  from `path` using the names IN THE TEMPLATE, and the API's declared parameter
 *  names are not always those. repoGet's template is /repos/{owner}/{repo} while
 *  its parameters are ownerName/repoName, so a caller who passes
 *  ownerName=kensand.net repoName=foo fills nothing, the braces go out literally,
 *  and Forgejo answers by looking up a user literally named "{owner}" --
 *  GetUserByName. Renaming on our side is how the two halves are reconciled;
 *  guessing it from key shape (the previous heuristic here) cannot work, and
 *  leaking template-only keys into the query string is why `?ownerName=...` used
 *  to ride along on every call.
 */
function splitParams(obj, urlTemplate) {
  const path = {};
  const query = {};
  let body = obj.body;
  const wants = urlTemplate
    ? new Set([...urlTemplate.matchAll(/\{([^{}/]+?)(?:\*)?\}/g)].map((m) => m[1]))
    : null;
  for (const [k, v] of Object.entries(obj)) {
    if (k === "body") {
      // A body that arrived as a JSON string (quoted inline arg or -f file)
      // is the caller's intent to send the parsed object, not a raw string.
      if (typeof body === "string" && body.trim()) {
        try { body = JSON.parse(body); } catch { /* keep the string body */ }
      }
      continue;
    }
    if (!wants) {
      // No template (raw <METHOD> <path> calls): nothing to substitute, so
      // everything except body is a query param and `path` stays empty.
      query[k] = v;
      continue;
    }
    if (wants.has(k)) path[k] = v;
    else query[k] = v;
  }
  // Fail loudly on a template slot nobody filled: a literal "{owner}" in the
  // URL produces a confusing server-side lookup error, not a 404 on our side.
  if (wants) {
    // Template slot names and the API's declared parameter names disagree for
    // the whole /repos/{owner}/{repo} family: the template says `owner`/`repo`,
    // the operation's parameters are `ownerName`/`repoName`. So accept either
    // spelling for these two, and prefer whichever the caller actually gave.
    const aliases = { owner: ["owner", "ownerName"], repo: ["repo", "repoName"] };
    for (const [slot, names] of Object.entries(aliases)) {
      if (path[slot] !== undefined) continue;
      const hit = names.map((n) => [n, obj[n]]).find(([, v]) => v !== undefined);
      if (hit) {
        path[hit[0]] = hit[1];
        delete query[hit[0]]; // it is a path segment, not a query param
        // Rename onto the slot name so the serializer substitutes it. A caller
        // who wrote ownerName=... should not have to know the template differs.
        if (slot !== hit[0] && wants.has(slot)) {
          path[slot] = hit[1];
          delete path[hit[0]];
        }
      }
    }
    const missing = [...wants].filter((w) => path[w] === undefined);
    if (missing.length)
      err(
        `missing path parameter(s): ${missing.join(", ")} for ${urlTemplate}` +
          ` -- pass them as key=value (see: f fj ls <endpoint>)`,
      );
  }
  return { path, query, body };
}

// ---- output ----
//
// Every byte this uck writes goes through outTo()/errTo(). That is a test seam, and it
// is here because the alternative is worse: capturing a uck's output by reassigning
// process.stdout.write takes over the SAME globals the test runner reports through.
// Measured on node 26 -- the suite printed five passes and then died before its summary
// with `error: 'test failed'`, naming no test and no reason. A uck that writes only to
// the process streams cannot be tested in-process at all, so it resolves its streams
// here and lets the caller hand it a pair.
//
// setStreamSink() is process-wide on purpose: commands reach their output from deep
// inside (needToken, finish, the log commands), and threading a stream through every
// signature would put the test seam in the production path. One call per process, from
// run(), before any command runs. Passing no sink -- which is what core does -- keeps
// process.stdout / process.stderr.
let _sinks = null;
function setStreamSink(sink) {
  _sinks = sink && sink.stdout && sink.stderr ? sink : null;
}
function outTo() {
  return _sinks ? _sinks.stdout : process.stdout;
}
function errTo() {
  return _sinks ? _sinks.stderr : process.stderr;
}

/** A `f: <what>` line, for the paths that report and then RETURN.
 *
 *  err() throws and core prints the message; that is the right shape for a failure
 *  nothing else has described. It is the wrong shape for a command that has already
 *  written its own report, because core prints a thrown message AFTER whatever the uck
 *  wrote, putting the error below the hits it is complaining about, doubled as
 *  `f: f: ...`. Those paths print here and return 1, which N15 also allows. */
function errLine(msg) {
  errTo().write("f: " + msg + "\n");
}

function out(o) {
  if (o == null) return;
  const w = outTo();
  if (typeof o === "string") { w.write(o.endsWith("\n") ? o : o + "\n"); return; }
  w.write(JSON.stringify(o, null, 2) + "\n");
}

/** Report a failure and stop the command.
 *
 *  THROWS instead of calling process.exit(). CONTRACT.md N15: "failure = throw, or
 *  non-zero exit via return. Never a quiet return", and it names process.exit as the
 *  thing to avoid. Core catches what a uck throws, prints `f: <message>` on stderr and
 *  exits 1 on a path that DRAINS buffered stdout (fcli core src/cli.ts, whose closing
 *  note measures a piped write() losing 1,110 bytes to exit()).
 *
 *  Not hypothetical here: `runs <id> --joblogs <pat> --out dir` prints its matching
 *  lines and can fail afterwards, so under exit() the CI failures just found were what
 *  got dropped, and how much of the report survived depended on whether the reader
 *  happened to be draining at that instant.
 */
function err(msg) {
  throw new Error(msg);
}

// ---- commands ----

// Review event enum as accepted by THIS instance (Forgejo-native, not GitHub's
// APPROVE/REQUEST_CHANGES/COMMENT). POST /repos/{owner}/{repo}/pulls/{index}/reviews
// and POST .../reviews/{id} take the same body; there is no approve-only route.
const REVIEW_EVENT = { approve: "APPROVED", request_changes: "REQUEST_CHANGES", comment: "COMMENT" };

const PR_ICONS = { success: "+", failure: "x", pending: "o", error: "x", cancelled: "-" };

function prStatusLines(s) {
  const st = (s.statuses || []).map((x) =>
    `${PR_ICONS[x.status] ?? "?"} ${x.context || "?"}${x.description ? ` — ${x.description}` : ""}${x.target_url ? ` (${x.target_url})` : ""}`,
  );
  const lines = [
    `  ci: ${s.state}${st.length ? ` (${s.total_count} context${s.total_count === 1 ? "" : "s"})` : ""}`,
  ];
  for (const l of st) lines.push(`    ${l}`);
  return lines;
}

async function cmdPr(sub, rest, flagUrl, flagToken, credsApi, opts) {
  const repoPath = repoPathArg(rest);
  const { owner, repo } = parseRepoPath("/repos/" + repoPath);
  const client = await actionsClient(flagUrl, flagToken, credsApi, opts);

  // -m/--style for merge
  let style = "squash";
  const mi = rest.indexOf("-m");
  const mi2 = rest.indexOf("--style");
  if (mi !== -1) style = rest[mi + 1];
  if (mi2 !== -1) style = rest[mi2 + 1];
  // number is the first bare integer token
  const numberArg = rest.find((t) => /^\d+$/.test(t));
  const number = numberArg ? Number(numberArg) : null;

  const getJson = async (url, query) => {
    const res = await client.get({ url, query, throwOnError: false });
    if (res?.error) return { res, data: res.data };
    return { res, data: res.data };
  };

  if (sub === "check" || sub === "ci") {
    let n = number;
    if (!n) {
      const branch = execSync("git rev-parse --abbrev-ref HEAD", { encoding: "utf8", stdio: ["pipe", "pipe", "pipe"] }).trim();
      const r = (await getJson(`/repos/${owner}/${repo}/pulls`, { state: "open", limit: 50 })).data;
      const hit = Array.isArray(r) ? r.find((p) => p.head && (p.head.label === branch || p.head.ref === branch)) : null;
      if (!hit) return err(`no open PR for branch ${branch} in ${owner}/${repo}`);
      n = hit.number;
    }
    const pr = (await getJson(`/repos/${owner}/${repo}/pulls/${n}`)).data;
    if (!pr || pr.message) return err(`pr ${n}: ${pr?.message ?? "not found"}`);
    const merge = pr.merged ? "merged" : pr.has_conflicts ? "CONFLICTS" : pr.mergeable ? "mergeable" : "unknown";
    const lines = [`#${n} ${pr.title} [${pr.state}]`, `  merge: ${merge}`];
    const commits = (await getJson(`/repos/${owner}/${repo}/pulls/${n}/commits`)).data;
    if (Array.isArray(commits) && commits.length) {
      const head = commits[commits.length - 1].sha;
      const cs = (await getJson(`/repos/${owner}/${repo}/commits/${head}/status`)).data;
      if (cs && cs.state) lines.push(...prStatusLines(cs));
    }
    return outTo().write(lines.join("\n") + "\n");
  }

  if (sub === "status") {
    // ref = first positional token that is not the --repo value
    const repoIdx = rest.indexOf("--repo");
    const repoVal = repoIdx !== -1 ? rest[repoIdx + 1] : null;
    const ref = rest.find((t, i) => !t.startsWith("-") && i !== repoIdx + 1 && t !== repoVal) || "HEAD";
    let sha;
    try {
      sha = execSync(`git rev-parse --verify --quiet ${ref}^{commit}`, { encoding: "utf8", stdio: ["pipe", "pipe", "pipe"] }).trim();
    } catch { sha = ""; }
    if (!sha) return err(`cannot resolve ref: ${ref}`);
    const cs = (await getJson(`/repos/${owner}/${repo}/commits/${sha}/status`)).data;
    if (!cs || cs.message) return err(`status for ${sha.slice(0, 7)}: ${cs?.message ?? "not found"}`);
    const lines = [`${sha.slice(0, 7)}: ${cs.state}${(cs.statuses || []).length ? ` (${cs.total_count} context${cs.total_count === 1 ? "" : "s"})` : ""}`];
    for (const l of prStatusLines(cs)) lines.push(l.replace(/^    /, "  "));
    return outTo().write(lines.join("\n") + "\n");
  }

  if (sub === "merge" || sub === "m") {
    if (!number) return err("pr merge needs a PR number");
    // Forgejo merge endpoint: POST with body {Do: "merge"|"squash"|"rebase"}.
    // (The old PUT + merge_style/run_status_checks body is dead: the server
    // ignores unknown fields and the call silently did nothing while this
    // wrapper still printed "merged".)
    const res = await client.post({ url: `/repos/${owner}/${repo}/pulls/${number}/merge`, body: { Do: style, merge_when_checks_succeed: false }, throwOnError: false });
    // The SDK discards HTTP status: on error, data/message may be empty
    // (e.g. 405 already-merged, 403 no-permission). Use the merged-marker
    // endpoint as the source of truth in every case.
    const chk = await client.get({ url: `/repos/${owner}/${repo}/pulls/${number}/merge`, throwOnError: false });
    if (!chk?.error) return outTo().write(`merged #${number} (${style})\n`);
    if (res?.error) {
      const msg = res.data?.message || res.data?.error || res.error?.message || (typeof res.error === "string" ? res.error : "");
      return err(`merge #${number} failed: ${msg || "server rejected the merge (already merged, blocked by protections, or lacking approvals)"}`);
    }
    return err(`merge #${number} NOT confirmed: server accepted the call but the PR is not marked merged (approvals/protections?)`);
  }

  if (sub === "open" || sub === "ls") {
    const r = (await getJson(`/repos/${owner}/${repo}/pulls`, { state: "open", limit: 30 })).data;
    if (!Array.isArray(r)) return err(`list failed`);
    if (!r.length) return outTo().write("no open PRs\n");
    return outTo().write(r.map((p) => `#${p.number} ${p.title} [${(p.head && p.head.label) || (p.head && p.head.ref)}]`).join("\n") + "\n");
  }

  if (sub === "review") {
    // One endpoint for approve AND request-changes: POST /reviews (two-step:
    // POST /reviews then POST /reviews/{id}). There is no separate approve
    // endpoint; the ONLY difference is the enum string in `event`.
    //
    // On this instance the enum is the Forgejo-native one, NOT the GitHub one:
    //   APPROVED | REQUEST_CHANGES | COMMENT
    // Sending GitHub's "APPROVE" is rejected — and the SDK throws HTTP status
    // away, so a wrong enum used to look like a mysterious failure. See
    // REVIEW_EVENT in this block.
    let event = null;
    if (rest.includes("approve") || rest.includes("--approve")) event = REVIEW_EVENT.approve;
    if (rest.includes("request-changes") || rest.includes("--request-changes")) event = REVIEW_EVENT.request_changes;
    if (rest.includes("comment") || rest.includes("--comment")) event = REVIEW_EVENT.comment;
    if (!event) return err("pr review needs approve | request-changes | comment");
    if (!number) return err("pr review needs a PR number");
    const bi = rest.indexOf("-b");
    const body = bi !== -1 ? rest[bi + 1] : undefined;
    const res = await client.post({
      url: `/repos/${owner}/${repo}/pulls/${number}/reviews`,
      body: body === undefined ? { event } : { event, body },
      throwOnError: false,
    });
    // The SDK strips HTTP status, so the response body is the only evidence.
    // A rejected enum returns {errors:{event:[...]}} or {message:...} with no
    // status to read, so verify the state the server actually stored.
    const state = res?.data?.state;
    if (state === event) return outTo().write(`review #${number}: ${state}\n`);
    const msg = res?.data?.message
      || (res?.data?.errors && JSON.stringify(res.data.errors))
      || (typeof res?.data === "string" ? res.data : "")
      || "server rejected the review";
    return err(`review #${number} failed: ${msg} (event must be one of ${Object.values(REVIEW_EVENT).join("|")})`);
  }

  if (sub === "create" || sub === "new") {
    // POST /repos/{owner}/{repo}/pulls needs {head, base, title}; body is optional.
    // Everything except the title is inferable, because the point of this command
    // is to open a PR for the branch you are standing on without re-typing what
    // git already knows. `git remote get-url origin` is already how repoPathArg()
    // finds the repo, so head/base come from the same source.
    const gitAt = (args) => {
      try {
        return execSync(`git ${args}`, { encoding: "utf8", stdio: ["pipe", "pipe", "pipe"] }).trim();
      } catch { return ""; }
    };

    // head: --head, else the current branch. A detached HEAD has no branch to
    // open a PR from, so say that rather than POSTing an empty head and getting
    // an opaque 400 back.
    const headIdx = rest.indexOf("--head");
    const head = headIdx !== -1 ? rest[headIdx + 1] : gitAt("rev-parse --abbrev-ref HEAD");
    if (!head || head === "HEAD") {
      return err("pr create needs a head branch: not on a branch (detached HEAD). Pass --head <branch>.");
    }
    // base: --base, else the remote's HEAD symbolic ref, else "main". Resolved
    // once and reused for the same-branch guard below, so the guard and the POST
    // can never disagree about what the base is.
    const baseIdx = rest.indexOf("--base");
    const base = baseIdx !== -1 ? rest[baseIdx + 1]
      : (gitAt("symbolic-ref --short refs/remotes/origin/HEAD").replace(/^origin\//, "") || "main");

    // Opening a PR from the base into itself is always wrong and Forgejo answers
    // it with an unhelpful 4xx, so catch it locally.
    if (head === base) {
      return err(`pr create: head and base are both '${base}'. Switch to a feature branch or pass --head <branch>.`);
    }

    // title: --title, else the head branch's last commit subject. Commit subjects
    // make decent PR titles and it means `git push && f fj pr create` works bare.
    const titleIdx = rest.indexOf("--title");
    const title = titleIdx !== -1 ? rest[titleIdx + 1] : gitAt(`log -1 --format=%s ${head}`);
    if (!title) return err("pr create needs a title: --title <text>, or a commit on the head branch to infer one from.");

    // body: --body <text>, --body-file <path>, or "-" to read stdin. Deliberately
    // NOT a bare positional: `pr create "some title"` would be ambiguous against
    // the [number] argument the other pr subcommands take.
    let body = null;
    const bfIdx = rest.indexOf("--body-file");
    const bIdx = rest.indexOf("--body");
    if (bfIdx !== -1) {
      const file = rest[bfIdx + 1];
      if (!file) return err("--body-file needs a path");
      try { body = fs.readFileSync(file, "utf8"); }
      catch (e) { return err(`cannot read --body-file ${file}: ${e.message}`); }
    } else if (bIdx !== -1) {
      const v = rest[bIdx + 1];
      if (v === "-") body = fs.readFileSync(0, "utf8");
      else if (v && !v.startsWith("--")) body = v;
      else return err("--body needs text, or - to read stdin");
    }

    // A PR already open for this branch is the common accident: pushing, opening
    // a PR, pushing again, re-running the command. Forgejo refuses the second
    // create with a bare message, so detect it and hand back the number instead.
    const existing = (await getJson(`/repos/${owner}/${repo}/pulls`, { state: "open", limit: 50 })).data;
    const dupe = Array.isArray(existing)
      ? existing.find((p) => p.head && (p.head.ref === head || p.head.label === head)) : null;
    if (dupe) return err(`#${dupe.number} is already open for '${head}' (${dupe.html_url})`);

    const res = await client.post({
      url: `/repos/${owner}/${repo}/pulls`,
      body: { head, base, title, ...(body != null ? { body } : {}) },
      throwOnError: false,
    });
    if (res?.error) {
      const msg = res.data?.message || res.data?.errors?.[0] || res.data?.error || res.error?.message || "create failed";
      return err(`pr create failed: ${msg}`);
    }
    const pr = res.data ?? {};
    if (!pr.number) return err(`pr create: unexpected response (${JSON.stringify(pr).slice(0, 160)})`);
    return outTo().write(`#${pr.number} ${pr.title}\n${pr.html_url}\n  ${head} -> ${base}\n`);
  }

  err("usage: f fj pr <check [number]|create [--head b] [--base b] [--title t] [--body text|-|--body-file p]|merge [number] [-m style]|review [number] <approve|request-changes|comment> [-b text]|status <sha|ref>|open>");
}

function usage() {
  err(
    "usage: f fj <cmd>\n" +
    "  ls [query]               list/search endpoints (491)\n" +
    "  call <name> [json]       call a named endpoint; json = {key:val,..., body:{...}}\n" +
    "  call <name> -f file      read params from file\n" +
    "  <METHOD> <path> [json]   raw call, e.g. GET /repos/kensand.net/fcli-ucks\n" +
    "  whoami                   userGetCurrent (needs auth)\n" +
    "  version                  getVersion (no auth)\n" +
    "  urls                     show resolved base url + token source\n" +
    "  --url <base>             override base (default: FORGEJO_URL > git origin > fj.defaultHost)\n" +
    "  --token <tok>            override token (default: FORGEJO_TOKEN, then creds)\n" +
    "  --wait [sec]             block until a cred appears (default 300s). Off by\n" +
    "                           default: without a token fj fails immediately and\n" +
    "                           says whether creds are locked or simply unset.\n" +
    "  runs [newest|<run_id>]   list recent action runs (id status event sha ref) / show one\n" +
    "  runs <run_id> --joblogs [grep] [--job <n>] [--out dir] [--repo o/r]\n" +
    "                           download+grep a run's job logs\n" +
    "  joblogs <run_id> [<owner>/<repo>] [grep] [--job <n>] [--out dir] [--repo o/r]\n" +
    "                           same as `runs <run_id> --joblogs`\n" +
    "  pr check [number]        PR + CI status (default: PR of head branch)\n" +
    "  pr create [--head b] [--base b] [--title t] [--body text|-|--body-file p]\n" +
    "                           open a PR; head/title inferred from the current\n" +
    "                           branch, base from origin/HEAD (default main)\n" +
    "  pr merge [number] [-m squash|merge|rebase]   merge a PR (default squash)\n" +
    "  pr review [number] <approve|request-changes|comment> [-b text]   (event=APPROVED, not APPROVE)\n" +
    "  pr status <sha|ref>      commit CI status (e.g. HEAD, origin/main)\n" +
    "  pr open                  list open PRs of the current repo\n" +
    "  --repo <owner>/<repo>    (runs/joblogs/pr) target repo; default: git origin\n" +
    "  --timeout <sec>          deprecated alias for --wait <sec>"
  );
}

/** Rank named endpoints by relevance to a query.
 *
 * Scores the NAME and, since this was written, the URL TEMPLATE too. The name
 * alone made `f fj ls actions` and `ls Logs` return nothing useful even though
 * the SDK ships actionRun (/repos/{owner}/{repo}/actions/runs/{run_id}) and
 * listActionRuns -- you could not discover them by what they are for, so you
 * ended up guessing REST paths by hand and reading 404s as permission failures.
 * Paths are also what `ls` prints, so a query that cannot match them makes the
 * tool unable to answer its own output.
 * */
function searchEndpoints(sdk, query, pathMap) {
  const fns = Object.keys(sdk).filter((k) => typeof sdk[k] === "function");
  if (!query) return fns;
  const q = query.toLowerCase();
  const tokens = q.split(/[^a-z0-9]+/).filter(Boolean);
  const scored = [];
  for (const name of fns) {
    const lower = name.toLowerCase();
    // camel words
    const words = name.replace(/([A-Z])/g, " $1").toLowerCase().split(/\s+/);
    let score = 0;
    for (const t of tokens) {
      if (lower.startsWith(t)) score += 100;
      else if (lower.includes(t)) score += 40;
      if (words.some((w) => w === t)) score += 30;
      else if (words.some((w) => w.startsWith(t))) score += 12;
    }
    // Path segments, scored below every name hit so "repoGet" still wins over a
    // endpoint that merely lives under /repos/. A segment match is what people
    // type when they know the URL but not the operation name.
    const url = pathMap?.get(name)?.url;
    if (url) {
      const segs = url.toLowerCase().replace(/[{}]/g, " ").split(/[^a-z0-9]+/).filter(Boolean);
      for (const t of tokens) {
        if (segs.some((s) => s === t)) score += 28;
        else if (segs.some((s) => s.startsWith(t))) score += 10;
        else if (url.toLowerCase().includes(t)) score += 6;
      }
    }
    if (score > 0) scored.push({ name, score });
  }
  scored.sort((a, b) => b.score - a.score || a.name.localeCompare(b.name));
  return scored.map((s) => s.name);
}

/** Show signature-ish info: endpoint name + its path (scrape from the module). */
let _pathMap = null;
async function buildPathMap() {
  if (_pathMap) return _pathMap;
  _pathMap = new Map();
  try {
    const src = fs.readFileSync(path.join(__dirname, "node_modules/@llamaduck/forgejo-ts/dist/index.mjs"), "utf8");
    // Each endpoint is emitted as one of two spellings, and BOTH occur in the
    // shipped dist/index.mjs:
    //   var userGetCurrent = (options) => (options?.client ?? client).get({ ... })
    //   var repoGet        = (options) => (options.client  ?? client).get({ ... })
    // so the group is `(?:\?)?\.?` — optional `?`, optional `.`.
    //
    // It used to be `(?:\?\.)?`, which reads as "optionally the two-character
    // sequence ?." — that accepts `options?.client` and even `optionsclient`, but
    // REJECTS the plain `options.client` that repoGet/repoListPullRequests/
    // repoCreatePullRequest are generated with. Consequence: the map held 76 of
    // 491 endpoints, and a missing entry fails SILENTLY — cmdCall gets
    // urlTemplate=null and routes path params into the query string, so
    // `call repoGet ownerName=… repoName=…` requested
    // `/repos/{owner}/{repo}?ownerName=…` and Forgejo replied by looking up a
    // user literally named "{owner}": the unhelpful `GetUserByName` error.
    // `f fj ls` still printed 491 names, which is what hid this.
    //
    // If you touch this, print the parse count: it must equal the number of
    // endpoints `ls` lists (491 today), and spot-check a templated one such as
    // repoGet -> "/repos/{owner}/{repo}".
    const re =
      /var\s+([A-Za-z0-9_]+)\s*=\s*\(options\)\s*=>\s*\(options(?:\?)?\.?client\s*\?\?\s*client\)\.([a-z]+)\(\s*\{[\s\S]*?url:\s*"([^"]*)"/g;
    let m;
    while ((m = re.exec(src)) !== null) {
      const [, name, method, url] = m;
      if (!_pathMap.has(name)) _pathMap.set(name, { method: method.toUpperCase(), url });
    }
  } catch {
    // best-effort; map may be incomplete
  }
  return _pathMap;
}

async function cmdLs(query) {
  const mod = await sdk();
  // Build the path map FIRST: ranking needs the URL templates, not just names.
  const pm = await buildPathMap();
  const names = searchEndpoints(mod, query, pm);
  if (query && !names.length) {
    // Silence was the bug. `ls <query>` printed nothing for a query matching no
    // endpoint, indistinguishable from "nothing found" -- the same failure shape
    // as a locked creds store printing nothing. Only claim a near miss when one
    // is real: dropping a suffix (repoListPullRequestFiles -> repoGetPullRequest)
    // is not a typo correction, and suggesting a query that also returns nothing
    // sends the caller in circles. So: report the empty result, and say plainly
    // that this SDK may simply not expose the operation.
    //
    // Genuinely absent from the 491 generated operations, verified: any Actions
    // *log* endpoint. `ls runs` finds listActionRuns/actionRun, but there is no
    // /logs path in the spec -- fetching a log means a raw GET (see the ACTIONS
    // note below), not a named endpoint.
    err(
      `no endpoint matches '${query}' among ${Object.keys(mod).filter((k) => typeof mod[k] === "function").length} generated operations.\n` +
        `  search by a path word instead (f fj ls runs | pulls | secrets | runners)\n` +
        `  some operations are absent from the spec -- Actions LOGS are: call the raw path instead\n` +
        `  (f fj GET /repos/<owner>/<repo>/actions/runs/<run_id>/logs, see 'f fj ls runs' for the run id)`,
    );
  }
  const lines = names.map((n) => {
    const info = pm.get(n);
    return info ? `${info.method.padEnd(5)} ${n}  ${info.url}` : `${n}`;
  });
  outTo().write(lines.join("\n") + (lines.length ? "\n" : ""));
}

/**
 * ACTIONS RUN ID -- read this before hand-writing an /actions/runs/... path.
 * Three different numbers identify one run, and mixing them up looks exactly
 * like a permissions failure:
 *
 *   listActionRuns[].id        3583   what /actions/runs/{run_id} and its /logs
 *                                     child endpoint accept. THIS is the one.
 *   listActionTasks[].id       43     per-ATTEMPT row id. Not a run id.
 *   listActionTasks[].run_number 10   what the WEB UI URL shows (/runs/10).
 *
 * /repos/{o}/{r}/actions/tasks is not in the 491 generated operations by that
 * name (listActionTasks is, and it is the same endpoint), and its `id` is the
 * trap: feeding it to /actions/runs/{run_id} returns
 *   {"message":"resource does not exist"}
 * with no status code (the SDK gives none), which reads as "your token cannot
 * read Actions" when it only means "wrong number". Resolve the id with
 * `f fj call listActionRuns owner=... repo=...` and use .id.
 *
 * Logs: GET /repos/{owner}/{repo}/actions/runs/{run_id}/logs returns a ZIP
 * (one <job>-<jobid>-attempt-N.log per job), not text. Per-job
 * /jobs/{id}/logs does NOT exist on this instance -- 404. There is no named
 * endpoint for logs at all, so it must be a raw GET.
 * */

// ---- actions (runs / joblogs) ----
//
// The run ids that appear in these commands are the listActionRuns[].id
// values (e.g. 3583). The web UI's /actions/runs/10 uses run_number (a
// different counter); /actions/tasks ids are per-attempt row ids. Only
// the former work with /actions/runs/{run_id}.

async function actionsBase(flagUrl) {
  const base = resolveBaseUrl(flagUrl);
  if (!base) err("no base url (not in a git clone; pass --url https://host or set fj.defaultHost)");
  return apiUrl(base);
}

async function actionsClient(flagUrl, flagToken, credsApi, opts) {
  const base = resolveBaseUrl(flagUrl);
  if (!base) err("no base url (not in a git clone; pass --url)");
  const tok = await resolveToken(flagToken, base, credsApi, opts);
  needToken(tok);
  await sdk();
  // A raw-path client: the actions endpoints we need (run listing, run detail,
  // run jobs, run logs) take the repo as ownerName/repoName in their declared
  // parameters, but the named SDK fns bind the TEMPLATE names {owner}/{repo},
  // so passing ownerName=... through splitParams leaves the braces unfilled
  // and Forgejo 404s looking up a user literally named "{owner}".
  return makeClient(apiUrl(base), tok.token);
}

function parseKvPairs(tokens) {
  const out = {};
  for (const t of tokens) {
    const eq = t.indexOf("=");
    if (eq <= 0) continue;
    const k = t.slice(0, eq);
    let v = t.slice(eq + 1);
    if (v !== "" && /^[[{\d-]|^(true|false|null)$/.test(v)) {
      try { v = JSON.parse(v); } catch { /* keep as string */ }
    }
    out[k] = v;
  }
  return out;
}

function parseRepoPath(p) {
  const m = p.match(/^\/repos\/([^/]+)\/([^/]+)\/?(.*)$/);
  if (!m) err(`expected /repos/<owner>/<repo>[/...] or <owner>/<repo>[/...]`);
  return { owner: m[1], repo: m[2], rest: m[3] || null };
}

function repoPathFromCwd() {
  // <owner>/<repo> from the git origin of the current directory.
  try {
    const out = execSync("git remote get-url origin", { encoding: "utf8", stdio: ["pipe", "pipe", "pipe"] }).trim();
    if (!out) err("no git origin in current directory; pass <owner>/<repo>");
    // https://host/owner/repo(.git) or [user@]host:owner/repo(.git)
    const m = out.match(/[:/]([^/:\s]+)\/([^/:\s]+?)(?:\.git)?$/);
    if (!m) err(`cannot parse owner/repo from git origin: ${out}`);
    return `${m[1]}/${m[2]}`;
  } catch {
    err("no git origin in current directory; pass <owner>/<repo>");
  }
}

function repoPathArg(rest) {
  // Explicit --repo value wins, else the first bare owner/repo token, else
  // the git origin of the current directory. Tokens with '=' or '-' are
  // key=value pairs or flags and are never candidates.
  const i = rest.indexOf("--repo");
  if (i !== -1) {
    const v = rest[i + 1];
    // A missing value used to fall into `return undefined` (the `!v ||` test), so the
    // caller saw the generic `expected /repos/<owner>/<repo>` from parseRepoPath --
    // which reads as "you gave me a bad repo" when --repo simply had nothing after it.
    if (!v) err("--repo needs <owner>/<repo>");
    if (v.includes("/")) return v;
    err(`--repo needs <owner>/<repo>, got '${v}'`);
  }
  const p = rest.find((t) => !t.startsWith("-") && !t.includes("=") && t !== "newest" && !/^\d+$/.test(t) && t.includes("/"));
  return p ? p : repoPathFromCwd();
}

function runLine(r) {
  const sha = String(r.commit_sha || "").slice(0, 8);
  const ref = r.prettyref || r.head_branch || "";
  const concl = r.conclusion || r.status || "";
  const dur = r.duration ? ` ${Math.round(r.duration / 60000000000)}m` : "";
  const id = r.id != null ? r.id : "?";
  return `${id}\t${concl.padEnd(10)}\t${r.event || "".padEnd(14)}\t${sha}\t${ref}${dur}`;
}

async function cmdActionsRuns(sub, rest, flagUrl, flagToken, credsApi, opts) {
  // The subcommand is settled BEFORE anything is delegated: cmdJoblogs reports a
  // failure by RETURNING 1, and a usage check after the delegation would swallow that
  // return and fall through to a second error.
  if (sub !== "runs" && sub !== "run" && sub !== "joblogs")
    err("usage: f fj runs [newest|<run_id>] [--repo <owner>/<repo>] [--watch] [--joblogs] | f fj runs <run_id> --joblogs [--job <name>] [grep]");
  // The tokens go to the log command AS THEY STAND -- including the `--joblogs` token
  // and the run id, both of which logCmdArgs ignores rather than removing. Rewriting
  // the list on the way in was how `runs` came to disagree with `joblogs` about which
  // token was the id.
  if (rest.includes("--joblogs") || sub === "joblogs") return cmdJoblogs(rest, flagUrl, flagToken, credsApi, opts);

  const repoPath = repoPathArg(rest);
  const { owner, repo } = parseRepoPath("/repos/" + repoPath);
  const client = await actionsClient(flagUrl, flagToken, credsApi, opts);
  await sdk();

  const idArg = rest.find((t) => /^\d+$/.test(t));
  const newest = rest.includes("newest") || !idArg;

  if (!newest) {
    const rRes = await client.get({ url: `/repos/${owner}/${repo}/actions/runs/${idArg}`, throwOnError: false });
    if (rRes?.error) return finish(rRes);
    const r = rRes.data;
    const jobsRes = await client.get({ url: `/repos/${owner}/${repo}/actions/runs/${idArg}/jobs`, throwOnError: false });
    if (jobsRes?.error && jobsRes.data?.message) {
      errTo().write("  (jobs: " + jobsRes.data.message + ")\n");
    } else {
      for (const j of jobsRes?.data || []) {
        outTo().write(`  job ${j.id}\t${(j.status || "").padEnd(10)}\t${j.name}\n`);
      }
    }
    return outTo().write(runLine(r) + "\n");
  }

  const fetchLatest = async () => {
    const res = await client.get({ url: `/repos/${owner}/${repo}/actions/runs`, query: { limit: 10 }, throwOnError: false });
    if (res?.error) return finish(res);
    return res.data?.workflow_runs || [];
  };

  if (rest.includes("--watch")) {
    const seen = new Set();
    // eslint-disable-next-line no-constant-condition
    while (true) {
      const runs = await fetchLatest();
      for (const r of runs) {
        if (seen.has(r.id)) continue;
        seen.add(r.id);
        outTo().write(runLine(r) + "\n");
      }
      await new Promise((r) => setTimeout(r, 20000));
    }
  }

  const runs = await fetchLatest();
  for (const r of runs) {
    try { outTo().write(runLine(r) + "\n"); } catch { break; } // EPIPE: consumer (e.g. head) went away
  }
}

// The flags `runs <id> --joblogs` / `joblogs` accept, each taking one value.
const LOG_FLAGS = ["--job", "--out", "--repo"];
// Bounds for the log ZIP. A run's whole archive on this instance is a few MB, so these
// sit far above any real payload: only a corrupt or hostile archive reaches them, and
// this command runs inside `f`, not in a sandbox of its own.
const MAX_LOG_ZIP = 256 * 1048576; // 256 MB of downloaded archive
const MAX_LOG_ENTRY = 64 * 1048576; // 64 MB unpacked per job log
const JOBLOGS_USAGE =
  "usage: f fj joblogs <run_id> [<owner>/<repo>] [grep] [--job <name|substring>] [--out <dir>] [--repo <owner>/<repo>]";

/** Split a log command's tokens into its flags, its repo and its grep pattern.
 *
 *  Everything the log commands need is decided in this ONE pass, because the fault this
 *  replaces came from two readers taking the same token list and disagreeing about what
 *  a token meant. The code it replaces built a set of "known" VALUES and filtered the
 *  list by membership:
 *
 *    const known = new Set([idArg, "--job", jobFilter, "--out", outDir]);
 *    const grep = rest.filter((t) => !known.has(t)).join(" ");
 *
 *  `--repo` was not in that set, so a trailing `--repo <owner>/<repo>` was joined into
 *  the PATTERN. Measured on run 19253 of kensand.net/nucleotide:
 *
 *    $ f fj runs 19253 --joblogs "FAIL" --repo kensand.net/nucleotide
 *    no lines matching /FAIL --repo kensand.net/nucleotide/
 *    $ f fj runs 19253 --joblogs "FAIL"    # same run, repo from git origin
 *    <267 matching lines, including the failing vitest block>
 *
 *  The repo was still honoured (repoPathArg read --repo independently), so the only
 *  symptom was a grep that could never match: a log full of failures answered "no lines
 *  matching", which is exactly what a CI triage reads as "this log is clean".
 *  Value-matching has a second, quieter fault -- a token that merely EQUALS a flag value
 *  (pattern `build` beside `--job build`) vanished from the pattern too, and the grep
 *  then matched every line in the log.
 *
 *  Four more rules fall out of doing it in one pass, each with a test:
 *    * a number is the run id and never a pattern word, and a SECOND number is an error
 *      rather than half of a pattern;
 *    * a flag's value can never become the repo -- that was shape (a), where repoPathArg
 *      took the first bare token containing "/", i.e. the pattern;
 *    * `--joblogs` is the switch that selected this command, not an argument of it,
 *      because `runs <id> --joblogs ...` arrives here with the token still in the list;
 *    * an unrecognised flag is an error, not a pattern word: silently grepping for
 *      `--frobnicate` is the same class of fault that hid the original.
 */
function logCmdArgs(rest) {
  const flags = { id: null, job: null, out: null, repo: null };
  const pattern = [];
  for (let i = 0; i < rest.length; i++) {
    const t = rest[i];
    if (LOG_FLAGS.includes(t)) {
      const v = rest[++i];
      if (v === undefined || v.startsWith("--")) err(`${t} needs a value`);
      if (t === "--job") flags.job = v;
      else if (t === "--out") flags.out = v;
      else flags.repo = v;
      continue;
    }
    if (t === "--joblogs") continue;
    if (t.startsWith("--")) err(`unknown flag '${t}'. ${JOBLOGS_USAGE}`);
    if (t === "newest") {
      if (flags.id !== null) err(`more than one run id: '${flags.id}' and '${t}'. ${JOBLOGS_USAGE}`);
      flags.id = t;
      continue;
    }
    if (flags.id === null && /^\d+$/.test(t)) {
      flags.id = t;
      continue;
    }
    if (/^\d+$/.test(t)) err(`more than one run id: '${flags.id}' and '${t}'. ${JOBLOGS_USAGE}`);
    pattern.push(t);
  }
  if (!flags.id) err(JOBLOGS_USAGE);
  // `f fj joblogs <run_id> <owner>/<repo> [grep]` -- the positional form the usage text
  // has always advertised. With TWO words left, the first is the repo and the rest are
  // the pattern. With ONE word, that word is the PATTERN: a log command with neither a
  // pattern nor --out has nothing to do, and "nothing to do" is the truthful refusal, so
  // a lone word must not be eaten as a repo on the way to it.
  let repoPos = null;
  if (!flags.repo && pattern.length >= 2 && pattern[0].includes("/")) {
    repoPos = pattern.shift();
  }
  return { ...flags, repo: flags.repo ?? repoPos, pattern, grep: pattern.join(" ") };
}

/** A --repo value must be <owner>/<repo>, and the complaint must name --repo. Letting a
 *  non-path through to parseRepoPath produced
 *  `f: expected /repos/<owner>/<repo>[/...]`, which tells the caller their repo path is
 *  wrong when the actual problem is the value they put after --repo. */
function requireRepoPath(v) {
  if (!v.includes("/")) err(`--repo needs <owner>/<repo>, got '${v}'`);
  return v;
}

/** Unpack the ZIP that GET .../actions/runs/{id}/logs returns: one
 *  <job>-<jobid>-attempt-N.log entry per job, stored or deflated, walked out of the
 *  central directory.
 *
 *  Returns the entries, or null after PRINTING why it failed. It prints rather than
 *  throwing because a log command has already written its own `f: ` lines by then, and
 *  core would print a thrown message a second time, after the report. */
function readLogZip(buf) {
  const zlibMod = _zlib();
  if (buf.length > MAX_LOG_ZIP) {
    errLine(
      `log download is ${(buf.length / 1048576).toFixed(1)} MB, over the ${MAX_LOG_ZIP / 1048576} MB limit` +
        ` (narrow it with --job)`,
    );
    return null;
  }
  const end = buf.indexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06]));
  if (end < 0) {
    errLine("log download is not a zip archive");
    return null;
  }
  const cdOff = buf.readUInt32LE(end + 16);
  const files = {};
  let p = cdOff;
  while (p + 46 <= buf.length && buf.readUInt32LE(p) === 0x02014b50) {
    const method = buf.readUInt16LE(p + 10);
    const cSize = buf.readUInt32LE(p + 20);
    const nLen = buf.readUInt16LE(p + 28);
    const xLen = buf.readUInt16LE(p + 30);
    const cLen = buf.readUInt16LE(p + 32);
    const lOff = buf.readUInt32LE(p + 42);
    const name = buf.toString("utf8", p + 46, p + 46 + nLen);
    const nlLen = buf.readUInt16LE(lOff + 26);
    const xlLen = buf.readUInt16LE(lOff + 28);
    const dStart = lOff + 30 + nlLen + xlLen;
    const raw = buf.subarray(dStart, dStart + cSize);
    if (cSize > MAX_LOG_ENTRY) {
      errLine(`log entry ${name} claims ${cSize} bytes, over the ${MAX_LOG_ENTRY} byte per-entry limit`);
      return null;
    }
    files[name] = method === 0 ? raw : zlibMod.inflateRawSync(raw);
    p += 46 + nLen + xLen + cLen;
  }
  return files;
}

/* node:zlib, synchronously, so the reader above stays a plain function.
 * createRequire is ESM's own spelling of require: no new dependency. */
const _require = _createRequire(import.meta.url);
function _zlib() {
  return _require("node:zlib");
}

async function cmdJoblogs(rest, flagUrl, flagToken, credsApi, opts) {
  // f fj joblogs <run_id> [<owner>/<repo>] [grep] [--job <n>] [--out dir] [--repo o/r]
  //
  // Failures from here on report with errLine() and RETURN 1 rather than throwing: the
  // command prints its hits as it goes, and core prints a thrown message after
  // everything the uck wrote, which would bury the failures just found under a second
  // copy of the error. N15 allows exactly this shape.
  const { id: idArg, job: jobFilter, out: outDir, repo: repoFlag, grep } = logCmdArgs(rest);
  if (!grep && !outDir) {
    errLine("nothing to do: pass a grep pattern and/or --out <dir> to keep the raw logs");
    return 1;
  }

  // The repo, the id and the pattern all come out of logCmdArgs, so no token can be
  // read as two things. null means neither --repo nor a positional was given, and the
  // git origin of the current directory decides -- which is what made this command
  // usable at all before --repo existed.
  const repoPath = repoFlag === null ? repoPathFromCwd() : requireRepoPath(repoFlag);
  const { owner, repo } = parseRepoPath("/repos/" + repoPath);
  const client = await actionsClient(flagUrl, flagToken, credsApi, opts);

  // `newest` is a selector, not an id: resolve it against the repo first.
  let runId = idArg;
  if (runId === "newest") {
    const latest = await client.get({
      url: `/repos/${owner}/${repo}/actions/runs`,
      query: { limit: 1 },
      throwOnError: false,
    });
    const top = latest?.data?.workflow_runs?.[0];
    if (!top || top.id === undefined) {
      errLine(`no runs found for ${owner}/${repo}`);
      return 1;
    }
    runId = String(top.id);
  }

  const res = await client.get({
    url: `/repos/${owner}/${repo}/actions/runs/${runId}/logs`,
    responseType: "arraybuffer",
    throwOnError: false,
  });
  if (res?.error) {
    const msg = res.error?.response?.data?.message || res.error?.message || "request failed";
    errLine(`log download failed: ${msg} (need read access to repo actions)`);
    return 1;
  }
  const files = readLogZip(Buffer.from(res?.data ?? Buffer.alloc(0)));
  if (!files) return 1;
  const names = Object.keys(files);
  if (!names.length) {
    errLine("log zip is empty");
    return 1;
  }

  const jobFiles = jobFilter ? names.filter((n) => n.toLowerCase().includes(jobFilter.toLowerCase())) : names;
  if (jobFilter && !jobFiles.length) {
    errTo().write("matching jobs: " + names.join(" | ") + "\n");
    errLine(`no log matches --job '${jobFilter}'`);
    return 1;
  }

  if (outDir) {
    fs.mkdirSync(outDir, { recursive: true });
    for (const n of jobFiles) {
      fs.writeFileSync(path.join(outDir, n), files[n]);
      outTo().write(`saved ${n} -> ${path.join(outDir, n)}\n`);
    }
  }

  if (grep) {
    let re;
    try { re = new RegExp(grep, "i"); } catch { re = new RegExp(grep.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "i"); }
    let hits = 0;
    for (const n of jobFiles) {
      const text = files[n].toString("utf8");
      text.split("\n").forEach((line, i) => {
        if (re.test(line)) {
          hits++;
          outTo().write(`${n}:${i + 1}:${line}\n`);
        }
      });
    }
    if (!hits) errLine(`no lines matching /${grep}/`);
  }
}

async function cmdCall(name, params, rawUrl, rawMethod, credsApi, opts = {}) {
  const base = resolveBaseUrl(null);
  if (!base) err("no base url (not in a git clone; pass --url https://host or set fj.defaultHost)");
  const tok = await resolveToken(null, base, credsApi, opts);
  const url = apiUrl(base);
  await sdk();
  const client = await makeClient(url, needToken(tok));

  if (rawMethod) {
    // raw passthrough: client.<method>({ url: path, query/body, throwOnError:false })
    // A caller-supplied path is already resolved, so there is no template here.
    const { path: _ignore, query, body } = splitParams(params, null);
    const method = rawMethod.toLowerCase();
    const res = await client[method]({ url: rawUrl, query, body, throwOnError: false });
    return finish(res);
  }

  const fn = _sdk[name];
  if (typeof fn !== "function") err(`unknown endpoint '${name}'. Try: f fj ls ${name}`);
  // Look up this endpoint's path template so path/query split by real name.
  const pm = await buildPathMap();
  const urlTemplate = pm.get(name)?.url || null;
  const { path, query, body } = splitParams(params, urlTemplate);
  const res = await fn({ client, path, query, body, throwOnError: false });
  return finish(res);
}

function finish(res) {
  if (res && res.error) {
    const e = res.error;
    // This SDK discards the status code: on error, `response` is an empty object
    // and the only fields are {message, url}. Everything below is therefore
    // keyed on message text and on whether data came back, NOT on status.
    //
    // A 204 needs no special case, because the SDK does not report it as an
    // error at all: measured against this instance, GET .../pulls/21/merge (a
    // merged PR) yields {error: false, data: ""} and the unmerged one yields
    // {error: true, message: "The target couldn't be found."}. An earlier
    // revision of this function carried a `status >= 200 && < 300` guard for
    // exactly that case; it could never fire, since `status` is always undefined
    // here. Verified by deleting the guard: the merged check still passed. It is
    // gone rather than commented, because a guard that cannot execute is worse
    // than none -- it advertises protection for a case that is actually handled
    // one branch up, by the `res.error` test itself.
    const msg = e.response?.data?.message || e.message || e.code || "request failed";
    err(`API error ${msg}`.trim());
  }
  out(res?.data !== undefined ? res.data : res);
}

// ---- entry ----
import { fileURLToPath as _f2p } from "node:url";
const _here = path.dirname(_f2p(import.meta.url));

export function register(_ctx) {
  return {
    name: "fj",
    skills: [{ name: "f-fj", path: path.join(_here, "SKILL.md") }],
    desc: "Forgejo/Gitea API via @llamaduck/forgejo-ts (ls/call/<METHOD> <path>); base from git origin, token from creds",
    run: async (_argv, args, ctx) => {
      const _ = args._ ?? [];
      // pull out global flags
      let flagUrl = null;
      let flagToken = null;
      // Opt-in only. The default is a fast failure (see resolveToken); --wait
      // restores blocking so a long-running job can park until a human sets the
      // cred elsewhere. --timeout sets that window; 0 makes --wait a no-op.
      let waitSec = 0;
      const pos = [];
      for (let i = 0; i < _.length; i++) {
        const a = _[i];
        if (a === "--url") { flagUrl = _[++i]; continue; }
        if (a === "--token") { flagToken = _[++i]; continue; }
        if (a === "--wait") {
          // Accepts a bare --wait (block up to 300s) or --wait 600. A value is
          // only consumed if it is a number, so `f fj --wait push` does not eat
          // the subcommand as a timeout.
          const nxt = Number(_[i + 1]);
          waitSec = Number.isFinite(nxt) && nxt > 0 ? (_[++i], nxt) : 300;
          continue;
        }
        if (a === "--timeout") { waitSec = Number(_[++i]); continue; } // deprecated alias
        pos.push(a);
      }
      const [cmd, ...rest] = pos;
      const opts = { waitMs: waitSec * 1000 };
      // A caller (core, or an in-process test) may hand over the streams to write to.
      // Core does not, so production keeps process.stdout / process.stderr.
      setStreamSink(ctx && ctx.stdout ? { stdout: ctx.stdout, stderr: ctx.stderr } : null);
      // The single interface into the credential store. Everything below goes
      // through it; fj holds no lockfile reader, no socket client and no copy of
      // creds' locked/missing wording.
      const credsApi = (ctx && ctx.registry && ctx.registry.creds && ctx.registry.creds.credsApi) || null;
      _credsApiRef = credsApi;

      if (!cmd || cmd === "help" || cmd === "--help" || cmd === "-h") return usage();

      if (cmd === "ls") {
        return cmdLs(rest.join(" "));
      }

      if (cmd === "urls") {
        const base = resolveBaseUrl(flagUrl);
        // Diagnostic: an absent token IS this command's answer, so it must not
        // error the way an API call would. It still goes through the same token
        // resolution as every other command — including the creds-uck fallback
        // that revives a configured permanent unlock — because the whole point
        // of `urls` is to report the state truthfully. It used to pass credsApi
        // = null "because it never waits", which made it print `(none: locked)`
        // for a permanently unlocked box while `f fj whoami` worked fine two
        // commands later. Waiting is governed by opts.waitMs, not by withholding
        // the api; --wait is explicitly ignored here.
        const tok = await resolveToken(flagToken, base, credsApi, { waitMs: 0 });
        out({
          base: base ?? "(none)",
          api: apiUrl(base),
          // Same helper that produced the token describes it, so this line cannot
          // disagree with `f creds status` about the store's state.
          token: tok.token
            ? `${credsHintFor(tok, tok.host)} (len ${String(tok.token).length})`
            : `(none: ${tok.reason ?? "unknown"} \u2014 ${credsHintFor(tok, tok.host).split("\n")[0]})`,
        });
        return;
      }

      if (cmd === "version") {
        const base = resolveBaseUrl(flagUrl);
        if (!base) err("no base url (not in a git clone, no --url/FORGEJO_URL, no fj.defaultHost)");
        const client = await makeClient(apiUrl(base), (await resolveToken(flagToken, base, credsApi, opts)).token);
        await sdk();
        const fn = _sdk.getVersion;
        const res = await fn({ client, throwOnError: false });
        return finish(res);
      }

      if (cmd === "whoami") {
        const base = resolveBaseUrl(flagUrl);
        if (!base) err("no base url (not in a git clone; pass --url)");
        const tok = await resolveToken(flagToken, base, credsApi, opts);
        if (!tok.token) return needToken(tok);
        const client = await makeClient(apiUrl(base), tok.token);
        await sdk();
        const res = await _sdk.userGetCurrent({ client, throwOnError: false });
        return finish(res);
      }

      if (cmd === "runs" || cmd === "joblogs") {
        return cmdActionsRuns(cmd, rest, flagUrl, flagToken, credsApi, opts);
      }

      if (cmd === "pr") {
        const [sub, ...prRest] = rest;
        return cmdPr(sub, prRest, flagUrl, flagToken, credsApi, opts);
      }

      if (cmd === "call") {
        const name = rest[0];
        if (!name) err("call requires an endpoint name. Try: f fj ls <query>");
        // json param: a {...} token, -f file, or repeated key=value pairs.
        let params = {};
        const fi = rest.indexOf("-f");
        if (fi !== -1) {
          const file = rest[fi + 1];
          if (!file) err("-f requires a file path");
          let raw;
          try {
            raw = fs.readFileSync(file, "utf8");
          } catch (e) {
            err("cannot read " + file + ": " + e.message);
          }
          try {
            params = JSON.parse(raw);
          } catch (e) {
            err("" + file + " is not valid JSON: " + e.message);
          }
          params = ensureJsonObject(params, file);
          rest.splice(fi, 2);
        } else {
          const maybeJson = rest[1];
          if (maybeJson && maybeJson.trim().startsWith("{")) {
            params = ensureJsonObject(parseJsonArg(maybeJson), "json arg");
          } else {
            // key=value pairs. The usage string has always advertised
            // `call <name> [json = {key:val,...}]`, and `f fj ls` prints
            // templates like /repos/{owner}/{repo}, so a caller naturally types
            // `call repoGet ownerName=x repoName=y`. That form was never
            // implemented: params stayed {} and the call went out with its
            // {owner}/{repo} braces unsubstituted, which surfaced as the opaque
            // `GetUserByName` rather than "you passed no parameters".
            //
            // Values are JSON-parsed so numbers/bools/nested bodies work
            // (`index=3`, `merged=true`, `body={...}`); a value that is not
            // valid JSON is kept as the literal string, which is what `head=main`
            // needs (JSON.parse would otherwise reject it, not coerce it).
            for (const tok of rest.slice(1)) {
              const eq = tok.indexOf("=");
              if (eq <= 0) continue; // not key=value; ignore, like before
              const k = tok.slice(0, eq);
              const raw = tok.slice(eq + 1);
              let v = raw;
              if (raw !== "" && /^[[{\d-]|^(true|false|null)$/.test(raw)) {
                try { v = JSON.parse(raw); } catch { /* keep as string */ }
              }
              params[k] = v;
            }
          }
        }
        const res = await cmdCall(name, params, null, null, credsApi, opts);
        return res;
      }

      // raw passthrough: <METHOD> <path> [json]
      const method = cmd.toUpperCase();
      if (/^(GET|POST|PUT|PATCH|DELETE|HEAD|OPTIONS)$/.test(method)) {
        const rawUrl = rest[0];
        if (!rawUrl) err(`${method} requires a path, e.g. ${method} /repos/kensand.net/fcli-ucks`);
        let params = {};
        const maybeJson = rest[1];
        if (maybeJson && maybeJson.trim().startsWith("{")) params = parseJsonArg(maybeJson);
        return cmdCall(null, params, rawUrl.startsWith("/") ? rawUrl : "/" + rawUrl, method, credsApi, opts);
      }

      usage();
    },
  };
}

export default { register };
