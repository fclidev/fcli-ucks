// fclidev/fcli-ucks#18, consequence 2 — the delete side.
//
//   node --test creds/test/last-copy-delete-guard.test.mjs
//
// The issue's second half is that the stale-mirror warning recommended
// `f creds forget <name>` "to stop" the noise, and in that state the mirror IS the
// credential, so following the advice destroyed the secret. Fixing the WORDING is not
// enough: the command still accepted the command. These tests pin that the delete
// verbs now (a) refuse or loudly report the one unrecoverable state, and (b) stay out
// of the way everywhere else — an over-broad guard that blocks ordinary cache eviction
// would be its own outage, so both directions are asserted.
//
// Why these live apart from stale-mirror-degraded.test.mjs: that file drives one store
// through read shapes. Deleting is destructive, so each case here needs a store whose
// history it controls, and a name whose provider verdict has already been written. Each
// case therefore builds its own store via `store()` rather than sharing one fixture.
//
// Isolation follows the bucket's rule (see get-local.test.mjs): the scratch HOME goes
// under the real home, never under /tmp and never inside this bucket, because `f` clones
// a uck store into any HOME lacking one and walks UP from cwd for a package root — a
// temp dir inside the bucket makes the child execute THIS tree's package.json.
//
// The one thing a test cannot fake: the degraded verdict is written by a real provider
// round trip. So every store here uses the TEST-ONLY F_CREDS_FAKE_PROVIDER seam and
// actually drives the provider from "holds it" to "does not have it". No network.

import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";

const here = path.dirname(path.resolve(import.meta.filename));
const RUN = path.join(here, "run-command.mjs");
const REAL_HOME = os.homedir();
const SAFE_CWD = fs.mkdtempSync(path.join(os.tmpdir(), "f-last-cwd-"));

let pass = 0, fail = 0;
const t = async (label, fn) => {
  try { await fn(); pass++; console.log(`ok   ${label}`); }
  catch (e) { fail++; console.log(`FAIL ${label}\n     ${String(e?.message ?? e).split("\n").join("\n     ")}`); }
};

/**
 * One throwaway store with one scripted provider.
 * `set("holds"|"dropped"|"boom")` flips what the provider does on the next read.
 */
function store(name, { mirrorTtlSec = 0 } = {}) {
  const dir = fs.mkdtempSync(path.join(REAL_HOME, `.f-lastcopy-${name}-`));
  fs.mkdirSync(path.join(dir, ".f"), { recursive: true });
  const mode = path.join(dir, "mode.txt");
  const prov = path.join(dir, "prov.js");
  const CRED = name;
  const VALUE = `LAST-COPY-${name}`;
  // NOTE: this file is a template. Backticks and `${}` inside the body below belong to
  // the generated provider, so prose in these comments must avoid backticks entirely.
  fs.writeFileSync(prov, `import fs from "node:fs";
const mode = () => { try { return fs.readFileSync(${JSON.stringify(mode)}, "utf8").trim(); } catch { return "?"; } };
export const credentialProvider = {
  name: "fakeprov",
  resolve: async (n) => {
    const m = mode();
    if (m === "boom") throw new Error("simulated provider outage");
    // Never settles — what a hung vault or a dead network actually looks like. No timer
    // inside it, so it holds nothing open: the read ends when the ladder's own deadline
    // fires, which is the behaviour under test.
    if (m === "hang") return new Promise(() => {});
    return (n === ${JSON.stringify(CRED)} && m === "holds") ? ${JSON.stringify(VALUE)} : null;
  },
  status: async () => ({ ready: true, note: "test provider" }),
};
`);
  // mirrorTtlSec 0 (the default) -> the mirror is never served as fresh, so every read
  // revalidates and the degraded/unverified branches are reachable without waiting on a
  // TTL. Pass a positive ttl for a case that needs an in-window mirror instead.
  fs.writeFileSync(path.join(dir, ".f", "f.config.json"), JSON.stringify({ providers: { fakeprov: { enabled: true, mirrorTtlSec } } }));
  const env = { ...process.env, HOME: dir, F_CREDS_FAKE_PROVIDER: prov, F_CREDS_FAKE_ONLY: "1" };
  const run = (args, { allowFail = true } = {}) => {
    const r = spawnSync(process.execPath, [RUN, ...args], { encoding: "utf8", env, cwd: SAFE_CWD, timeout: 30000, input: "" });
    const code = r.status ?? 1;
    if (code !== 0 && !allowFail) throw new Error(`creds ${args.join(" ")} -> exit ${code}\n${r.stderr ?? ""}`);
    return { code, out: r.stdout ?? "", err: r.stderr ?? "" };
  };
  run(["unlock", "test-pass", "--ttl", "600"], { allowFail: false });
  return {
    dir, CRED, VALUE, run,
    set(m) { fs.writeFileSync(mode, m); },
    /** Drive the store into the degraded state: seed from the provider, then drop it. */
    degrade() {
      this.set("holds");
      const seed = run(["get", CRED, "--secrets"], { allowFail: false });
      assert.ok(seed.out.includes(VALUE), "precondition: the provider must serve the name first");
      this.set("dropped");
      const d = run(["get", CRED, "--secrets"]);
      assert.equal(d.code, 4, "precondition: the read must be degraded before deleting. " + JSON.stringify(d));
    },
    close() {
      run(["lock", "--purge"]);
      fs.rmSync(dir, { recursive: true, force: true });
    },
  };
}

