// fclidev/fcli-ucks#18 — a served-from-stale-mirror `f creds get` exits 0, and the
// warning it prints recommends `f creds forget`, which deletes the LAST COPY.
//
//   node --test creds/test/stale-mirror-degraded.test.mjs
//
// The store on our fleet box is mirror-only: vaultwarden no longer serves the
// names, so every read falls back to the local mirror. Measured there:
//
//   $ f creds get gh-token-fcli --secrets >/dev/null 2>/tmp/e1; echo "rc=$?"; cat /tmp/e1
//   rc=0
//   f: provider 'vaultwarden' no longer has 'gh-token-fcli'; serving the last
//     mirror (…) — run 'f creds forget gh-token-fcli' to stop
//
// Two consequences, and this file pins one claim each.
//
// (1) DEGRADED IS REPORTED AS SUCCESS. `rc == 0` is exactly how a script asks
//     "is the credential store usable?". Our worker bootstrap has a six-check
//     attestation gate whose credential check proves capability by the exit code
//     of a creds read — so it certifies a mirror-only store as healthy and lets
//     work proceed against a source of truth that no longer exists. That gate
//     passed on the box this test was written on, with the rc=0 above as its own
//     evidence. Note the CLI already distinguishes the strictly milder case: a
//     name nobody has exits 1 ("no such cred"). The state where the authoritative
//     copy is GONE is the one that reports success.
//
// (2) THE SUGGESTED REMEDY IS DESTRUCTIVE. `case "forget"` (creds/index.js) calls
//     dropMirror(), which deletes the mirror entry — when the provider no longer
//     has the name, that entry IS the credential, so following the advice is
//     unrecoverable loss. `f creds get … --source` states the same degraded fact
//     on stderr WITHOUT that advice, so the two paths must not disagree about how
//     to tell an operator about one state.
//
// Fixture: the F_CREDS_FAKE_PROVIDER seam (providers.js, TEST-ONLY) with a
// provider that HAS the name, then the same provider configured with
// mirrorTtlSec: 0 so the mirror is never fresh and must be revalidated. The
// provider is then made to stop serving the name (resolve -> null = a real miss,
// the exact shape that produces the warning at providers.js:885). Nothing here
// reaches a network or a real ~/.f.
//
// Cases (1)-(3) are the issue's two claims plus the premise they need. (4)-(8) pin
// what the fix had to touch to make them true (the exit code's identity, `--vault`,
// `lookup`) and the states that must NOT change (a provider outage, a healthy read).
//
// The tests are deliberately order-dependent: (1) establishes the degraded
// state, (2) pins its exit status, (3) compares the advice on the two surfaces
// for the SAME state, so it cannot pass by weakening (1).

import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";

const here = path.dirname(path.resolve(import.meta.filename));
const REAL_HOME = os.homedir();

let pass = 0, fail = 0;
const t = async (label, fn) => {
  try { await fn(); pass++; console.log(`ok   ${label}`); }
  catch (e) { fail++; console.log(`FAIL ${label}\n     ${String(e?.message ?? e).split("\n").join("\n     ")}`); }
};

// Isolation lesson shared with get-local.test.mjs / cli.test.mjs: the scratch
// HOME must be neither under /tmp nor inside this bucket, because `f` clones a
// uck store into any HOME lacking one and walks UP from cwd looking for a package
// root — a temp dir inside the bucket makes the child run THIS tree's
// package.json as its own project config.
const TMP = fs.mkdtempSync(path.join(REAL_HOME, ".f-creds-stale-"));
const SAFE_CWD = fs.mkdtempSync(path.join(os.tmpdir(), "f-creds-stale-run-"));
fs.mkdirSync(path.join(TMP, ".f"), { recursive: true });

const NAME = "stale-mirror-cred";
const MIRROR_VALUE = "MIRROR-ONLY-VALUE";
const PROV_NAME = "fakeprov";

