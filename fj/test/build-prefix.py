"""Build the PRE-FIX uck for the red/green proof.

Source of truth is `git show HEAD:fj/index.js` -- the file as it shipped before this
fix. Two things are added, and nothing else:

  1. the ctx stream seam (outTo/errTo + setStreamSink, copied from the fixed file) so
     the SAME in-process harness can read this code at all;
  2. that seam wired into run() and used by every write EXCEPT err()'s own line, which
     stays `process.stderr.write(...)` + `process.exit(1)` because that exit is one of
     the things under test.

Everything measured stays exactly as shipped: err() prints and exits; cmdJoblogs builds
its grep by filtering "known" VALUES, so a trailing `--repo <o>/<r>` is joined into the
pattern; repoPathArg runs over the whole argv and returns undefined for a `--repo` with
no value.

Written into fj/, next to index.js, because the uck resolves its SDK from a node_modules
next to its own file. Anywhere else and every case dies on `Cannot find module
.../node_modules/@llamaduck/forgejo-ts/...`, which makes each one "fail" for the wrong
reason -- a vacuous RED. That is exactly how the first version of this builder wasted a
run, so the location is checked below rather than assumed.

Generated, never committed (see .gitignore): a hand-copied "before" file drifts from what
actually shipped, and a RED against a drift is not a RED. test/red-green.sh builds it and
points FJ_UNDER_TEST at it.
"""
import io
import os
import subprocess

here = os.path.dirname(os.path.abspath(__file__))
fj_dir = os.path.dirname(here)  # this file is fj/test/
repo = os.path.dirname(fj_dir)
head = subprocess.run(
    ["git", "show", "HEAD:fj/index.js"],
    cwd=repo, capture_output=True, text=True, check=True,
).stdout
s = head

# ---- 1. the seam ----------------------------------------------------------
old_err = '''function err(msg) {
  process.stderr.write("f: " + msg + "\\n");
  process.exit(1);
}'''
assert s.count(old_err) == 1, "HEAD's err() not found"

old_out = '''// ---- output ----
function out(o) {
  if (o == null) return;
  if (typeof o === "string") { process.stdout.write(o.endsWith("\\n") ? o : o + "\\n"); return; }
  process.stdout.write(JSON.stringify(o, null, 2) + "\\n");
}'''
new_out = '''// ---- output ----
// The stream seam, copied from the fixed file so the SAME harness can read this pre-fix
// code in-process. It is the only functional addition; err() below keeps its
// process.stderr.write + process.exit, because that exit is one of the behaviours under
// test (see fj/test/joblogs-exit.test.mjs).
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

function out(o) {
  if (o == null) return;
  const w = outTo();
  if (typeof o === "string") { w.write(o.endsWith("\\n") ? o : o + "\\n"); return; }
  w.write(JSON.stringify(o, null, 2) + "\\n");
}'''
assert s.count(old_out) == 1, "HEAD's out() not found"
s = s.replace(old_out, new_out)

# ---- 2. every OTHER write goes through the seam; err()'s does not ----------
err_line = '  process.stderr.write("f: " + msg + "\\n");'
out_lines = []
n = 0
for ln in s.split("\n"):
    if ln == err_line:
        out_lines.append(ln)
        continue
    if "process.stdout.write(" in ln or "process.stderr.write(" in ln:
        ln = ln.replace("process.stdout.write(", "outTo().write(").replace("process.stderr.write(", "errTo().write(")
        n += 1
    out_lines.append(ln)
s = "\n".join(out_lines)
print("stream writes routed through the seam:", n)

# ---- 3. run() honours an injected pair ------------------------------------
old_run = '''      const [cmd, ...rest] = pos;
      const opts = { waitMs: waitSec * 1000 };'''
assert s.count(old_run) == 1, "run() anchor not found"
s = s.replace(old_run, old_run + '''
      setStreamSink(ctx && ctx.stdout ? { stdout: ctx.stdout, stderr: ctx.stderr } : null);''')

out_path = os.path.join(fj_dir, "prefix.js")
io.open(out_path, "w", encoding="utf-8").write(s)

checks = [
    ("pre-fix err(): process.exit(1) x1", s.count("process.exit(1)") == 1),
    ("pre-fix err(): writes to process.stderr", err_line in s),
    ("value-matching grep present", "const known = new Set" in s),
    ("logCmdArgs absent", "function logCmdArgs" not in s),
    ("repoPathArg over the whole argv", "const repoPath = repoPathArg(rest);" in s),
    ("stream seam present", "function outTo()" in s),
    # The check that would have caught the wasted run: the SDK must resolve from where
    # this file was just written.
    ("SDK resolvable from this location", os.path.isdir(os.path.join(fj_dir, "node_modules", "@llamaduck"))),
    # It must PARSE: a broken "before" file fails every test for the wrong reason.
    ("parses", subprocess.run(["node", "--check", out_path], capture_output=True).returncode == 0),
]
print("built " + out_path)
for name, ok in checks:
    print(f"  {name} ... {'yes' if ok else 'NO'}")
if not all(ok for _, ok in checks):
    raise SystemExit("the pre-fix build is not what this file claims -- fix the builder")
