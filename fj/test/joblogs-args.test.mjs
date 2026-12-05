// f fj runs/joblogs — how the log commands bind their arguments.
//
// Fault (github.com/fclidev/fcli#11), measured on a real CI run before this file
// existed. `cmdJoblogs` built its grep from every token that was not the run id,
// `--job`/value, or `--out`/value:
//
//   const known = new Set([idArg, "--job", jobFilter, "--out", outDir]);
//   const grep  = rest.filter((t) => !known.has(t)).join(" ");
//
// `--repo` and its value were not in `known`, so the pair was joined into the
// PATTERN. Observed against run 19253 of kensand.net/nucleotide, from a clone of
// that repo:
//
//   $ f fj runs 19253 --joblogs "FAIL" --repo kensand.net/nucleotide
//   no lines matching /FAIL --repo kensand.net/nucleotide/
//   $ f fj runs 19253 --joblogs "FAIL"          # same run, repo from git origin
//   <267 matching lines, including the failing vitest block>
//
// The repo was still resolved (repoPathArg read --repo independently), so the
// only symptom was a grep that could never match: a log full of failures answered
// "no lines matching", which is exactly what a CI triage reads as "this log is
// clean". Tracing a run through this fleet depends on that line being true.
//
// The same family has two more shapes, also pinned below:
//   * any token EQUAL to a flag value was dropped from the pattern, so
//     `--job build ... build` grepped for the empty string and matched everything;
//   * repoPathArg ran over the whole argv and took the first bare token
//     containing "/", so `f fj runs --repo 7 --joblogs FAIL` sent the PATTERN as
//     the repo — a request against a repo that does not exist, which also reads
//     as "no lines".
//
// OFFLINE. A throwaway HTTP server plays the instance and records the request
// each command builds, so every case asserts the argument DECISION — which repo
// was targeted, which pattern was searched — rather than a server result. The uck
// runs in-process through the entry point core uses (register(), then
// run(argv, args, ctx)). HOME and FORGEJO_URL are STATED, never inherited, so
// neither the runner's real credential store nor any real instance is in play.
//
// Output is captured through the uck's own stream seam (ctx.stdout/ctx.stderr,
// setStreamSink in ../index.js) into node:stream Writable sinks. Reassigning
// process.stdout.write instead LOOKS like it works and silently breaks the
// runner: node:test reports the whole file as one failed test with
// `error: 'test failed'`, naming no test and no reason. Measured here; it cost a
// run. The seam sees only what the uck writes through it (stream-seam.proof.mjs),
// so test/joblogs-exit.test.mjs re-runs the failure paths in a CHILD process,
// where the real streams are the evidence and the exit code can be asserted.
//
//   node --test fj/test/joblogs-args.test.mjs
//   sh fj/test/red-green.sh          # the same file against the pre-fix uck
import test from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { Writable } from "node:stream";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
// FJ_UNDER_TEST lets this SAME file run against another copy of the uck, so a RED
// can only come from the code under test and never from a second copy of the
// tests. Unset — the normal case, and what CI runs — it is this uck.
const UCK = process.env.FJ_UNDER_TEST
  ? path.resolve(process.env.FJ_UNDER_TEST)
  : path.join(HERE, "..", "index.js");

const OWNER = "fakeowner";
const REPO = "fakerepo";

class Sink extends Writable {
  constructor() {
    super();
    this.buf = "";
  }
  _write(chunk, _enc, cb) {
    this.buf += String(chunk);
    cb();
  }
  get text() {
    return this.buf;
  }
}

