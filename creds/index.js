// f creds — store credentials in ~/.f/f.creds.enc, protected by a passkey-derived
// key. Unlock spawns a daemon that holds the key in memory and serves ops over a
// unix socket until TTL expires. Zero deps.

// Provider table (see ./providers.js): every uck that exports a
// `credentialProvider` is consulted when a name is missing from the box, and the
// answer is mirrored back in as `mirror:<name>` with a ttl. Local always wins.
import { registerProvider, resolveViaProvider, mirrorTtlSec, setMirrorSource, collect as collectProviders, checkProbes as checkProviderProbes, listProviders, providerDiscoveryError, setProbeCredsRead, MIRROR_PREFIX, mirrorName, isMirrorKey, clearMisses, missBackoffLeft, mirrorSource, clearMirrorSource, providerAnsweredNo, recordVerdict, lastVerdict } from "./providers.js";

import net from "node:net";
import fs from "node:fs";
import crypto from "node:crypto";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { spawn, execFileSync } from "node:child_process";
import readline from "node:readline";

const __dirname = path.dirname(fileURLToPath(import.meta.url));

const F = path.join(process.env.HOME ?? "", ".f");
const CREDS = path.join(F, "f.creds.enc");
const SOCKET = path.join(F, ".creds.sock");
const LOCKFILE = path.join(F, ".creds-daemon");
const DAEMON = path.join(__dirname, "daemon.js");
const DEFAULT_TTL = 600; // 10 min

// Exit codes `get` can produce, and their meanings. They are a published contract
// (see usage() and SKILL.md), so each one must stay distinguishable:
//   0 served from the box or a provider, value printed (--secrets)
//   1 no such cred / provider failure
//   3 locked store
//   4 DEGRADED — served from the last mirror, nothing backs it any more
//   5 REDACTED — the cred EXISTS and resolved, but --secrets was not passed, so
//     nothing was printed. Added because a redacted read used to exit 0 with a
//     plausible string on stdout, which is how a live PAT got reported as revoked.
//   6 UNVERIFIED — served from a mirror that could NOT be revalidated this read (the
//     provider was unreachable, timed out, or nothing was reached). NOT 4: nothing said
//     the value is stale, so it may be perfectly current; but 0 would certify a store as
//     healthy on the strength of a local file nothing confirmed.
const REDACTED_EXIT = 5;
const UNVERIFIED_EXIT = 6;

/* --------------------------------------------------------- broken-pipe safety */
/*
 * THE BUG. When stdout is a PIPE, `process.stdout` IS a `net.Socket` (verified:
 * `process.stdout instanceof net.Socket === true`). So when the READER hangs up —
 * `f creds status | head -1`, a harness that closes after one chunk, a caller that
 * dies — the pipe reaches EOF while our write end stays open, and the next flush
 * reports `EPIPE` on that Socket. An 'error' event with no listener is an
 * UNHANDLED exception: a raw node stack, exit 1, and (the stack lands on stderr) a
 * caller that merges 2>&1 gets a page of node internals where it expected one
 * line. Measured on 0.4.3 at `case "status"`, the `providers: <name>` write, which
 * is the one write that lands AFTER `head` has already hung up: 1061 bytes of node
 * frames and rc=1 from `f creds status | head -1`.
 *
 * For a credential CLI that is not cosmetic. rc=1 plus a node stack is exactly how
 * "the store is broken" looks, so a closed pipe manufactures a false outage report —
 * the same failure family as the redaction placeholder fixed beside it: an exit code
 * and an output channel that a caller cannot read correctly.
 *
 * THE FIX, and where it came from. A closed reader is a NORMAL outcome for a CLI,
 * not a failure of the command: the answer went exactly as far as the reader wanted
 * to read. So the listener below exits **0** with no stack — the coreutils
 * convention — for both streams, because a diagnostic that could not be delivered
 * does not change the command's verdict either.
 *
 * What did NOT work, so nobody re-adds it: a `try/catch` around
 * `process.stdout.write`. Measured, not assumed — with the reader gone the
 * synchronous write returns NORMALLY and the EPIPE is delivered later as a stream
 * 'error' event, so the catch never fires. A mutant with the try/catch deleted left
 * every assertion in creds/test/redaction-not-a-value.test.mjs green; a mutant with
 * ONLY this listener removed went red. That asymmetry is why there is no try/catch
 * here, and why the guard is a listener and not a wrapper.
 *
 * `startDaemon` keeps its own `child.stdin.on("error")`: that is a different stream
 * (the daemon's stdin, a pipe we created) and a different, already-handled EPIPE.
 */
/**
 * Write a line of the ANSWER. A closed reader must never become a crash; the
 * actual mechanism for that is installPipeGuards() below, which is why these two
 * helpers are thin and why there is no try/catch here.
 *
 * A try/catch around `process.stdout.write` CANNOT catch this failure and was
 * removed after being measured, not assumed: with the reader gone, the
 * synchronous write returns normally and the EPIPE is delivered later, as an
 * 'error' event on the stream. A mutant that deleted the try/catch entirely left
 * every assertion in creds/test/redaction-not-a-value.test.mjs green, which is
 * the proof that it guarded nothing. Keeping it would have been worse than
 * dead code — it reads like a fix, so the next person would not look for one.
 *
 * The reason the crash was a crash at all: when stdout is a PIPE,
 * `process.stdout` IS a `net.Socket`, so an 'error' event with no listener is an
 * unhandled exception — a node stack on stderr and rc=1, which for a credential
 * CLI is indistinguishable from "the store is broken".
 */
function writeOut(text) {
  process.stdout.write(text);
  return true;
}

function writeErr(text) {
  process.stderr.write(text);
  return true;
}

/**
 * EPIPE on a stream is terminal: once the reader is gone, the pending write fails
 * on the next tick and nothing can un-fail it. THIS LISTENER IS THE FIX.
 *
 * A closed reader is not a failure of the COMMAND — the answer went exactly as
 * far as the reader wanted to read — so the process exits 0 with no stack and no
 * node internals on stderr. That is the coreutils convention, and it is what
 * `f creds status | head -1` deserves: a clean 0 instead of rc=1 plus a page of
 * node frames that reads like a broken credential store.
 *
 * Installed from run() (and exposed on credsApi), NEVER at module load:
 * CONTRACT.md N3 keeps `index.js` side-effect free because it is imported at f
 * startup for EVERY command, including commands that never run this uck, and an
 * unconditional `process.stdout.on("error")` at import time would attach a
 * listener to the parent process' stdout for a uck that was never invoked.
 */
let pipeGuardsInstalled = false;
function installPipeGuards() {
  if (pipeGuardsInstalled) return;
  pipeGuardsInstalled = true;
  for (const stream of [process.stdout, process.stderr]) {
    stream.on?.("error", (e) => {
      if (e?.code === "EPIPE" || e?.code === "ERR_STREAM_DESTROYED") process.exit(0);
    });
  }
}

/* ------------------------------------------------ permanent file-based unlock */
/*
 * `f creds unlock --permanent` keeps the store open indefinitely and supplies
 * the passkey from a 0600 file instead of a prompt, so nothing has to type a
 * passphrase after a reboot. Two files, both under ~/.f:
 *
 *   UNLOCKKEY  the passkey itself (a 32-byte random hex string by default)
 *   UNLOCKMARK intent marker: exists => auto-start a permanent daemon on demand
 *
 * The threat model is exactly "a secret in a 0600 file", the same one as an SSH
 * private key: any process running as this uid, and root, can read it. Nothing
 * here is magic — the store's encryption is unchanged, only the way the key
 * reaches the daemon differs. `f creds lock` removes BOTH, so locking is a
 * deliberate act twice over and a stray `f creds get` cannot resurrect the box.
 */
const UNLOCKKEY = path.join(F, ".creds-unlock.key");
const UNLOCKMARK = path.join(F, ".creds-unlock");

/** "permanent" in human terms. A permanent unlock has no deadline, so quoting
 *  the uptime back as a countdown would be a lie about the thing we changed. */
function describeUnlock(state) {
  if (!state) return "locked";
  if (state.permanent) {
    const key = readPermanentKey();
    return `unlocked (permanent, since ${fmt(state.remainingMs)}${key ? `, key file: ${key}` : ""})`;
  }
  return `unlocked (${fmt(state.remainingMs)} left)`;
}

/** Marker + key file path, when a permanent unlock is configured. Returns the
 *  path or null; does not say whether the key file is readable. */
function readPermanentKey() {
  try {
    if (!fs.existsSync(UNLOCKMARK)) return null;
    const j = JSON.parse(fs.readFileSync(UNLOCKMARK, "utf8"));
    if (!j || typeof j !== "object") return null;
    return typeof j.keyFile === "string" && j.keyFile ? j.keyFile : UNLOCKKEY;
  } catch {
    return null;
  }
}

/** Read the unlock key. Strict on permissions: a group/world-readable or
 *  non-regular key file means someone else can have it, and unlocking with it
 *  would silently launder that exposure as "authenticated". */
function readUnlockKeyFile(file) {
  let st;
  try {
    st = fs.statSync(file);
  } catch {
    return { error: `${file} does not exist` };
  }
  if (!st.isFile()) return { error: `${file} is not a regular file` };
  const mode = st.mode & 0o777;
  if (mode & 0o077) {
    return {
      error:
        `${file} is mode ${mode.toString(8)} — refusing to use a group/world-readable unlock key. ` +
        `Fix with: chmod 600 ${file}`,
    };
  }
  const key = fs.readFileSync(file, "utf8").trim();
  if (!key) return { error: `${file} is empty` };
  return { key, file };
}

/** Remove the permanent-unlock intent + key file. Used by `lock`, and by a
 *  failed auto-unlock so a broken key file cannot spew a warning on every
 *  subsequent creds command. */
function clearPermanentUnlock({ removeKey = false } = {}) {
  const errs = [];
  const configured = readPermanentKey();
  try {
    fs.unlinkSync(UNLOCKMARK);
  } catch (e) {
    if (e.code !== "ENOENT") errs.push(`${UNLOCKMARK}: ${e.message}`);
  }
  if (removeKey && configured) {
    try {
      fs.unlinkSync(configured);
    } catch (e) {
      if (e.code !== "ENOENT") errs.push(`${configured}: ${e.message}`);
    }
  }
  return errs;
}

/** Mirror entries are vault-sourced and expire; stamp the expiry on store. */
async function setMirror(name, value, ttlMs, state) {
  const st = state ?? (await requireUnlocked());
  const r = await daemonCall(
    { op: "set", name, value: { b64: Buffer.from(String(value), "utf8").toString("base64") }, expiresAt: Date.now() + ttlMs },
    st.socket,
  );
  if (!r.ok) throw new Error(r.error);
}

/** Read all of piped stdin. Used by `set` so a secret need not sit in argv. */
function readAllStdin() {
  return new Promise((resolve, reject) => {
    let buf = "";
    process.stdin.setEncoding("utf8");
    process.stdin.on("data", (c) => (buf += c));
    process.stdin.on("end", () => resolve(buf));
    process.stdin.on("error", reject);
  });
}

/**
 * Delete a mirror entry AND the provenance record describing it.
 *
 * The two live in different places — the value in the encrypted box, the
 * `src:<key>` provenance in the plaintext cache file — so a deletion that skips
 * the second leaves a record naming a provider for a mirror that no longer
 * exists. `clearMirrorSource` was exported for exactly this and never called.
 * One helper so the pair cannot drift apart at a future call site.
 *
 * Uses daemonCall, not op(): op() process.exit(1)s on a missing entry and that
 * is uncatchable, so a mirror expiring mid-sweep would abort the whole sweep.
 */
async function dropMirror(key, state) {
  const st = state ?? (await requireUnlocked());
  const r = await daemonCall({ op: "rm", name: key }, st.socket).catch(() => ({ ok: false }));
  // Clear provenance even when the entry was already gone: an expired mirror
  // leaving its record behind is precisely the leak being fixed.
  clearMirrorSource(key);
  return !!r?.ok;
}

/**
 * Is mirror:<name> still within its freshness window?
 *
 * `ttlSec` is a SECONDS upper bound, never a grant of freshness. The provider's
 * mirrorTtl is clamped to the daemon's own remaining lifetime, so a mirror is
 * servable only while the store is unlocked and within the provider's window.
 * A locked store therefore always counts as stale and forces a provider
 * round-trip on the next unlock — mirrors never outlive the session that
 * fetched them. The stored `expiresAt` is rebased to the daemon lifetime on
 * every unlock (see daemon.js), so this needs no per-read bookkeeping.
 */
async function isMirrorFresh(name, ttlSec) {
  const state = unlockedState();
  if (!state) return false;
  const daemonSecsLeft = Math.max(0, Math.floor(state.remainingMs / 1000));
  const capSec = Math.min(ttlSec, daemonSecsLeft);
  if (capSec <= 0) return false;
  const r = await daemonCall({ op: "meta", name: MIRROR_PREFIX + name }, state.socket);
  if (!r.ok || !Number.isFinite(r.expiresAt)) return false;
  return Date.now() < r.expiresAt;
}

/** Read a raw cred without touching providers (used by the resolver itself). */
async function rawGet(name, state) {
  const st = state ?? unlockedState();
  if (!st) return null;
  const r = await daemonCall({ op: "get", name }, SOCKET);
  return r.ok ? r.value : null;
}

/**
 * Resolve one cred name for a *program* — a uck, not a human.
 *
 * Why this exists as its own entry point: reading the box over the raw socket
 * (the cheap way) only sees names that were actually `set` locally. A cred that
 * lives in a provider — Vaultwarden and friends — exists locally ONLY as the
 * `mirror:<name>` entry, under a different key and a TTL, so a socket `get` of
 * the plain name misses and the uck concludes the credential does not exist.
 * `f ha` and `f gh` were silently broken exactly that way while `f fj` worked,
 * purely because its token happened to be stored locally.
 *
 * Order: local name -> provider ladder (which serves a fresh mirror without any
 * network round trip) -> the raw `mirror:<name>` entry as a last resort. That
 * last step is what makes a vault-backed cred resolvable while the provider is
 * down, which the ladder refuses to do on its own (it reports the mirror stale).
 *
 * Returns { value, source } | { error } | { missing } | { locked }.
 * Never prints anything: the value only ever goes to the caller in memory.
 */
export async function lookupCred(name, opts = {}) {
  const state = unlockedState();
  if (!state) return { locked: true };

  if (!opts.forceProvider) {
    const local = await daemonCall({ op: "get", name }, state.socket);
    if (local.ok && local.value != null && local.value !== "") {
      // Never report a mirror entry as a local cred, even when asked for by its
      // prefixed key: the value is the provider's, its expiry is the provider's,
      // and `local:` tells the operator the box is authoritative when it is not.
      // No staleness judgement here on purpose. Freshness is a function of the
      // provider's TTL and the daemon's own remaining life, and `isMirrorFresh`
      // is the single place that computes it — called below, via the ladder. A
      // guess here would be a second, weaker copy of that rule.
      const mirrored = isMirrorKey(name);
      return { value: local.value, source: mirrored ? `mirror (${name.slice(MIRROR_PREFIX.length)})` : `local:${name}` };
    }
  }

  if (!opts.localOnly) {
    const res = await resolveViaProvider(name, {
      getCred: (k) => rawGet(k, state),
      setMirror: (k, v, t) => setMirror(k, v, t, state),
      isFresh: (n, t) => (opts.forceProvider ? async () => false : isMirrorFresh),
    });
    if (res.value != null) {
      // A stale mirror is still the answer, but say so — callers print `source`.
      // `degraded` rides along so in-process callers (f gh, f fj, other ucks)
      // can test the state instead of string-matching the warning.
      return {
        value: res.value,
        source: res.mirror ? `mirror (${res.mirror})` : `${res.provider}:${name}`,
        warning: res.warning,
        degraded: res.degraded === true,
        unverified: res.unverified === true && res.degraded !== true,
      };
    }
    if (res.error) return { error: `provider '${res.provider}' failed: ${res.error}` };
    if (res.none) return { missing: true, note: res.note };

    // Nothing live, nothing fresh: fall back to the raw mirror entry rather than
    // reporting a credential we demonstrably still hold.
    if (!opts.forceProvider) {
      const mirrored = await daemonCall({ op: "get", name: MIRROR_PREFIX + name }, state.socket);
      if (mirrored.ok && mirrored.value) return { value: mirrored.value, source: `mirror (unverified)`, stale: true };
    }
  }
  return { missing: true };
}

/** Resolve several names, first hit wins, one process' worth of work each.
 *  Returns { value, source, name } | { error } | { locked } | { missing }. */
export async function lookupFirst(names, opts = {}) {
  let firstError = null;
  for (const name of names) {
    const r = await lookupCred(name, opts);
    if (r.value != null) return { ...r, name };
    if (r.locked) return { locked: true };
    if (r.error && !firstError) firstError = { error: r.error, name };
  }
  return firstError ?? { missing: true };
}

/**
 * The ONE test for "this name's provider no longer serves it, so the local mirror
 * is the LAST COPY" (fclidev/fcli-ucks#18). Ask it before deleting, and ask it
 * whenever a locally-held value is about to be reported as healthy.
 *
 * Why a shared helper rather than an inline condition at each call site: the same
 * fact is needed by five surfaces (`get`, `lookup`, `has`, `rm`, `forget`), and
 * each one used to infer it from the mirror's EXISTENCE — which holds both when
 * the provider still answers for the value and when it has dropped the name, and
 * only the second case is destructive to delete or dangerous to trust as current.
 * A second copy of that conflation is how the bug survives a fix.
 *
 * `resolveViaProvider` is the single place that knows the difference: its
 * `degraded` flag means "a mirror exists, the provider was reached, and it
 * answered not-mine". So this delegates that judgement to the ladder instead of
 * re-deriving freshness or provenance here.
 *
 * Read-only: `getCred` reads and `setMirror` is a no-op, so asking cannot write,
 * re-stamp, or extend anything — a refusal must not observably change what a later
 * `get` reports.
 *
 * @param name   plain name, or its `mirror:` key (normalised here)
 * @param state  an unlocked daemon state (defaults to requireUnlocked())
 * @param fresh  freshness predicate handed to the ladder (default `isMirrorFresh`,
 *               so a mirror inside its TTL answers locally with no provider round
 *               trip — the cheap answer for a healthy read).
 * @returns {Promise<{degraded: boolean, unverified?: boolean, provider: string|null,
 *                    warning?: string}>}
 *   `degraded`   — a provider was REACHED and says nothing backs this name any more.
 *                  The mirror is the last copy; unrecoverable. Exit 4.
 *   `unverified` — no provider confirmed the value this read (outage, timeout, or
 *                  nothing reached). The value may be current; it is simply not
 *                  confirmed, and the next read will ask again. Exit 6.
 * Exactly one of the two is ever true. A caller that only asks "is this store provably
 * healthy?" tests `degraded || unverified`; a caller that decides whether to DELETE
 * something must test `degraded` alone, because an unverified mirror is recoverable and
 * must stay an ordinary, deletable cache entry.
 */