/* ------------------------------------------------------------------ forget */

// The heart of consequence 2. Before the fix the warning told you to run this exact
// command and the command obeyed it, so "stop the noise" deleted the credential.
await t("forget REFUSES a name no provider has, and the secret survives", () => {
  const S = store("refuse");
  try {
    S.degrade();
    const r = S.run(["forget", S.CRED]);
    assert.notEqual(r.code, 0, `refusing is the point; a refusal that exits 0 is a silent delete. rc=${r.code}`);
    assert.equal(r.code, 4, `4 is the degraded code on every verb. rc=${r.code}`);
    assert.match(r.err, /REFUSED/i, `must say it refused, not merely stay quiet: ${JSON.stringify(r.err)}`);
    assert.match(r.err, /LAST COPY/i, `must say what is at risk: ${JSON.stringify(r.err)}`);
    assert.ok(!/forgot\t/.test(r.out), `nothing may be deleted: ${JSON.stringify(r.out)}`);
    // The claim that matters, measured rather than inferred from the exit code.
    const after = S.run(["get", S.CRED, "--secrets"]);
    assert.ok(after.out.includes(S.VALUE),
      "SECRET LOST — the refused forget deleted the only copy anyway");
    assert.equal(after.code, 4, "and it must still be reported degraded afterwards");
  } finally { S.close(); }
});

// Refusing without a way through would make the safety a trap (you cannot clean a store
// you are allowed to read but never to tidy). The override must work and must be loud.
await t("forget --force is a real escape hatch, and still says what was lost", () => {
  const S = store("force");
  try {
    S.degrade();
    assert.match(S.run(["forget", S.CRED]).err, /--force/, "the refusal must name its own override");
    const r = S.run(["forget", S.CRED, "--force"]);
    assert.match(r.out, /forgot\t/, `--force must actually delete: ${JSON.stringify(r.out)}`);
    // Exit 4 even on success: the operator confirmed the delete, and the secret really
    // is gone. rc=0 would let a script treat an unrecoverable loss as housekeeping.
    assert.equal(r.code, 4, `a completed destructive delete must not report clean success. rc=${r.code}`);
    assert.match(r.err, /WAS THE LAST COPY/i,
      `the confirmation is not enough; it must also say what was destroyed: ${JSON.stringify(r.err)}`);
    assert.match(r.out, /forced|confirmed/i, `the row itself must not look like plain housekeeping: ${JSON.stringify(r.out)}`);
    assert.equal(S.run(["get", S.CRED, "--secrets"]).code, 1, "after --force the name is genuinely absent");
  } finally { S.close(); }
});

// Typing the mirror's own key is the other confirmation: it is the name under which the
// last copy actually lives, and no "clear the cache" reflex produces it by accident.
await t("forget mirror:<name> confirms the same delete as --force", () => {
  const S = store("mirrorkey");
  try {
    S.degrade();
    const r = S.run(["forget", `mirror:${S.CRED}`]);
    assert.match(r.out, /forgot\t|no mirror\t/, `the mirror-key form must complete: ${JSON.stringify(r.out)}`);
    assert.equal(S.run(["get", S.CRED, "--secrets"]).code, 1, "and must really delete");
  } finally { S.close(); }
});

