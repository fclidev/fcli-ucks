/**
 * The uck reports a failed log command with `f: <what>` on stderr and exit 1 —
 * printed by the uck itself, in that one line, with the hits it found still in
 * front of it.
 *
 * This goes through a CHILD PROCESS on purpose. The in-process suite cannot
 * assert the exit code (there is only one process per file), and a report that
 * says "exit 1" without having seen one is the kind of claim that hides a
 * `process.exit(0)` on a failure path — the failure mode CONTRACT.md N15 calls
 * out by name. So: the child gets a URL no server can answer, the command must
 * fail, and both halves of the promise are read out of the child.
 *
 *   node --test fj/test/joblogs-exit.test.mjs
 *
 * Offline: the base URL points at 127.0.0.1 on a port nothing listens on, and
 * FORGEJO_TOKEN is a dummy so the uck never touches the credential store.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
// FJ_UNDER_TEST points at another copy of the uck (see test/red-green.sh);
// unset -- the normal case, and what CI runs -- it is this uck.
const UCK = process.env.FJ_UNDER_TEST
  ? path.resolve(process.env.FJ_UNDER_TEST)
  : path.join(HERE, "..", "index.js");

/**
 * Drive the uck the way core does, in a CHILD: same entry point, same exit code,
 * and the real stdout/stderr are the evidence — which is the whole point of
 * running it out of process. The in-process suite cannot see an exit code (one
 * process per file) and a uck that calls process.exit() there would take the
 * runner down with it.
 */
function fjChild(argv, { url }) {
  const home = mkdtempSync(path.join(tmpdir(), "fj-exit-"));
  writeFileSync(path.join(home, "f.config.json"), "{}\n");
  const script = path.join(home, "run.mjs");
  // The same shape fcli core uses: await run(), map a numeric return onto
  // process.exitCode, print a thrown message as `f: <message>` and exit 1.
  // (fcli core src/cli.ts, the block that awaits uck.run and the catch below it.)
  writeFileSync(
    script,
    `const { register } = await import(${JSON.stringify(UCK)});\n` +
      `const a = process.argv.slice(2);\n` +
      `const u = register({ fVersion: "test", contractVersion: 2, self: "fj" });\n` +
      `try { const r = await u.run(a, { _: a }, { registry: {} });\n` +
      `  if (typeof r === "number" && r !== 0) process.exitCode = r; }\n` +
      `catch (e) { process.stderr.write("f: " + (e?.message ?? e) + "\\n"); process.exitCode = 1; }\n`,
  );
  // HOME, PATH and the base URL are all STATED. An inherited HOME would put the
  // runner's real credential store in play, and an inherited FORGEJO_URL would
  // point the command at a real instance.
  const r = spawnSync(process.execPath, [script, ...argv], {
    cwd: home,
    encoding: "utf8",
    env: {
      HOME: home,
      PATH: process.env.PATH,
      FORGEJO_URL: url,
      FORGEJO_TOKEN: "dummy-token",
    },
    timeout: 60000,
  });
  rmSync(home, { recursive: true, force: true });
  return { code: r.status, out: r.stdout ?? "", err: r.stderr ?? "", all: (r.stdout ?? "") + (r.stderr ?? "") };
}

// A port that belongs to no listener: the request fails, which is the point.
const DEAD = "http://127.0.0.1:1";

test("a failing log command exits non-zero", () => {
  const r = fjChild(["joblogs", "7", "Failed", "--repo", "fakeowner/fakerepo"], { url: DEAD });
  assert.equal(r.code, 1, `expected exit 1, got ${r.code}; output: ${JSON.stringify(r.all)}`);
  assert.match(r.err, /^f: /m, `stderr must carry the f: line: ${JSON.stringify(r.err)}`);
  assert.match(r.err, /log download failed/, JSON.stringify(r.all));
  // One line, not the doubled `f: f: ...` that a printed-then-thrown error makes.
  assert.doesNotMatch(r.err, /^f: f: /m, `the message must not be printed twice: ${JSON.stringify(r.err)}`);
});

test("the 'nothing to do' refusal exits non-zero and says why", () => {
  const r = fjChild(["joblogs", "7"], { url: DEAD });
  assert.equal(r.code, 1, `expected exit 1, got ${r.code}; output: ${JSON.stringify(r.all)}`);
  assert.match(r.err, /nothing to do/, JSON.stringify(r.all));
  assert.doesNotMatch(r.err, /^f: f: /m, "printed once");
});

test("a bad flag order is refused before any request, exit non-zero", () => {
  const r = fjChild(["joblogs", "7", "Failed", "--frobnicate"], { url: DEAD });
  assert.equal(r.code, 1, `expected exit 1, got ${r.code}; output: ${JSON.stringify(r.all)}`);
  assert.match(r.err, /unknown flag/, JSON.stringify(r.all));
});

test("bare `f fj joblogs` prints usage and exits non-zero", () => {
  const r = fjChild(["joblogs"], { url: DEAD });
  assert.equal(r.code, 1, `expected exit 1, got ${r.code}; output: ${JSON.stringify(r.all)}`);
  assert.match(r.err, /usage:/, JSON.stringify(r.all));
});