export async function lastCopyStatus(name, state, fresh = isMirrorFresh) {
  const st = state ?? (await requireUnlocked());
  const bare = isMirrorKey(name) ? mirrorName(name) : name;
  // The verdict first. "A provider was reached and answered not-mine" is recorded
  // with a reason that distinguishes it from "a provider was unreachable, so nothing
  // is known" (providers.js providerAnsweredNo), which is precisely the line between
  // a last copy and an outage mirror. It is also the answer that SURVIVES the short
  // expiry a degraded read stamps on its mirror — the window in which an operator is
  // most likely to be reading the warning and reaching for `forget`.
  if (providerAnsweredNo(bare) && mirrorSource(MIRROR_PREFIX + bare)) {
    return { degraded: true, unverified: false, provider: mirrorSource(MIRROR_PREFIX + bare) };
  }
  // Otherwise ask the ladder. It answers locally when the mirror is fresh, so a
  // healthy read pays nothing; and it declines to judge a mirror with no recorded
  // producer, which is the case where nobody can be said to have dropped the name.
  const r = await resolveViaProvider(bare, {
    getCred: (k) => rawGet(k, st),
    setMirror: async () => {},
    isFresh: (k, t) => fresh(k, t),
  });
  if (r.degraded === true) {
    return {
      degraded: true,
      provider: r.provider ?? mirrorSource(MIRROR_PREFIX + bare) ?? null,
      warning: r.warning,
    };
  }
  if (r.unverified === true) {
    return {
      degraded: false,
      unverified: true,
      provider: r.provider ?? mirrorSource(MIRROR_PREFIX + bare) ?? null,
      warning: r.warning,
    };
  }
  return { degraded: false, provider: r.provider ?? null };
}

/**
 * Forget the recorded "no provider has it" verdict for a name whose mirror was just
 * destroyed on purpose. The verdict described a copy that no longer exists; leaving it
 * would make the next read of a re-provisioned name argue about a mirror that is gone.
 * Only overwrites a "dropped" verdict, so it can never invent an answer.
 */
function recordVerdictIfKnown(name) {
  if (!providerAnsweredNo(name)) return false;
  return recordVerdict(name, "unknown", 5);
}

/** Is mirror:<name> outside the window in which it may be served without asking? */
async function mirrorIsStale(name, state) {
  const st = state ?? (await requireUnlocked());
  const key = MIRROR_PREFIX + (isMirrorKey(name) ? mirrorName(name) : name);
  const exp = await mirrorExpiresAtOf(key);
  return !(exp && exp > Date.now());
}

/**
 * When does mirror:<name> expire (0 when there is no entry, or no answer)? One
 * bounded `meta` call — no decryption, and a failure answers 0, which reads as
 * "stale" and therefore asks the provider rather than trusting the mirror.
 */
async function mirrorExpiresAtOf(key) {
  try {
    const r = await daemonCall({ op: "meta", name: key });
    return Number.isFinite(r?.expiresAt) ? r.expiresAt : 0;
  } catch {
    return 0;
  }
}

/**
 * Does one NAMED provider still hold this name? Used after a delete, where the
 * degraded ladder no longer applies: the mirror (and its provenance record) has
 * been destroyed, so `resolveViaProvider` can only report a plain "no provider
 * has it" miss and cannot distinguish the states any more.
 *
 * Returns null when the question cannot be answered (provider unknown, no `has`,
 * or it threw), and callers treat null as "do not claim the destructive thing" —
 * the safe direction for a note, because the one thing this must never do is
 * print "the provider still answers for it" about a secret that is gone.
 */
async function providerHolds(name, providerName) {
  if (!providerName) return null;
  let p = null;
  try { p = (await listProviders()).find((x) => x.name === providerName) ?? null; } catch { return null; }
  if (!p || typeof p.has !== "function") return null;
  try { return (await p.has(name)) === true; } catch { return null; }
}

/**
 * Does a value the box holds under its OWN name also have a provider mirror?
 * `true` means "ask the provider before calling this healthy".
 *
 * Why this gate exists: `get`, `has` and `rm` all short-circuit on a local hit,
 * so a provider-backed name stored under its own name never reaches the ladder
 * and never gets a degraded verdict. The cheap signal for "provider-backed" is
 * the mirror entry, which `set` and every ladder hit write. A name that was only
 * ever typed by hand has no mirror, so a purely local cred still costs one local
 * read and zero provider traffic.
 *
 * Why this is NOT `isMirrorFresh`: a mirror is normally fresh, and a FRESH mirror
 * is exactly what makes resolveViaProvider skip the provider and answer "not
 * degraded". The degraded read stamps a ~5s TTL on the mirror, so in the seconds
 * right after `f creds get` (which is when an operator runs `has` or `forget`)
 * a freshness-gated check would answer "healthy" and let the destructive delete
 * through. A mirror's mere existence is the right trigger: it means "this name is
 * provider-backed, so ask", and asking is what the ladder does.
 */
async function mirrorExistsFor(name, state) {
  const st = state ?? (await requireUnlocked());
  const r = await daemonCall({ op: "has", name: MIRROR_PREFIX + name }, st.socket).catch(() => ({ exists: false }));
  return r?.exists === true;
}

/** Remove a socket/lockfile pair whose daemon is gone. A killed daemon leaves
 *  the socket FILE behind, and a new daemon cannot bind to it — so an
 *  auto-unlock that skips this fails with "socket already in use" and looks
 *  exactly like a broken key file. `unlock` has always done this; the auto path
 *  needs the same cleanup or it can never recover from a crash or reboot. */
function clearStaleSocket() {
  for (const f of [SOCKET, LOCKFILE]) {
    try {
      fs.unlinkSync(f);
    } catch {}
  }
}

/**
 * Auto-start a permanent daemon if one is configured and the box is closed.
 *
 * This is what makes a permanent unlock survive a reboot without anyone typing
 * a passphrase: the marker says "this store is allowed to open itself", the key
 * file says with what. It is best-effort and deliberately loud on failure — a
 * broken key file must never masquerade as "locked, just unlock it", and must
 * not warn on every command forever, so a hard failure clears the marker.
 *
 * Returns an unlocked state or null. Never prompts, never touches providers.
 */
async function autoUnlockPermanent() {
  const keyFile = readPermanentKey();
  if (!keyFile) return null;
  const read = readUnlockKeyFile(keyFile);
  if (read.error) {
    const errs = clearPermanentUnlock();
    writeErr(
      `f: permanent unlock is unusable (${read.error}); removed the permanent-unlock marker.` +
      `${errs.length ? ` Could not remove it: ${errs.join("; ")}` : ""}\n`
    );
    return null;
  }
  // No live daemon answered (that is why we are here), so anything on the socket
  // path is a corpse from the previous daemon.
  clearStaleSocket();
  const result = await startDaemon(read.key, 0);
  if (result.announcement?.ok) {
    // A permanent daemon keeps this process' event loop alive: the pipes to it
    // are open handles with no deadline, so a uck that merely read a cred would
    // never exit. The daemon is detached and self-sustaining, so drop our end of
    // the pipes; it keeps running and its own end stays writable.
    for (const s of [result.child?.stdout, result.child?.stderr, result.child?.stdin]) {
      try { s?.unref?.(); } catch {}
    }
    writeErr("f: unlocked permanently (key file)\n");
    return unlockedState();
  }
  // The key file no longer matches the box (restored backup? new store?). A
  // permanent unlock that cannot open the store is not a permanent unlock.
  const why = (result.stderr || "").trim().split("\n")[0] || result.announcement?.error || "daemon did not start";
  const errs = clearPermanentUnlock();
  writeErr(
    `f: permanent unlock failed (${why}); removed the permanent-unlock marker ` +
    `so the store stays locked until you unlock it by hand.` +
    `${errs.length ? ` Could not remove it: ${errs.join("; ")}` : ""}\n`
  );
  return null;
}

/** Ask for the permanent key file to be (re)created. Set when no key file
 *  existed; refused by `f creds unlock <passkey>`, which is an explicit one-shot
 *  unlock and must not silently install a permanent key. */
function ensureFDir() {
  fs.mkdirSync(F, { recursive: true });
}

function readLockfile() {
  try {
    return JSON.parse(fs.readFileSync(LOCKFILE, "utf8"));
  } catch {
    return null;
  }
}

function pidAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

function unlockedState() {
  const lf = readLockfile();
  if (!lf || !lf.pid || !pidAlive(lf.pid)) return null;
  const now = Date.now();
  // A permanent daemon stores ttl: null and has no deadline at all; `lf.start`
  // doubles as "when did this session begin" purely so `status` can show an age.
  if (lf.permanent) return { remainingMs: now - (lf.start ?? now), socket: lf.socket, pid: lf.pid, permanent: true };
  if (!Number.isFinite(lf.ttl)) {
    // A lockfile with no usable ttl is not a countdown we can honour. Treating
    // it as expired is the safe reading: it refuses service rather than serving
    // forever, and the next `unlock` rewrites it correctly.
    return null;
  }
  const expires = lf.start + lf.ttl * 1000;
  if (now >= expires) return null; // expired (daemon will clean itself up)
  return { remainingMs: expires - now, socket: lf.socket, pid: lf.pid, permanent: false };
}

/** Talk to the daemon over the socket. Returns the JSON response. */
function daemonCall(req, socketPath = SOCKET) {
  return new Promise((resolve, reject) => {
    const client = net.connect(socketPath, () => {
      client.write(JSON.stringify(req));
    });
    let buf = "";
    client.on("data", (c) => (buf += c));
    client.on("end", () => {
      try {
        resolve(JSON.parse(buf));
      } catch (e) {
        reject(e);
      }
    });
    client.on("error", reject);
  });
}

async function promptPasskey() {
  // Read the passkey from the TTY in raw mode without echoing it.
  if (!process.stdin.isTTY) {
    const rl = readline.createInterface({ input: process.stdin });
    const line = await new Promise((r) => rl.question("f: passkey: ", (a) => { rl.close(); r(a); }));
    return line;
  }
  return new Promise((resolve) => {
    const stdin = process.stdin;
    const wasRaw = stdin.isRaw;
    stdin.setRawMode(true);
    stdin.resume();
    stdin.setEncoding("utf8");
    writeErr("f: passkey: ");
    let buf = "";
    const cleanup = () => {
      stdin.removeListener("data", onData);
      stdin.setRawMode(wasRaw ?? false);
      stdin.pause();
    };
    const onData = (ch) => {
      const s = ch.toString();
      for (const c of s) {
        if (c === "\n" || c === "\r") {
          cleanup();
          writeErr("\n");
          resolve(buf);
          return;
        }
        if (c === "\x7f" || c === "\x08") {
          if (buf.length) buf = buf.slice(0, -1);
        } else if (c === "\x03") {
          cleanup();
          writeErr("\n");
          process.exit(1);
        } else {
          buf += c;
        }
      }
    };
    stdin.on("data", onData);
  });
}

/** Prompt for a value from the TTY (no echo). Reuses the passkey raw-mode
 *  pattern; returns the typed string, or null on Ctrl-C. */
async function promptVisible(label) {
  if (!process.stdin.isTTY) {
    const rl = readline.createInterface({ input: process.stdin });
    const line = await new Promise((r) => rl.question(label, (a) => { rl.close(); r(a); }));
    return line;
  }
  return new Promise((resolve) => {
    const stdin = process.stdin;
    const wasRaw = stdin.isRaw;
    stdin.setRawMode(true);
    stdin.resume();
    stdin.setEncoding("utf8");
    writeErr(label);
    let buf = "";
    const cleanup = (done) => {
      stdin.removeListener("data", onData);
      stdin.setRawMode(wasRaw ?? false);
      stdin.pause();
      if (done) writeErr("\n");
    };
    const onData = (ch) => {
      const s = ch.toString();
      for (const c of s) {
        if (c === "\n" || c === "\r") { cleanup(true); resolve(buf); return; }
        if (c === "\x7f" || c === "\x08") { if (buf.length) buf = buf.slice(0, -1); }
        else if (c === "\x03") { cleanup(true); resolve(null); }
        else { buf += c; }
      }
    };
    stdin.on("data", onData);
  });
}

/**
 * A prompt function for `fill`. In a TTY, prompts interactively (no echo).
 * In non-TTY (piped), reads one line per call from a SINGLE shared readline so
 * a piped multi-line input fills multiple waiters in sequence. */
function makeFillPrompt() {
  if (process.stdin.isTTY) {
    // Interactive: prompt one at a time, no echo.
    return (label) => promptVisible(label);
  }
  // Non-TTY (piped): read all of stdin up front, serve one line per prompt.
  // This makes `printf 'V1\nV2\n' | f creds fill` fill multiple waiters.
  const lines = [];
  let buf = "";
  const done = new Promise((res) => {
    if (!process.stdin.readable) return res();
    process.stdin.setEncoding("utf8");
    process.stdin.on("data", (c) => {
      buf += c;
      let i;
      while ((i = buf.indexOf("\n")) >= 0) {
        lines.push(buf.slice(0, i));
        buf = buf.slice(i + 1);
      }
    });
    process.stdin.on("end", () => { if (buf) lines.push(buf); res(); });
  });
  let idx = 0;
  return async (label) => {
    writeErr(label);
    await done;
    const v = idx < lines.length ? lines[idx++] : "";
    return v;
  };
}

/**
 * Start the daemon. `ttl` of 0 means permanent (see daemon.js).
 *
 * The daemon, not the filesystem, is the authority on whether it came up: it
 * announces {ok, ttl, permanent, error} on stdout before it can be detached.
 * Watching for the socket file used to be the only signal, which could not tell
 * "daemon refused the passkey" from "daemon is still starting", and could not
 * see a ttl the daemon had rewritten (the `--permanent` request goes in as one
 * flag and comes back as ttl=0).
 */
async function startDaemon(passkey, ttl) {
  let daemonErr = "";
  const expiresAt = ttl ? Date.now() + ttl * 1000 : 0;
  const child = spawn(process.execPath, [DAEMON, "--socket", SOCKET, "--lockfile", LOCKFILE, "--ttl", String(ttl), "--creds", CREDS, "--expires-at", String(expiresAt)], {
    detached: true,
    // Daemon stderr was `ignore`d, so the one message that matters — `wrong
    // passkey` — was thrown away, and the CLI fell through to `unlocked`.
    stdio: ["pipe", "pipe", "pipe"],
  });
  child.stderr?.on("data", (c) => (daemonErr += c));

  const announcement = await new Promise((resolve) => {
    let line = "";
    let settled = false;
    const finish = (v) => {
      if (!settled) {
        settled = true;
        resolve(v);
      }
    };
    child.stdout?.setEncoding("utf8");
    child.stdout?.on("data", (c) => {
      line += c;
      const nl = line.indexOf("\n");
      if (nl < 0) return;
      try {
        finish(JSON.parse(line.slice(0, nl)));
      } catch {
        finish(null);
      }
    });
    child.on("error", (e) => {
      daemonErr += `\n${e.message}`;
      finish(null);
    });
    child.on("exit", () => finish(null));
    child.stdin.on("error", () => {}); // EPIPE when the daemon exits before reading the passkey
    child.stdin.write(passkey);
    child.stdin.end();
    // Cap the wait so a wedged daemon cannot hang the CLI forever.
    setTimeout(() => finish(null), 15000).unref();
  });

  if (announcement?.ok) {
    // Only detach once the daemon has proved it is serving. If we unref'd a
    // daemon that then died, the parent would have nothing keeping its event
    // loop alive and would exit before reading the failure.
    child.unref();
  } else {
    try { child.kill("SIGKILL"); } catch {}
  }
  return { announcement, stderr: daemonErr, child };
}

/** Explain a failed start in the operator's terms. */
function reportUnlockFailure({ announcement, stderr }) {
  const why = (stderr || "").trim().split("\n")[0] || announcement?.error || "daemon did not start";
  if (/wrong passkey/i.test(stderr || "")) {
    writeErr(
      "f: wrong passkey — nothing was unlocked and nothing was written.\n" +
      "   The store is unchanged. If the passkey is genuinely lost, the entries\n" +
      "   are unrecoverable; restore a backup with: f creds restore <file>\n"
    );
  } else {
    writeErr(`f: could not unlock: ${why}\n`);
  }
}

async function unlock(passkeyArg, ttl, opts = {}) {
  ensureFDir();
  // The file existing says nothing about the key it holds — a daemon started with
  // a wrong passkey serves `ls` fine and fails later on every `get`. Probe it.
  const live = await probeSocket(SOCKET);
  if (live) {
    writeErr(`f: already unlocked (${fmt(live.remainingMs)}${live.permanent ? ", permanent" : ""} left)\n`);
    return true;
  }
  // A socket file whose daemon is gone (or whose key is bad) must be cleared,
  // or the next unlock would report instant false success.
  if (fs.existsSync(SOCKET)) clearStaleSocket();

  // A requested ttl overrides an existing key file; supplying a passkey by hand
  // is an explicit, one-shot unlock and must not quietly become permanent.
  let permanent = !!opts.permanent;
  let keyFile = opts.keyFile ?? null;
  if (!permanent && !passkeyArg && !opts.keyFile && ttl === undefined) {
    const configured = readPermanentKey();
    if (configured) {
      permanent = true;
      keyFile = configured;
    }
  }

  let keyFromFile = null;
  if (permanent && !passkeyArg) {
    const target = keyFile ?? UNLOCKKEY;
    if (!fs.existsSync(target)) {
      if (!opts.createKey) {
        writeErr(
          `f: no unlock key at ${target}. Create one with:\n` +
          `   f creds unlock --permanent   (writes the key, then unlocks)\n`
        );
        return false;
      }
      // Generate, then read back through the same permission-checked path so the
      // file we unlock with is the file we just verified is 0600 and non-empty.
      const created = createUnlockKey(target, opts.keyLabel ?? "f creds permanent unlock key");
      if (created.error) {
        writeErr(`f: ${created.error}\n`);
        return false;
      }
      writeErr(`f: wrote unlock key ${target} (0600)\n`);
    }
    const read = readUnlockKeyFile(target);
    if (read.error) {
      writeErr(`f: ${read.error}\n`);
      return false;
    }
    keyFromFile = read;
  }

  const passkey = passkeyArg ?? keyFromFile?.key ?? (await promptPasskey());
  if (!passkey) {
    writeErr("f: no passkey\n");
    return false;
  }
  const effectiveTtl = permanent ? 0 : (ttl ?? DEFAULT_TTL);
  const result = await startDaemon(passkey, effectiveTtl);
  if (!result.announcement?.ok) {
    reportUnlockFailure(result);
    return false;
  }

  // Trust the daemon's own ttl: `--permanent` is a request, ttl 0 is the fact.
  permanent = !!result.announcement.permanent;
  if (permanent) {
    writePermanentMarker(keyFromFile?.file ?? UNLOCKKEY, {
      source: passkeyArg ? "argument" : "key-file",
    });
    writeErr("f: unlocked permanently (no expiry). Revert with: f creds lock\n");
  }
  return true;
}

/** Create the unlock key file with a tight mode. The value is random, so
 *  writing it through a descriptor is fine — it is never a user passphrase. */