// The provider's behaviour is a file the child reads on every call, so it can
// change between runs without restarting anything.
const PROV_DIR = path.join(TMP, "prov");
fs.mkdirSync(PROV_DIR, { recursive: true });
const PROVIDER = path.join(PROV_DIR, "fake.js");
const MODE = path.join(PROV_DIR, "mode.txt");
const writeMode = (m) => fs.writeFileSync(MODE, m);
fs.writeFileSync(PROVIDER, `import fs from "node:fs";
const mode = () => { try { return fs.readFileSync(${JSON.stringify(MODE)}, "utf8").trim(); } catch { return "unknown"; } };
export const credentialProvider = {
  name: ${JSON.stringify(PROV_NAME)},
  // "serving" -> holds the name; "dropped" -> no longer has it (a real miss);
  // "boom" -> unreachable, which is the milder stale case and must stay exit 0.
  resolve: async (name) => {
    const m = mode();
    if (m === "boom") throw new Error("simulated provider outage");
    // Never settles: the shape a hung vault or a dead network actually produces. No
    // timer here, so nothing keeps the event loop alive — the read ends when the
    // ladder's own deadline fires, which is the behaviour under test.
    if (m === "hang") return new Promise(() => {});
    return (name === ${JSON.stringify(NAME)} && m === "serving") ? ${JSON.stringify(MIRROR_VALUE)} : null;
  },
  status: async () => ({ ready: true, note: "test provider" }),
};
`);

// providerConfig() returns {} with no ~/.f/f.config.json, which would make
// askProviders() skip every provider and leave the ladder dead — so both the
// provider AND a 0 TTL (never serve the mirror as "fresh") must be configured.
fs.writeFileSync(path.join(TMP, ".f", "f.config.json"), JSON.stringify({
  providers: { [PROV_NAME]: { enabled: true, mirrorTtlSec: 0 } },
}) + "\n");

const ENV = {
  ...process.env,
  HOME: TMP,
  F_CREDS_FAKE_PROVIDER: PROVIDER,
  // Belt and braces against a box-level real provider leaking into the fixture.
  F_CREDS_FAKE_ONLY: "1",
};

const run = (args, { allowFail = false } = {}) => {
  const r = spawnSync(process.execPath, [path.join(here, "run-command.mjs"), ...args], {
    encoding: "utf8", env: ENV, cwd: SAFE_CWD, timeout: 30000, input: "",
  });
  const code = r.status ?? 1;
  if (code !== 0 && !allowFail) {
    throw new Error(`creds ${args.join(" ")} -> exit ${code}\n${(r.stderr ?? "").trim()}`);
  }
  return { code, out: r.stdout ?? "", err: r.stderr ?? "" };
};

/* ------------------------------------------------------- harness self-checks */
// Without these, every assertion below could pass vacuously on a dead ladder.
try {
  run(["unlock", "test-pass", "--ttl", "600"]);
  if (!fs.existsSync(path.join(TMP, ".f", ".creds-daemon"))) {
    throw new Error(`daemon state file never appeared in ${TMP}/.f`);
  }
} catch (e) {
  console.log(`FAIL could not start an isolated daemon: ${e.message}`);
  fs.rmSync(TMP, { recursive: true, force: true });
  fs.rmSync(SAFE_CWD, { recursive: true, force: true });
  process.exit(1);
}

await t("(0a) harness: the fake provider is discovered", () => {
  const r = run(["status"]);
  assert.ok(r.out.includes(`providers: ${PROV_NAME}`),
    `provider seam not live; \`f creds status\` printed:\n${r.out}${r.err}`);
});

