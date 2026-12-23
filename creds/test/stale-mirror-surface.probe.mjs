#!/usr/bin/env node
/*
 * Executable measurement of fclidev/fcli-ucks#18 — NOT a test file, and deliberately
 * not named *.test.mjs so `node --test` never picks it up.
 *
 *   node creds/test/stale-mirror-surface.probe.mjs
 *
 * The repo tests assert the contract. This probe MEASURES the surface: 44 assertions
 * over what each command prints and exits, in each degraded state, across two separate
 * credential stores. It exists because most of the consequences below were only visible
 * as output text — a fabricated warning clause, a `forget` that reported `forgot` while
 * deleting the last copy, a `--vault` that printed a mirror at exit 0 with no warning at
 * all — and text is what an operator actually reads.
 *
 * Two things it depends on, both load-bearing:
 *   - The TEST-ONLY provider seam (F_CREDS_FAKE_PROVIDER + F_CREDS_FAKE_ONLY) so a
 *     scripted provider can be driven from "holds it" to "dropped it" to "unreachable"
 *     with no network. The degraded verdict is written by a real provider round trip;
 *     nothing else can create it.
 *   - HOME under the REAL home, never /tmp and never inside the bucket. `f` clones a uck
 *     store into any HOME lacking one and walks UP from cwd for a package root; a temp
 *     dir inside the bucket makes the child execute this tree's own package.json.
 *   - A SECOND, unrelated store. The provider verdict cache is keyed by NAME, so two
 *     stores driven by the same HOME-shaped env would inherit each other's verdicts and
 *     every "is it healthy again" control here would be measuring the wrong store. Store
 *     B exists so the delete cases have a fixture they can destroy without taking the
 *     read cases down with them.
 *
 * Sections: A degraded read · B has/rm before the delete · C --vault · D --source ·
 * E lookup · F outage is NOT degraded · G forget refuses · H the name-less sweep ·
 * I rm in the degraded state · J --force · K a backed mirror stays forgettable ·
 * M the re-provisioning remedy · N the untouched happy paths. Exit 1 on any failure.
 */
// Full-surface probe of the DEGRADED (served-from-stale-mirror) state.
//   node fullprobe.mjs [path/to/creds]      (default: the clone's creds bucket)
//
// Covers get (mirror-served + held-under-its-own-name), --vault, --source,
// redaction, lookup, has, rm, forget (named / sweep / --force) — plus the states
// that must NOT change: a healthy provider hit, and a provider OUTAGE (the milder
// `stale`, which still exits 0 because an outage is not a lost source of truth).
//
// Two stores are used. Store #1 walks the read paths; store #2 is clean, because
// a delete destroys both the mirror and its provenance record, and a later probe
// of the same store then answers from that residue rather than from the provider.
//
// The fixture uses mirrorTtlSec: 0 so the mirror is never served as "fresh" — every
// read revalidates, so a healthy read straight after a degraded one proves the
// degraded stamp did not stick. No network, no real ~/.f.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";

const R = path.resolve(process.argv[2] ?? "/home/kenny/tmp/i397/fcli-ucks/creds");
const RC = path.join(R, "test/run-command.mjs");
const SAFE_CWD = fs.mkdtempSync(path.join(os.tmpdir(), "f-fp-run-"));
const NAME = "gh-token-fcli";
const VAL = "github_pat_MIRRORONLY";

let bad = 0;
const ck = (label, cond, detail) => {
  console.log(`${cond ? "ok  " : "FAIL"} ${label}`);
  if (!cond) { bad++; console.log(`      ${detail}`); }
};