// A guard that blocks ordinary cache eviction is a second bug of the same family: it
// turns a healthy store into one you cannot maintain. Provider still has it -> delete.
await t("forget still drops a mirror the provider DOES still have", () => {
  const S = store("healthy");
  try {
    S.set("holds");
    const seed = S.run(["get", S.CRED, "--secrets"], { allowFail: false });
    assert.equal(seed.code, 0, "precondition: healthy provider hit");
    const r = S.run(["forget", S.CRED]);
    assert.equal(r.code, 0, `cache eviction must not be blocked: rc=${r.code} err=${JSON.stringify(r.err)}`);
    assert.match(r.out, /forgot\t|no mirror\t/, JSON.stringify(r.out));
    assert.ok(!/REFUSED|LAST COPY/i.test(r.err), `no last-copy scare on a backed mirror: ${JSON.stringify(r.err)}`);
  } finally { S.close(); }
});

// An outage proves nothing about the name, so its mirror is still re-mirrorable and
// still safe to drop. This is the case a naive "is a mirror present?" guard gets wrong.
// The state a naive guard gets wrong twice. An outage proves nothing about the name, so
// its mirror is NOT a last copy: `forget` must stay out of the way. Note the split this
// pins — the READ now reports 6 (unverified: nothing confirmed the value) while the
// DELETE stays 0 (an ordinary cache eviction). Those are two different questions, and
// collapsing them is what would make an outage store impossible to maintain.
//
// `forget` also performs NO provider call, so this delete costs nothing and cannot hang
// behind a vault that is down — the rule the delete path keeps.
await t("forget still drops an UNREACHABLE-provider mirror at exit 0, while the read says 6", () => {
  const S = store("outage");
  try {
    S.set("holds");
    S.run(["get", S.CRED, "--secrets"], { allowFail: false });
    S.set("boom");
    const stale = S.run(["get", S.CRED, "--secrets"]);
    assert.equal(stale.code, 6, "precondition: an outage read is UNVERIFIED (6), not healthy (0) and not a last copy (4)");
    const r = S.run(["forget", S.CRED]);
    assert.equal(r.code, 0, `an outage mirror must stay deletable: rc=${r.code} err=${JSON.stringify(r.err)}`);
    assert.ok(!/REFUSED|LAST COPY/i.test(r.err), `must not refuse on an unproven state: ${JSON.stringify(r.err)}`);
  } finally { S.close(); }
});

// The no-argument sweep is the shape that deletes every mirror at once, so the
// unrecoverable names have to be named and skipped rather than quietly collected.
await t("the name-less sweep skips last copies and drops the rest", () => {
  const S = store("sweep");
  try {
    S.degrade();                                  // S.CRED is a last copy
    S.set("holds");
    S.run(["set", "plain-local", "keepme"], { allowFail: false });   // an unrelated local cred
    const r = S.run(["forget"]);
    assert.notEqual(r.code, 0, `a sweep that skipped something must not report clean success. rc=${r.code}`);
    assert.match(r.err, /SKIPPED/i, `must name what it skipped: ${JSON.stringify(r.err)}`);
    assert.ok(S.run(["get", S.CRED, "--secrets"]).out.includes(S.VALUE),
      "SECRET LOST — the sweep deleted a last copy it should have skipped");
    assert.equal(S.run(["get", "plain-local", "--secrets"]).code, 0, "collateral damage to a local cred");
  } finally { S.close(); }
});

/* --------------------------------------------------------------------- has */

// `has` is the verb an operator runs before deleting anything. Its hint used to assert
// "the provider still answers for it" from the mirror existing — true in one state,
// fatal in the other, and this is where the check was supposed to happen.
await t("has stops promising the provider still answers, in the state where it does not", () => {
  const S = store("has");
  try {
    S.degrade();
    const r = S.run(["has", S.CRED]);
    assert.doesNotMatch(r.err, /still answers for it/,
      `the false reassurance is exactly what this issue is about: ${JSON.stringify(r.err)}`);
    assert.match(r.err, /LAST COPY|only copy/i, `must say what rm would destroy: ${JSON.stringify(r.err)}`);
    assert.equal(r.code, 4, `has should use the degraded code too, so 4 means one state per verb. rc=${r.code}`);
    // And it must stay exit 0 / keep its original note on a backed mirror (covered by
    // stale-mirror-degraded.test.mjs case 8); here assert only that `has` still works.
    assert.match(r.out, new RegExp(`exists\\t${S.CRED}`), `the verdict line must still print: ${JSON.stringify(r.out)}`);
  } finally { S.close(); }
});