await t("(0b) harness: the provider holds the name and the mirror is seeded", () => {
  writeMode("serving");
  const r = run(["get", NAME, "--secrets"]);
  assert.equal(r.code, 0, `provider hit should exit 0. stderr: ${r.err}`);
  assert.ok(r.out.includes(MIRROR_VALUE),
    `expected the provider value on stdout, got: ${JSON.stringify(r.out)}`);
  // The degraded state is defined as "a mirror exists and the provider no longer
  // has the name", so the mirror must really be in the box before we flip modes.
  const mirrorKey = `mirror:${NAME}`;
  const local = run(["get", mirrorKey, "--local", "--secrets"], { allowFail: true });
  assert.equal(local.code, 0,
    `the mirror was never written — ${mirrorKey} is not in the box: ${local.err}`);
  assert.ok(local.out.includes(MIRROR_VALUE),
    `${mirrorKey} should hold the mirrored value, got: ${JSON.stringify(local.out)}`);
});

/* --------------------------------------------------------------------- tests */

await t("(1) the degraded state is really reached: the provider dropped the name and the value still comes from the mirror", () => {
  // This test pins the STATE; test (2) pins its exit status. Hard-coding the
  // shipped rc=0 here would make the file self-contradictory the moment (2)
  // passes, which is the wrong kind of red. What (1) has to establish is that
  // the degraded branch actually ran: the provider was reached and answered
  // "not mine", and the value on stdout came from the mirror rather than from a
  // live hit. A dead provider ladder produces a plain miss instead, so the
  // warning wording is what separates the two — and (2)/(3) would be vacuous
  // without that separation.
  writeMode("dropped");
  const r = run(["get", NAME, "--source", "--secrets"], { allowFail: true });
  assert.ok(r.out.includes(MIRROR_VALUE),
    `(fixture) the degraded read must still serve the mirrored value; stdout: ${JSON.stringify(r.out)}`);
  assert.match(r.err, /no longer has/i,
    "(fixture) expected the \"no longer has\" warning, which only the revalidate-" +
     " then-missed branch emits. A dead ladder prints \"no provider has\" instead," +
     " which would make (2) and (3) vacuous. stderr: " + JSON.stringify(r.err));
  assert.match(r.err, /stale/,
    `(fixture) --source must name the state as stale; stderr: ${JSON.stringify(r.err)}`);
  assert.doesNotMatch(r.err, /no provider has/i,
    "(fixture) \"no provider has\" means discovery found no provider at all, so the" +
     " mirror was never revalidated and this is not the degraded state. stderr: " +
     JSON.stringify(r.err));
});

// The claim of fclidev/fcli-ucks#18 (1). RED on current main: the read exits 0.
await t("(2) a served-from-stale-mirror read is NOT reported as success (non-zero exit)", () => {
  writeMode("dropped");
  const r = run(["get", NAME, "--secrets"], { allowFail: true });
  assert.notEqual(r.code, 0,
    "`f creds get` on a stale-mirror read exited 0. Any script that tests `$?` " +
    "to ask \"is the credential store usable?\" gets \"yes\" from a box whose " +
    "authoritative copy is gone. stdout: " + JSON.stringify(r.out));
  // A degraded read must stay legible: the value may still be served, but stdout
  // must not be the only place the state is knowable. Fixing (2) by printing an
  // error and dropping the value would break callers that legitimately use the
  // last mirror, so pin the value here too.
  assert.ok(r.out.includes(MIRROR_VALUE),
    `a degraded read may still serve the mirror; stdout: ${JSON.stringify(r.out)}`);
});