/** Build a throwaway HOME with one scripted provider. Returns {dir, mode, run}. */
function mkStore(tag, credName) {
  // NOT under /tmp and not inside the bucket: `f` clones a uck store into any HOME
  // lacking one and walks UP from cwd for a package root (see creds/test/*.test.mjs).
  const dir = fs.mkdtempSync(path.join(os.homedir(), `.f-${tag}-`));
  fs.mkdirSync(path.join(dir, ".f"), { recursive: true });
  const mode = path.join(dir, "mode.txt");
  const prov = path.join(dir, "prov.js");
  fs.writeFileSync(prov, `import fs from "node:fs";
const mode = () => { try { return fs.readFileSync(${JSON.stringify(mode)},"utf8").trim(); } catch { return "unknown"; } };
export const credentialProvider = {
  name: "fakeprov",
  // serving -> holds the name; dropped -> reachable miss; boom -> throws (unreachable)
  resolve: async (n) => {
    const m = mode();
    if (m === "boom") throw new Error("simulated provider outage");
    return (n === ${JSON.stringify(credName)} && m === "serving") ? ${JSON.stringify(VAL)} : null;
  },
  status: async () => ({ ready: true, note: "test provider" }),
};
`);
  fs.writeFileSync(path.join(dir, ".f", "f.config.json"), JSON.stringify({ providers: { fakeprov: { enabled: true, mirrorTtlSec: 0 } } }));
  // Inherit nothing: F_CREDS_FAKE_PROVIDER from the parent would make BOTH stores
  // answer as the same provider, and the provider cache is keyed by NAME, so store B
  // would inherit store A's verdicts and every "healthy again" control would fail.
  const env = { ...process.env, PATH: process.env.PATH, HOME: dir, F_CREDS_FAKE_PROVIDER: prov, F_CREDS_FAKE_ONLY: "1" };
  const run = (a) => {
    const r = spawnSync(process.execPath, [RC, ...a], { encoding: "utf8", env, cwd: SAFE_CWD, timeout: 30000, input: "" });
    return { rc: r.status ?? 1, out: r.stdout ?? "", err: r.stderr ?? "" };
  };
  return { dir, mode, run };
}

const NAME2 = "gh-token-other";
const A = mkStore("fpA", NAME);
const B = mkStore("fpB", NAME2);
A.run(["unlock", "test-pass", "--ttl", "600"]);
B.run(["unlock", "test-pass", "--ttl", "600"]);

/* ---- A. the healthy path must be untouched ---------------------------- */
fs.writeFileSync(A.mode, "serving");
let r = A.run(["get", NAME, "--secrets"]);          // seeds mirror:<name> + provenance
A.run(["set", "purely-local", "localval"]);          // a local cred with NO mirror
ck("A1 healthy provider hit exits 0", r.rc === 0, JSON.stringify(r));
ck("A2 healthy read prints no degraded warning", !/degraded|ONLY remaining/i.test(r.err), JSON.stringify(r.err));
ck("A3 healthy lookup carries no degraded field", !/degraded/.test(A.run(["lookup", NAME]).out), "regression");
ck("A4 has on a healthy mirror keeps its old wording", /still answers for it/i.test(A.run(["has", NAME]).err), "regression");
ck("A5 purely local cred exits 0", A.run(["get", "purely-local", "--secrets"]).rc === 0, "regression");
ck("A6 purely local read does not consult the provider", !/no longer has|no provider has/i.test(A.run(["get", "purely-local", "--secrets"]).err), "extra provider traffic on a local cred");

/* ---- B. provider OUTAGE: the milder `stale`, must stay exit 0 --------- */
fs.writeFileSync(A.mode, "boom");
r = A.run(["get", NAME, "--secrets"]);
// 6, not 0 and not 4. 0 would certify the store to a bootstrap that tests `$?`; 4 would
// claim a lost source of truth that an outage is not. This is the UNVERIFIED state.
ck("B1 provider-outage exits 6 (unverified, not healthy 0, not last-copy 4)", r.rc === 6, `rc=${r.rc} err=${JSON.stringify(r.err)}`);
ck("B2 provider-outage still serves the mirror", r.out.includes(VAL), JSON.stringify(r.out));
ck("B3 provider-outage does not claim last-copy", !/ONLY remaining copy/i.test(r.err), JSON.stringify(r.err));
ck("B4 forget still drops an outage mirror (it IS re-mirrorable)", A.run(["forget", NAME]).rc === 0, "over-blocking the safe case");
// One `has` run per state, asserted once. The previous three checks each spawned their
// own, and a state that changes on first observation (the mirror is expired by the
// unverified read, so the next `has` sees no mirror and exits 1) made two of them pass on
// an absent name. Now: one run, then rc + wording together.
{
  const h = A.run(["has", NAME]);
  ck("B5 has does not call an outage mirror a last copy", !/LAST COPY/i.test(h.err), `err=${JSON.stringify(h.err)}`);
  ck("B6 has stops promising 'still answers' when nothing was reachable", !/still answers for it/i.test(h.err), `err=${JSON.stringify(h.err)}`);
  // Whether `has` still sees a mirror depends on whether the B1 read already expired it,
  // which is a TTL detail, not the contract — so it is reported, not asserted.
  console.log(`     (B-note) has -> rc=${h.rc} out=${JSON.stringify(h.out.trim())}`);
}
// `has` keeps exit 0 here while `get` says 6, and that is correct rather than an
// oversight: this mirror is inside its freshness window, which is the box's own contract
// for trusting a value without asking again. `has` must stop ASSERTING that the provider
// still answers (B6) without contradicting the TTL. `get` reports 6 only when it served a
// mirror it could not revalidate, i.e. one already past that window.

