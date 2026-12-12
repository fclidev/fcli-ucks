// A redacted credential must never be consumable as a value.
//
//   node --test creds/test/redaction-not-a-value.test.mjs
//
// THE BUG (measured on the shipped 0.4.3, unlocked store, 2026-12-12):
//
//   f creds get gh-token            rc=0  stdout="[redacted — pass --secrets to reveal]"  (37 chars)
//   f creds get --raw gh-token      rc=0  stdout="[redacted — pass --secrets to reveal]"  (--raw ignored)
//   f creds get --secrets gh-token  rc=0  stdout="github_pat_…18wu"                        (93 chars, live PAT)
//
// Two separate defects, one root shape: a hidden secret was printed on the ANSWER
// channel with a SUCCESS exit code.
//
//   (1) `get` without `--secrets` printed a fixed 37-character prose string to
//       stdout and exited 0. Nothing distinguishes that from a real token by
//       channel or exit code, so a caller that piped it forward stored the prose
//       as a live credential (this has really happened: `f creds get X | f creds
//       set X` stored it, and every consumer then died on the em-dash, code 8212).
//   (2) `--raw` is a `lookup` flag. It was accepted globally, parsed, stored and
//       then never read by `get` — so the one spelling that promises "give me the
//       bytes" answered with the same prose and the same exit 0.
//
// THE DAMAGE that produced this file: a downstream agent read the 37-char
// placeholder, saw it was not a token, and reported a LIVE GitHub PAT as REVOKED.
// It then escalated a dead end against a perfectly healthy store. The exit code
// said 0 the whole time, so nothing in the evidence contradicted the story.
//
// THE CONTRACT THIS PINS: a redacted read is a verdict, not a value. stdout is
// EMPTY, stderr says REDACTED, and the exit code is 5 — which is not 1 (no such
// cred) and not 3 (locked). `--raw` on `get` is refused BY NAME rather than
// ignored. `--secrets` is unchanged: exit 0, value on stdout.
//
// WHY THE UNLOCKED CASE AND NOT THE LOCKED ONE: a locked store was already
// correct on this box (0 bytes on stdout, exit 1, "creds locked" on stderr,
// measured before writing a line of this). A test for THAT would pass against the
// buggy code and prove nothing. The unlocked no---secrets case is the one the
// shipped code got wrong, so it is the one that must go red on a revert.
//
// Isolation: same pattern as get-local.test.mjs — a throwaway HOME with its own
// daemon, driven through test/run-command.mjs so THIS working tree executes (a
// real `f creds` would run the installed copy, not the edit). Nothing here reads
// or writes the operator's real ~/.f.

import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath, pathToFileURL } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const CREDS = path.dirname(here);
const RUNNER = path.join(here, "run-command.mjs");
const REAL_HOME = os.homedir();

let pass = 0, fail = 0;
const t = async (label, fn) => {
  try { await fn(); pass++; console.log(`ok   ${label}`); }
  catch (e) { fail++; console.log(`FAIL ${label}\n     ${String(e?.message ?? e).split("\n").join("\n     ")}`); }
};

/* ------------------------------------------------------- isolated HOME + daemon */

// NOT under /tmp and not inside the uck dir: `f` walks UP from cwd looking for a
// package root, so a temp dir under the uck makes the child execute this tree's
// own package.json as its project config (lesson carried from cli.test.mjs).
const TMP = fs.mkdtempSync(path.join(REAL_HOME, ".f-creds-redact-"));
const SAFE_CWD = fs.mkdtempSync(path.join(os.tmpdir(), "f-creds-redact-run-"));
fs.mkdirSync(path.join(TMP, ".f"), { recursive: true });

const ENV = { ...process.env, HOME: TMP };
const NAME = "redact-probe";
// Deliberately looks like a credential, because the property under test is
// "cannot be mistaken for a value". A real PAT-shaped string also makes any leak
// obvious in the failure output.
const VALUE = "github_pat_AAAAAAAAAAAAAAAAAAAA_bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";

const run = (args, { allowFail = false } = {}) => {
  const r = spawnSync(process.execPath, [RUNNER, ...args], {
    encoding: "utf8", env: ENV, cwd: SAFE_CWD, timeout: 30000, input: "",
  });
  const code = r.status ?? 1;
  if (code !== 0 && !allowFail) {
    throw new Error(`creds ${args.join(" ")} -> exit ${code}\n${(r.stderr ?? "").trim()}`);
  }
  return { code, out: r.stdout ?? "", err: r.stderr ?? "" };
};

