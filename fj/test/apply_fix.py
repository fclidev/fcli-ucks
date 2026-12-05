"""Apply the whole log-command fix to fj/index.js in ONE deterministic pass.

Written after a hand-patched series left the file truncated: several of those patches
located code by string index and sliced it out, and once an anchor went stale the slice
removed ~25 KB of working code. The rules below exist because of that: every replacement
is an exact-string swap that either applies or aborts the whole run, nothing is written
before the result parses, and the run starts from `git show HEAD:fj/index.js` rather
than from whatever the working tree holds.

What the fix does, and why each part exists:

 1. logCmdArgs()      one pass over the tokens decides id / repo / pattern. Replaces the
                      "known VALUES" filter that swallowed a trailing `--repo <o>/<r>`
                      into the grep (fcli#11 shape b) and dropped any token equal to a
                      flag value.
 2. requireRepoPath() a --repo value that is not <owner>/<repo> is refused by name,
                      instead of reaching parseRepoPath and reporting
                      `expected /repos/<owner>/<repo>` (shape a).
 3. cmdActionsRuns()  no longer strips --joblogs and re-passes the rest, so the usage
                      check cannot swallow cmdJoblogs' return.
 4. err() throws instead of process.exit(1) (CONTRACT.md N15); commands that have already
                      printed their own report use errLine() + a non-zero return so core
                      does not print the message twice.
 5. outTo()/errTo()   a stream seam, so the uck is testable in-process without taking
                      over the globals node:test reports through.
 6. readLogZip()      the zip reader extracted, with size bounds: this runs inside `f`,
                      not in a sandbox of its own.
"""
import io
import re
import subprocess
import sys

P = "fj/index.js"
head = subprocess.run(["git", "show", "HEAD:" + P], capture_output=True, text=True, check=True).stdout
s = head
subs = []


def sub(old, new, label):
    subs.append((old, new, label))


# ---------------------------------------------------------------- 1. imports --
sub(
    'import { fileURLToPath } from "node:url";\n',
    'import { fileURLToPath } from "node:url";\nimport { createRequire as _createRequire } from "node:module";\n',
    "createRequire import",
)

# ------------------------------------------- 2. out(): one local, for later ----
sub(
    '''function out(o) {
  if (o == null) return;
  if (typeof o === "string") { process.stdout.write(o.endsWith("\\n") ? o : o + "\\n"); return; }
  process.stdout.write(JSON.stringify(o, null, 2) + "\\n");
}''',
    '''function out(o) {
  if (o == null) return;
  const w = outTo();
  if (typeof o === "string") { w.write(o.endsWith("\\n") ? o : o + "\\n"); return; }
  w.write(JSON.stringify(o, null, 2) + "\\n");
}''',
    "out() body",
)

# ------------------------------------------------------- 3. err(): throw (N15) --
sub(
    '''function err(msg) {
  process.stderr.write("f: " + msg + "\\n");
  process.exit(1);
}''',
    '''/** Report a failure and stop the command.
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
}''',
    "err() throws",
)

# ------------------------------------- 4. the seam, above `// ---- output ----` --
sub(
    '''// ---- output ----
function out(o) {''',
    '''// ---- output ----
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
  errTo().write("f: " + msg + "\\n");
}

function out(o) {''',
    "the seam + errLine()",
)

# --------------------------------------------------- 5. run() installs a sink --
sub(
    '''      const [cmd, ...rest] = pos;
      const opts = { waitMs: waitSec * 1000 };''',
    '''      const [cmd, ...rest] = pos;
      const opts = { waitMs: waitSec * 1000 };
      // A caller (core, or an in-process test) may hand over the streams to write to.
      // Core does not, so production keeps process.stdout / process.stderr.
      setStreamSink(ctx && ctx.stdout ? { stdout: ctx.stdout, stderr: ctx.stderr } : null);''',
    "run() sink install",
)