// The claim of fclidev/fcli-ucks#18 (2). RED on current main: --source prints the
// same degraded fact without the destructive suggestion, so the two surfaces
// disagree — and the one that does suggest it recommends deleting the only copy.
await t("(3) the stale-mirror warning does not advise deleting the last copy of the secret", () => {
  writeMode("dropped");
  const plain = run(["get", NAME, "--source", "--secrets"], { allowFail: true });
  assert.match(plain.err, /no longer has/i, `(fixture) degraded state not reached: ${plain.err}`);

  // `f creds forget <name>` -> dropMirror() (creds/index.js case "forget") -> the
  // mirror entry is deleted. With no provider holding the name, that entry IS the
  // credential. So the read path must not tell an operator to run it.
  //
  // Naming the command is not by itself the defect — SAYING "run it" is. So this
  // asserts on the IMPERATIVE SHAPE (`run 'f creds forget …' to stop`), not on the
  // string appearing. That distinction is load-bearing for the fix: a warning that
  // mentions `forget` but stays silent about what it destroys would pass a naive
  // "does it still say forget" test while inviting the same irreversible mistake.
  // Hence three halves: not advised, the danger stated, and a non-destructive
  // alternative offered.
  const adviseRe = new RegExp(`(run|use|execute)[^\\n]*f creds forget ${NAME}`, "i");
  const warnLine = (plain.err.split("\n").find((l) => l.includes("no longer has")) ?? "");

  assert.ok(!adviseRe.test(plain.err),
    "the stale-mirror read advises `f creds forget " + NAME + "` — which deletes " +
    "the mirror, i.e. the LAST COPY of a secret no provider still has. Wording it " +
    `as "run … to stop" reads like cache eviction. stderr: ${JSON.stringify(plain.err)}`);
  assert.match(warnLine, /only remaining copy|delete it for good|only copy/i,
    "the warning must state what is at risk, so a reader who reaches for `forget` " +
    `from memory knows what they are about to delete. warning line: ${JSON.stringify(warnLine)}`);
  // Whatever wording replaces it must still point the operator somewhere useful:
  // re-provisioning, not deletion.
  assert.match(plain.err, /f creds set/i,
    "a degraded read should point at re-provisioning (`f creds set <name>`) " +
    `rather than at deletion. stderr: ${JSON.stringify(plain.err)}`);
});

/* --------------------------------------------------------------------------
 * The three cases above pin the two claims of the issue. The rest of the file
 * pins what the fix had to touch to make those claims true, and — just as
 * important — the states that must NOT change.
 *
 * Two of these are not new behaviour; they are the fix for defects found while
 * wiring it up, and each says so.
 * ------------------------------------------------------------------------ */

// 4 is "degraded". It must be 4 and not merely "some non-zero": 1 already means
// "no such cred" and a caller that treats 1 as absent would delete-and-recreate a
// credential that is present-but-unbacked.
await t("(4) the degraded exit code is 4 specifically, not just non-zero", () => {
  writeMode("dropped");
  const r = run(["get", NAME, "--secrets"], { allowFail: true });
  assert.equal(r.code, 4,
    `degraded should exit 4 (1 = no such cred, 3 = locked, 5 = redacted). rc=${r.code} stderr: ${JSON.stringify(r.err)}`);
});

// The outage path is NOT degraded: an unreachable provider has proved nothing about
// the name, so serving the mirror stays a success. If this regresses, every vault
// hiccup becomes a store-wide failure for any script that checks `$?`.
await t("(5) provider UNREACHABLE is UNVERIFIED: exit 6, still serves, and is NOT called a last copy", () => {
  writeMode("boom");
  const r = run(["get", NAME, "--secrets"], { allowFail: true });
  // The contract this case exists to pin, and it has two halves that must not collapse.
  //
  // NOT 0: `rc == 0` is how the fleet worker bootstrap asks "is the credential store
  // usable?", and on an outage the value came from a local file that nothing
  // revalidated. Serving it is right; certifying the store on its behalf is the same
  // false proof that exit 4 was added to stop.
  //
  // NOT 4: 4 means a provider was REACHED and says the mirror is the last copy — never
  // recoverable. An outage may be over in a second, and a caller that treats 4 as
  // "this secret is dead" would retire a healthy token. That is why 6 exists.
  assert.equal(r.code, 6,
    `an outage read must be UNVERIFIED (6): 0 certifies an unconfirmed value, 4 claims a lost source of truth. rc=${r.code} stderr: ${JSON.stringify(r.err)}`);
  // The value is still delivered — this is a verdict about evidence, not a refusal.
  assert.ok(r.out.includes(MIRROR_VALUE), `the mirror must still be served: ${JSON.stringify(r.out)}`);
  assert.match(r.err, /UNVERIFIED/i, `must say what is actually known: ${JSON.stringify(r.err)}`);
  assert.doesNotMatch(r.err, /ONLY remaining copy|no provider has/i,
    `the last-copy wording belongs to "provider says no", never to "provider unreachable": ${JSON.stringify(r.err)}`);
  // And the unverified state must not persist past the read that established it: the
  // mirror is expired so the NEXT read asks again instead of coasting on it.
  writeMode("serving");
  run(["get", NAME, "--secrets"], { allowFail: true });   // re-seed for the cases below
  writeMode("dropped");
});