/**
 * Is `s` credential-shaped? This is the predicate the task asked for: a redacted
 * store must never emit ANYTHING that a caller could plausibly consume as a
 * secret. Kept broad on purpose — `[A-Za-z0-9_-]` runs of >= 20 cover ghp_/gho_/
 * github_pat_/glsa_/npm_ tokens, JWTs and base64 blobs, which is the family the
 * placeholder had to be mistaken for. The placeholder itself fails this test on
 * two counts (it contains a space, an em-dash and brackets), but the test does
 * NOT rely on that: it asserts emptiness and the value-absence directly.
 */
const SECRET_SHAPED = /^[A-Za-z0-9_\-./+=]{20,}={0,2}$/;
const looksLikeASecret = (s) => SECRET_SHAPED.test(s.trim());

/* ------------------------------------------------------ harness self-checks */
// Without these, every negative assertion below could pass for the wrong reason.

try {
  run(["unlock", "redact-pass", "--ttl", "900"]);
  if (!fs.existsSync(path.join(TMP, ".f", ".creds-daemon"))) {
    throw new Error(`daemon state file never appeared in ${TMP}/.f`);
  }
  run(["set", NAME, VALUE]);
} catch (e) {
  console.log(`FAIL could not start an isolated daemon: ${e.message}`);
  fs.rmSync(TMP, { recursive: true, force: true });
  fs.rmSync(SAFE_CWD, { recursive: true, force: true });
  process.exit(1);
}

await t("(0a) premise: the store is UNLOCKED — the bug lived in the unlocked path", () => {
  const r = run(["status"]);
  assert.ok(r.out.trim().startsWith("unlocked"), `store must be unlocked, status said: ${r.out}`);
});

await t("(0b) premise: --secrets really yields the value, so 'nothing printed' is redaction not absence", () => {
  const r = run(["get", NAME, "--secrets"]);
  assert.equal(r.code, 0);
  assert.equal(r.out.trim(), VALUE, "--secrets must still print the value");
  assert.ok(looksLikeASecret(r.out.trim()), "fixture must be credential-shaped or the test is vacuous");
});

/* ------------------------------------------------- the defect, pinned for real */

await t("(1) UNLOCKED + no --secrets: stdout is EMPTY — nothing credential-shaped at all", () => {
  const r = run(["get", NAME], { allowFail: true });
  // The strongest form of the property: not "the output is a safe string" but
  // "there is no output". A caller that does $(f creds get X) gets "", not prose.
  assert.equal(r.out, "", `stdout must be empty, got ${JSON.stringify(r.out)}`);
  assert.ok(!looksLikeASecret(r.out), `stdout must not be credential-shaped: ${JSON.stringify(r.out)}`);
  assert.ok(!r.out.includes(VALUE), "the value must never leak without --secrets");
});

await t("(2) UNLOCKED + no --secrets: exit 5 (REDACTED), and 5 is not 1/3/4", () => {
  const r = run(["get", NAME], { allowFail: true });
  assert.equal(r.code, 5, `redaction must exit 5, got ${r.code}`);
  // 1 = no such cred, 3 = locked, 4 = degraded. If a revert reuses one of those,
  // "redacted" becomes indistinguishable from the state it must not be confused
  // with — which is exactly how a live token got called revoked.
  assert.notEqual(r.code, 0, "exit 0 certifies a redacted read as a usable value");
  assert.notEqual(r.code, 1);
  assert.notEqual(r.code, 3);
  assert.notEqual(r.code, 4);
});