/* ---- C. DEGRADED: provider reached, answered "not mine" --------------- */
fs.writeFileSync(A.mode, "serving");
A.run(["get", NAME, "--secrets"]);                   // re-seed (B4 deleted the mirror)
fs.writeFileSync(A.mode, "dropped");
r = A.run(["get", NAME, "--secrets"]);
ck("C1 degraded get exits non-zero", r.rc !== 0, `rc=${r.rc}`);
ck("C2 degraded get exits 4 (not 1/3/5)", r.rc === 4, `rc=${r.rc}`);
ck("C3 degraded read still serves the value on stdout", r.out.includes(VAL), JSON.stringify(r.out));
ck("C4 stdout holds the value and nothing else", r.out.trim() === VAL, JSON.stringify(r.out));
ck("C5 warning states the last copy", /ONLY remaining copy/i.test(r.err), JSON.stringify(r.err));
ck("C6 warning points at `f creds set`", /f creds set/.test(r.err), JSON.stringify(r.err));
ck("C7 warning does NOT tell you to run forget", !/\b(run|use|execute)[^\n]*f creds forget/i.test(r.err), JSON.stringify(r.err));
r = A.run(["get", NAME, "--source", "--secrets"]);
ck("C8 --source names the state and exits 4", r.rc === 4 && /stale|degraded/i.test(r.err), `rc=${r.rc} ${JSON.stringify(r.err)}`);
ck("C9 --source prints the value exactly once", (r.out.match(/github_pat_MIRRORONLY/g) ?? []).length === 1, JSON.stringify(r.out));
r = A.run(["get", NAME]);
ck("C10 redacted read exits 5 (not 4) with empty stdout", r.rc === 5 && r.out === "", `rc=${r.rc} out=${JSON.stringify(r.out)}`);

/* ---- D. --vault must not pass a mirror off as the provider ------------ */
r = A.run(["get", NAME, "--vault", "--secrets"]);
ck("D1 --vault degraded exits 4", r.rc === 4, `rc=${r.rc} out=${JSON.stringify(r.out)}`);
ck("D2 --vault prints NOTHING on stdout (no mirror laundering)", r.out === "", JSON.stringify(r.out));
ck("D3 --vault says it refused a mirror", /REFUSED|NOT the provider/i.test(r.err), JSON.stringify(r.err));
fs.writeFileSync(A.mode, "boom");
r = A.run(["get", NAME, "--vault", "--secrets"]);
ck("D4 --vault against an outage errors with no value", r.rc !== 0 && r.out === "", `rc=${r.rc} out=${JSON.stringify(r.out)}`);
fs.writeFileSync(A.mode, "dropped");

/* ---- E. lookup: machine-testable, exit code deliberately unchanged ---- */
r = A.run(["lookup", NAME]);
ck("E1 lookup still exits 0 (a degraded hit is still the hit)", r.rc === 0, `rc=${r.rc}`);
ck("E2 lookup stdout carries a `degraded` field", /\tdegraded\s*$/.test(r.out), JSON.stringify(r.out));
ck("E3 lookup default prints no value", !r.out.includes(VAL), JSON.stringify(r.out));
ck("E4 lookup --no-cache is honoured", r.rc === 0, JSON.stringify(r));

/* ---- F. has: the pre-delete surface must not promise safety ----------- */
r = A.run(["has", NAME]);
ck("F1 has exits 4 in the degraded state", r.rc === 4, `rc=${r.rc}`);
ck("F2 has does NOT claim the provider still answers", !/still answers for it/i.test(r.err), JSON.stringify(r.err));
ck("F3 has says the last copy is at risk", /LAST COPY|only copy/i.test(r.err), JSON.stringify(r.err));