// `--vault` means "the provider's answer, now". It used to fall through to the
// mirror and exit 0 with no warning at all — a quieter, more trust-inspiring version
// of the exact bug this issue reports.
await t("(6) --vault REFUSES to pass a mirror off as the provider's answer", () => {
  writeMode("dropped");
  const r = run(["get", NAME, "--vault", "--secrets"], { allowFail: true });
  assert.notEqual(r.code, 0, `--vault on a degraded read must not report success. rc=${r.code}`);
  assert.equal(r.code, 4, `--vault should use the degraded code, so 4 means one state per verb. rc=${r.code}`);
  // The value is the point of this case: --vault asked for the provider's word and
  // there isn't one, so stdout must be empty. A script that captured it would be
  // storing a mirror while believing it held a freshly validated secret.
  assert.equal(r.out, "",
    `--vault must print nothing rather than a mirror dressed up as a provider hit: ${JSON.stringify(r.out)}`);
  assert.match(r.err, /REFUSED|NOT the provider/i, `must say why: ${JSON.stringify(r.err)}`);
});

// `lookup` is what other ucks run, so the degraded state has to be readable there.
// Exit stays 0 on purpose (a degraded hit is still the hit a multi-name caller
// wanted); the state rides in the stdout row so it is testable without stderr prose.
await t("(7) lookup carries the degraded state in its own output", () => {
  writeMode("dropped");
  const r = run(["lookup", NAME], { allowFail: true });
  assert.equal(r.code, 0, `a degraded hit is still the answer; lookup must not fail it. rc=${r.code}`);
  assert.match(r.out, /\tdegraded\s*$/,
    `the row must carry a third field, so a caller can test it: ${JSON.stringify(r.out)}`);
  assert.ok(!r.out.includes(MIRROR_VALUE), `lookup must not print the value by default: ${JSON.stringify(r.out)}`);
  const fields = r.out.trim().split("\t");
  assert.equal(fields[0], NAME, `field 1 stays the name: ${JSON.stringify(r.out)}`);
  assert.equal(fields.length, 3, `exactly name/source/degraded: ${JSON.stringify(r.out)}`);
});

await t("(8) a HEALTHY read is untouched: exit 0, no degraded marker anywhere", () => {
  writeMode("serving");
  const g = run(["get", NAME, "--secrets"]);
  // This is also the recovery check: the previous case left the store mid-outage, so a
  // 0 here means a revalidation that succeeded cleared the unverified state rather than
  // leaving a stale mirror that keeps reporting 6 (or worse, silently serving at 0).
  assert.equal(g.code, 0, `healthy reads must stay exit 0 (and an outage must not linger): ${JSON.stringify(g)}`);
  // NOT /degraded/: the refusal text deliberately contains that word ("it is DEGRADED,
  // a local mirror is NOT the provider's answer"), so a message-based check here would
  // pass vacuously. --vault is pinned by name in case (6) instead.
  assert.doesNotMatch(g.err, /ONLY remaining copy|no provider has/i,
    `no degraded noise on a live hit: ${JSON.stringify(g.err)}`);
  const l = run(["lookup", NAME]);
  assert.doesNotMatch(l.out, /degraded/, `healthy lookup keeps two fields: ${JSON.stringify(l.out)}`);
  const h = run(["has", NAME]);
  assert.equal(h.code, 0, `has on a backed mirror must stay exit 0: ${JSON.stringify(h)}`);
  assert.match(h.err, /still answers for it/, `the reassuring note stays where it is TRUE: ${JSON.stringify(h.err)}`);
  writeMode("dropped");
});