// A zip in the shape the Actions logs endpoint returns: stored entries, one per job.
function storedZip(files) {
  const chunks = [];
  const central = [];
  let offset = 0;
  for (const [name, text] of Object.entries(files)) {
    const nameBuf = Buffer.from(name, "utf8");
    const data = Buffer.from(text, "utf8");
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0, 8); // method 0 = stored, so no deflate needed
    local.writeUInt32LE(data.length, 18);
    local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(nameBuf.length, 26);
    chunks.push(local, nameBuf, data);

    const cen = Buffer.alloc(46);
    cen.writeUInt32LE(0x02014b50, 0);
    cen.writeUInt16LE(20, 4);
    cen.writeUInt16LE(20, 6);
    cen.writeUInt16LE(0, 8);
    cen.writeUInt32LE(data.length, 20);
    cen.writeUInt32LE(data.length, 24);
    cen.writeUInt16LE(nameBuf.length, 28);
    cen.writeUInt32LE(offset, 42);
    central.push(cen, nameBuf);
    offset += 30 + nameBuf.length + data.length;
  }
  const cd = Buffer.concat(central);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(Object.keys(files).length, 8);
  end.writeUInt16LE(Object.keys(files).length, 10);
  end.writeUInt32LE(cd.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...chunks, cd, end]);
}

// Modelled on what run 19253 actually printed: a failing test block in the build
// job, nothing interesting in the lint job.
const BUILD_LOG = [
  "2026-12-04T18:15:28Z step start",
  "2026-12-04T18:15:29Z build failed after 3 attempts",
  "2026-12-04T18:15:32Z  stderr | src/App.test.tsx > App > fails the update",
  "2026-12-04T18:15:32Z  Failed to update model: Error: boom",
  "2026-12-04T18:15:40Z  Test Summary: 2 failed, 110 passed",
].join("\n");
const LINT_LOG = "2026-12-04T18:11:00Z nothing to report\n2026-12-04T18:11:05Z build completed cleanly\n";

/** A throwaway git clone whose origin is OWNER/REPO. */
function gitClone() {
  const dir = mkdtempSync(path.join(tmpdir(), "fj-clone-"));
  execFileSync("git", ["init", "-q"], { cwd: dir, stdio: "pipe" });
  execFileSync("git", ["remote", "add", "origin", `https://example.invalid/${OWNER}/${REPO}.git`], {
    cwd: dir,
    stdio: "pipe",
  });
  return dir;
}

const CLONE = gitClone();

/* One server for the whole file, listened on before the first test runs -- see the
   module docstring for why that timing is the load-bearing part. */
const requests = [];
const server = createServer((req, res) => {
  const url = req.url || "/";
  requests.push(url);
  if (url.includes("/actions/runs/") && url.endsWith("/logs")) {
    res.writeHead(200, { "content-type": "application/zip" });
    res.end(ZIP);
    return;
  }
  res.writeHead(404, { "content-type": "application/json" });
  res.end(JSON.stringify({ errors: ["not found"] }));
});
// NOT server.unref(): the uck's HTTP client keeps sockets out of the event loop, so an
// unref'd listener leaves nothing to close and the run hangs after the last test. A
// close at 'beforeExit' releases it once the cases are done.
await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
process.once("beforeExit", () => server.close());
const INST_URL = `http://127.0.0.1:${server.address().port}`;

/**
 * One uck command, dispatched the way fcli core dispatches it. Core's rules
 * (CONTRACT.md N15; core src/cli.ts): a numeric return is the exit code, and a
 * throw becomes `f: <message>` on stderr with exit 1. Both land in `stderr`, so
 * an assertion cannot pass by examining only one channel.
 *
 * The `catch` below is load-bearing for this file, and it does not hide the bug it
 * catches. Pre-fix err() calls process.exit(1) INSIDE the test process, which kills the
 * runner and collapses the whole file into one unlabelled `not ok` -- a RED that
 * demonstrates nothing about the arguments. Catching lets each case run; the message
 * core would have printed is reconstructed below and folded into `stderr`, so the same
 * assertion is false before the fix and true after. What a catch cannot absorb -- an
 * exit code -- is exactly what test/joblogs-exit.test.mjs measures in a child process,
 * where the pre-fix exit kills only the child.
 */