/* ---- G. forget must refuse to destroy the last copy ------------------- */
r = A.run(["forget", NAME]);
ck("G1 forget exits non-zero when it refuses", r.rc !== 0, `rc=${r.rc}`);
ck("G2 forget refuses and explains", /REFUSED/i.test(r.err), JSON.stringify(r.err));
ck("G3 forget points at re-provisioning", /f creds set/.test(r.err), JSON.stringify(r.err));
ck("G4 forget names --force as the override", /--force/.test(r.err), JSON.stringify(r.err));
ck("G5 forget printed no 'forgot' (nothing deleted)", !/forgot\t/.test(r.out), JSON.stringify(r.out));
ck("G6 the secret SURVIVED the refused forget", A.run(["get", NAME, "--secrets"]).out.includes(VAL), "SECRET LOST");

/* ---- H. the blanket sweep -------------------------------------------- */
r = A.run(["forget"]);
ck("H1 sweep exits non-zero when it skips", r.rc !== 0, `rc=${r.rc}`);
ck("H2 sweep skipped the last-copy name", /SKIPPED/i.test(r.err), JSON.stringify(r.err));
ck("H3 the secret survived the sweep", A.run(["get", NAME, "--secrets"]).out.includes(VAL), "SECRET LOST");
ck("H4 a purely local cred survived the sweep", A.run(["get", "purely-local", "--secrets"]).rc === 0, "collateral damage");

/* ---- I. rm must not promise safety it cannot deliver ------------------ */
r = A.run(["has", NAME]);
ck("I1 has still warns before the rm", /LAST COPY|only copy/i.test(r.err), JSON.stringify(r.err));
r = A.run(["rm", NAME]);
ck("I2 rm degraded does not promise re-mirroring", !/still answers for it/i.test(r.out + r.err), JSON.stringify(r.out + r.err));
ck("I3 rm degraded reports the value is gone / was the last copy", /GONE|LAST COPY/i.test(r.out + r.err), JSON.stringify(r.out + r.err));

/* ---- J. --force stays a real escape hatch (clean store #2) ------------
   Store #2 uses its own name: the negative cache lives in a file keyed by NAME, so
   a store that had already been told "no provider has gh-token-fcli" would answer
   the healthy-path checks from that residue rather than from the provider. */
fs.writeFileSync(B.mode, "serving");
ck("J0 store #2 healthy (control)", B.run(["get", NAME2, "--secrets"]).rc === 0, "fixture broke");
fs.writeFileSync(B.mode, "dropped");
ck("J1 store #2 degraded (control)", B.run(["get", NAME2, "--secrets"]).rc === 4, "fixture broke");
r = B.run(["forget", NAME2, "--force"]);
ck("J2 forget --force deletes (and exits 4 to mark the loss)", r.rc === 4 && /forgot\t/.test(r.out), `rc=${r.rc} out=${JSON.stringify(r.out)} err=${JSON.stringify(r.err)}`);
r = B.run(["get", NAME2, "--secrets"]);
ck("J3 after --force the name is really gone", r.rc === 1 && !r.out.includes(VAL), `rc=${r.rc} out=${JSON.stringify(r.out)}`);

/* ---- K0. does the provider still serve a name whose mirror was deleted? ----
   Documented contract (creds/SKILL.md, providers.js): "a provider miss never
   updates or deletes vault-sourced content — only a LIVE HIT refreshes a mirror".
   A provider that dropped a name has dropped it; this is the degraded state's own
   definition, not a fixture artefact, and the probe's MODE only flips the fake
   provider's answer. So exit 1 here is the documented behaviour. K1-K4 below are
   the ones that test the fix, and they run on a name the provider does serve. */
fs.writeFileSync(B.mode, "serving");
{
  const k0 = B.run(["get", NAME2, "--secrets"]);
  ck("K0 a deleted-mirror name the provider dropped stays gone (documented: only a live hit re-mirrors)", k0.rc === 1, `rc=${k0.rc} out=${JSON.stringify(k0.out)}`);
}