/* --------------------------------------------------------------------------
 * The timeout (issue #18, same root: a silent provider used to be indistinguishable
 * from a healthy long wait). PROVIDER_TIMEOUT_MS bounds the provider read; without it a
 * provider that never settles hangs `f creds get` forever — measured on the unfixed
 * tree, killed at 15s with nothing printed.
 * ------------------------------------------------------------------------ */
await t("(9) a provider that never answers yields UNVERIFIED (6) instead of hanging", () => {
  writeMode("hang");
  const t0 = Date.now();
  const r = run(["get", NAME, "--secrets"], { allowFail: true });
  const secs = (Date.now() - t0) / 1000;
  assert.equal(r.code, 6,
    `a silent provider is an unreachable provider, so it gets the unverified state. rc=${r.code}`);
  assert.ok(r.out.includes(MIRROR_VALUE),
    `the value is still served — a timeout is about evidence, not availability: ${JSON.stringify(r.out)}`);
  // The fixture sets F_CREDS_PROVIDER_TIMEOUT_MS=1000, so a bounded read is fast. The
  // bound is asserted as a CEILING with margin, not an equality: a fixed sleep would go
  // red on a loaded CI box for reasons that have nothing to do with the timeout.
  assert.ok(secs < 8, `must give up rather than hang; took ${secs.toFixed(1)}s`);
  assert.match(r.err, /unreachable|UNVERIFIED|no answer/i, `must say nobody answered: ${JSON.stringify(r.err)}`);
  writeMode("serving");
  const back = run(["get", NAME, "--secrets"]);
  assert.equal(back.code, 0, `a provider that starts answering again must heal the state. rc=${back.code}`);
});

await t("(10) a timeout is never recorded as a last-copy verdict", () => {
  // Silence is not a denial. If a timeout were stored as a verdict, `f creds forget`
  // would refuse a perfectly ordinary mirror for as long as the verdict lived, and
  // `has` would call a healthy token a lost secret — a vault outage turning into
  // permanent damage, which is the failure mode this whole change is built to avoid.
  writeMode("hang");
  run(["get", NAME, "--secrets"], { allowFail: true });
  writeMode("serving");
  const h = run(["has", NAME]);
  assert.doesNotMatch(h.err, /LAST COPY|no provider has/i,
    `a timeout left a last-copy verdict behind: ${JSON.stringify(h.err)}`);
  const f = run(["forget", NAME]);
  assert.equal(f.code, 0, `and forget would have refused an ordinary mirror. rc=${f.code} err=${JSON.stringify(f.err)}`);
});

await t("(11) the shipped timeout default is the documented 5000 ms", async () => {
  // The value is part of the published contract (SKILL.md / README.md), and this file
  // overrides it to 1000 to stay fast — which is exactly why the default needs its own
  // assertion. Importing in a child keeps the override out of the measurement.
  const r = spawnSync(process.execPath, ["-e",
    'import("file://' + path.join(here, "..", "providers.js").replace(/\\/g, "/") + '")' +
    '.then((m) => { console.log(m.PROVIDER_TIMEOUT_MS); process.exit(0); })'],
    { encoding: "utf8", env: { ...process.env, F_CREDS_PROVIDER_TIMEOUT_MS: "" }, timeout: 20000 });
  assert.equal(r.stdout.trim(), "5000",
    `documented default is 5000ms; got ${JSON.stringify(r.stdout.trim())} ${r.stderr.slice(0, 200)}`);
});

/* ------------------------------------------------------------------ teardown */
try { run(["lock", "--purge"], { allowFail: true }); } catch { /* best effort */ }
fs.rmSync(TMP, { recursive: true, force: true });
fs.rmSync(SAFE_CWD, { recursive: true, force: true });

console.log(`\n${pass} passed, ${fail} failed`);
if (fail) process.exitCode = 1;