await t("(3) the 37-char placeholder is never printed on stdout, in any get shape", () => {
  const shapes = [
    ["get", NAME],
    ["get", NAME, "--local"],
    ["get", NAME, "--source"],
    ["get", NAME, "--no-cache"],
    ["get", NAME, "--secrets", "--source"], // --secrets: value is fine, placeholder is not
  ];
  for (const args of shapes) {
    const r = run(args, { allowFail: true });
    assert.ok(!/\[redacted/.test(r.out),
      `\`creds ${args.join(" ")}\` printed the placeholder on stdout: ${JSON.stringify(r.out)}`);
    // And the real value never appears in a non---secrets run.
    if (!args.includes("--secrets")) {
      assert.ok(!r.out.includes(VALUE), `value leaked from \`creds ${args.join(" ")}\``);
    }
  }
});

await t("(4) --raw is a lookup flag and `get --raw` REFUSES loudly instead of echoing prose", () => {
  // Pre-fix: exit 0 + the same 37-char prose as the bare command, i.e. the flag
  // that promises bytes silently returned prose. Refusing is the fix; promoting
  // --raw to a redaction override would be the wrong fix (N17: secrets need
  // --secrets), and so is ignoring it.
  const r = run(["get", "--raw", NAME], { allowFail: true });
  assert.notEqual(r.code, 0, "`get --raw` must not report success while printing nothing useful");
  assert.match(r.err, /--raw/, "must name the flag it is refusing");
  assert.match(r.err, /lookup|--secrets/, "must say where --raw belongs / what reveals the value");
  assert.equal(r.out, "", "refusal must not print a value-shaped thing on stdout");
  assert.ok(!/\[redacted/.test(r.out), "must not fall back to the placeholder");
  // Position-independent: `--raw` before or after the name is the same mistake.
  const r2 = run(["get", NAME, "--raw"], { allowFail: true });
  assert.notEqual(r2.code, 0, "`get <name> --raw` must refuse too");
  assert.match(r2.err, /--raw/);
  // `lookup --raw` must STILL work — the fix must not break the flag's real owner.
  const l = run(["lookup", NAME, "--raw"]);
  assert.equal(l.code, 0);
  assert.equal(l.out.trim(), VALUE, "lookup --raw must still yield the bytes");
});

await t("(5) redaction is explained, so exit 5 cannot be read as 'revoked'", () => {
  const r = run(["get", NAME], { allowFail: true });
  assert.match(r.err, /REDACTED/i, "stderr must name the state");
  // The exact misreading that caused the escalation: "absent" inferred from a
  // non-token string. The message has to foreclose it in the same breath.
  assert.match(r.err, /NOT missing, NOT revoked/i, "must foreclose the revoked/missing reading");
  assert.match(r.err, /--secrets/, "must say how to get the value");
  assert.match(r.err, new RegExp(`exit ${5}`), "must explain the code it is about to return");
});

await t("(6) the other emitting verbs did not regress: request confirms WITHOUT printing", () => {
  // `request` was already correct, and measured here rather than assumed: it
  // confirms on STDERR (`f: cred 'x' available (pass --secrets to print)`) and
  // leaves stdout empty, so it never had the placeholder-on-stdout defect. Pinned
  // so the fix to `get` cannot be generalised into "make every verb print a
  // placeholder", which would put the same mistake back on the answer channel.
  const r = run(["request", NAME, "--timeout", "2"]);
  assert.equal(r.code, 0);
  assert.equal(r.out, "", `request must print nothing on stdout, got ${JSON.stringify(r.out)}`);
  assert.ok(!r.out.includes(VALUE), "request must not print the value without --secrets");
  assert.ok(!/\[redacted/.test(r.out + r.err), "request must not print a placeholder anywhere");
  assert.match(r.err, /available/, `expected a confirmation on stderr, got ${JSON.stringify(r.err)}`);
  // With --secrets it prints the value on stdout — the unchanged happy path.
  const s = run(["request", NAME, "--timeout", "2", "--secrets"]);
  assert.equal(s.code, 0);
  assert.equal(s.out.trim(), VALUE);
});

await t("(7) closed pipe: no node stack, and the verdict survives the broken pipe", () => {
  // The second defect in this PR. Measured on the shipped 0.4.3:
  //
  //   (f creds status 2>/tmp/ep | head -1) >/dev/null
  //     -> unhandled 'error' event, `Error: write EPIPE`, 1061 bytes of node
  //        stack, frame `creds/index.js:1877:34` = the `providers: <name>` write
  //        in `case "status"`.
  //
  // WHICH COMMANDS, measured on 0.4.3: the ones that write TWO OR MORE lines —
  // `status` (1061 bytes), `ls` (1061), `providers` (1088). The trigger is a write
  // that lands AFTER the reader has hung up, so single-write commands (`get`,
  // `has`) never crashed. Worth stating because the original report placed this
  // "inside the auto-unlock path every `get` traverses", and `get` is precisely the
  // command that does not crash: `f creds get gh-fcli | head -1` is clean on
  // 0.4.3. The fix covers every command regardless, but the diagnosis is only
  // correct for the multi-line ones.
  //
  // WHY IT CRASHES: when stdout is a PIPE, `process.stdout` IS a `net.Socket`
  // (verified: `process.stdout instanceof net.Socket === true`). So an unhandled
  // 'error' event on it is an uncaught exception — a page of node internals on
  // stderr and rc=1. For a credential CLI that is not cosmetic: rc=1 plus a stack
  // is exactly how "the store is broken" looks, which is the same failure family
  // as the placeholder in this file.
  //
  // WHY THE TEST IS SHAPED LIKE THIS. Reproducing the crash needs a write that
  // lands AFTER the reader has hung up, and on this box only the provider rows
  // are late writes. A throwaway HOME cannot reach real provider discovery: it
  // shells out to `f providers --dump`, and `f` refuses to run as the operator
  // from a sandboxed cwd (EPERM on ~/.f), so an isolated HOME always prints
  // `providers: none` and has only ONE write — which cannot crash. So this case
  // reproduces the MECHANISM directly against this working tree, and the check is
  // a real crash check, not an absence check:
  //
  //   child A  writes to stdout, then destroys it, then writes again, and
  //            installs NO error listener. This must crash (stack + non-zero),
  //            because that is the bug. If A does not crash, this test cannot
  //            prove anything and says so by failing.
  //   child B  the same two writes, but importing THIS uck and calling run()
  //            first, so installPipeGuards() has run. Must exit clean.
  //
  // A passes and B passes => the listener is what changed, on identical writes.
  // Written to FILES, not `node -e`: nested template escaping inside a -e string is
  // how this case first failed — the child died with a SyntaxError, which read as
  // "no crash", which would have made a vacuous assertion look green. A file
  // cannot silently fail to parse, and a parse error surfaces as a loud rc!=0.
  const crashFile = path.join(TMP, "pipe-unguarded.cjs");
  const guardedFile = path.join(TMP, "pipe-guarded.mjs");
  // Three writes to a PIPE stdout, with the READER closing its end after the first
  // chunk. Two details are load-bearing, and each of them made an earlier version
  // of this case pass for the wrong reason:
  //
  //   * The child must NOT `destroy()` its own stdout. Destroying the WRITER's
  //     handle removes it, so nothing is left to fail and the child exits 0 having
  //     proven nothing. Only the READER end closes — the real
  //     `f creds status | head -1` condition: our write end is open, the pipe is at
  //     EOF, and the next flush reports EPIPE.
  //   * Both children must stay alive past the late write. A guarded process can
  //     drain its event loop before the timer fires, and then "no crash" is just
  //     "the process had already exited". A held timer makes survival a claim the
  //     process has to honour.
  const lateWrite = [
    "process.stdout.write('first\\n');",
    "setTimeout(() => {",
    "  try { process.stdout.write('second\\n'); } catch (e) { console.error('sync:' + e.code); }",
    "  setTimeout(() => {",
    "    try { process.stdout.write('third\\n'); } catch (e) { console.error('sync:' + e.code); }",
    "  }, 80);",
    "}, 40);",
    "// Hold the loop open past every write, so a clean exit is a verdict and not",
    "// the accident of a drained loop.",
    "setTimeout(() => process.exit(process.exitCode ?? 0), 400);",
    "",
  ].join("\n");
  fs.writeFileSync(crashFile, lateWrite);
  // The guarded child asks THIS module for its guard, via the real credsApi, and
  // writes nothing but the probe itself. So the difference between the two children
  // is exactly one thing: whether creds' pipe guard is installed. (Calling run()
  // instead would also route every write through the sync try/catch, which would
  // let the case pass even with the async listener removed — the sync catch cannot
  // see this EPIPE, and that is precisely why the listener exists.)
  fs.writeFileSync(
    guardedFile,
    `import { register } from ${JSON.stringify(pathToFileURL(path.join(CREDS, "index.js")).href)};\n` +
      "const uck = register({});\n" +
      "if (typeof uck.credsApi?.installPipeGuards !== 'function') {\n" +
      "  console.error('credsApi.installPipeGuards is missing');\n" +
      "  process.exit(9);\n" +
      "}\n" +
      "uck.credsApi.installPipeGuards();\n" +
      lateWrite,
  );

  /** Run `file` with a PIPE stdout; close the READER end as soon as data arrives. */
  const readThenHangUp = (file, ms = 20000) => {
    const driver = spawnSync(process.execPath, ["-e", `
      import("node:child_process").then(({ spawn }) => {
        const c = spawn(process.execPath, ${JSON.stringify([file])}, {
          env: ${JSON.stringify(ENV)}, cwd: ${JSON.stringify(SAFE_CWD)},
          stdio: ["ignore", "pipe", "pipe"],
        });
        let err = "";
        c.stdout.once("data", () => c.stdout.destroy());
        c.stderr.on("data", (d) => (err += d));
        c.on("exit", (code) => process.stdout.write(JSON.stringify({ code, err })));
      });
    `], { encoding: "utf8", timeout: ms + 15000, cwd: SAFE_CWD });
    return JSON.parse(driver.stdout || "{}");
  };

  const a = readThenHangUp(crashFile);
  const aCrashed = /EPIPE|ERR_STREAM_DESTROYED|Unhandled 'error' event/.test(a.err ?? "");
  assert.ok(aCrashed,
    "the reproduction is not reproducing: the unguarded child did not crash, so case (7) " +
    `would be vacuous. rc=${a.code} stderr=${JSON.stringify((a.err ?? "").slice(0, 400))}`);

  const b = readThenHangUp(guardedFile);
  assert.notEqual(b.code, 9, "credsApi.installPipeGuards() is not exported — nothing was guarded");
  assert.ok(!/afterWriteDispatched|Unhandled 'error' event|EPIPE/.test(b.err ?? ""),
    "creds' own pipe guard was installed and a late write to a hung-up pipe still crashed:\n" +
    (b.err ?? "").slice(0, 500));
  assert.equal(b.code, 0,
    `guarded child must exit 0 on a closed pipe, got ${b.code}; stderr: ${(b.err ?? "").slice(0, 300)}`);

  // And the real commands keep their verdict when their reader hangs up: the
  // redaction exit code must survive the broken pipe, not be replaced by a crash.
  for (const { args, want } of [
    { args: ["status"], want: 0 },
    { args: ["ls"], want: 0 },
    { args: ["get", NAME], want: 5 },
    { args: ["get", NAME, "--secrets"], want: 0 },
  ]) {
    const child = spawnSync(process.execPath, ["-e", `
      import("node:child_process").then(({ spawn }) => {
        const c = spawn(process.execPath, ${JSON.stringify([RUNNER, ...args])}, {
          env: ${JSON.stringify(ENV)}, cwd: ${JSON.stringify(SAFE_CWD)},
          stdio: ["ignore", "pipe", "pipe"],
        });
        let err = "";
        c.stdout.on("data", () => c.stdout.destroy());
        setTimeout(() => { try { c.stdout.destroy(); } catch {} }, 5);
        c.stderr.on("data", (d) => (err += d));
        c.on("exit", (code) => process.stdout.write(JSON.stringify({ code, err })));
      });
    `], { encoding: "utf8", timeout: 30000, cwd: SAFE_CWD });
    const parsed = JSON.parse(child.stdout || "{}");
    const err = parsed.err ?? "";
    assert.ok(!/afterWriteDispatched|Unhandled 'error' event|EPIPE/.test(err),
      `\`creds ${args.join(" ")}\` on a closed pipe crashed instead of exiting cleanly:\n${err.slice(0, 400)}`);
    assert.equal(parsed.code, want,
      `\`creds ${args.join(" ")}\` on a closed pipe must exit ${want}, got ${parsed.code} (stderr: ${err.slice(0, 200)})`);
  }
});

/* ------------------------------------------------------------------- cleanup */
run(["lock"], { allowFail: true });
fs.rmSync(TMP, { recursive: true, force: true });
fs.rmSync(SAFE_CWD, { recursive: true, force: true });

console.log(`\n${pass} passed, ${fail} failed`);
if (fail) process.exit(1);