/* ---------------------------------------------------------------------- rm */

// `rm` deletes too, and its post-delete note used to read "the provider still answers
// for it; the next get re-mirrors it" — printed AFTER the credential was already gone.
await t("rm does not claim a deleted mirror will be re-mirrored", () => {
  const S = store("rm");
  try {
    S.degrade();
    const r = S.run(["rm", S.CRED]);
    assert.doesNotMatch(r.out + r.err, /still answers for it|next get re-mirrors/,
      `a mirror that was the last copy cannot be re-mirrored: ${JSON.stringify(r.out + r.err)}`);
    assert.match(r.out + r.err, /LAST COPY|GONE/i, `must say what was destroyed: ${JSON.stringify(r.out + r.err)}`);
    assert.equal(r.code, 4, `deleting the last copy is not a clean success. rc=${r.code}`);
  } finally { S.close(); }
});

// The healthy direction, for the same verb: an ordinary mirror is a cache and the
// original note is true, so it must survive untouched.
await t("rm on a backed mirror keeps its honest cache note and exit 0", () => {
  const S = store("rm-healthy");
  try {
    S.set("holds");
    S.run(["get", S.CRED, "--secrets"], { allowFail: false });
    const r = S.run(["rm", S.CRED]);
    assert.equal(r.code, 0, `an ordinary cache drop must stay exit 0: rc=${r.code} err=${JSON.stringify(r.err)}`);
    assert.match(r.out, /still answers for/i, `the true note must stay: ${JSON.stringify(r.out)}`);
    assert.ok(!/LAST COPY/i.test(r.out + r.err), `no false alarm: ${JSON.stringify(r.out + r.err)}`);
  } finally { S.close(); }
});

/* --------------------------------------------- the unverified state (exit 6) */

// A provider OUTAGE is not a lost source of truth, but it is also not proof of health.
// Before this change an outage read exited 0 and `has` asserted "the provider still
// answers for it" — so the worker bootstrap's `$?` test certified a store it could not
// actually reach, on the strength of a local file.
await t("an outage read is UNVERIFIED (6): not healthy (0), not a last copy (4)", () => {
  const S = store("unverified");
  try {
    S.set("holds");
    S.run(["get", S.CRED, "--secrets"], { allowFail: false });
    S.set("boom");
    const g = S.run(["get", S.CRED, "--secrets"]);
    assert.equal(g.code, 6, `an outage must be 6. rc=${g.code} err=${JSON.stringify(g.err)}`);
    assert.ok(g.out.includes(S.VALUE), `the value is still served — this is a verdict about evidence: ${JSON.stringify(g.out)}`);
    assert.match(g.err, /UNVERIFIED/i, `must say what is known: ${JSON.stringify(g.err)}`);
    assert.doesNotMatch(g.err, /ONLY remaining copy|no provider has/i,
      `the last-copy wording belongs to "provider says no", never to an outage: ${JSON.stringify(g.err)}`);
  } finally { S.close(); }
});

// The state must not linger: a provider that answers again has to restore exit 0, or
// every credential in the store reads as broken after one network blip.
await t("a provider that comes back restores exit 0", () => {
  const S = store("heal");
  try {
    S.set("holds");
    S.run(["get", S.CRED, "--secrets"], { allowFail: false });
    S.set("boom");
    assert.equal(S.run(["get", S.CRED, "--secrets"]).code, 6, "precondition: outage reads 6");
    S.set("holds");
    const g = S.run(["get", S.CRED, "--secrets"]);
    assert.equal(g.code, 0, `a revalidated read must be healthy again. rc=${g.code} err=${JSON.stringify(g.err)}`);
    assert.doesNotMatch(g.err, /UNVERIFIED|degraded/i, `no leftover warning: ${JSON.stringify(g.err)}`);
  } finally { S.close(); }
});