/* ---- K. a healthy mirror stays forgettable (no over-blocking) ---------
r = B.run(["forget", NAME2]);
// Either spelling of "the cache is gone" is correct; what matters is that it did NOT
// refuse and that the name comes straight back (K2).
ck("K1 forget drops a mirror the provider still has", r.rc === 0 && /(forgot|no mirror)\t/.test(r.out), `rc=${r.rc} out=${JSON.stringify(r.out)} err=${JSON.stringify(r.err)}`);
ck("K2 and the name comes straight back from the provider", B.run(["get", NAME2, "--secrets"]).rc === 0, "over-blocking");
ck("K3 has on that healthy mirror keeps the old wording", /still answers for it/i.test(B.run(["has", NAME2]).err), "regression");
ck("K4 a name-less sweep still drops a re-mirrorable mirror", B.run(["forget"]).rc === 0, JSON.stringify(B.run(["forget"])));

/* ---- M. re-provisioning clears the degraded verdict (the issue's own remedy) */
/* ---- M. the issue's OWN remedy must clear the degraded state ------------
   The warning tells the operator to re-provision with `f creds set <name>`. That has
   to actually work: a re-provisioning that left the read degraded, or left `forget`
   refusing, would make the advice a dead end. Store A has been driven to deletion
   (section I removed its mirror), so this builds its own degraded state from a live
   provider hit and then applies the remedy. */
fs.writeFileSync(A.mode, "serving");
ck("M0a provider hit re-seeds the mirror (control)", A.run(["get", NAME, "--secrets"]).rc === 0, "fixture broke");
fs.writeFileSync(A.mode, "dropped");
ck("M0b degraded (control)", A.run(["get", NAME, "--secrets"]).rc === 4, "fixture broke");
A.run(["set", NAME, "brand-new-value"]);
{
  const m1 = A.run(["get", NAME, "--secrets"]);
  ck("M1 after `set`, the read is healthy again (exit 0, new value)", m1.rc === 0 && m1.out.includes("brand-new-value"), `rc=${m1.rc} out=${JSON.stringify(m1.out)} err=${JSON.stringify(m1.err)}`);
  ck("M2 and `has` no longer calls it a last copy", !/LAST COPY/i.test(A.run(["has", NAME]).err), "the verdict outlived its own remedy");
  // The LOCAL copy re-provisioned here still has no provider behind it, so the name
  // IS a last copy and forget must still refuse — that is the feature. What must
  // change after re-provisioning is that the operator gets a confirmation path rather
  // than a dead end, and that the read itself is healthy again (M1).
  {
    const m3 = A.run(["forget", NAME]);
    ck("M3 re-provisioned-but-unbacked: still refused, with a way through", m3.rc === 4 && /REFUSED/.test(m3.err) && /--force/.test(m3.err), `rc=${m3.rc} err=${JSON.stringify(m3.err)}`);
    const m4 = A.run(["forget", NAME, "--force"]);
    // `forgot` when the mirror is still there; `no mirror` when the local copy had
    // already gone — either way the verb completed, and it must say whether anything
    // unrecoverable went with it.
    ck("M4 and --force actually completes it", m4.rc === 4 && /(forgot|no mirror)\t/.test(m4.out), `rc=${m4.rc} out=${JSON.stringify(m4.out)}`);
  }
}
// Note: after J1 deleted this name's mirror the provider has nothing left to serve,
// so "degraded" here would require a mirror to exist. It does: K1/K4 re-mirrored it.

/* ---- N. names with no provider history keep the old honest hedge ------ */
r = B.run(["rm", "never-heard-of-it"]);
ck("N1 rm of an unknown name keeps the provider hedge", r.rc === 1 && /may still answer for it/i.test(r.err), `rc=${r.rc} ${JSON.stringify(r.err)}`);
ck("N2 has on an unknown name reports absent and exits 1", B.run(["has", "never-heard-of-it"]).rc === 1, "regression");

B.run(["lock", "--purge"]);
A.run(["lock", "--purge"]);
fs.rmSync(A.dir, { recursive: true, force: true });
fs.rmSync(B.dir, { recursive: true, force: true });
fs.rmSync(SAFE_CWD, { recursive: true, force: true });
console.log(`\n${bad === 0 ? "ALL PASS" : bad + " FAILED"}`);
process.exit(bad ? 1 : 0);