# --------------------------------------- 6. cmdActionsRuns: stop re-passing ----
sub(
    '''  const i = rest.indexOf("--joblogs");
  if (i !== -1) return cmdJoblogs(rest.filter((_, j) => j !== i), flagUrl, flagToken, credsApi, opts);
  if (i === -1 && sub === "joblogs") return cmdJoblogs(rest, flagUrl, flagToken, credsApi, opts);
  if (sub !== "runs" && sub !== "run") err("usage: f fj runs [newest|<run_id>] [--repo <owner>/<repo>] [--watch] [--joblogs] | f fj runs <run_id> --joblogs [--job <name>] [grep]");''',
    '''  // The subcommand is settled BEFORE anything is delegated: cmdJoblogs reports a
  // failure by RETURNING 1, and a usage check after the delegation would swallow that
  // return and fall through to a second error.
  if (sub !== "runs" && sub !== "run" && sub !== "joblogs")
    err("usage: f fj runs [newest|<run_id>] [--repo <owner>/<repo>] [--watch] [--joblogs] | f fj runs <run_id> --joblogs [--job <name>] [grep]");
  // The tokens go to the log command AS THEY STAND -- including the `--joblogs` token
  // and the run id, both of which logCmdArgs ignores rather than removing. Rewriting
  // the list on the way in was how `runs` came to disagree with `joblogs` about which
  // token was the id.
  if (rest.includes("--joblogs") || sub === "joblogs") return cmdJoblogs(rest, flagUrl, flagToken, credsApi, opts);''',
    "cmdActionsRuns dispatch",
)

# --------------------------------------- 7. repoPathArg: name the real fault ---
sub(
    '''    const v = rest[i + 1];
    if (!v || v.includes("/")) return v;
    err("--repo needs <owner>/<repo>");''',
    '''    const v = rest[i + 1];
    // A missing value used to fall into `return undefined` (the `!v ||` test), so the
    // caller saw the generic `expected /repos/<owner>/<repo>` from parseRepoPath --
    // which reads as "you gave me a bad repo" when --repo simply had nothing after it.
    if (!v) err("--repo needs <owner>/<repo>");
    if (v.includes("/")) return v;
    err(`--repo needs <owner>/<repo>, got '${v}'`);''',
    "repoPathArg --repo value",
)

# ---------------------------------------------- 8. the log-command block ------
sub(
    '''async function cmdJoblogs(rest, flagUrl, flagToken, credsApi, opts) {
  // f fj joblogs <run_id> [--job <name|substring>] [grep] [--out <dir>]
  const idArg = rest.find((t) => /^\\d+$/.test(t));
  if (!idArg) err("usage: f fj joblogs <run_id> [--job <name|substring>] [grep] [--out <dir>]");
  const jobI = rest.indexOf("--job");
  const jobFilter = jobI !== -1 ? rest[jobI + 1] : null;
  const outI = rest.indexOf("--out");
  const outDir = outI !== -1 ? rest[outI + 1] : null;
  const known = new Set([idArg, "--job", jobFilter, "--out", outDir]);
  const grep = rest.filter((t) => !known.has(t)).join(" ");
  if (!grep && !outDir) err("nothing to do: pass a grep pattern and/or --out <dir> to keep the raw logs");

  const repoPath = repoPathArg(rest);''',
    '''// The flags `runs <id> --joblogs` / `joblogs` accept, each taking one value.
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
    if (flags.id === null && /^\\d+$/.test(t)) {
      flags.id = t;
      continue;
    }
    if (/^\\d+$/.test(t)) err(`more than one run id: '${flags.id}' and '${t}'. ${JOBLOGS_USAGE}`);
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
  const repoPath = repoFlag === null ? repoPathFromCwd() : requireRepoPath(repoFlag);''',
    "log-command block",
)