// A silent provider used to be indistinguishable from a slow one: `resolve` is an
// arbitrary plugin function and nothing bounded it, so `f creds get` hung until killed
// (measured on the unfixed tree). A hung vault and an unreachable vault are the same
// emergency and must look the same here.
await t("a provider that never answers yields 6 instead of hanging", () => {
  const S = store("hang");
  try {
    S.set("holds");
    S.run(["get", S.CRED, "--secrets"], { allowFail: false });
    S.set("hang");
    const t0 = Date.now();
    const g = S.run(["get", S.CRED, "--secrets"]);
    const secs = (Date.now() - t0) / 1000;
    assert.equal(g.code, 6, `a silent provider is an unreachable provider. rc=${g.code}`);
    // Asserted as a ceiling with margin, never an equality: a fixed sleep goes red on a
    // loaded box for reasons unrelated to the timeout.
    assert.ok(secs < 20, `must give up rather than hang; took ${secs.toFixed(1)}s`);
    assert.ok(g.out.includes(S.VALUE), "still serves the mirror");
  } finally { S.close(); }
});

// The timeout must not be mistaken for a denial. If silence were recorded as a verdict,
// `forget` would refuse every mirror in the store for as long as the verdict lived and a
// vault outage would become permanent damage — the failure mode this change exists to kill.
await t("a timeout leaves no last-copy verdict behind", () => {
  const S = store("timeout-verdict");
  try {
    S.set("holds");
    S.run(["get", S.CRED, "--secrets"], { allowFail: false });
    S.set("hang");
    S.run(["get", S.CRED, "--secrets"]);
    S.set("holds");
    const f = S.run(["forget", S.CRED]);
    assert.equal(f.code, 0, `a timeout must not block an ordinary cache eviction. rc=${f.code} err=${JSON.stringify(f.err)}`);
    assert.ok(!/REFUSED|LAST COPY/i.test(f.err), `refused after a mere timeout: ${JSON.stringify(f.err)}`);
  } finally { S.close(); }
});

// The one place where `get` and `has` intentionally DIFFER, so it needs a test rather
// than a comment. With the mirror still INSIDE its freshness window, `has` has no reason
// to consult anyone — the window is the store's own contract for how long a value may be
// trusted without asking again. But the window says how long a value may be SERVED; it has
// never claimed that anyone was recently asked, so `has` still must not print "the
// provider still answers for it" while the provider is down.
await t("an in-window mirror: has keeps its exit code but stops asserting the provider answers", () => {
  const S = store("fresh-window", { mirrorTtlSec: 3600 });
  try {
    S.set("holds");
    S.run(["get", S.CRED, "--secrets"], { allowFail: false });
    S.set("boom");
    const h = S.run(["has", S.CRED]);
    assert.match(h.out, new RegExp(`exists\t${S.CRED}`), `the mirror is still there: ${JSON.stringify(h.out)}`);
    assert.doesNotMatch(h.err, /still answers for it/,
      `unreachable provider, so nothing can support that claim: ${JSON.stringify(h.err)}`);
    assert.doesNotMatch(h.err, /LAST COPY/i, `an outage is never a last copy: ${JSON.stringify(h.err)}`);
  } finally { S.close(); }
});

/* ------------------------------------------------------- the issue's remedy */

// The warning now points at `f creds set`. If re-provisioning did not clear the
// degraded state, the advice would be a dead end and the operator would be back at
// the same warning holding the same secret.
await t("re-provisioning with `set` clears the degraded read (the warning's own advice)", () => {
  const S = store("remedy");
  try {
    S.degrade();
    S.run(["set", S.CRED, "brand-new-value"], { allowFail: false });
    const g = S.run(["get", S.CRED, "--secrets"]);
    assert.equal(g.code, 0, `after re-provisioning the read must be healthy again. rc=${g.code} err=${JSON.stringify(g.err)}`);
    assert.match(g.out, /brand-new-value/, JSON.stringify(g.out));
    assert.ok(!/degraded|ONLY remaining/i.test(g.err), `no lingering degraded warning: ${JSON.stringify(g.err)}`);
    assert.doesNotMatch(S.run(["has", S.CRED]).err, /LAST COPY/i,
      "the last-copy verdict must not outlive the copy it described");
  } finally { S.close(); }
});

fs.rmSync(SAFE_CWD, { recursive: true, force: true });
console.log(`\n${pass} passed, ${fail} failed`);
if (fail) process.exitCode = 1;