async function fj(argv, { cwd = CLONE } = {}) {
  const home = mkdtempSync(path.join(tmpdir(), "fj-joblogs-"));
  // An empty project config in the throwaway HOME: the uck walks up from cwd
  // looking for fj.defaultHost and must not find a real instance on the way.
  writeFileSync(path.join(home, "f.config.json"), "{}\n");
  const so = new Sink();
  const se = new Sink();
  const savedEnv = { ...process.env };
  const savedCwd = process.cwd();
  process.env.HOME = home;
  process.env.FORGEJO_URL = INST_URL;
  process.env.FORGEJO_TOKEN = "dummy-token";
  if (cwd) process.chdir(cwd);
  let exitCode = 0;
  let thrown = null;
  const since = requests.length;
  try {
    const { register } = await import(UCK);
    const u = register({ fVersion: "test", contractVersion: 2, self: "fj" });
    const result = await u.run(argv, { _: argv }, { registry: {}, stdout: so, stderr: se });
    if (typeof result === "number" && result !== 0) exitCode = result;
  } catch (e) {
    thrown = e instanceof Error ? e.message : String(e);
    exitCode = 1;
  } finally {
    if (cwd) process.chdir(savedCwd);
    for (const k of Object.keys(process.env)) delete process.env[k];
    Object.assign(process.env, savedEnv);
    rmSync(home, { recursive: true, force: true });
  }
  const printed = thrown === null ? "" : `f: ${thrown}\n`;
  const stdout = so.text;
  const stderr = se.text + printed;
  const reqs = requests.slice(since).filter((u) => u.includes("/actions/runs/"));
  return { stdout, stderr, exitCode, thrown, reqs, all: stdout + stderr };
}

const nomatch = (s) => (s.match(/no lines matching[^\n]*/i) || [""])[0];
const logReqs = (r) => r.reqs;
const logsUrl = `/api/v1/repos/${OWNER}/${REPO}/actions/runs/7/logs`;

// --------------------------------------------------------------------------
// non-vacuity: a failed command must be observable, never a silent success
// --------------------------------------------------------------------------
test("a failing log command reports failure (throw or non-zero return)", async () => {
  const r = await fj(["joblogs"]); // no run id: guaranteed failure path
  assert.notEqual(r.exitCode, 0, `a failed command must not report success: ${JSON.stringify(r.all)}`);
  assert.match(r.stderr, /usage:/i, `expected the usage error, got ${JSON.stringify(r.all)}`);
});

// --------------------------------------------------------------------------
// shape (b): a trailing --repo is consumed AS the pattern
// --------------------------------------------------------------------------
test("--repo after the pattern: the pattern stays the pattern", async () => {
  const r = await fj(["runs", "7", "--joblogs", "Failed", "--repo", `${OWNER}/${REPO}`]);
  assert.match(
    r.stdout,
    /Failed to update model/,
    `the failing line must be found and printed; got ${JSON.stringify(r.all)}`,
  );
  assert.doesNotMatch(r.all, /no lines matching/, `the run HAS matching lines; it said: ${JSON.stringify(nomatch(r.all))}`);
  assert.deepEqual(logReqs(r), [logsUrl], "the request must target --repo's repo — a wrong repo also reads as 'no lines'");
  assert.equal(r.exitCode, 0);
});

test("--repo after the pattern: a no-match names only the pattern", async () => {
  const r = await fj(["runs", "7", "--joblogs", "NOSUCHPATTERN", "--repo", `${OWNER}/${REPO}`]);
  assert.match(r.stderr, /no lines matching/i, `expected a no-match message, got ${JSON.stringify(r.all)}`);
  const msg = nomatch(r.stderr);
  assert.match(msg, /NOSUCHPATTERN/, `the message must name the pattern searched: ${JSON.stringify(msg)}`);
  assert.doesNotMatch(msg, /--repo/, `the message must not contain the flag: ${JSON.stringify(msg)}`);
  assert.doesNotMatch(msg, /fakeowner\/fakerepo/, `the message must not contain the repo slot: ${JSON.stringify(msg)}`);
  assert.deepEqual(logReqs(r), [logsUrl]);
});