function createUnlockKey(file, label) {
  try {
    const fd = fs.openSync(file, "wx", 0o600);
    try {
      fs.writeFileSync(fd, crypto.randomBytes(32).toString("hex") + "\n");
    } finally {
      fs.closeSync(fd);
    }
    fs.chmodSync(file, 0o600);
    return { file };
  } catch (e) {
    if (e.code === "EEXIST") {
      return { error: `${file} already exists — refusing to overwrite an existing unlock key` };
    }
    return { error: `could not create ${file}: ${e.message}` };
  }
}

function writePermanentMarker(keyFile, extra = {}) {
  try {
    fs.writeFileSync(UNLOCKMARK, JSON.stringify({ keyFile, since: Date.now(), ...extra }, null, 2), { mode: 0o600 });
    try { fs.chmodSync(UNLOCKMARK, 0o600); } catch {}
    return true;
  } catch (e) {
    // The daemon is unlocked either way; a missing marker only costs auto-restart
    // after a crash, so say so rather than failing an unlock that worked.
    writeErr(`f: unlocked, but could not write ${UNLOCKMARK}: ${e.message}\n`);
    return false;
  }
}

/**
 * Stop the daemon and zeroize the key. For a permanently-unlocked store this
 * also clears the auto-unlock marker: otherwise the very next `f creds get`
 * would start a new daemon from the key file and the operator's `lock` would
 * appear to have done nothing. The key file itself survives (it is a secret you
 * may want to keep) unless --purge asks for its deletion.
 */
function lock(opts = {}) {
  const lf = readLockfile();
  const hadMarker = !!readPermanentKey();
  const keyPath = readPermanentKey() ?? UNLOCKKEY;
  const errs = clearPermanentUnlock({ removeKey: !!opts.purge });
  // Read the paths BEFORE clearing them: a message that reports what it deleted
  // must not print `undefined` for the file it just removed.
  const describe = (verb) =>
    verb +
    (hadMarker ? " and removed the permanent-unlock marker" : "") +
    (opts.purge ? ` and deleted ${keyPath}` : "") +
    (errs.length ? ` (${errs.join("; ")})` : "") +
    "\n";
  if (!lf || !pidAlive(lf.pid)) {
    if (hadMarker) {
      // The marker is the only thing that makes this store auto-openable, so
      // removing it is the meaningful outcome even with no daemon to signal.
      writeErr(describe("f: no daemon was running; removed the permanent-unlock marker"));
    } else {
      writeErr("f: not unlocked\n");
      for (const f of [SOCKET, LOCKFILE]) try { fs.unlinkSync(f); } catch {}
    }
    return;
  }
  process.kill(lf.pid, "SIGTERM");
  writeErr(describe("f: locked"));
}

/**
 * State for the programmatic API. A configured permanent unlock may open itself
 * here; an unconfigured one must NEVER prompt, because a uck in a pipeline is
 * not a human at a terminal. Still returns null when locked — `CredsError.locked`
 * is how sibling ucks decide to ask for `f creds fill`.
 */
async function apiState() {
  const state = unlockedState();
  if (state) return state;
  return autoUnlockPermanent();
}

async function requireUnlocked() {
  let state = unlockedState();
  if (!state) state = await autoUnlockPermanent();
  if (!state) {
    writeErr("f: creds locked. Run `f creds unlock`\n");
    process.exit(1);
  }
  return state;
}

async function op(name, value) {
  const state = await requireUnlocked();
  const resp = await daemonCall({ op: name, name: value?.name, value: value?.value }, state.socket);
  if (!resp.ok) {
    writeErr(`f: ${resp.error}\n`);
    process.exit(1);
  }
  return resp;
}

/** Read all of stdin as a Buffer (for `pack -`). */
function readStdinBuf() {
  return new Promise((resolve, reject) => {
    const chunks = [];
    process.stdin.on("data", (c) => chunks.push(Buffer.from(c)));
    process.stdin.on("end", () => resolve(Buffer.concat(chunks)));
    process.stdin.on("error", reject);
  });
}

/** Raw (binary-safe) get: returns a Buffer via the daemon's base64 op. */
async function getBuf(name, state) {
  const r = await daemonCall({ op: "get", name, b64: true }, state.socket);
  if (!r.ok) throw new Error(r.error);
  return Buffer.from(r.b64 ?? "", "base64");
}

/** Store raw bytes for a name (one daemon round-trip, no argv/shell/size limits). */
async function setBuf(name, buf, state) {
  const r = await daemonCall({ op: "set", name, value: { b64: buf.toString("base64") } }, state.socket);
  if (!r.ok) throw new Error(r.error);
}

/** Bulk-write entries in ONE daemon round-trip (daemon stages -> all-or-nothing). */
async function daemonImport(items, state) {
  const r = await daemonCall({ op: "import", items }, state.socket);
  if (!r.ok) throw new Error(r.error);
  return r.count;
}

/** Manifest of packed files: { "file:<abs>": meta }. Kept as a normal cred entry. */
const FILES_KEY = "files";

async function loadIndex(state) {
  try {
    const r = await daemonCall({ op: "get", name: FILES_KEY }, state.socket);
    if (!r.ok || r.value == null || r.value === "") return {};
    const j = JSON.parse(r.value);
    return j && typeof j === "object" && !Array.isArray(j) ? j : {};
  } catch (e) {
    throw new Error(`manifest '${FILES_KEY}' is unreadable (${e.message}) — refusing to touch it; inspect with: f creds get ${FILES_KEY}`);
  }
}
async function saveIndex(idx, state) {
  await setBuf(FILES_KEY, Buffer.from(JSON.stringify(idx, null, 2), "utf8"), state);
}

function expandTilde(p) {
  return p.startsWith("~") ? path.join(process.env.HOME ?? "", p.slice(1)) : p;
}
function looksLikePath(a) {
  return a.startsWith("/") || a.startsWith("~/") || a.startsWith("./") || a.startsWith("../");
}

/*
 * Directory-ness must be resolved through a symlink, exactly as the providers uck
 * does (see providers/index.js `isDir`, and uck/index.js which has always used
 * statSync). `fs.readdirSync(..., { withFileTypes: true })` hands back `Dirent`s
 * built from the readdir entry itself, so `Dirent.isDirectory()` is FALSE for a
 * symlink even when the link points at a directory. Both gates below used it as
 * their only directory test, so a uck tree staged as symlinks — a linked
 * checkout, a store assembled out of per-uck links — came back with NOTHING and
 * no error of any kind: `f creds pack <dir>/...` silently packed zero files, and
 * the import list silently reported "no ucks" for a directory that plainly had
 * some. `fs.statSync` follows the link, which is the question we actually care
 * about: can this path be read as a directory. A broken link throws, and a throw
 * means "not a directory".
 *
 * KNOWN REMAINING GAP, deliberately out of scope here: `walk()`'s sibling
 * `ent.isFile()` has the same blindness — a symlinked FILE is still invisible to
 * the walk. Directory-ness is the case that produced the silent zero, so that is
 * what this converts; a symlinked file remains a named gap.
 */
function isDir(p) {
  try {
    return fs.statSync(p).isDirectory();
  } catch {
    return false;
  }
}

/**
 * Warn when a directory that HAS entries contributes nothing, so a silent zero is
 * never the only signal — the same contract `warnEmptyBucket` gives the providers
 * scan. Once per directory per process, so a repeated scan does not spam.
 */
const warnedDirs = new Set();
function warnEmptyUckDir(dir, scanned) {
  if (warnedDirs.has(dir)) return;
  warnedDirs.add(dir);
  writeErr(
    `f creds: warning: ${dir} yielded 0 ucks (scanned ${scanned} entr${scanned === 1 ? "y" : "ies"})\n`,
  );
}

/** Recurse a dir into { file } targets, skipping node_modules/.git. */
function walk(dir) {
  const out = [];
  for (const ent of fs.readdirSync(dir, { withFileTypes: true }).sort((x, y) => (x.name < y.name ? -1 : 1))) {
    if (ent.name === "node_modules" || ent.name === ".git") continue;
    const p = path.join(dir, ent.name);
    // Directory-ness is resolved through a symlink — see isDir().
    if (isDir(p)) out.push(...walk(p));
    else if (ent.isFile()) out.push({ file: p });
  }
  return out;
}

/** Expand pack targets: files, '-' = stdin, or '<dir>/...' = every uck dir in <dir>. */
function expandTargets(rest) {
  const targets = [];
  for (const spec of rest) {
    if (spec === "-") { targets.push({ stdin: true }); continue; }
    const m = /^(.*?)\/\.\.\.$/.exec(spec);
    if (m) {
      const dir = path.resolve(m[1]);
      if (!fs.existsSync(dir) || !fs.statSync(dir).isDirectory()) throw new Error(`not a directory: ${dir}`);
      const entries = fs.readdirSync(dir, { withFileTypes: true });
      // Directory-ness is resolved through a symlink — see isDir(). The
      // guard on the line above already asks the question this list forgot.
      const ucks = entries
        .filter((d) => isDir(path.join(dir, d.name)) && fs.existsSync(path.join(dir, d.name, "index.js")))
        .map((d) => d.name).sort();
      // A directory that HAS entries but contributes nothing is the silent-zero
      // case: say so on stderr before the throw ends the command.
      if (!ucks.length) warnEmptyUckDir(dir, entries.length);
      if (!ucks.length) throw new Error(`no ucks (dirs with index.js) under ${dir}`);
      for (const u of ucks) targets.push(...walk(path.join(dir, u)));
      continue;
    }
    const p = path.resolve(spec);
    if (!fs.existsSync(p)) throw new Error(`no such file: ${spec}`);
    if (fs.statSync(p).isDirectory()) throw new Error(`${spec} is a directory — use '${spec}/...' for ucks, or name files`);
    targets.push({ file: p });
  }
  return targets;
}

async function pack(targets, { as, force, dryRun } = {}) {
  const state = await requireUnlocked();
  const idx = await loadIndex(state);
  const items = [];
  const rows = [];
  let mode = null;

  const stdinOnly = targets.length === 1 && targets[0].stdin;
  if (stdinOnly) {
    const name = as;
    if (!name) throw new Error("pack - needs --as <name> (stdin has no path)");
    const buf = await readStdinBuf();
    items.push({ name, b64: buf.toString("base64") });
    rows.push({ name, bytes: buf.length });
  } else {
    for (const t of targets) {
      const buf = fs.readFileSync(t.file);
      if (buf.includes(0) && !force) {
        throw new Error(`${t.file}: contains NUL (binary) — pass --force to pack it anyway`);
      }
      const key = "file:" + t.file;
      const m = fs.statSync(t.file).mode & 0o777;
      if (mode === null) mode = m; else if (m !== mode) mode = false;
      items.push({ name: key, b64: buf.toString("base64") });
      rows.push({ name: key, bytes: buf.length, replace: key in idx });
      idx[key] = { bytes: buf.length, mode: m, packed: new Date().toISOString() };
    }
  }

  if (dryRun) {
    for (const r of rows) writeOut(`would pack\t${r.name}\t${r.bytes}${r.replace ? "\t(replaces existing)" : ""}\n`);
    return;
  }

  await daemonImport(items, state);            // atomic: all items or none
  if (!stdinOnly) await saveIndex(idx, state); // manifest after the data
  for (const r of rows) writeOut(`packed\t${r.name}\t${r.bytes}\n`);
  if (mode) writeOut(`packed\tmode\t${mode.toString(8)}\n`);
  writeOut(`ok\t${items.length} item(s)\n`);
}

/** Build restore specs from argv. Handles `--all`, `<abs>`, `bare`, and
 *  `<src> => <dst>` (the arrow arrives as its OWN argv token because f's harness
 *  passes positionals only). Returns { all, specs }. */
function buildUnpackSpecs(args_) {
  if (args_.includes("--all")) return { all: true, specs: [] };
  const specs = [];
  for (let i = 0; i < args_.length; i++) {
    const a = args_[i];
    if (a === "=>" || a === "->") {
      const prev = specs[specs.length - 1];
      const dst = args_[++i];
      if (!prev || !dst) throw new Error(`bad '${a}' mapping (want '<src> ${a} <dst>')`);
      prev.key = prev.bare ? prev.orig : "file:" + prev.orig;
      prev.dest = path.resolve(expandTilde(dst));
      continue;
    }
    if (a.includes("=>")) {
      const j = a.indexOf("=>");
      const src = a.slice(0, j).trim(), dst = a.slice(j + 2).trim();
      if (!src || !dst) throw new Error(`bad mapping '${a}' (want '<src> => <dst>')`);
      specs.push({ key: looksLikePath(src) ? "file:" + path.resolve(expandTilde(src)) : src, dest: path.resolve(expandTilde(dst)) });
      continue;
    }
    if (looksLikePath(a)) {
      const p = path.resolve(expandTilde(a));
      specs.push({ key: "file:" + p, dest: p, orig: a });
      continue;
    }
    specs.push({ key: a, dest: path.resolve(a), bare: true, orig: a });
  }
  return { all: false, specs };
}