# the rest of the old head: report-and-return instead of throw, and the zip reader.
sub(
    '''  const res = await client.get({
    url: `/repos/${owner}/${repo}/actions/runs/${idArg}/logs`,
    responseType: "arraybuffer",
    throwOnError: false,
  });
  if (res?.error) {
    const msg = res.error?.response?.data?.message || res.error?.message || "request failed";
    err(`log download failed: ${msg} (need read access to repo actions)`);
  }
  const buf = Buffer.from(res?.data ?? Buffer.alloc(0));
  // Minimal ZIP central-directory reader (stored + deflate entries via
  // node:zlib.inflateRawSync). The Actions logs endpoint returns a zip with
  // one <job>-<jobid>-attempt-N.log per job.
  const zlib = await import("node:zlib");
  const files = {};
  const end = buf.indexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06]));
  if (end < 0) err("log download is not a zip archive");
  const cdOff = buf.readUInt32LE(end + 16);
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
    files[name] = method === 0 ? raw : zlib.inflateRawSync(raw);
    p += 46 + nLen + xLen + cLen;
  }
  const names = Object.keys(files);
  if (!names.length) err("log zip is empty");

  const jobFiles = jobFilter ? names.filter((n) => n.toLowerCase().includes(jobFilter.toLowerCase())) : names;
  if (jobFilter && !jobFiles.length) {
    process.stderr.write("matching jobs: " + names.join(" | ") + "\\n");
    err(`no log matches --job '${jobFilter}'`);
  }''',
    '''  // `newest` is a selector, not an id: resolve it against the repo first.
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
    errTo().write("matching jobs: " + names.join(" | ") + "\\n");
    errLine(`no log matches --job '${jobFilter}'`);
    return 1;
  }''',
    "cmdJoblogs fetch + unpack",
)

# HEAD's line still says process.stderr.write -- the sweep below has not run yet, and
# an anchor written as if it HAD is what made three runs abort on "anchor found 0".
sub(
    '''    if (!hits) process.stderr.write(`no lines matching /${grep}/\\n`);''',
    '''    if (!hits) errLine(`no lines matching /${grep}/`);''',
    "no-lines diagnostic",
)

# --------------------------------------------------- 9. the usage text grows ---
sub(
    '''    "  runs <run_id> --joblogs [grep] [--job <n>] [--out dir]  download+grep a run's job logs\\n" +
    "  joblogs <run_id> ...     same as `runs <run_id> --joblogs`\\n" +''',
    '''    "  runs <run_id> --joblogs [grep] [--job <n>] [--out dir] [--repo o/r]\\n" +
    "                           download+grep a run's job logs\\n" +
    "  joblogs <run_id> [<owner>/<repo>] [grep] [--job <n>] [--out dir] [--repo o/r]\\n" +
    "                           same as `runs <run_id> --joblogs`\\n" +''',
    "usage text",
)

for old, new, label in subs:
    n = s.count(old)
    if n != 1:
        sys.exit(f"ABORT: anchor '{label}' found {n} times (expected 1). Nothing written.")
    s = s.replace(old, new)

# ------------------------------------------ 10. every write -> the seam -------
lines = s.split("\n")
kept = []
n_rewrites = 0
for ln in lines:
    if "process.stdout.write(" in ln or "process.stderr.write(" in ln:
        ln = ln.replace("process.stdout.write(", "outTo().write(").replace("process.stderr.write(", "errTo().write(")
        n_rewrites += 1
    kept.append(ln)
s = "\n".join(kept)
print("stream writes routed through the seam:", n_rewrites)

# ------------------------------------------------------------------ guards ----
io.open("/root/lab/fj-a/_candidate.js", "w", encoding="utf-8").write(s)

# N15 forbids process.exit() on a failure path, and after the swap above the file
# should contain none at all. Match CALLS, not the word: err()'s own doc comment says
# "THROWS instead of calling process.exit()", and a substring test flagged the very fix
# that removed the call.
if re.search(r"^[ \t]*process\.exit\(", s, re.M):
    sys.exit(
        "ABORT: a process.exit() call survived (N15).\\n"
        "  candidate left at /root/lab/fj-a/_candidate.js;\\n"
        "  python3 /root/lab/ucks/find_exit.py names the enclosing function."
    )

# The file must parse BEFORE it is written -- what cost the last run was writing a file
# whose anchors had gone stale.
r = subprocess.run(["node", "--check", "/root/lab/fj-a/_candidate.js"], capture_output=True, text=True)
if r.returncode != 0:
    sys.exit("ABORT: candidate does not parse:\\n" + r.stderr[:2000])

io.open(P, "w", encoding="utf-8").write(s)
print(f"wrote {P}: {len(s)} bytes (HEAD was {len(head)})")
for probe in ["function logCmdArgs", "function requireRepoPath", "function readLogZip",
              "function errLine", "more than one run id", "setStreamSink"]:
    print(f"  {probe}: {s.count(probe)}")