test("`f fj joblogs` (subcommand form) binds --repo the same way", async () => {
  const r = await fj(["joblogs", "7", "Failed", "--repo", `${OWNER}/${REPO}`]);
  assert.match(r.stdout, /Failed to update model/, JSON.stringify(r.all));
  assert.deepEqual(logReqs(r), [logsUrl]);
});

// --------------------------------------------------------------------------
// shape (a): the pattern lands in the repo slot
// --------------------------------------------------------------------------
test("--repo before the run id: a bad --repo value fails, it does not query the pattern", async () => {
  // repoPathArg ran over the whole argv and took the first bare token
  // containing "/", so for `f fj runs --repo <pat> ...` the REPO became the
  // PATTERN: the command queried a repo that does not exist and answered
  // "no lines matching" -- an entirely wrong target dressed up as an empty log.
  // A --repo value without "/" is not a repo: say so, and ask nothing.
  const r = await fj(["runs", "--repo", "FAIL", "7", "--joblogs", "a/b"]);
  assert.notEqual(r.exitCode, 0, `must fail, not query a repo named FAIL: ${JSON.stringify(r.all)}`);
  assert.match(r.stderr, /--repo needs/i, JSON.stringify(r.all));
  assert.equal(logReqs(r).length, 0, `a bad --repo must not reach the instance: ${JSON.stringify(logReqs(r))}`);
});

test("a flag's value is never the run id", async () => {
  // `--repo 7`: 7 is a flag's VALUE, so it is not the id and not a pattern word.
  // Value-matching made it the id's twin -- the id was found by regex anywhere in the
  // list and every "known" value was then dropped from the grep, so the pattern
  // silently vanished and the command reported on a run the caller never named.
  // `--repo 7`: 7 is a flag's VALUE, so it is neither the run id nor a pattern word.
  // `--repo build` is the same fault one step on -- the value happens to equal a
  // token elsewhere in the command, which is all value-matching ever needed.
  const r = await fj(["joblogs", "7", "Failed", "--repo", "build"]);
  assert.notEqual(r.exitCode, 0, `a non-path --repo must fail, not guess: ${JSON.stringify(r.all)}`);
  assert.match(r.stderr, /--repo needs/i, `the complaint must name --repo: ${JSON.stringify(r.all)}`);
  assert.doesNotMatch(r.stderr, /expected \/repos/, "must not blame the caller's repo path");
  assert.equal(
    logReqs(r).length,
    0,
    `must not query a run chosen out of --repo's value: ${JSON.stringify(logReqs(r))}`,
  );
});

test("the run id is not swallowed by the pattern", async () => {
  // `--joblogs 7 build`: HEAD found the id by regex anywhere in the list and dropped
  // it from the grep only because "7" happened to be a known VALUE. Here the id is
  // consumed BY POSITION, so the pattern is exactly "build". Both fixture job names
  // contain "build", so with no --job the search spans both logs; what must NOT
  // happen is the id leaking in -- "7 build" matches nothing in either log.
  const r = await fj(["runs", "7", "--joblogs", "build"]);
  assert.deepEqual(logReqs(r), [logsUrl], `the id must be 7: ${JSON.stringify(logReqs(r))}`);
  assert.match(
    r.stdout,
    /build failed/,
    `the pattern must be "build", not "7 build": ${JSON.stringify(r.stdout.slice(0, 200))}`,
  );
  assert.doesNotMatch(
    r.all,
    /no lines matching/,
    `the id leaked into the pattern: ${JSON.stringify(nomatch(r.all))}`,
  );
});

test("a pattern that equals a flag value is still searched", async () => {
  // "lint" appears only in the LINT job, and --job build confines the search to
  // the build job, so this must be a no-match that NAMES the pattern. Under
  // value-matching the token was dropped, the pattern became "" and EVERY line
  // matched — including the lint job's — so this one assertion covers both
  // halves: the job filter held, and the pattern survived.
  const r = await fj(["runs", "7", "--joblogs", "lint", "--job", "build", "--repo", `${OWNER}/${REPO}`]);
  assert.doesNotMatch(
    r.stdout,
    /nothing to report/,
    `the pattern was dropped or the job filter leaked: ${JSON.stringify(r.stdout.slice(0, 200))}`,
  );
  assert.match(nomatch(r.stderr), /lint/, `the no-match must name the pattern: ${JSON.stringify(r.stderr)}`);
});