async function unpack(args_, { force, dir } = {}) {
  const state = await requireUnlocked();
  if (args_.includes("--all") && dir && force) {
    throw new Error("--all --dir --force is refused: --dir is for safe staging — resolve existing files yourself, or map paths explicitly");
  }
  let mode = null;

  // raw to stdout: `<name> -`
  if (args_.includes("-")) {
    const name = args_.filter((x) => x !== "-")[0];
    if (!name) throw new Error("unpack - needs <name>");
    const key = looksLikePath(name) ? "file:" + path.resolve(expandTilde(name)) : name;
    const buf = await getBuf(key, state);
    writeOut(buf);
    writeErr(`f creds: wrote ${buf.length} bytes of '${key}' to stdout\n`);
    return;
  }

  const built = buildUnpackSpecs(args_);
  let specs = built.specs;
  if (built.all) {
    const idx = await loadIndex(state);
    const keys = Object.keys(idx);
    if (!keys.length) throw new Error(`nothing packed (manifest '${FILES_KEY}' is empty)`);
    specs = keys.map((k) => {
      const p = k.startsWith("file:") ? k.slice(5) : null;
      if (!p || !p.startsWith("/")) throw new Error(`manifest key '${k}' is not a packed absolute path — refusing to guess a destination`);
      return { key: k, dest: p };
    });
    const modes = new Set(keys.map((k) => idx[k]?.mode));
    if (modes.size === 1) mode = [...modes][0];
  }

  if (dir) for (const s of specs) s.dest = path.join(dir, s.dest.replace(/^\//, ""));

  const planned = [];
  for (const s of specs) {
    const r = await daemonCall({ op: "has", name: s.key, b64: true }, state.socket);
    if (!r.ok) throw new Error(r.error);
    if (!r.exists) throw new Error(`no such cred: ${s.key}${s.bare ? " (for a file, pass an absolute path)" : ""}`);
    planned.push({ ...s, b64: r.b64, exists: fs.existsSync(s.dest) });
  }
  for (const p of planned) {
    if (p.exists && !force) throw new Error(`${p.dest} already exists — pass --force to overwrite (a .bak is written either way once you do)`);
  }
  for (const p of planned) {
    const buf = Buffer.from(p.b64 ?? "", "base64");
    fs.mkdirSync(path.dirname(p.dest), { recursive: true });
    if (p.exists) {
      const bak = `${p.dest}.bak`;
      fs.copyFileSync(p.dest, bak);
      writeOut(`backed-up\t${p.dest}\t${bak}\n`);
    }
    fs.writeFileSync(p.dest, buf);
    if (mode != null) fs.chmodSync(p.dest, mode);
    writeOut(`restored\t${p.key}\t${p.dest}\t${buf.length}\n`);
  }
  writeOut(`ok\t${planned.length} file(s)\n`);
}

/** List the manifest: terse rows, or full JSON with --json. */
async function filesLs({ json } = {}) {
  const state = await requireUnlocked();
  const idx = await loadIndex(state);
  const keys = Object.keys(idx);
  if (json) { writeOut(JSON.stringify(idx, null, 2) + "\n"); return; }
  if (!keys.length) { writeOut("(nothing packed — f creds files pack <path>)\n"); return; }
  for (const k of keys) {
    const p = k.startsWith("file:") ? k.slice(5) : k;
    const e = idx[k] ?? {};
    const mode = typeof e.mode === "number" ? e.mode.toString(8) : "?";
    writeOut(`${p}\t${e.bytes ?? "?"}\t${mode}\t${e.packed ?? "?"}\n`);
  }
  writeOut(`ok\t${keys.length} file(s)\n`);
}

/**
 * Parse a duration into whole seconds. Accepts a bare number (seconds),
 * unit suffixes (s/m/h/d/w), or combined parts: "90", "45s", "10m", "1h30m",
 * "2h", "1d", "1d6h30m", "2w". Units: s/m(=min)/h/d/w. No clamp — the caller
 * gets what it asks for (note Node's setTimeout caps out near ~24.8 days).
 */
function parseDurationSec(v, label = "duration") {
  const str = String(v).trim();
  if (str === "") throw new Error(`${label} is empty`);
  if (/^\d+$/.test(str)) return parseInt(str, 10); // bare seconds
  const units = { s: 1, m: 60, h: 3600, d: 86400, w: 604800 };
  let total = 0, matched = 0;
  const re = /(\d+)\s*([smhdw])/g;
  let m;
  while ((m = re.exec(str))) { total += parseInt(m[1], 10) * units[m[2]]; matched += m[0].length; }
  if (matched === 0 || matched !== str.replace(/\s+/g, "").length) {
    throw new Error(`invalid ${label} '${v}' (use e.g. 5m, 2h, 1d, 2w, 1d6h30m, or plain seconds)`);
  }
  return total;
}

function fmt(ms) {
  const s = Math.floor(ms / 1000);
  const m = Math.floor(s / 60);
  return m > 0 ? `${m}m ${s % 60}s` : `${s}s`;
}

/** Shared waiter registry (on disk, visible across processes). A uck that
 *  calls wait() records itself here; `f creds waiters`/`fill` in another
 *  terminal read it. Lives at ~/.f/.creds-waiters.json. */
const WAITERS = path.join(process.env.HOME ?? "", ".f", ".creds-waiters.json");

function readWaiters() {
  try { return JSON.parse(fs.readFileSync(WAITERS, "utf8")); } catch { return {}; }
}
function writeWaiters(obj) {
  try {
    fs.mkdirSync(path.dirname(WAITERS), { recursive: true });
    fs.writeFileSync(WAITERS, JSON.stringify(obj, null, 2));
  } catch {}
}
function addWaiter(name, by) {
  const w = readWaiters();
  w[name] = { startedAt: Date.now(), by: by ?? "unknown" };
  writeWaiters(w);
}
function clearWaiter(name) {
  const w = readWaiters();
  if (name in w) { delete w[name]; writeWaiters(w); }
}

/** Candidate cred names for a base URL: `host:port` first, then the bare host.
 *  Exported so a uck keyed on an instance URL does not re-implement host parsing
 *  (every copy of that parsing in this tree drifted). */
export function credNamesFor(base) {
  if (!base) return [];
  let host;
  try {
    host = new URL(base).host || null;
  } catch {
    host = String(base).replace(/^https?:\/\//, "").replace(/^ssh:\/\/@?/, "").split("/")[0] || null;
  }
  if (!host) return [];
  return host.includes(":") ? [host, host.split(":")[0]] : [host];
}

/**
 * The single entry point for a uck that needs a credential (CONTRACT.md §6.1).
 *
 * Every uck used to roll this itself: read `~/.f/.creds-daemon`, decide
 * locked/unlocked from the raw lockfile, then maybe call credsApi. That put a
 * copy of creds' internal state machine in six other modules, and the copies
 * drifted — when `f creds unlock --permanent` started writing `{ttl: null,
 * permanent: true}`, all of them tested `!lf.ttl` or computed
 * `start + ttl*1000`, concluded "expired at t=0", and reported `creds are
 * locked` for a box that `f creds status` called `unlocked (permanent)`. A
 * permanent session has no deadline; `start` is only its age. Only this module
 * gets to decide what "unlocked" means, because only this module can also act
 * on it: apiState() revives a configured permanent daemon after a reboot/OOM
 * kill, which a file read cannot do.
 *
 * So: ask, don't peek. `resolveCred` is one call that answers the whole
 * question, and its `reason` is a CONTRACT.md §7.2 kind, not a private word.
 *
 *   resolveCred({ names: ["forgejo.kensand.net"] })
 *   resolveCred({ host: "https://forgejo.kensand.net" })   // names derived
 *   resolveCred({ names, flagToken, envVars: { FORGEJO_TOKEN: process.env.FORGEJO_TOKEN }, waitMs })
 *
 * -> { token, src }                             success
 * -> { token: null, reason, host?, detail? }    failure, reason ∈ the five kinds:
 *      locked    store closed, no permanent unlock -> `f creds unlock`
 *      missing   open box, no local value, no provider hit -> `f creds set <name> <v>`
 *      provider  a provider was reached and failed; `detail` is its message
 *      no-store  credsApi absent and the socket unreachable — NOT "not configured"
 *      timeout   `waitMs` elapsed without a value
 *
 * Rules: never prompts, never prints, never does provider traffic while locked,
 * and never blocks unless `waitMs` is given. `flagToken`/`envVars` win before
 * any creds call so an explicit credential costs no daemon round trip.
 */
export async function resolveCred(opts = {}) {
  const { names, host, flagToken, envVars = {}, waitMs = 0, timeoutMs = 30000, raw = false } = opts;
  if (typeof flagToken === "string" && flagToken) return { token: flagToken, src: "--token" };
  for (const [env, val] of Object.entries(envVars)) {
    if (val) return { token: val, src: env };
  }

  let list = (Array.isArray(names) ? names : names ? [names] : []).filter(Boolean);
  if (!list.length && host) list = credNamesFor(typeof host === "string" ? host : host?.base);
  if (!list.length) throw new Error("resolveCred: pass { names } or { host } \u2014 nothing to look up");

  const probeName = list[0];
  // A permanent unlock may restart its own daemon, and that is not "blocking":
  // one spawn, no prompt, no provider traffic. So the store is opened FIRST even
  // under --wait \u2014 `--wait` on a permanently unlocked box means "wait for the
  // value", not "block for 300s on a store that can open itself" (creds' own
  // waiter has always applied this rule; a uck that peeks at the lockfile cannot).
  let state = await apiState();
  if (!state && !waitMs) return { token: null, reason: "locked", host: probeName };

  let providerError = null;
  const attempt = async () => {
    for (const name of list) {
      try {
        const r = await withDeadline(
          raw ? rawLookup(name, state) : lookupCred(name, {}),
          timeoutMs,
          `creds lookup '${name}'`,
        );
        if (r?.value != null && (Buffer.isBuffer(r.value) ? r.value.length : r.value !== "")) {
          return { token: r.value, src: r.source ? `${name} via ${r.source}` : `creds:${name}`, source: r.source, warning: r.warning };
        }
        if (r?.error) providerError = { host: name, detail: r.error };
        else if (r?.locked) return { token: null, reason: "locked", host: name };
      } catch (e) {
        const kind = classifyThrown(e);
        if (kind === "locked") return { token: null, reason: "locked", host: name };
        if (kind === "provider") providerError = { host: name, detail: e?.message ?? String(e) };
        /* missing / timeout: try the next candidate name */
      }
    }
    return null;
  };

  // Open box: one pass, no waiting. `--wait` exists to wait for a value that a
  // human is about to set, so it must not short-circuit just because the box is
  // already open \u2014 that made `f fj --wait` answer `missing` in 0ms instead of
  // blocking for the cred, while a *locked* box waited correctly. Same command,
  // two behaviours, neither explainable from the outside.
  if (!waitMs) {
    const hit = await attempt();
    if (hit) return hit;
    if (providerError) return { token: null, reason: "provider", ...providerError };
    return { token: null, reason: "missing", host: probeName };
  }

  // Blocking path. wait() registers the waiter BEFORE polling, so `f creds
  // waiters`/`fill` in another terminal can see and answer the request.
  const deadline = Date.now() + waitMs;
  let lastErr = null;
  for (const name of list) {
    const left = deadline - Date.now();
    if (left <= 0) break;
    try {
      const v = await wait(name, { timeout: left });
      if (v != null && v !== "") return { token: v, src: `creds:${name} (waited)` };
    } catch (e) {
      lastErr = e;
    }
    // A waiter only polls the local box. Re-run the full ladder here so a
    // provider-backed (vault) cred is reachable by a uck that asked to wait \u2014
    // otherwise --wait would time out on a credential `f creds get` returns
    // instantly.
    state = (await apiState()) || state;
    if (state) {
      const hit = await attempt();
      if (hit) return hit;
      if (providerError) return { token: null, reason: "provider", ...providerError };
    }
    if (Date.now() >= deadline) break;
  }
  if (providerError) return { token: null, reason: "provider", ...providerError };
  if (lastErr?.kind === "locked") return { token: null, reason: "locked", host: probeName, detail: lastErr.message };
  return {
    token: null,
    reason: "timeout",
    host: probeName,
    detail: lastErr?.message ?? `timed out after ${waitMs}ms waiting for '${probeName}'`,
  };
}

/** Byte-exact twin of lookupCred for a caller that must not lose bytes.
 *  `f ssh` needs it: a PEM without its trailing newline is rejected by
 *  `ssh-add -`, and the string path utf8-decodes (and the daemon trims) on the
 *  way out. Order matches lookupCred: local entry, then the provider ladder —
 *  a vault-backed key exists only as `mirror:<name>`, so a raw socket read of
 *  the plain name misses it and the uck concludes "no key stored". */
async function rawLookup(name, state) {
  const r = await daemonCall({ op: "get", name, b64: true }, state.socket);
  if (r.ok && (r.b64 != null || r.value != null)) {
    const buf = r.b64 != null ? Buffer.from(r.b64, "base64") : Buffer.from(String(r.value), "utf8");
    if (buf.length) return { value: buf, source: isMirrorKey(name) ? `mirror (${name.slice(MIRROR_PREFIX.length)})` : `local:${name}` };
  }
  // Provider ladder, then the raw mirror key — same ladder as the string path,
  // so a hit is byte-exact regardless of which layer served it.
  const res = await resolveViaProvider(name, {
    getCred: (k) => rawGet(k, state),
    setMirror: (k, v, t) => setMirror(k, v, t, state),
    isFresh: (n, t) => isMirrorFresh(n, t),
  });
  if (res.value != null) {
    const buf = Buffer.isBuffer(res.value) ? res.value : Buffer.from(String(res.value), "utf8");
    return {
      value: buf,
      source: res.mirror ? `mirror (${res.mirror})` : `${res.provider}:${name}`,
      warning: res.warning,
      degraded: res.degraded === true,
      unverified: res.unverified === true && res.degraded !== true,
    };
  }
  if (res.error) return { error: `provider '${res.provider}' failed: ${res.error}` };
  const mirrored = await daemonCall({ op: "get", name: MIRROR_PREFIX + name, b64: true }, state.socket);
  if (mirrored.ok && (mirrored.b64 != null || mirrored.value)) {
    const buf = mirrored.b64 != null ? Buffer.from(mirrored.b64, "base64") : Buffer.from(String(mirrored.value), "utf8");
    if (buf.length) return { value: buf, source: "mirror (unverified)", stale: true };
  }
  return { missing: true };
}

/** Last resort for a process with no creds uck in its registry (CONTRACT.md C3).
 *  Reports `no-store` when the socket cannot be reached, which is an
 *  availability failure and NOT the same as "you never configured this". */
async function rawCredRead(names, timeoutMs = 3000, raw = false) {
  // apiState(), NOT unlockedState(): the whole point of the permanent unlock is
  // that a configured store restarts itself, and this is the entry point a
  // process without a creds uck falls back to. Using the bare state read made
  // `f fj` report `creds are locked` on a permanently unlocked box for the
  // original reason all over again — same root cause, one layer down.
  let st;
  try {
    st = await apiState();
  } catch {
    return { token: null, reason: "no-store" };
  }
  if (!st) return { token: null, reason: "locked" };
  let got = null;
  for (const name of names) {
    try {
      const req = raw ? { op: "get", name, b64: true } : { op: "get", name };
      const r = await Promise.race([
        daemonCall(req, st.socket),
        new Promise((_, rej) => setTimeout(() => rej(new Error("timeout")), timeoutMs)),
      ]);
      const val = r?.b64 != null ? Buffer.from(r.b64, "base64") : r?.value;
      if (r?.ok && val != null && (Buffer.isBuffer(val) ? val.length : val !== "")) { got = val; break; }
    } catch {
      return { token: null, reason: "no-store" };
    }
  }
  // A raw socket read sees only local entries: no provider ladder, no mirrors
  // under their plain name. Say so, or a vault-backed cred looks unconfigured.
  return got != null
    ? { token: got, src: `socket:${names[0]} (local only)`, localOnly: true }
    : { token: null, reason: "missing", host: names[0], localOnly: true };
}

/** wait() across several candidate names: first value wins, one deadline total. */
async function waitCredWith(list, waitMs, pollBudgetMs = 5000) {
  // The caller's patience is `waitMs`. `timeoutMs` bounds a *single read* against
  // a daemon that may be wedged; letting it bound the whole wait turned
  // `--wait 4` into a 30s hang, which is the exact failure shape this whole
  // resolver exists to remove.
  const deadline = Date.now() + waitMs;
  let lastErr = null;
  for (const name of list) {
    const left = deadline - Date.now();
    if (left <= 0) break;
    try {
      const v = await wait(name, { timeout: Math.min(left, pollBudgetMs) });
      if (v != null && v !== "") return { token: v, src: `creds:${name} (waited)` };
    } catch (e) {
      lastErr = e;
    }
    if (Date.now() >= deadline) break;
  }
  if (lastErr?.kind === "locked") throw lastErr;
  throw Object.assign(new Error(lastErr?.message ?? `timed out after ${waitMs}ms waiting for a credential`), { kind: "timeout" });
}

/** Thrown value -> §7.2 kind, and the mapping is TOTAL: every throw from every
 *  creds entry point lands on exactly one kind. Structural first
 *  (CredsError.kind, version >= 1); message matching is only the pre-v1
 *  fallback, never the primary test.
 *
 *  The `timeout` default is what makes it total, and it is load-bearing rather
 *  than a dump: wait() and the deadline race throw plain Errors carrying no
 *  kind, and a bare Error with the word "locked" inside it ("timed out waiting
 *  for cred 'x' — run: f creds unlock …") is a TIMEOUT, not a lock. Getting
 *  this backwards makes `--wait` tell the user to unlock a store that is
 *  already open. */
function classifyThrown(e) {
  const k = e && e.kind;
  if (k === "locked" || k === "missing" || k === "provider" || k === "no-store" || k === "timeout") return k;
  if (k === "other") return "provider";
  const m = (e && e.message) || String(e);
  if (/^provider '/.test(m)) return "provider";
  if (/locked/i.test(m)) return "locked";
  if (/no such cred/i.test(m)) return "missing";
  if (/timed out/i.test(m)) return "timeout";
  return "provider";
}

function withDeadline(promise, ms, what) {
  let timer;
  return Promise.race([
    Promise.resolve(promise).finally(() => clearTimeout(timer)),
    new Promise((_, reject) => {
      timer = setTimeout(() => reject(Object.assign(new Error(`${what} timed out after ${ms}ms`), { kind: "timeout" })), ms);
    }),
  ]);
}

/** Human-readable fix for each kind, so no uck writes its own creds advice (and
 *  none of them can get `locked` vs `missing` wrong a second time).
 *  Also accepts a SUCCESS result ({token, src}) and describes where the value
 *  came from — a uck's `urls`-style diagnostic must be able to report
 *  provenance from the same helper that produced the token, not invent its own
 *  wording for the same states. */
export function credHint(res, { credName } = {}) {
  // Success reads as provenance, not as an error: a uck's `urls`-style
  // diagnostic reports where a token came from, and that answer must come from
  // the same helper that produced it rather than from wording the uck invented
  // (invented wording is how `urls` ended up lying about a permanent store).
  //
  // `token` is the success test. A hit carries { token, src } and no `reason`;
  // a failure carries { token: null, reason }. Testing `reason` first made every
  // success fall through to the default branch and print "unavailable (unknown)"
  // — the same class of bug as reporting a permanent store as locked, one layer
  // up: inferring state from the absence of a field instead of the field that
  // means it.
  if (res && res.token != null && res.token !== "") {
    return res.localOnly
      ? `${res.src} — read without the creds uck; a vault-backed value would have been invisible`
      : res.src;
  }
  const name = credName ?? res?.host ?? "<name>";
  switch (res?.reason) {
    case "locked":
      return `creds are locked\n  unlock it: f creds unlock`;
    case "missing":
      return res.localOnly
        ? `no credential named '${name}' in the local store (read without the creds uck, so a vault-backed value could not be seen)`
        : `no credential named '${name}'\n  store it: f creds set ${name} <value>\n  names already stored: f creds ls`;
    case "provider":
      return `a credential provider was reached but failed for '${name}':\n  ${res.detail}\n  fix that first — the value may already exist in the vault`;
    case "no-store":
      return `the credential store could not be reached at all (no creds uck, no daemon on the socket)\n  this is not "not configured": check the f install / run f creds status`;
    case "timeout":
      return `timed out waiting for '${name}'\n  set it in another terminal: f creds fill ${name}\n  open requests: f creds waiters`;
    default:
      return `credential '${name}' unavailable (${res?.reason ?? "unknown"})`;
  }
}

/**
 * Wait for a cred to be available, blocking up to `timeout` ms.
 *
 * Polls every `pollMs` (default 500ms). Each tick:
 *   - if the daemon is locked (not running), keep waiting — the user needs to
 *     run `f creds unlock` in another terminal first;
 *   - if unlocked, check whether the cred is set; if so, fetch and return it.
 * Resolves to the cred's value the moment both conditions are met. Rejects with
 * a clear error if `timeout` elapses. This is the mechanism that lets an LLM
 * uck ask for a credential and block while the user supplies it elsewhere.
 * While waiting, the request is recorded in the shared waiter registry so the
 * human can `f creds waiters` / `f creds fill` in another terminal.
 */
async function wait(name, { timeout = 300000, pollMs = 500, onPoll, by } = {}) {
  const deadline = Date.now() + timeout;
  // Helper: does the cred exist right now? A permanent unlock is allowed to
  // start its own daemon here — a waiter that refused to wake a permanently
  // unlocked store would block for its whole timeout on a store that can open
  // itself. Anything else stays locked and keeps waiting for a human.
  async function tryGet() {
    let state = unlockedState();
    if (!state) state = await autoUnlockPermanent();
    if (!state) return null; // locked
    const r = await daemonCall({ op: "get", name }, state.socket);
    if (r && r.ok && r.value != null && r.value !== "") return r.value;
    return null;
  }
  // Immediate check first (no delay if already present).
  let v;
  try { v = await tryGet(); } catch { v = null; }
  if (v != null) return v;

  // Not yet available — register as a waiter so it shows in `f creds waiters`.
  addWaiter(name, by);
  try {
    while (Date.now() < deadline) {
      const remainMs = deadline - Date.now();
      const sleepMs = Math.min(pollMs, remainMs);
      if (onPoll) {
        try { onPoll(remainMs); } catch {}
      }
      await new Promise((r) => setTimeout(r, sleepMs));
      try { v = await tryGet(); } catch { v = null; }
      if (v != null) return v;
    }
    throw new Error(
      `timed out after ${fmt(timeout)} waiting for cred '${name}' — ` +
      `run in another terminal: f creds unlock && f creds set ${name} <value>`
    );
  } finally {
    clearWaiter(name);
  }
}

/**
 * Typed error for the credsApi peer surface. Peers branch on `kind`, never on
 * message text (contract §7). Message wording stays free to change.
 *
 *   kind: "locked"      daemon not running / key not in memory → `f creds unlock`
 *   kind: "missing"     name not in the box and no provider has it
 *   kind: "provider"    a provider's resolve() threw (availability failure)
 *   kind: "other"       everything else
 */
export class CredsError extends Error {
  /** @type {"locked"|"missing"|"provider"|"other"} */
  kind;
  /** provider name, for kind === "provider" */
  provider;
  constructor(kind, message, provider) {
    super(message);
    this.name = "CredsError";
    this.kind = kind;
    this.provider = provider;
  }
  static locked(msg) { return new CredsError("locked", msg ?? "creds locked"); }
  static missing(name) { return new CredsError("missing", `no such cred: ${name}`); }
  static provider(name, provider, msg) {
    return new CredsError("provider", `provider '${provider}' failed: ${msg}`, provider);
  }
}

/** Classify a thrown value from the credsApi ladder into a CredsError. */
function toCredsError(name, e) {
  if (e instanceof CredsError) return e;
  const m = e?.message ?? String(e);
  if (/locked/i.test(m)) return CredsError.locked(m);
  if (/no such cred/i.test(m)) return CredsError.missing(name);
  if (/^provider '/.test(m)) {
    const p = m.match(/^provider '([^']+)' failed: (.*)$/);
    return CredsError.provider(name, p?.[1] ?? "?", p?.[2] ?? m);
  }
  return new CredsError("other", m);
}

export function register(ctx) {
  // Hand the provider layer the one store read it is allowed to expose (C3's
  // `rawCredRead`), so a discovered provider can be probed IN-PROCESS with a live
  // handle instead of being spawned with none. Wiring it here — rather than
  // importing rawCredRead into providers.js — keeps providers.js free of a
  // back-import of its own consumer. Only `rawCredRead` crosses: `resolveCred`
  // runs the provider ladder and would call straight back into listProviders().
  // Paired with kensand/kensand-fcli-ucks#6, which makes the provider accept it.
  setProbeCredsRead(rawCredRead);
  return {
    name: "creds",
    desc: "store credentials (scrypt+AES-GCM, daemon+socket, ttl); falls back to credential providers on a miss",
    skills: [{ name: "f-creds", path: path.join(__dirname, "SKILL.md") }],
    /** Let another uck plug a remote secret store in behind `f creds get`.
     *  See ./providers.js for the interface. Registration is process-local —
     *  providers are normally discovered from each uck's `credentialProvider`
     *  export via `f providers --dump` instead. */
    registerProvider,
    // Programmatic entry for other ucks. version: peers feature-detect on this
    // (>=1: CredsError with .kind is thrown; message text is NOT an API).
    // v2: `lock` takes { purge }, `unlock` takes a third options argument, and a
    // configured permanent unlock starts its own daemon on get/set/ls/resolve.
    // v3: `resolveCred`/`credHint`/`credNamesFor` — the ONE sanctioned way for a
    //     uck to obtain a credential. get/set/ls/resolve stay for a caller that
    //     already knows the store is open; a consumer that must decide
    //     locked-vs-missing itself should call resolveCred and never read
    //     ~/.f/.creds-daemon. See CONTRACT.md §6.1.
    credsApi: {
      version: 3,
      resolveCred,
      credHint,
      credNamesFor,
      /** Last resort for a process with no creds uck in its registry; exposed so
       *  a uck does not hand-roll a socket client and mislabel "unreachable" as
       *  "not configured". Returns the same shape as resolveCred. */
      rawCredRead,
      async get(name, ttl) {
        const state = await apiState();
        if (!state) throw CredsError.locked();
        const r = await daemonCall({ op: "get", name }, state.socket);
        if (r.ok && r.value != null && r.value !== "") return r.value;
        // A sibling uck asking for a cred gets the same provider ladder the CLI
        // gives, so `f fj` / `f gh` pick up vault-backed creds for free. A lock
        // is still a lock: never do provider traffic (or prompt) from here.
        const res = await resolveViaProvider(name, {
          getCred: (k) => rawGet(k, state),
          setMirror: (k, v, t) => setMirror(k, v, t, state),
          isFresh: (n, t) => isMirrorFresh(n, t),
        });
        if (res.value != null) return res.value;
        if (res.error) throw CredsError.provider(name, res.provider, res.error);
        if (res.none) throw CredsError.missing(name);
        throw toCredsError(name, new Error(r.error ?? `no such cred: ${name}`));
      },
      async set(name, value) {
        const state = await apiState();
        if (!state) throw CredsError.locked();
        const r = await daemonCall({ op: "set", name, value }, state.socket);
        if (!r.ok) throw toCredsError(name, new Error(r.error ?? `could not store '${name}'`));
      },
      /** Store raw bytes (a PEM, a key file). The value goes over the daemon
       *  socket, never argv, so nothing appears in `ps`. The daemon trims string
       *  values on read, which is why a caller that needs its bytes back intact
       *  must write them with this and read them with `getRaw`. Added in v3:
       *  `f vaultwarden` previously hand-rolled the socket `set` because
       *  `credsApi.set` swallowed the daemon's error reply and reported a failed
       *  write as success. */
      async setRaw(name, buf) {
        const state = await apiState();
        if (!state) throw CredsError.locked();
        const b = Buffer.isBuffer(buf) ? buf : Buffer.from(String(buf), "utf8");
        const r = await daemonCall({ op: "set", name, value: { b64: b.toString("base64") } }, state.socket);
        if (!r.ok) throw toCredsError(name, new Error(r.error ?? `could not store '${name}'`));
      },
      /** Byte-exact read, for a value whose bytes are the contract (a PEM key:
       *  `ssh-add -` rejects one whose trailing newline was trimmed). Throws the
       *  same CredsError kinds as `get`. Added in v3 — before that, `f ssh` called
       *  a `credsApi.getRaw` that had never existed, so it silently fell back to
       *  its own socket read, which cannot see a provider-backed (mirror) key. */
      async getRaw(name) {
        const state = await apiState();
        if (!state) throw CredsError.locked();
        const r = await rawLookup(name, state);
        if (r.value != null && r.value.length) return r.value;
        if (r.error) throw CredsError.provider(name, "provider", r.error);
        throw CredsError.missing(name);
      },
      async ls() {
        const state = await apiState();
        if (!state) throw CredsError.locked();
        const r = await daemonCall({ op: "ls" }, state.socket);
        return r.names ?? [];
      },
      /** Delete a credential. A secret deletion, so it reports failure instead
       *  of returning false and letting the caller assume it happened (this is
       *  how `f vaultwarden credsRm` quietly lost deletions). Mirrors are real
       *  entries: rm 'mirror:<name>' deletes the copy of someone else's secret. */
      async rm(name) {
        const state = await apiState();
        if (!state) throw CredsError.locked();
        const r = await daemonCall({ op: "rm", name }, state.socket);
        if (!r.ok) throw toCredsError(name, new Error(r.error ?? `could not remove '${name}'`));
        // A deleted local name must not keep answering from its mirror, and the
        // miss cache must not hide the fact that it is gone.
        clearMisses(name);
        return true;
      },
      /** Does this name exist, without returning the value? `has` is a pre-filter:
       *  it never touches providers (a provider answer would need a network call,
       *  and a timeout there reads as "not mine" rather than "broken"). */
      async has(name) {
        const state = await apiState();
        if (!state) throw CredsError.locked();
        const r = await daemonCall({ op: "has", name }, state.socket);
        return !!r.exists;
      },
      /**
       * Wait for a cred, blocking up to timeout (default 5 min). Resolves to the
       * value the moment it's set (and the daemon is unlocked). Rejects on
       * timeout. opts: { timeout (ms), pollMs, onPoll(remainMs) }.
       * Usage from a uck: const token = await credsApi.wait("forgejo.kensand.net", { timeout: 300000 });
       */
      wait(name, opts) {
        return wait(name, opts);
      },
      /** List open waiting requests (name + startedAt + by). From another
       *  terminal, so the human knows what to fill in. */
      waiters() {
        const w = readWaiters();
        return Object.entries(w).map(([name, m]) => ({
          name,
          waitingMs: Date.now() - (m.startedAt ?? Date.now()),
          by: m.by ?? "unknown",
        }));
      },
      /** Ask for a permanent, file-backed unlock. Options:
       *    { permanent, keyFile, createKey, keyLabel }
       *  `f creds unlock --permanent` = { permanent: true, createKey: true }. */
      unlock,
      lock,
      /** Is a permanent unlock configured? Read-only; starts nothing. */
      permanentUnlock: () => readPermanentKey(),
      /** Programmatic resolution that includes provider-backed creds. See the
       *  lookupCred() doc comment for why `f ha`/`f gh` needed this. */
      lookupCred,
      lookupFirst,
      /** Resolve a name exactly as `f creds get` does, with provenance.
       *  opts: { localOnly, forceProvider, noCache }. Returns
       *  { value, source, warning? } or throws. Use this from a uck that needs
       *  to report where a token came from. */
      async resolve(name, opts = {}) {
        const state = await apiState();
        if (!state) throw CredsError.locked();
        if (opts.noCache) clearMisses(name);
        if (!opts.localOnly && !opts.forceProvider) {
          const r = await daemonCall({ op: "get", name }, state.socket);
          if (r.ok && r.value != null && r.value !== "") return { value: r.value, source: `local:${name}` };
        }
        if (opts.forceProvider || !opts.localOnly) {
          const res = await resolveViaProvider(name, {
            getCred: (k) => rawGet(k, state),
            setMirror: (k, v, t) => setMirror(k, v, t, state),
            isFresh: (n, t) => (opts.forceProvider ? async () => false : (n2, t2) => isMirrorFresh(n2, t2)),
                });
          if (res.value != null) return { value: res.value, source: res.mirror ? `vault (${res.mirror})` : `${res.provider}:${name}`, warning: res.warning };
          if (res.error) throw CredsError.provider(name, res.provider, res.error);
          throw CredsError.missing(name);
        }
        throw CredsError.missing(name);
      },
      /** Providers visible to creds, with { name, ready, note? }. */
      async providers() {
        const out = [];
        for (const p of await listProviders()) {
          let ready = null;
          let note;
          if (typeof p.status === "function") {
            try { const st = await p.status(); ready = !!st?.ready; note = st?.note; } catch (e) { note = e?.message ?? String(e); }
          }
          out.push({ name: p.name, ready, note });
        }
        return out;
      },
      status: () => {
        const s = unlockedState();
        return s
          ? { unlocked: true, remainingMs: s.remainingMs, permanent: !!s.permanent }
          : { unlocked: false };
      },
      /** Human-readable unlock line, so a uck's status output cannot drift from
       *  what `f creds status` says about a permanent session. */
      describeStatus: () => describeUnlock(unlockedState()),
      /** Install the stdout/stderr 'error' guards that keep a closed reader from
       *  turning into an unhandled 'error' event. Exposed on credsApi (not just
       *  called from run()) so a test can exercise the guard against THIS module
       *  without running a command, and so a host that wants the protection at a
       *  different point in its lifecycle can ask for it. Idempotent. */
      installPipeGuards,
    },
    run: (argv, args, ctx) => {
      installPipeGuards();
      // Provider discovery is THIS uck's own code (./providers.js), so there is
      // nothing to hand over: no ctx.registry lookup, no peer, no load-order
      // dependency, no `f providers --dump` child on the fast path. The old two
      // lines here injected the sibling providers uck because discovery lived
      // over there; it moved into creds when `providers` became `f creds
      // providers`.
      const pos = [];
      // undefined = "the operator did not ask for a ttl". It used to be
      // initialised to DEFAULT_TTL here, which made every downstream
      // `ttl !== undefined` test permanently true — so "an explicit --ttl was
      // given" and "--permanent conflicts with --ttl" were both always true,
      // and `f creds unlock --permanent` refused to run at all. unlock() still
      // applies DEFAULT_TTL itself.
      let ttl;
      let timeoutSec = 300; // default wait window for `request`
      let showSecrets = false;
      const unknownFlags = [];
      let force = false;
      let dryRun = false;
      let outDir = null;
      let asStdin = null;
      let jsonOut = false;
      let dumpOut = false;
      let localOnly = false;      // --local: never consult providers
      let forceProvider = false;  // --vault: bypass local + mirror, ask providers now
      let showSource = false;     // --source: print provenance alongside the value
      let lookupRaw = false;      // --raw:   `lookup` prints the bare value
      const rawIdx = [];          // index of every `--raw`, so `get` can refuse it
      let lookupEnv = null;       // --env V: `lookup` prints export V='value'
      let lookupShow = false;     // --show-value: `lookup` prints name + value
      let lookupFd = null;        // --fd N[wa]: write the raw value to inherited fd N
      let noCache = false;        // --no-cache: ignore + clear the negative cache
      let showAll = false;        // --all (ls): include provider mirrors
      const allFlagIdx = [];      // index of every `--all`, so `files unpack` can see it
      let permanent = false;      // --permanent: no expiry, key read from a file
      let keyFileOpt = null;      // --key-file <path>: where that key lives
      let purge = false;          // --purge (lock): delete the key file too
      let ttlRequested = null;    // raw --ttl argument, to reject `--ttl 0`
      const a = [...(args._ ?? [])];
      for (let i = 0; i < a.length; i++) {
        if (a[i] === "--ttl") {
          ttlRequested = a[++i];
          ttl = parseDurationSec(ttlRequested, "--ttl");
        } else if (a[i] === "--permanent") {
          permanent = true;
        } else if (a[i] === "--key-file") {
          keyFileOpt = a[++i];
          if (!keyFileOpt) throw new Error("--key-file needs a path");
        } else if (a[i] === "--purge") {
          purge = true;
        } else if (a[i] === "--timeout") {
          timeoutSec = parseDurationSec(a[++i], "--timeout");
        } else if (a[i] === "--secrets") {
          showSecrets = true;
        } else if (a[i] === "--force") {
          force = true;
        } else if (a[i] === "--dry-run" || a[i] === "-n") {
          dryRun = true;
        } else if (a[i] === "--dir") {
          // `a[++i]` already advances past the value; the extra `i++` here skipped
          // the token AFTER it, so `--dir X --force` parsed X and then silently
          // dropped --force (same for `--as NAME --force`). That is half of why the
          // `--all --dir --force` guard could never fire.
          outDir = a[++i];
        } else if (a[i] === "--as") {
          // `a[++i]` already advances past the value; the extra `i++` here skipped
          // the token AFTER it, so `--dir X --force` parsed X and then silently
          // dropped --force (same for `--as NAME --force`). That is half of why the
          // `--all --dir --force` guard could never fire.
          asStdin = a[++i];
        } else if (a[i] === "--json") {
          jsonOut = true;
        } else if (a[i] === "--dump") {
          // Parsed, like every other flag, because the unknown-flag guard runs
          // BEFORE the switch: an unparsed `--dump` is rejected there and so can
          // never be honoured by the `providers` case. It is also never pushed to
          // `pos`, so reading it off `pos` could never have worked either.
          dumpOut = true;
        } else if (a[i] === "--local") {
          localOnly = true;
        } else if (a[i] === "--vault") {
          forceProvider = true;
        } else if (a[i] === "--source") {
          showSource = true;
        } else if (a[i] === "--all") {
          showAll = true;
          // Also remember WHERE it was, so `files unpack --all` can re-forward
          // it. `buildUnpackSpecs` looks for `--all` in its own args, but only
          // non-flags ever reach `pos`, so the flag was eaten here and the
          // unpack `--all` path (and its `--all --dir --force` guard) was dead.
          allFlagIdx.push(i);
        } else if (a[i] === "--no-cache") {
          noCache = true;
        } else if (a[i] === "--raw") {
          lookupRaw = true;
          rawIdx.push(i);
        } else if (a[i] === "--show-value") {
          lookupShow = true;
        } else if (a[i] === "--env") {
          lookupEnv = a[++i];   // consumed: the VAR name must not reach `pos`
        } else if (a[i] === "--fd") {
          lookupFd = a[++i];    // consumed: likewise
        } else if (a[i].startsWith("--")) {
          // Do NOT fall through to pos. Unrecognised `--flags` used to land in
          // `pos`, and `pos[0]` is the command while `pos[1]` is `unlock`'s
          // passkey — so `f creds unlock --request foo` "succeeded" by deriving
          // the store key from the literal string `--request`, leaving a daemon
          // that reported `unlocked` while every decrypt failed. A typo'd flag
          // must cost one line, not the store.
          unknownFlags.push(a[i]);
        } else pos.push(a[i]);
      }
      // There is deliberately NO `redact()` helper any more. It used to return a
      // printable placeholder string, and a function whose name says "give me the
      // value, maybe smaller" is how a hidden secret ended up on stdout at exit 0.
      // Redaction is now a branch in `get` (exit REDACTED_EXIT, nothing on stdout)
      // and `request` already confirmed on stderr without ever printing a placeholder.
      const [cmd, ...rest] = pos;
      // `--raw` belongs to `lookup`, where it means "print the bare value instead of
      // name<TAB>source". It was accepted globally, so on `get` it was parsed,
      // stored and then never read: `f creds get --raw <name>` printed the redaction
      // placeholder at exit 0, byte-identical to the bare command (measured on the
      // shipped 0.4.3). A flag whose name promises bytes must not answer with prose
      // and a success code, and it must not be promoted to a redaction override —
      // `--secrets` is the only way to see a secret here (CONTRACT.md N17). So `get`
      // refuses it by name instead of ignoring it.
      if (cmd === "get" && rawIdx.length) {
        // A one-liner with its own exit code, not `usage()`: the full usage block is
        // ~5.7 KB and buries the one sentence that matters, which is how a correct
        // refusal becomes the next "plausible garbage on stderr" complaint. 2 = bad
        // invocation, consistent with the other argument-shape refusals below.
        writeErr(
          "f: --raw is a `lookup` flag, not a `get` flag. It does not reveal a secret and\n" +
          `f:   never will — the only way to print a value is --secrets. Nothing was printed.\n` +
          `f:   wanted bytes?  f creds lookup ${rest[0] ?? "<name>"} --raw\n`,
        );
        process.exit(2);
      }
      if (unknownFlags.length) {
        // usage() ends in process.exit(1), so anything after it is unreachable —
        // pass the reason IN rather than writing it and expecting to set 2.
        return usage(`unknown flag(s): ${unknownFlags.join(", ")}`);
      }

      // Returned, not fired-and-forgotten. An unawaited floating IIFE means the
      // caller cannot know when a command finished (a test driver had to poll for
      // it), and a rejection after the first tick is an unhandled rejection that
      // Node turns into a nonzero exit with a stack, not a message. Callers that
      // ignore the promise behave exactly as before.
      return (async () => {
        switch (cmd) {
          case "unlock":
            // A passkey that begins with '-' would be indistinguishable from a
            // flag; refuse rather than derive a key from something the operator
            // believes was parsed as an option.
            if (rest.length > 1) {
              return usage(`unlock takes at most one passkey argument, got ${rest.length}: ${rest.join(" ")}`);
            }
            if (ttl !== undefined && permanent) {
              return usage("--ttl and --permanent are mutually exclusive (--permanent means no expiry)");
            }
            if (ttlRequested !== null && /^0+$/.test(String(ttlRequested).trim())) {
              // `--ttl 0` would reach the daemon as "permanent" through the back
              // door: no key file, no marker, no warning. Say what to type.
              return usage("--ttl 0 is not a duration; use --permanent for an unlock that never expires");
            }
            if (rest.length && permanent) {
              return usage(
                "--permanent does not take a passkey argument — the point is that the key comes from " +
                "a file. Store the passkey first, then unlock:\n" +
                `    umask 077 && printf '%s' 'YOUR-PASSKEY' > ${UNLOCKKEY}\n` +
                "    f creds unlock --permanent"
              );
            }
            if (keyFileOpt !== null && !permanent) {
              return usage("--key-file only applies to --permanent");
            }
            if (purge) {
              return usage("--purge only applies to `f creds lock`");
            }
            // Honour the result: unlock() now returns false when the daemon
            // refused the passkey, and a failed unlock must not exit 0 — a
            // script that did `f creds unlock && deploy` would otherwise deploy.
            process.exit((await unlock(rest[0], ttl, {
              permanent,
              keyFile: keyFileOpt,
              // No key file yet means the operator is setting this up, so write
              // one. An explicit passkey is the exception (see above).
              createKey: permanent,
            })) ? 0 : 4);
          case "lock":
            lock({ purge });
            break;
          case "status": {
            const s = unlockedState();
            writeOut(describeUnlock(s) + "\n");
            // Providers are part of the answer now: a missing cred may be living
            // in a vault the local store has never seen.
            try {
              const provs = await listProviders();
              const enabled = provs.filter((p) => p.name);
              if (!enabled.length) {
                writeOut("providers: none\n");
                if (providerDiscoveryError()) writeOut(`providers: discovery failed (${providerDiscoveryError()})\n`);
              } else {
                for (const p of enabled) {
                  let note = "";
                  if (typeof p.status === "function") {
                    try {
                      const st = await p.status();
                      note = ` — ${st?.ready ? "ready" : "not ready"}${st?.note ? `: ${st.note}` : ""}`;
                      if (st?.hint) note += `\n  hint: ${st.hint}`;
                    } catch (e) { note = ` — status failed: ${e?.message ?? e}`; }
                  }
                  writeOut(`providers: ${p.name}${note}\n`);
                }
              }
            } catch (e) {
              writeOut(`providers: probe failed (${e?.message ?? e})\n`);
            }
            break;
          }
          case "set": {
            const setState = await requireUnlocked();
            const [name, ...valParts] = rest;
            if (!name) return usage("set needs <name> <value>");
            if (isMirrorKey(name)) return usage(`'${MIRROR_PREFIX}\u2026' is reserved for provider mirrors — drop the prefix`);
            // The value must not require argv: anything on the machine can read it
            // from `ps` for the command's lifetime. This uck's own provider helper
            // (credsSet in the vaultwarden uck) already refuses argv for exactly
            // that reason; the CLI was contradicting the library beside it.
            //   echo SECRET | f creds set <name>          (piped, no value arg)
            //   f creds set <name> -                      (explicit stdin)
            //   f creds set <name>                        (interactive prompt, no echo)
            //   f creds set <name> <value>                (still works; see warning)
            // Stdin is read only when no value argument was given. Passing BOTH a
            // value argument and a pipe is rejected rather than resolved: picking
            // either side would silently discard a secret the caller supplied, and
            // in a script that is how the wrong credential gets stored.
            const hasValueArg = valParts.length > 0 && !(valParts.length === 1 && valParts[0] === "-");
            const explicitStdin = valParts.length === 1 && valParts[0] === "-";
            let value, viaArgv = false;
            if (hasValueArg && !process.stdin.isTTY) {
              // Only complain if there is actually something in the pipe; a plain
              // `f creds set x y` in a shell usually has /dev/null or a terminal on
              // stdin, and a closed pipe is not an attempt to pipe a secret.
              const piped = await readAllStdin();
              if (piped.trim() !== "") {
                return usage(`refusing to choose: a value was given as an argument AND on stdin — drop one (piped value wins if you use '${name} -')`);
              }
              value = valParts.join(" ");
              viaArgv = true;
            } else if (hasValueArg) {
              value = valParts.join(" ");
              viaArgv = true;
            } else {
              if (process.stdin.isTTY) {
                // A terminal is not "no input", it is input. Refusing here made
                // `f creds set <name>` unusable interactively — the most common
                // way a human stores a rotated credential — and pushed the
                // operator toward argv, where `ps` reads the secret. `unlock`
                // already prompts on a TTY; `set` does the same. With `-` the
                // caller said the value comes from a pipe, so if nothing came we
                // refuse rather than prompt: the caller may be a script with
                // nobody at the keyboard, and a prompt there is a hang. The
                // prompt goes to stderr, where the secret cannot land.
                if (explicitStdin) return usage("set needs a value (stdin was empty)");
                writeErr(`f: ${name} (input is a terminal; an empty line aborts): `);
                value = (await promptVisible("")) ?? "";
              } else {
                value = (await readAllStdin()).replace(/\n$/, "");
              }
            }
            if (value === "") return usage("empty value — nothing stored (a secret of zero length is usually a mistake)");
            await op("set", { name, value });
            if (viaArgv) {
              writeErr(`f: note: the value was passed in argv, so any process could read it from \`ps\`; prefer: echo SECRET | f creds set ${name}\n`);
            }
            // Dual-write: if a provider serves this name (it has a mirror or a live
            // entry), also write it there so the two sources of truth stay in sync.
            // Before this change a local `set` shadowed the vault, so a provider-backed
            // cred would silently diverge from its local copy — the exact class of
            // failure that made `f ha`/`f gh` go blind. The mirror is refreshed from
            // the new value rather than dropped, so the next read sees the write
            // without a provider round-trip.
            let wroteVault = null;
            if (!forceProvider) {
              const hadMirror = !!(await rawGet(MIRROR_PREFIX + name, setState));
              const provs = await listProviders().catch(() => []);
              const owner = provs.find((p) => p.canWrite === true);
              if (owner) {
                try {
                  if (owner.has && !(await owner.has(name))) {
                    // not actually backed by the provider — leave the local entry as-is
                  } else {
                    await owner.write(name, value);
                    // Refresh the mirror so it reflects the new value and re-stamps freshness.
                    const ttlSec = owner.mirrorTtlSec ?? 3600;
                    await setMirror(MIRROR_PREFIX + name, value, ttlSec * 1000, setState);
                    wroteVault = owner.name;
                  }
                } catch (e) {
                  writeErr(
                    `f: wrote locally but the provider '${owner.name}' failed: ${e?.message ?? e}\n` +
                    `   the vault now holds the OLD value; the local entry is ahead of it.\n`
                  );
                }
              } else if (hadMirror) {
                // A mirror existed but no provider advertised canWrite: the vault is
                // configured but not reachable from this process. Drop the stale mirror
                // so it stops being served as if it were current.
                await dropMirror(MIRROR_PREFIX + name);
              }
              // A `set` is the event that invalidates "no provider has this name", so
              // the verdict goes too. The miss entry used to mean only "nobody knows
              // this name"; since issue #18 it also records "the provider DROPPED it",
              // and leaving that behind was observable even on the success path: the
              // dual-write above refreshes the mirror, but the next `get` was answered
              // from the cached miss, revalidated against a still-stale provider, and
              // reported the brand-new value as a degraded last copy at exit 4 — a
              // re-provisioning that did not re-provision.
              clearMisses(name);
            }
            // Clear the cached "no provider has this name" verdict as well as the
            // mirror. `clearMisses` was correct when a miss meant only "nobody knows
            // this name"; since issue #18 the same entry also records "the provider
            // DROPPED this name", and a `set` is exactly the event that makes that
            // stale. Left in place it is observable: `set` refreshes the mirror, the
            // next `get` is answered from the cached miss, revalidates against a still
            // -stale provider, and reports the brand-new local value as a degraded
            // last copy at exit 4 — a re-provisioning that does not re-provision.
            clearMisses(name);
            writeOut(
              `set\t${name}${viaArgv ? "" : "\t(stdin)"}${wroteVault ? `\t+vault:${wroteVault}` : ""}\n`
            );
            break;
          }
          case "get": {
            const name = rest[0];
            if (!name) return usage("get requires <name>");
            if (noCache) clearMisses(name);
            const state = await requireUnlocked();
            let value = null;
            let src = `local:${name}`;

            if (localOnly) {
              // --local: the box only. This branch exists because `case "get"`
              // used to hand-roll the resolution order a second time and simply
              // never read `localOnly` — the flag was parsed, stored, and
              // dropped, so `f creds get <name> --local` answered a provider
              // mirror with exit 0 (fclidev/fcli-ucks#1). That is the worst
              // possible failure for this flag: it is how an operator tells a
              // real local secret apart from a provider mirror, and a silently
              // ignored flag produces a confident wrong answer.
              //
              // `lookupCred(name, { localOnly: true })` is the single place that
              // order lives, and with localOnly set it reads the box and returns
              // { missing } without touching listProviders() or the mirror. The
              // message matches `lookup --local`'s shape on purpose: the two
              // commands must not disagree about a miss.
              const r = await lookupCred(name, { localOnly: true });
              if (r.locked) { writeErr("f: creds locked\n"); process.exit(3); }
              if (r.value == null) {
                writeErr(`f: no such cred: ${name}\n`);
                process.exit(1);
              }
              value = r.value;
              src = r.source;
            } else if (forceProvider) {
              // --vault: skip local and mirror entirely, revalidate against the provider.
              //
              // `isFresh: () => false` forces the revalidation but only skips
              // SERVING the mirror: when the provider then answers "not mine",
              // resolveViaProvider still falls back to the mirror and returns it as a
              // stale/degraded HIT. Reading `r.value` unconditionally made `--vault`
              // print that last mirror at exit 0 with NO warning — strictly worse
              // than the default `get` (exit 4, warning on stderr), because --vault
              // is the flag an operator reaches for precisely to find out whether
              // the provider still has the thing.
              //
              // WHY `degraded` AND NOT `miss` IS THE TEST HERE. resolveViaProvider
              // has two degraded returns (providers.js:905 and :920) and NEITHER one
              // sets `miss` — they return `{ value, mirror: "stale", degraded: true }`.
              // The old code gated on `r.miss`, so it never fired: `--vault` printed
              // the last mirror at exit 0 with no warning, which is strictly worse
              // than the default `get` (exit 4, warning on stderr). --vault is the
              // flag an operator reaches for precisely to find out whether the
              // provider still has the thing, so answering with a mirror and a success
              // code is the one reply that must not be given.
              const r = await resolveViaProvider(name, { getCred: (k) => rawGet(k, state), setMirror: (k, v, t) => setMirror(k, v, t, state), isFresh: () => false });
              if (r.none) { writeErr(`f: ${r.note}\n`); process.exit(1); }
              if (r.error) { writeErr(`f: provider '${r.provider}' failed: ${r.error}\n`); process.exit(1); }
              if (r.degraded === true) {
                writeErr(`f: no provider has '${name}'\n`);
                if (r.value != null && r.value !== "") {
                  // The value is deliberately NOT printed: --vault asked for the
                  // provider's word and there isn't one, so stdout stays empty and a
                  // script cannot consume a mirror as a fresh provider hit.
                  writeErr(
                    `f: --vault REFUSED a local mirror: it is NOT the provider's answer.\n` +
                    `  this mirror is the ONLY remaining copy: 'f creds forget ${name}' would delete\n` +
                    `  it for good. Re-provision with: f creds set ${name} <value>\n` +
                    `  to serve the mirror anyway: f creds get ${name} --secrets  (exits 4)\n`,
                  );
                  // 4 = degraded, the same code the default get uses for the same
                  // state, so one exit code keeps meaning one thing per verb.
                  process.exit(4);
                }
                process.exit(1);
              }
              if (r.miss) { writeErr(`f: no provider has '${name}'\n`); process.exit(1); }
              // Belt and braces (issue #18): the degraded flags above are what fire
              // today, and the outage path returns `{error}`. But --vault's contract is
              // "the provider's answer, now", so a future ladder return shape that
              // carries a mirror without saying so must not quietly satisfy it. The
              // test that pins this asserts on the FLAG, not the message, so a fix that
              // only reworded the outage error would go red here.
              if (r.mirror || r.degraded === true || r.warning) {
                writeErr(`f: --vault REFUSED a local mirror: it is NOT the provider's answer.\n  to serve the mirror anyway: f creds get ${name} --secrets\n`);
                process.exit(4);
              }
              value = r.value;
              src = `${r.provider}:${name}${r.mirrored ? " (mirrored)" : ""}`;
            } else {
              const direct = await daemonCall({ op: "get", name }, state.socket);
              if (direct.ok && direct.value != null && direct.value !== "") {
                value = direct.value;
                src = `local:${name}`;
                // A LOCAL hit must still be checked (fclidev/fcli-ucks#18). The
                // ladder below is the only thing that computes `degraded`, and this
                // short-circuit meant a name held under its own name — which is what
                // `f creds set` produces, including the case where a provider write
                // failed and the local copy is deliberately kept ahead of the vault —
                // got exit 0 and no warning while its provider had dropped the name.
                // A gate that tests `$?` still reads that as healthy.
                //
                // Gated on "a mirror exists for this name" so a purely local cred
                // pays no provider round trip (see mirrorExistsFor).
                if (await mirrorExistsFor(name, state)) {
                  const s = providerAnsweredNo(name)
                    ? { degraded: true }
                    : await lastCopyStatus(name, state).catch(() => ({ degraded: false }));
                  if (s.degraded) {
                    if (s.warning) writeErr(`f: ${s.warning}\n`);
                    src = `local:${name} (degraded: ${s.provider ? `provider '${s.provider}' no longer has it` : "no provider has it"})`;
                    // Print the value and the verdict on this path and `break`,
                    // because the shared tail would print `source` a second time.
                    if (showSource) writeErr(`f: source: ${src}\n`);
                    if (showSecrets) {
                      writeOut(String(value) + "\n");
                      process.exitCode = 4;
                    } else {
                      writeErr(
                        `f: REDACTED (no --secrets): '${name}' EXISTS and resolves; the value is not printed.\n` +
                        `f: exit ${REDACTED_EXIT} means redacted — NOT missing, NOT revoked, NOT an error.\n` +
                        `   this read is ALSO degraded (exit 4 would have said so): see above.\n`,
                      );
                      process.exitCode = REDACTED_EXIT;
                    }
                    break;
                  }
                }
              } else {
                // Local miss -> provider ladder (mirror ttl, negative cache).
                const r = await resolveViaProvider(name, { getCred: (k) => rawGet(k, state), setMirror: (k, v, t) => setMirror(k, v, t, state), isFresh: (n, t) => isMirrorFresh(n, t) });
                if (r.none) {
                  // No providers at all: preserve the classic error exactly.
                  writeErr(`f: ${direct.error ?? `no such cred: ${name}`}\n`);
                  process.exit(1);
                }
                if (r.error) {
                  // A provider was reached and could not answer, and there is NO local
                  // value or mirror to fall back on (the mirror-backed case returns a
                  // value and lands on `unverified` below). The documented meaning of 1
                  // is "no such cred / provider failure", so this keeps that contract.
                  writeErr(`f: provider '${r.provider}' failed: ${r.error}\n`);
                  process.exit(1);
                }
                if (r.miss) { writeErr(`f: no such cred: ${name} (no provider has it either)\n`); process.exit(1); }
                value = r.value;
                src = r.mirror ? `vault:${mirrorName(MIRROR_PREFIX + name)} (${r.mirror}${r.warning ? ", " + r.warning : ""})`
                  : `${r.provider}:${name}${r.mirrored ? " (mirrored)" : ""}`;
                if (r.warning) writeErr(`f: ${r.warning}\n`);
                // A DEGRADED read is not a success (fclidev/fcli-ucks#18).
                // `degraded` is set by resolveViaProvider only when every
                // reachable provider answered "not mine" and we are serving the
                // last local mirror, so unlike `mirror === "stale"` it does not
                // also fire on a plain provider outage.
                //
                // Why non-zero: `rc == 0` is how a script asks "is the credential
                // store usable?", and the fleet worker bootstrap proves its
                // credentials by exactly that test - so exit 0 here certifies a
                // mirror-only store as healthy. The milder case already exits 1
                // ("no such cred"), so reporting the worse one as success is
                // backwards.
                //
                // 4, not 1: 1 means "no such cred" and 3 means "locked"; a caller
                // must tell "absent" from "present but no longer backed by a
                // provider". process.exitCode, not process.exit(): the value
                // printed above flushes through the same path every other get uses.
                if (r.degraded) process.exitCode = 4;
                // 6, not 0, and not 4 (see UNVERIFIED_EXIT). The value is printed either
                // way — this is a verdict about evidence, not a refusal to serve.
                else if (r.unverified) process.exitCode = UNVERIFIED_EXIT;
              }
            }

            if (value != null) {
              if (showSecrets) writeOut(String(value) + "\n");
              else {
                // A redacted read is a VERDICT, not a value, so it never touches
                // stdout. It used to: `f creds get gh-token` printed the 37-char
                // placeholder `[redacted — pass --secrets to reveal]` and exited 0,
                // which is indistinguishable (same channel, same code, same
                // plausible-string shape) from a real token. A worker that piped
                // that into a config stored the prose as a live credential; a
                // worker that read it as "not a token" reported a live PAT as
                // REVOKED and escalated a dead end. Both readings came from the
                // same exit-0 placeholder.
                writeErr(
                  `f: REDACTED (no --secrets): '${name}' EXISTS and resolves; the value is not printed.\n` +
                  `f: exit ${REDACTED_EXIT} means redacted — NOT missing, NOT revoked, NOT an error.\n` +
                  `  print it:  f creds get ${name} --secrets\n` +
                  `  test it:   f creds has ${name}\n`,
                );
                // 5, not 1 and not 3: 1 is "no such cred", 3 is "locked", 4 is
                // "degraded mirror". A caller must be able to tell "absent" from
                // "present, but you did not ask to see it" — that exact confusion
                // is the bug. process.exitCode (not exit) so --source still prints.
                process.exitCode = REDACTED_EXIT;
              }
            }
            if (showSource) writeErr(`f: source: ${src}\n`);
            break;
          }
          case "lookup": {
            // Machine-facing resolution for other ucks, in ONE process: names in
            // argv order, first hit wins. This exists because a raw socket read
            // cannot see a provider-backed cred (locally it is only `mirror:<name>`),
            // and resolving per name in the caller means one nested `f` per name —
            // which is exactly how `f ha` and `f gh` lost their tokens.
            //
            // Output shapes, in order of how much the value is wanted:
            //   (default)      "<name>\t<source>" — the value is NOT printed
            //   --raw          the bare value on stdout
            //   --env VAR      export VAR='<value>'  (single-quote escaped)
            //   --show-value   "<name>\t<source>\n<value>"
            // A value never appears on stdout by default: a caller that logs the
            // resolution must ask for the secret deliberately.
            const names = rest;
            if (!names.length) return usage("lookup needs <name>...");
            // `--no-cache` is documented for every verb that can hit the negative
            // cache, and `lookup` can: a provider miss records the name for 300s, so
            // a provider that got the credential back stayed invisible to `lookup`
            // for five minutes with no way to force the question -- while `get
            // --no-cache` answered instantly. Same flag, two behaviours.
            if (noCache) for (const n of names) clearMisses(n);
            const hit = await lookupFirst(names, {
              localOnly: localOnly,
              forceProvider: forceProvider,
            });
            if (hit.locked) {
              writeErr("f: creds locked\n");
              process.exit(3);
            }
            if (hit.value == null) {
              if (hit.error) writeErr(`f: ${hit.error}\n`);
              else writeErr(`f: no such cred: ${names.join(", ")}\n`);
              process.exit(1);
            }
            if (hit.warning) writeErr(`f: ${hit.warning}\n`);
            // `lookup` is what other ucks actually run, so the degraded state has
            // to be testable HERE too, not only on `get` (fclidev/fcli-ucks#18).
            //
            // NOT exit 4 — deliberately. `lookup` is a multi-name resolver: it takes
            // N candidate names and the first hit wins (f gh tries `host:port`, then
            // the bare host), so a degraded hit is still the answer the caller asked
            // for, and a non-zero exit would make a caller discard a usable token and
            // report "no credential". Here the exit code answers "did I get a value?"
            // and the degraded fact rides in the stdout row as a THIRD tab field:
            //   <name>\t<source>\tdegraded     provider dropped it — this is the last copy
            //   <name>\t<source>\tunverified   nobody could confirm it (outage/timeout)
            //   <name>\t<source>               a provider confirmed it, or a box hit
            // A separate FIELD rather than text inside the source, so `cut -f2` stays
            // parseable. stderr keeps the human warning either way.
            //
            // `unverified` is in the row for the same reason `degraded` is: an outage
            // means the value was served from a local file and nothing confirmed it, and
            // a caller that pipes credentials into a config needs to be able to see that
            // it is consuming an unconfirmed value. It still does NOT change the exit
            // code, for the multi-name reason above.
            if (hit.degraded) writeOut(`${hit.name}\t${hit.source}\tdegraded\n`);
            else if (hit.unverified) writeOut(`${hit.name}\t${hit.source}\tunverified\n`);
            if (lookupRaw) writeOut(hit.value);
            else if (lookupFd != null) {
              // Byte-exact delivery on a caller-provided fd, with NOTHING on
              // stdout. Two reasons this exists instead of --raw:
              //   * --raw trims a trailing newline, and OpenSSH refuses a PEM
              //     without one;
              //   * a caller that pipes stdout can end up with the secret in a
              //     log, a terminal scrollback, or `$(...)`. Writing to a fd the
              //     caller opened (a pipe to ssh-add, typically) keeps the value
              //     off every channel that a human or a shell can capture.
              // The value's own bytes stay untouched — no newline added, none
              // removed.
              // Accept `3`, `3w`, `3a`, and node's pipe form `pipe:3` (the form a
              // caller uses when it wants the child's write end torn down on
              // close, which is exactly what keeps a caller from blocking forever
              // if we exit without writing). Anything else is a typo about to
              // write a secret somewhere unintended, so it costs one line.
              const m = /^(?:(\d+)|(pipe:(\d+)))([wa]?)$/.exec(lookupFd);
              const fd = m ? Number(m[1] ?? m[3]) : NaN;
              const append = (m?.[4] ?? "") === "a";
              if (!Number.isInteger(fd) || fd < 3) {
                writeErr("f: --fd wants an inherited descriptor >= 3 (e.g. 3, 3w, 3a, pipe:3)\n");
                process.exit(2);
              }
              try {
                const fsMod = await import("node:fs");
                fsMod.writeFileSync(fd, String(hit.value), append ? { flag: "a" } : { mode: 0o600 });
                fsMod.writeSync(fd, "\n"); // marker, so the caller can tell 'empty' from 'absent'
              } catch (e) {
                writeErr(`f: cannot write to fd ${fd}: ${e?.message ?? e}\n`);
                process.exit(2);
              }
            }
            else if (lookupEnv) {
              if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(lookupEnv)) {
                writeErr(`f: --env needs a shell identifier, got '${lookupEnv}'\n`);
                process.exit(2);
              }
              writeOut(`export ${lookupEnv}='${String(hit.value).replace(/'/g, `'\\''`)}'\n`);
            } else if (lookupShow) {
              writeOut(`${hit.name}\t${hit.source}${hit.stale ? " (stale)" : ""}\n${hit.value}\n`);
            } else if (!hit.degraded) {
              // The degraded case already printed its three-field row above.
              writeOut(`${hit.name}\t${hit.source}${hit.stale ? " (stale)" : ""}\n`);
            }
            break;
          }
          case "forget": {
            // Drop the mirror(s) + negative cache for a name so the next get
            // revalidates. Does not touch real local creds.
            //
            // THE GATE (fclidev/fcli-ucks#18). The warning on a degraded `get` used
            // to advise `f creds forget <name>` as if it were cache eviction. The
            // advice was destructive: in exactly that state the mirror IS the
            // credential, so following it destroyed the secret. The wording is fixed
            // upstream, but the command still obeyed the old habit — so the safety
            // now lives in the command, not in prose a reader can skim past.
            //
            // The name-less sweep is the worst shape: it drops EVERY mirror, which
            // includes the names no provider will serve again. Those are not caches.
            const names = rest.length ? rest : null;
            if (noCache || !names) clearMisses();
            const state = await requireUnlocked();
            let refused = 0;
            if (!names) {
              const r = await daemonCall({ op: "ls" }, state.socket);
              // dropMirror also clears the provenance record; op() would exit(1)
              // on an entry that expired mid-sweep.
              // A name-less sweep has no operator-confirmed name to destroy, so it
              // stops at the one state that is certain WITHOUT asking a provider: a
              // recorded "no provider has this name". See the per-name path below for
              // why certainty is the only thing worth blocking on here.
              const done = [];
              for (const m of (r.names ?? []).filter(isMirrorKey)) {
                const nm = mirrorName(m);
                if (!force && providerAnsweredNo(nm)) {
                  refused++;
                  writeErr(`f: SKIPPED '${nm}' — a provider was asked and no longer has it, so its mirror is the ONLY copy\n`);
                  continue;
                }
                await dropMirror(m, state);
                done.push(nm);
              }
              for (const nm of done) {
                clearMisses(nm);
                writeOut(`forgot\t${nm}\n`);
              }
              if (refused) {
                writeErr(
                  `f: ${refused} mirror(s) SKIPPED: no provider will serve them, so each is the LAST\n` +
                  `   COPY of that secret and forget would delete it for good.\n` +
                  `   re-provision first (f creds set <name> <value>), or destroy one deliberately:\n` +
                  `     f creds forget <name> --force\n` +
                  `   dropped ${done.length} that a provider still answers for.\n`,
                );
                process.exitCode = 4;
              }
              break;
            }
            for (const n of names) {
              const key = isMirrorKey(n) ? n : MIRROR_PREFIX + n;
              const bareN = mirrorName(key);
              // THE DELETE (issue #18). `forget` was the remedy the stale-mirror
              // warning recommended, and in that state it destroys the credential — so
              // the command, not the wording, had to change.
              //
              // Why refuse on a recorded verdict instead of re-asking the provider:
              // the read that produced the warning already asked, and a provider outage
              // probe can take seconds — a delete that spends them before saying "no"
              // is worse than a refusal the operator can read. It also answers the case
              // the provider cannot: a degraded read stamps its provenance at ~5s, so by
              // the time anyone acts on the warning there is no attribution left to ask
              // about. The verdict survives that; provenance does not.
              //
              // Two ways to confirm a destroy: `--force`, or typing the mirror's own key
              // (`f creds forget mirror:<name>`) — the name the last copy actually lives
              // under. Neither is reachable by accident from a "clear the cache" reflex,
              // which is the behaviour this issue is about.
              const verdict = providerAnsweredNo(bareN);
              const confirmed = force || isMirrorKey(n);
              if (!confirmed && verdict) {
                refused++;
                writeErr(
                  `f: REFUSED to forget '${bareN}' — it is the LAST COPY of that secret.\n` +
                  `  a provider was asked and said it no longer has '${bareN}', so this local mirror is\n` +
                  `  the only copy left; deleting it cannot be undone and nothing can re-serve it.\n` +
                  `  re-provision the authoritative value first:  f creds set ${bareN} <value>\n` +
                  `  or, if you really mean to destroy it:        f creds forget ${bareN} --force\n`,
                );
                continue;
              }
              // daemonCall, not op(): op() process.exit(1)s internally, which no .catch()
              // can intercept, and its failure path printed the internal `mirror:<name>`
              // key rather than the name the operator typed.
              const exists = (await daemonCall({ op: "has", name: key }, state.socket).catch(() => ({ exists: false })))?.exists;
              if (exists) {
                await dropMirror(key, state);
                // The verdict is consumed: the copy it described is gone, so keeping it
                // would make every later read of a re-provisioned name argue about a
                // mirror that no longer exists.
                if (confirmed) recordVerdictIfKnown(bareN);
                writeOut(`forgot\t${n}${confirmed ? "\t(confirmed: this mirror may have been the only copy)" : ""}\n`);
                if (confirmed && verdict) {
                  writeErr(
                    `f: '${bareN}' WAS THE LAST COPY of that secret.\n` +
                    `  a provider was recorded as no longer having it, so the mirror just deleted was the\n` +
                    `  only copy left. Nothing can re-serve it, and this is not reversible.\n` +
                    `  If you still have the value, store it now:  f creds set ${bareN} <value>\n`,
                  );
                  process.exitCode = 4;
                }
              } else {
                // "no mirror" must mean no mirror (issue #18). Asking "does
                // mirror:<name> exist?" is the wrong question: a degraded read stamps
                // the mirror at ~5s, so by the time an operator acts on the warning the
                // entry is gone and this branch reported `no mirror` while the name
                // still resolved from the recorded verdict.
                const staleVerdict = providerAnsweredNo(bareN);
                clearMirrorSource(key);
                await dropMirror(key, state);
                if (staleVerdict) {
                  recordVerdictIfKnown(bareN);
                  writeOut(`no mirror\t${n}\t(cleared the recorded provider verdict too)\n`);
                  writeErr(
                    `f: '${bareN}' had a recorded "no provider has it" verdict, so it was still resolving\n` +
                    `   from the mirror. Cleared — if that mirror was the only copy, the secret is\n` +
                    `   gone: f creds set ${bareN} <value>\n`,
                  );
                  process.exitCode = 4;
                } else {
                  writeOut(`no mirror\t${n}\n`);
                }
              }
              // `forget` exists to make the next read ask again. A leftover backoff
              // entry would suppress exactly that: `f creds forget <name>` on a store
              // whose provider still serves the name left it unresolvable for minutes,
              // because the provider was never consulted.
              clearMisses(bareN);
            }
            if (refused) process.exitCode = 4;
            break;
          }
          case "request": {
            const name = rest[0];
            if (!name) return usage("request requires <name>");
            const timeoutMs = timeoutSec * 1000;
            writeErr(`f: waiting for cred '${name}' up to ${fmt(timeoutMs)}… (set it in another terminal: f creds set ${name} <value>)\n`);
            const value = await wait(name, { timeout: timeoutMs, by: "f creds request" });
            if (showSecrets) writeOut(value + "\n");
            else writeErr(`f: cred '${name}' available (pass --secrets to print)\n`);
            break;
          }
          case "waiters": {
            const ws = readWaiters();
            const entries = Object.entries(ws);
            if (entries.length === 0) {
              writeOut("(no open waiting requests)\n");
              break;
            }
            for (const [name, m] of entries) {
              const waited = Date.now() - (m.startedAt ?? Date.now());
              writeOut(`${name}\t[${fmt(waited)}]\tby: ${m.by ?? "unknown"}\n`);
            }
            break;
          }
          case "fill": {
            // Cycle through open waiting requests (or just the named one),
            // prompting for each value and setting it. This is the human's
            // "fill in what the LLM asked for" action in the other terminal.
            const only = rest[0] ?? null;
            const ws = readWaiters();
            const names = only ? [only] : Object.keys(ws);
            if (names.length === 0) {
              writeOut(only ? `f: '${only}' is not waiting (or no waiters)\n` : "(nothing waiting to fill)\n");
              break;
            }
            const ask = makeFillPrompt(); // one prompt fn for the whole session
            for (const name of names) {
              const meta = ws[name];
              writeErr(`\nf: fill '${name}'${meta ? ` (waiting ${fmt(Date.now() - (meta.startedAt ?? Date.now()))}, by ${meta.by ?? "unknown"})` : ""}\n`);
              const value = await ask(`f: ${name}: `);
              if (value == null || value === "") {
                writeErr(`f: (skipped '${name}')\n`);
                continue;
              }
              // Setting requires the daemon unlocked; `set` already errors if locked.
              const state = await requireUnlocked();
              await daemonCall({ op: "set", name, value }, state.socket);
              clearWaiter(name);
              writeErr(`f: set '${name}'\n`);
            }
            break;
          }
          // `f creds providers` — the former `providers` uck, folded in as a
          // subcommand. It is a DIAGNOSTIC surface: creds resolves through
          // listProviders() regardless of whether anyone runs this, so nothing
          // depends on its output. Its value is that it is the only place that
          // separates "configured" from "working" — and, per the readiness loop
          // below, it currently reports the FORMER, because status() does not
          // fetch anything. Read that line as "wired up", not as "reachable".
          case "providers": {
            // Machine output = parsed `--dump` OR `--json`. Both were accepted by
            // the `providers` uck this verb replaced, and `--json` is a global
            // flag every other verb honours, so dropping either would silently
            // change what a caller gets. `pos.includes(...)` could never fire:
            // parsed flags never reach `pos`.
            const dump = dumpOut || jsonOut;
            const { found, skipped } = await collectProviders({ verbose: !dump });
            await checkProviderProbes(found);
            if (dump) {
              writeOut(JSON.stringify(found) + "\n");
              break;
            }
            if (!found.length) {
              writeOut("(no credential providers — a uck exports 'credentialProvider')\n");
            } else {
              for (const p of found) {
                const ttl = p.mirrorTtlSec === undefined ? "-" : `${p.mirrorTtlSec}s`;
                const warn = p.probe && p.probe !== "ok" ? `\n  ⚠ ${p.probe}` : "";
                writeOut(`${p.name}\tuck:${p.uck}\tmirrorTtl:${ttl}${warn}\n`);
              }
              writeOut(`ok\t${found.length} provider(s)\n`);
            }
            // Readiness is the thing that actually bites, so it is shown per provider
            // rather than folded into the row. Spawning `status` is deliberate here:
            // this command exists to test the child-process contract a real miss will
            // pay, which the in-process path never exercises.
            for (const p of found) {
              try {
                const st = JSON.parse(execFileSync(process.execPath, [p.entry, "status"], {
                  encoding: "utf8", timeout: 20000, stdio: ["ignore", "pipe", "pipe"],
                  env: { ...process.env, F_CREDS_NO_PROVIDER: "1" },
                }));
                writeOut(`  ${p.name}: ${st.ready ? "ready" : "not ready"}${st.note ? ` — ${st.note}` : ""}${st.hint ? `\n    ${st.hint}` : ""}\n`);
              } catch (e) {
                writeOut(`  ${p.name}: status probe failed (${e?.message ?? e})\n`);
              }
            }
            if (skipped.length) writeOut(`skipped\t${skipped.length} (see stderr with -v)\n`);
            break;
          }
          case "ls": {
            const r = await op("ls", {});
            // Providers may add names beyond what the box holds. Default view
            // keeps mirrors out of the noise (they are a cache, not creds);
            // --all shows them with their producing provider and expiry.
            const names = new Set(r.names ?? []);
            const mirrors = [...names].filter(isMirrorKey);
            for (const m of mirrors) names.delete(m);
            const extra = new Set();
            if (!localOnly) {
              try {
                for (const p of await listProviders()) {
                  if (typeof p.list !== "function") continue;
                  for (const n of (await p.list()) ?? []) if (!names.has(n)) extra.add(n);
                }
              } catch { /* provider listing is advisory */ }
            }
            // Provenance is a property of the cache entry, and it is already
            // recorded (src:<key> in the miss cache, written by setMirrorSource
            // when the provider hit). Read it rather than guessing: the box does
            // NOT record how a plain cred got there, so local values are labelled
            // `local` and nothing more — claiming more would be invention.
            const rows = [];
            for (const n of [...names].sort()) rows.push({ name: n, source: "local" });
            for (const n of [...extra].sort()) rows.push({ name: n, source: "provider" });
            let hidden = 0;
            if (jsonOut || showAll) {
              for (const m of mirrors.sort()) {
                let exp = null;
                // `state.socket`, not `state.socket`: `state` exists only inside
                // op()/requireUnlocked(), so this free variable threw
                // ReferenceError on EVERY mirror. The surrounding `catch` swallowed
                // it, so mirror expiry silently never displayed — the feature read
                // as "no expiry" forever and nothing complained. op("ls") above
                // already proved the store is unlocked, so the SOCKET default is
                // exactly what every other call-site resolves to.
                try {
                  const meta = await daemonCall({ op: "meta", name: m });
                  if (meta?.ok && Number.isFinite(meta.expiresAt)) exp = new Date(meta.expiresAt).toISOString();
                } catch { /* metadata is advisory */ }
                let provider = null;
                try { provider = mirrorSource(m); } catch { /* advisory */ }
                rows.push({
                  name: m,
                  source: provider ? `mirror:${provider}` : "mirror",
                  provider,
                  expiresAt: exp,
                });
              }
            } else if (mirrors.length) {
              hidden = mirrors.length;
            }
            if (jsonOut) {
              // Real JSON. The flag previously set jsonOut and never read it, so
              // `ls --json` printed the same line-oriented text as plain `ls` —
              // and a caller piping to a parser got a bare name per line, with no
              // way to tell a mirror from a local cred.
              writeOut(JSON.stringify(rows.map((r2) => {
                const o = { name: r2.name, source: r2.source };
                if (r2.provider) o.provider = r2.provider;
                if (r2.expiresAt) o.expiresAt = r2.expiresAt;
                return o;
              }), null, 2) + "\n");
              break;
            }
            for (const row of rows) {
              if (row.source === "local") { writeOut(row.name + "\n"); continue; }
              const bits = [];
              if (row.source === "provider") { writeOut(`${row.name}\t(provider)\n`); continue; }
              if (row.provider) bits.push(row.provider);
              bits.push(row.expiresAt ? `expires ${row.expiresAt}` : "no expiry");
              writeOut(`${row.name}\t(mirror; ${bits.join("; ")})\n`);
            }
            // The count line is the ALTERNATIVE to listing mirrors, never an
            // addition to it. It used to print here after the rows were already
            // emitted — and because it sat in an `else if` whose branch also
            // `break`s, `--all` printed a count and then nothing at all.
            if (hidden) writeOut(`(${hidden} provider mirror(s) hidden — --all)\n`);
            break;
          }
          case "files": {
            const [sub, ...r2] = rest;
            if (sub === "pack" || !sub) {
              if (!r2.length) return usage("files pack needs <path>... | '-' | '<dir>/...'");
              await pack(expandTargets(r2), { as: asStdin, force, dryRun });
            } else if (sub === "unpack") {
              // `--all` was consumed by the top-level parser (it means `ls
              // --all`), so it never reaches `rest`. Re-forward it when it
              // followed `unpack` — `pos` alone can never carry it.
              const upArgs = allFlagIdx.some((ix) => ix > 1) ? [...r2, "--all"] : r2;
              if (!upArgs.length) return usage("files unpack needs <path>... | --all | '<name> -'");
              await unpack(upArgs, { force, dir: outDir ? path.resolve(outDir) : null });
            } else if (sub === "ls") {
              await filesLs({ json: jsonOut });
            } else if (sub === "rm") {
              if (!r2[0]) return usage("files rm needs <path>");
              const key = "file:" + path.resolve(expandTilde(r2[0]));
              await op("rm", { name: key });
              const st = await requireUnlocked();
              const idx = await loadIndex(st);
              if (key in idx) { delete idx[key]; await saveIndex(idx, st); }
              writeOut(`removed\t${key}\n`);
            } else {
              return usage(`unknown files subcommand: ${sub}`);
            }
            break;
          }
          case "pack":
            if (!rest.length) return usage("pack needs <path>... | '-' | '<dir>/...'");
            await pack(expandTargets(rest), { as: asStdin, force, dryRun });
            break;
          case "unpack":
            // Same re-forward as `files unpack` — see the note there.
            const upArgs = allFlagIdx.some((ix) => ix > 0) ? [...rest, "--all"] : rest;
            if (!upArgs.length) return usage("unpack needs <path>... | --all | '<name> -'");
            await unpack(upArgs, { force, dir: outDir ? path.resolve(outDir) : null });
            break;
          case "rm": {
            const [nm] = rest;
            if (!nm) return usage("rm needs <name>");
            {
              const st = await requireUnlocked();
              const localKey = isMirrorKey(nm) ? null : nm;
              const mirrorKey = isMirrorKey(nm) ? nm : MIRROR_PREFIX + nm;
              const localR = localKey ? await daemonCall({ op: "has", name: localKey }, SOCKET).catch(() => ({ exists: false })) : { exists: false };
              const mirrorR = await daemonCall({ op: "has", name: mirrorKey }, SOCKET).catch(() => ({ exists: false }));

              if (!localR?.exists && !mirrorR?.exists) {
                // Say what IS true rather than the bare 'no such cred' that made a
                // failed delete indistinguishable from 'never existed'. The provider
                // hedge is only true when a provider was actually reached and still
                // holds the name; after a degraded read the box just deleted its only
                // copy, and "a provider may still answer for it" sends the operator
                // off to re-mirror something that cannot come back (fclidev/fcli-ucks#18).
                // The `has` + provenance check, NOT the ladder: a `rm` that printed
                // "no such cred" just deleted the mirror, and with it the record of
                // which provider produced it, so the ladder can no longer tell
                // "provider dropped it" from "never existed" (fclidev/fcli-ucks#18).
                const lcKey = isMirrorKey(nm) ? nm : MIRROR_PREFIX + nm;
                const lcProv = mirrorSource(lcKey);
                const lastCopy = !isMirrorKey(nm) && !!lcProv && (await providerHolds(nm, lcProv)) === false;
                if (lastCopy) {
                  writeErr(
                    `f: nothing in the box and no mirror under ${mirrorKey}\n` +
                    `  no provider has '${nm}' either — if a mirror was here it was the LAST COPY\n` +
                    `  of that secret and nothing can re-serve it. Re-provision from the source:\n` +
                    `    f creds set ${nm} <value>\n`,
                  );
                } else {
                  writeErr(`f: nothing in the box and no mirror under ${mirrorKey}\n  (a provider may still answer for it — check: f creds has ${nm})\n`);
                }
                writeErr(`f: no such cred: ${nm}\n`);
                process.exitCode = 1;
                break;
              }
              let removedLocal = false, removedMirror = false;
              // Provenance has to be read BEFORE the delete: dropMirror() calls
              // clearMirrorSource(), so after the mirror is gone there is no record
              // of which provider produced it — and without a recorded producer,
              // resolveViaProvider reports a plain `no provider has it` miss rather
              // than the degraded verdict. Asking the truth after destroying the
              // evidence is how the old code always landed on the reassuring branch.
              const mirrorProv = mirrorR?.exists ? mirrorSource(mirrorKey) : null;
              if (localR?.exists) { await op("rm", { name: localKey }); removedLocal = true; }
              // daemonCall via dropMirror, not op(): op() process.exit(1)s internally,
              // which no .catch() can intercept, so the honest notes below would
              // never print and the command would look like a failed delete.
              if (mirrorR?.exists) {
                await dropMirror(mirrorKey, st);
                removedMirror = true;
              }
              if (removedLocal) writeOut(`removed\t${nm}\n`);
              if (removedMirror) {
                // `prov` was captured by the caller before dropMirror() cleared it.
                const prov = mirrorProv;
                writeOut(`removed\t${mirrorKey}${prov ? `\t(mirror of ${prov})` : ""}\n`);
                // What just got deleted, and what can honestly be said about it. The
                // old note promised "the provider still answers for it" from the mirror's
                // existence alone — the same conflation as the `forget` advice, on the
                // verb that really deletes. Existence cannot support that claim, because
                // the mirror exists in BOTH states and only one of them is re-mirrorable.
                //
                // So: a provider is consulted only when the mirror names the provider to
                // consult, and only after the free answers have failed to settle it.
                //   verdict "dropped"  a provider was asked and said no. Last copy: exit 4.
                //   no provenance      nobody is recorded as owning this entry, so the box
                //                      has always described it as a local cache and nothing
                //                      more is claimable — in either direction.
                //   otherwise          ask the named provider, once, through the ladder.
                if (prov && providerAnsweredNo(nm)) {
                  writeErr(
                    `f: '${nm}' is GONE. no provider has it, so that mirror was the LAST COPY —\n` +
                    `   nothing can re-serve it. re-provision from the source: f creds set ${nm} <value>\n`,
                  );
                  process.exitCode = 4;
                } else {
                  const s2 = !prov
                    ? { degraded: false }
                    : await lastCopyStatus(nm, st, () => mirrorIsStale(nm, st)).catch(() => ({ degraded: false }));
                  if (s2.unverified) {
                    // "the next get re-mirrors it" is a promise about a provider nobody
                    // reached. The cache really was dropped; whether anything will
                    // re-supply it is exactly what is unknown.
                    writeOut(`note\tthis only dropped the local cache for '${nm}' — UNVERIFIED: no provider was reachable,\n` +
                      `      so nothing can confirm it still has this name. The next get will ask again.\n`);
                    process.exitCode = UNVERIFIED_EXIT;
                  } else if (s2.degraded) {
                    writeErr(
                      `f: '${nm}' is GONE. '${prov}' no longer has it, so that mirror was the LAST COPY\n` +
                      `   — nothing can re-serve it. re-provision from the source: f creds set ${nm} <value>\n`,
                    );
                    process.exitCode = 4;
                  } else {
                    // Reached and confirmed (or there was no producer to lose): the
                    // original note is the honest one, and it is the outcome the operator
                    // wants from a cache eviction.
                    writeOut(`note\tthis only dropped the local cache — ${prov ?? "the provider"} still answers for '${nm}'; the next get re-mirrors it\n`);
                    writeOut(`note\tto stop it resolving, remove or rename it at the source${prov === "vaultwarden" ? ` (f vaultwarden has no delete yet: do it in the web vault)` : ""}\n`);
                  }
                }
              }
            }
            break;
          }
          case "has": {
            // Documented in USAGE since before this case existed: `has` fell
            // through to `default: usage()` and exited 1. The daemon op was there
            // the whole time — only the CLI route was missing, which is why the
            // mirror/cred distinction below was impossible to ask about.
            const nm = rest[0];
            if (!nm) return usage("has needs <name>");
            {
              const st = await requireUnlocked();
              const r = await daemonCall({ op: "has", name: nm }, SOCKET);
              const mirrorKey = isMirrorKey(nm) ? nm : MIRROR_PREFIX + nm;
              const mirrorR = isMirrorKey(nm) ? r : await daemonCall({ op: "has", name: mirrorKey }, SOCKET).catch(() => ({ exists: false }));
              const src = !isMirrorKey(nm) && r?.exists ? "local"
                : (r?.exists || mirrorR?.exists) ? (mirrorSource(mirrorKey) ?? "mirror")
                : null;
              if (r?.exists) {
                writeOut(`exists\t${nm}\tlocal${Number.isFinite(r.expiresAt) ? `\texpires ${new Date(r.expiresAt).toISOString()}` : ""}\n`);
              } else if (mirrorR?.exists) {
                const prov = mirrorSource(mirrorKey);
                writeOut(`exists\t${nm}\tmirror${prov ? `:${prov}` : ""}${Number.isFinite(mirrorR.expiresAt) ? `\texpires ${new Date(mirrorR.expiresAt).toISOString()}` : ""}\n`);
              } else {
                writeOut(`absent\t${nm}\n`);
                process.exitCode = 1;
              }
              // Naming what a bare `rm` would actually touch, so the mirror/cred
              // distinction is answerable before deleting something.
              if (src) {
                // Naming what a bare `rm` would actually touch, so the mirror/cred
                // distinction is answerable BEFORE deleting something. For a local
                // value there is nothing to hedge: rm removes it, full stop.
                //
                // The mirror branch must NOT assert "the provider still answers for
                // it" on the mirror's existence alone (fclidev/fcli-ucks#18): the
                // mirror also exists in the state where the provider has dropped the
                // name, which is the one state where that sentence is false and the
                // deletion is fatal. `has` is the verb an operator runs before
                // deleting, so this hint was the last surface telling them a last
                // copy was safe to drop.
                let hint;
                if (src === "local") {
                  hint = `f: rm ${nm} removes the local value (no provider mirror involved)`;
                  // A local value that ALSO has a mirror is provider-backed and never
                  // reaches the ladder from here, so check it the way `get` does.
                  if (await mirrorExistsFor(mirrorName(nm), st)) {
                    const s = await lastCopyStatus(nm, st).catch(() => ({ degraded: false }));
                    if (s.degraded) {
                      hint = `f: rm ${nm} removes the local value AND its mirror — no provider has '${nm}', so the mirror is the LAST COPY (re-provision first: f creds set ${nm})`;
                      process.exitCode = 4;
                    }
                  }
                } else {
                  // The recorded verdict first: it answers "was a provider asked, and
                  // did it say no", it survives the ~5s expiry of the mirror it
                  // describes, and it costs nothing. The ladder is the fallback, and
                  // only when there IS a producer to have dropped the name — with no
                  // provenance there is nobody to ask, and the ladder would spend a
                  // provider round trip to return a plain miss.
                  // Only a recorded "a provider was asked and says it no longer has it"
                  // justifies calling this the last copy. An unreachable provider (no
                  // verdict, or a `unknown` one) is the milder stale case: the next read
                  // re-mirrors it, so the old wording stays true and the exit stays 0.
                  // `lastCopyStatus` is the fallback for a name whose verdict expired
                  // (it is not permanent): it asks the provider through the ladder, and
                  // the ladder answers "degraded" only when a provider is reached and
                  // says no — an unreachable provider yields the milder `stale` with no
                  // flag, which keeps the original wording and exit 0.
                  const s = providerAnsweredNo(mirrorName(nm))
                    ? { degraded: true }
                    : await lastCopyStatus(nm, st).catch(() => ({ degraded: false }));
                  if (s.degraded) {
                    hint = `f: rm ${nm} DELETES THE LAST COPY — no provider has '${nm}' any more, so this cannot be undone (re-provision first: f creds set ${nm})`;
                    // One degraded state, one exit code, across get/has/rm/forget.
                    process.exitCode = 4;
                  } else if (s.unverified) {
                    // NOT "the provider still answers for it": nothing was reached, so the
                    // box has no evidence either way, and `has` is exactly the command an
                    // operator runs to obtain that evidence before deleting. Confidence
                    // reported here is worse than no confidence.
                    //
                    // Exit 6 with `get`, on purpose. Both verbs are being asked the same
                    // question — "can anything confirm this value?" — and on an outage the
                    // answer is no, whether or not the mirror happens to be inside its
                    // freshness window. The window says how long a value may be SERVED
                    // without asking; it has never claimed that anyone was asked.
                    hint = `f: rm ${nm} removes the mirror cache — UNVERIFIED: no provider was reachable to confirm it still has '${nm}' (ask again: f creds has ${nm})`;
                    process.exitCode = UNVERIFIED_EXIT;
                  } else {
                    // Reached and confirmed: the original note is TRUE here, and a
                    // provider that answers for the name is why this is a cache drop
                    // rather than a deletion.
                    hint = `f: rm ${nm} removes only the mirror cache${src.startsWith("mirror:") ? ` (from ${src.slice(8)})` : ""} — the provider still answers for it`;
                  }
                }
                writeErr(hint + "\n");
              }
            }
            break;
          }
          case "meta": {
            const nm = rest[0];
            if (!nm) return usage("meta needs <name>");
            {
              await requireUnlocked();
              const r = await daemonCall({ op: "meta", name: nm }, SOCKET);
              if (!r?.ok) { writeErr(`f: no such cred: ${nm}\n`); process.exitCode = 1; break; }
              const prov = isMirrorKey(nm) ? mirrorSource(nm) : mirrorSource(MIRROR_PREFIX + nm);
              const kind = isMirrorKey(nm) ? `mirror${prov ? `:${prov}` : ""}` : (prov && prov !== "local" ? `local (mirror of ${prov} also exists)` : "local");
              writeOut(`name\t${nm}\nkind\t${kind}\n`);
              if (Number.isFinite(r.expiresAt)) writeOut(`expiresAt\t${new Date(r.expiresAt).toISOString()}\n`);
              else writeOut("expiresAt\t(never)\n");
            }
            break;
          }
          default:
            usage();
        }
      })().catch((e) => {
        writeErr(`f: ${e.message}\n`);
        process.exit(1);
      });
    },
  };
}

/** True when the socket appeared, false on timeout. Callers MUST branch on it:
 *  a daemon that died on the way up leaves no socket and no error, which is how
 *  a wrong passkey ended up reported as `unlocked`. */
// True only if a live daemon answers on the socket. The lockfile existing says
// nothing about the key it holds: a daemon started with a wrong passkey serves
// `ls` fine and fails later on every `get`, so `unlock` must not treat a stale
// or wrongly-keyed socket as "already unlocked".
async function probeSocket(socketPath) {
  const lf = readLockfile();
  if (!lf?.pid || !pidAlive(lf.pid)) return null;
  try {
    const r = await Promise.race([
      daemonCall({ op: "ping" }, socketPath),
      new Promise((_, reject) =>
        setTimeout(() => reject(new Error("timeout")), 1500)
      ),
    ]);
    return r?.ok ? unlockedState() : null;
  } catch {
    return null;
  }
}

// Removed: waitForSocket(). It polled for the socket FILE, which cannot
// distinguish "daemon refused the passkey" from "daemon is still starting", and
// it let `unlock` unref a detached child that then died — so the parent had
// nothing keeping its event loop alive and exited 0 on a failed unlock. The
// daemon now announces {ok, ttl, permanent, error} on stdout and startDaemon()
// waits for that instead.

function usage(msg) {
  const line = msg ? `f: ${msg}\n` : "";
  writeErr(
    line +
      "usage: f creds <cmd>\n" +
      "  unlock [passkey] [--ttl sec]   start daemon; --ttl accepts s/m/h/d/w\n" +
      "                                    (e.g. 900, 45m, 2h, 1d, 1d6h30m; default 10m)\n" +
      "  unlock --permanent [--key-file p]\n" +
      "                                permanent file-based unlock: no expiry, passkey\n" +
      "                                    read from a 0600 key file (default\n" +
      "                                    ~/.f/.creds-unlock.key, created if missing)\n" +
      "                                    and the daemon restarts itself on the next\n" +
      "                                    creds command after a reboot or crash\n" +
      "  lock [--purge]                 stop daemon, zeroize key; also removes the\n" +
      "                                    permanent-unlock marker (--purge deletes the\n" +
      "                                    key file too)\n" +
      "  status                          locked / unlocked + time left, + provider readiness\n" +
      "  providers [--dump|--json]       list credential providers; --dump/--json\n" +
      "                                    emit the machine contract that provider\n" +
      "                                    discovery spawns for\n" +
      "  set <name> [value|-]           store a cred (also clears that name's mirror);\n" +
      "                                    no value (or `-`) reads stdin, and a TTY\n" +
      "                                    prompts without echo, so the secret\n" +
      "                                    never appears in `ps`\n" +
      "  get <name> [--secrets]          print a cred; WITHOUT --secrets nothing is\n" +
      "                                    printed at all and the command exits 5\n" +
      "                                    (REDACTED - the cred EXISTS; this is not\n" +
      "                                    a failure, not 'missing', not 'revoked');\n" +
      "                                    on a local miss, consult credential\n" +
      "                                    providers and mirror the hit\n" +
      "    --local                          box only: never consult providers, and\n" +
      "                                     exit 1 on a local miss\n" +
      "    --vault                          skip local + mirror, revalidate with the\n" +
      "                                     provider now; REFUSES a local mirror (exit\n" +
      "                                     4, stdout EMPTY) when no provider has the\n" +
      "                                     name any more - it never passes a mirror\n" +
      "                                     off as the provider's answer\n" +
      "    --source                         print provenance to stderr\n" +
      "    --no-cache                       ignore/clear the negative cache first\n" +
      "                                    get exit codes: 0 served AND printed (needs\n" +
      "                                     --secrets); 5 REDACTED - the cred resolved\n" +
      "                                     but --secrets was not passed, so stdout is\n" +
      "                                     EMPTY (never a value-shaped placeholder);\n" +
      "                                     4 DEGRADED - served from the last mirror\n" +
      "                                     because no provider has the name (the value\n" +
      "                                     IS printed, but nothing backs it any more);\n" +
      "                                     6 UNVERIFIED - served from a mirror that\n" +
      "                                     could NOT be revalidated (provider down or\n" +
      "                                     silent >5000ms): the value IS printed, but\n" +
      "                                     nothing currently confirms it;\n" +
      "                                     1 no such cred; 3 locked\n" +
      "                                    NB --raw is a `lookup` flag and is refused\n" +
      "                                     here: it cannot reveal a secret\n" +
      "  forget [name...]                drop provider mirror(s) + negative cache\n" +
      "                                    (no args = all mirrors). MIRRORS ARE\n" +
      "                                    SECRETS: when a provider no longer has a\n" +
      "                                    name its mirror is the LAST COPY, so\n" +
      "                                    forget REFUSES that name and exits 4.\n" +
      "                                    Re-provision with `set` first, or pass\n" +
      "                                    --force to delete it anyway\n" +
      "  request <name> [--timeout sec]  block until the cred is set elsewhere,\n" +
      "                                    then print it (default 300s; also waits\n" +
      "                                    for unlock if the daemon is locked;\n" +
      "                                    add --secrets to print, else confirm only)\n" +
      "  waiters                         list open waiting requests (from other\n" +
      "                                    terminals' f fj / ucks that are blocked)\n" +
      "  fill [name]                     prompt + set value(s) for the open\n" +
      "                                    waiters (or just <name>); unblocks them\n" +
      "  ls [--all|--json]               list names; mirrors hidden unless --all\n" +
      "                                    mirrors show their provider + expiry;\n" +
      "                                    --json emits [{name, source, …}]\n" +
      "  rm <name>                       remove a cred; if <name> is only a provider\n" +
      "                                    mirror, drops the cache and says whether the\n" +
      "                                    provider still answers for it - ASKED, never\n" +
      "                                    assumed. When it does not, the mirror WAS the\n" +
      "                                    credential: says so, and exits 4; when nobody\n" +
      "                                    is reachable it says UNVERIFIED and exits 6\n" +
      "  has <name>                      answer 'what is this?' BEFORE deleting: local\n" +
      "                                    vs mirror:<provider> + expiry, and what a bare\n" +
      "                                    `rm` would touch. 0 exists, 1 absent, 4 the\n" +
      "                                    mirror is the LAST COPY (a provider says so),\n" +
      "                                    6 UNVERIFIED (no provider was reachable)\n" +
      "  providers [--dump]              list credential providers + their readiness\n" +
      "                                    (this was the separate `providers` uck; --dump\n" +
      "                                    prints the rows discovery consumes)\n" +
      "  files <sub>                     packed files (key = file:<abs path> + 'files' manifest)\n" +
      "    ls [--json]                       list packed files (terse, or raw manifest JSON)\n" +
      "    pack <path>... [opts]             store files\n" +
      "        '-'                               value from stdin (needs --as <name>)\n" +
      "        '<dir>/...'                       every file under each uck dir in <dir>\n" +
      "        [--as <name>] [--force] [-n]      stdin name / allow binary / dry-run\n" +
      "    unpack <path>... [opts]           restore to the same abs paths\n" +
      "        --all                             restore the whole manifest\n" +
      "        '<src> => <dst>'                  restore to a different path\n" +
      "        '<name> -'                        raw bytes to stdout\n" +
      "        [--force] [--dir <root>]          overwrite (w/ .bak) / stage under <root>\n" +
      "    rm <path>                         remove one packed file + its manifest entry\n" +
      "  (top-level 'pack'/'unpack' alias 'files pack'/'files unpack')\n"
  );
  process.exit(1);
}

export default { register, CredsError };