// --------------------------------------------------------------------------
// guards: the fix must not weaken what already worked
// --------------------------------------------------------------------------
test("guard: --repo before the pattern still works (it did before)", async () => {
  const r = await fj(["runs", "--repo", `${OWNER}/${REPO}`, "7", "--joblogs", "Failed"]);
  assert.match(r.stdout, /Failed to update model/, JSON.stringify(r.all));
});

test("guard: a bare <owner>/<repo> positional is still accepted", async () => {
  const r = await fj(["joblogs", "7", `${OWNER}/${REPO}`, "Failed"]);
  assert.match(r.stdout, /Failed to update model/, JSON.stringify(r.all));
  assert.deepEqual(logReqs(r), [logsUrl]);
});

test("guard: --job selects the job and --out keeps the raw log", async () => {
  const dir = mkdtempSync(path.join(tmpdir(), "fj-out-"));
  const r = await fj([
    "runs", "7", "--joblogs", "nothing-matches", "--job", "build",
    "--repo", `${OWNER}/${REPO}`, "--out", dir,
  ]);
  assert.match(r.stdout, /saved build/, `--job must select the build log: ${JSON.stringify(r.all)}`);
  assert.ok(
    r.stdout.includes(path.join(dir, "build · lint · test · e2e-1-attempt-1.log")),
    `--out must keep the raw log: ${JSON.stringify(r.stdout)}`,
  );
  assert.match(nomatch(r.stderr), /nothing-matches/, "the no-match message names the pattern");
  assert.doesNotMatch(nomatch(r.stderr), /--out|--job/, "the message never contains a flag");
});

test("guard: without --repo the repo still comes from git origin", async (t) => {
  const dir = gitClone();
  // No cwd passed: the default clone is where origin is resolved, so this IS the
  // git-origin case. A second clone would only re-state the same assertion.
  const r = await fj(["runs", "7", "--joblogs", "Failed"]);
  assert.match(r.stdout, /Failed to update model/, JSON.stringify(r.all));
  t.diagnostic(`repo from origin: ${JSON.stringify(logReqs(r))}`);
  assert.deepEqual(logReqs(r), [logsUrl]);
});

test("guard: no pattern and no --out is refused, and says what to pass", async () => {
  const r = await fj(["runs", "7", "--joblogs"]);
  assert.notEqual(r.exitCode, 0, "a refusal must not look like success");
  assert.match(r.stderr, /nothing to do/i, JSON.stringify(r.all));
  assert.equal(logReqs(r).length, 0, "a refused command must not have called the API");
});

test("guard: a missing run id is still a usage error", async () => {
  const r = await fj(["joblogs"]);
  assert.match(r.stderr, /usage:/i, JSON.stringify(r.all));
});

test("guard: --repo without a value says so, instead of blaming the repo path", async () => {
  const r = await fj(["runs", "7", "--joblogs", "Failed", "--repo"]);
  assert.match(r.stderr, /--repo needs/i, JSON.stringify(r.all));
  assert.doesNotMatch(r.stderr, /expected \/repos/, "must not report a bad repo path");
});

test("guard: a value-taking flag without its value names itself", async () => {
  const r = await fj(["runs", "7", "--joblogs", "Failed", "--job"]);
  assert.match(r.stderr, /--job needs a value/i, JSON.stringify(r.all));
});

test("guard: an unknown flag is refused, never absorbed into the pattern", async () => {
  const r = await fj(["runs", "7", "--joblogs", "Failed", "--frobnicate"]);
  assert.match(
    r.stderr,
    /unknown flag/i,
    `an unrecognised flag must fail loudly, not be joined into the grep: ${JSON.stringify(r.all)}`,
  );
  assert.equal(logReqs(r).length, 0, "a refused command must not have called the API");
});
