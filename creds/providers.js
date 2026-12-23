// Credential providers — the lookup layer behind `f creds`.
//
// A **provider** is another uck that can answer "do you know cred <name>?" from
// some other store (a password manager, a secrets service, a provisioning API).
// The local encrypted box always wins; providers are only consulted on a local
// **miss**. Providers register themselves at load time (see `registerProvider`),
// so the creds uck never has to know they exist — `creds/index.js` loads every
// registered provider lazily on the first miss.
//
// ## Provider interface
//
//     {
//       name: "vaultwarden",        // short id, shown in provenance + status
//       resolve(name): string|Buffer|null|undefined,   // null/undefined = don't know it
//       has?(name): boolean|Promise<boolean>,          // optional pre-filter
//       status?(): { ready, note?, hint? },            // for `f creds status`
//       mirrorTtlSec?: number,      // floor on how long a mirrored hit may go
//                                   //   un-revalidated (0 = revalidate every time)
//     }
//
// `resolve` may be async. Returning `null`/`undefined`/`""` means "not mine";
// **throwing** is an availability failure (locked, offline, bad password), which
// is surfaced to the caller instead of being reported as "no such credential".
//
// ## Mirrors
//
// A provider hit is **mirrored** into the local encrypted box as
// `mirror:<name>` so later reads are offline and fast. Mirrors are never
// authoritative and are never exposed as ordinary creds:
//
//   - fresh mirror (within its ttl) + local miss  -> serve the mirror, no network
//   - stale/absent mirror + local miss            -> ask the provider again;
//     a provider **hit** overwrites the mirror, a provider **miss** serves the
//     stale mirror if one exists and records a negative cache entry so the next
//     lookup fails fast instead of paying for the provider again.
//
// A mirror is only ever refreshed from a live provider hit — a miss never
// updates or deletes vault-sourced content.

import fs from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { pathToFileURL } from "node:url";

let F = path.join(process.env.HOME ?? "", ".f");

/**
 * Test seam: point discovery at a throwaway store root.
 *
 * `f` resolves its store as join(HOME, ".f", "ucks") with no env override, and F
 * was captured at module load — so a test that wants several independent stores in
 * one process cannot get them through the environment. This exists so
 * test/provider-discovery.test.mjs can give every case its own store instead of
 * sharing one and racing. Production never calls it.
 *
 * Moved here with the discovery engine when the `providers` uck was folded into
 * this uck as `f creds providers`.
 */
export function __setStoreRootForTests(root) {
  F = path.join(root, ".f");
}
const CACHE = path.join(F, ".creds-cache.json");

/** Everything under this prefix is vault-sourced, never a plain cred. */
export const MIRROR_PREFIX = "mirror:";
const MISS_PREFIX = "miss:";
const SRC_PREFIX = "src:";

/** Providers registered in this process (by the creds uck's own register()). */
const localProviders = new Map();
const collisions = [];
let discovered = false;
const discoveryError = { message: null };

/** Test isolation: forget process-local providers (and collision history). */
export function resetProviders() {
  localProviders.clear();
  collisions.length = 0;
  discoveryOverride = null;
  discoveryError.message = null;
  discovered = false;
}

/**
 * Replace discovery entirely (tests only). Pass a list of provider objects, or
 * null to restore normal `f providers --dump` discovery.
 *
 * Without this, exercising the ladder offline means either shelling out to the
 * real `f` or mutating the real store — neither belongs in a unit test.
 */
/* The providers uck used to be a PEER, reached only through ctx.registry, and
 * this module had a seam to inject it: `setProvidersUck(ctx.registry.providers)`.
 * Discovery now lives HERE (see the discovery section at the bottom of this
 * file), so the bridge is a direct call. Nothing reads ctx.registry for provider
 * discovery any more - which also removes the only cross-uck peer dependency in
 * either direction, and with it the load-order and cycle concerns that made the
 * injection necessary in the first place.
 *
 * `discoverViaPeer()` keeps its name and its contract: rows, or null meaning
 * "ask the child instead". Every failure mode still returns null rather than
 * throwing, because discovery is not allowed to become less reliable in order to
 * become cheaper.
 */
async function discoverViaPeer() {
  try {
    const rows = await discoverInProcess();
    return Array.isArray(rows) ? rows : null;
  } catch {
    return null;
  }
}

export function setDiscoveryOverride(list) {
  discoveryOverride = Array.isArray(list) ? list : null;
  discovered = true;
}
let discoveryOverride = null;
let fakeProvider = null;

/**
 * TEST-ONLY discovery seam: point F_CREDS_FAKE_PROVIDER at a module exporting a
 * `credentialProvider` and it is the whole provider table for this process.
 *
 * This exists so a CLI-level test can drive `case "get"` with a provider that
 * holds a name the local store does NOT — the only fixture that distinguishes
 * `--local` from the ladder (fclidev/fcli-ucks#1). Without it the CLI child has
 * to shell out to `f providers --dump`, which in a throwaway HOME runs a stale
 * COPY of this tree (see creds/test/run-command.mjs), so the test would exercise
 * code it is not asserting on.
 *
 * Deliberately narrow: it replaces discovery, it is read once per process, and
 * it never registers anything for real. Unset (the normal case) and nothing here
 * runs.
 */
function fakeProviderFromEnv() {
  const entry = process.env.F_CREDS_FAKE_PROVIDER;
  if (!entry) return null;
  const url = pathToFileURL(entry).href;
  return import(url).then((mod) => {
    const p = mod?.credentialProvider;
    if (!p || typeof p.resolve !== "function") return null;
    return {
      name: p.name ?? path.basename(entry, ".js"),
      canWrite: p.canWrite === true,
      resolve: (name) => p.resolve(String(name)),
      has: typeof p.has === "function" ? (name) => p.has(String(name)) : undefined,
      status: typeof p.status === "function" ? () => p.status() : async () => ({ ready: true }),
      external: entry,
      fake: true,
    };
  }).catch(() => null);
}

/* ------------------------------------------------------------------ config */

/**
 * Provider settings from ~/.f/f.config.json. Each provider may pin `mirrorTtlSec`;
 * a top-level `mirrorTtlSec` is the default. Unknown provider names are ignored,
 * so a provider that isn't installed costs nothing.
 *
 *   { "providers": { "vaultwarden": { "mirrorTtlSec": 3600 } }, "mirrorTtlSec": 3600 }
 */
export function providerConfig(name) {
  let cfg = {};
  try {
    cfg = JSON.parse(fs.readFileSync(path.join(F, "f.config.json"), "utf8"));
  } catch {
    return {};
  }
  const table = cfg.providers ?? cfg.credProviders ?? {};
  const per = table?.[name];
  const base = typeof cfg.mirrorTtlSec === "number" ? cfg.mirrorTtlSec : undefined;
  const out = {};
  if (typeof per === "number") out.mirrorTtlSec = per;
  else if (per && typeof per === "object") {
    if (typeof per.mirrorTtlSec === "number") out.mirrorTtlSec = per.mirrorTtlSec;
    if (per.enabled === false) out.enabled = false;
  }
  if (out.mirrorTtlSec === undefined && base !== undefined) out.mirrorTtlSec = base;
  if (out.enabled === undefined) out.enabled = true;
  return out;
}

/** Mirror ttl for a provider, in ms, or null when nothing is configured —
 *  distinct from an explicit `0` ("revalidate every time"). Callers must not
 *  test this for truthiness; `0` is a real answer. */
export function mirrorTtlSec(name, provider) {
  const cfg = providerConfig(name);
  if (!cfg.enabled) return 0;
  const candidates = [cfg.mirrorTtlSec, provider?.mirrorTtlSec].filter(
    (v) => typeof v === "number" && isFinite(v),
  );
  if (!candidates.length) return 3600;
  // The config value is what the operator asked for; the provider's value is a
  // floor for how long it will go without revalidating. Honour the longer of the
  // two, so a provider that says "revalidate every time" (0) is not silently
  // overridden by a generous global default.
  return Math.max(...candidates);
}

/** Mirror ttl in ms. */
export function mirrorTtlMs(name, provider) {
  const s = mirrorTtlSec(name, provider);
  return s === null ? 3600 * 1000 : s * 1000;
}

/* --------------------------------------------------------------- discovery */

/**
 * Register a provider for this process. Called from a provider uck's exported
 * object; `creds/index.js` also calls it for its own view of the world.
 */
export function registerProvider(p) {
  if (!p || typeof p.name !== "string" || typeof p.resolve !== "function") return false;
  const prev = localProviders.get(p.name);
  // Two ucks claiming one provider name is a silent-shadowing footgun — say so.
  if (prev && prev !== p) collisions.push(`${p.name} (re-registered; last one wins)`);
  localProviders.set(p.name, p);
  return true;
}

/** Provider-name collisions seen this process, for `f creds status`. */
export function providerCollisions() {
  return [...collisions];
}

/**
 * The handle we hand a provider that asks for one: the sanctioned C3 read
 * (`credsApi.rawCredRead`, CONTRACT.md §6.1) and nothing else.
 *
 * A provider probe must NOT get the full `credsApi`. `credsApi.resolveCred` runs
 * the provider ladder, so a provider that called it from inside `status`/`resolve`
 * would come straight back into `listProviders()` — the cycle this file already
 * guards at the discovery edge. `rawCredRead` reads the store directly and never
 * consults providers, so it cannot recurse.
 */
async function probeHandleRead(names, ...rest) {
  const res = await probeCredsRead(names, ...rest);
  if (!res || typeof res !== "object") return res;
  // The store's own answer shape is `{ token, reason }` (CONTRACT.md C3 + §7.2:
  // reason ∈ locked|missing|provider|no-store|timeout), and that is what every
  // other credsApi consumer reads. A probe provider, however, is written against
  // the shape `f creds get` prints and `resolveCred` returns — `{ value, error }`
  // — because that is the shape the spawn path handed it (`f creds get` on
  // stdout, or its `no such cred` stderr). Handing a provider the raw store
  // shape is what made the in-process read useless even when the handle was
  // threaded correctly: a real hit came back as `{ token: <44 chars> }`, the
  // provider looked at `res.value`, saw undefined, and spawned anyway. Measured
  // on a live vault: 5 such spawns per `f creds status`.
  //
  // So translate at the boundary, and keep BOTH shapes on the way out: `token`
  // and `reason` for anything written against C3, `value` and `error` for the
  // provider-facing shape. Nothing is dropped, so this cannot break a consumer
  // that is already reading the store shape.
  const out = { ...res };
  if (out.value === undefined) out.value = res.token ?? null;
  if (out.error === undefined) {
    // `missing` is the store's word for "not in the box"; the spawn path said
    // `no such cred: <name>` and providers match on that phrase, so say it too.
    out.error = res.reason === "missing"
      ? `no such cred: ${res.host ?? (Array.isArray(names) ? names[0] : names)}`
      : (res.reason ?? null);
  }
  return out;
}

function probeHandle() {
  return { version: 3, rawCredRead: probeHandleRead };
}

/**
 * Import a discovered provider's own module so it can be called in-process.
 *
 * `f providers --dump` gives us `{ name, entry, … }` — a path, not a module — so
 * the only way to call the provider without a child is to import its entry.
 * `import()` resolves `node_modules` from the importing module, not the target's
 * directory, which is exactly CONTRACT.md P7; so we push the provider's own
 * directory onto NODE_PATH for the duration of the import and restore it after.
 * Any failure (no such file, a throw at module scope) returns null and the caller
 * keeps the spawn path.
 */
async function importProvider(entry) {
  if (typeof entry !== "string" || entry === "") return null;
  const url = pathToFileURL(path.resolve(entry)).href;
  const dir = path.dirname(path.resolve(entry));
  const saved = process.env.NODE_PATH;
  try {
    process.env.NODE_PATH = saved ? `${dir}${path.delimiter}${saved}` : dir;
    // node caches by resolved URL, so a second lookup is free.
    const mod = await import(url);
    const p = mod?.credentialProvider ?? mod?.default?.credentialProvider ?? mod?.default ?? mod;
    return p && typeof p === "object" && typeof p.resolve === "function" ? p : null;
  } catch {
    return null;
  } finally {
    if (saved === undefined) delete process.env.NODE_PATH;
    else process.env.NODE_PATH = saved;
  }
}

/**
 * Does the provider's own code read the trailing parameter?
 *
 * `fn.length` counts parameters **before the first default**, so PR #6's
 * `status: (credsApi = null) => …` reports **0** and
 * `resolve: async (name, credsApi = null) => …` reports **1** — identical to a
 * provider written without any handle at all. Arity therefore cannot distinguish
 * them, and a gate built on it silently keeps every real provider on the spawn
 * path (measured: `status.length === 0` for the exact PR #6 declaration).
 *
 * So read the source instead. A defaulted parameter is unambiguous in text:
 * `name =` inside the parameter list. This is a heuristic over the provider's own
 * declared signature — it errs toward the spawn path (a provider whose source
 * cannot be read, or whose params are all positional, keeps the old behaviour),
 * which is the safe direction, and it is asserted directly by the test suite
 * rather than inferred.
 */
const srcCache = new Map();
function readsTrailingArg(fn, bare) {
  if (typeof fn !== "function") return false;
  if (fn.length > bare) return true;              // plain `(name, credsApi)` — no default
  let src = srcCache.get(fn);
  if (src === undefined) {
    try {
      src = Function.prototype.toString.call(fn);
    } catch {
      src = null;
    }
    srcCache.set(fn, src);
  }
  if (typeof src !== "string") return false;
  const open = src.indexOf("(");
  if (open < 0) return false;
  // Scan for the matching close, ignoring nested parens (defaulted object args,
  // nested arrow defaults) so we look at the parameter list and not the body.
  let depth = 0, close = -1;
  for (let i = open; i < src.length; i++) {
    const c = src[i];
    if (c === "(") depth++;
    else if (c === ")") { depth--; if (depth === 0) { close = i; break; } }
  }
  if (close < 0) return false;
  const params = src.slice(open + 1, close);
  // A parameter with a default value => the declaration carries the handle slot.
  return /(^|[,({\s])[^()=]*=/.test(params);
}

/**
 * Build the provider view of one `f providers --dump` row.
 *
 * Every method starts on the **child-process probe protocol** (CONTRACT.md P4):
 * `node <entry> resolve <name> | has <name> | status`. That is the fallback and it
 * is never removed — a provider whose module cannot be imported here, or that does
 * not declare the handle, behaves exactly as it always has.
 *
 * On top of that, a provider that declares the trailing `credsApi` argument is
 * offered an **in-process** call with the C3 handle. That is the point of this
 * half: the dump row is a *path*, and a provider that reads the creds store needs
 * a live handle, which a path cannot carry. Spawning it to ask "are you ready?"
 * is what produced `not ready: no creds uck in this f tree` on a box with a
 * perfectly good vault — the child had no handle to be given.
 *
 * `probeCredsRead` is the store read the handle wraps. It is injected by
 * `creds/index.js` (the only place with a store to read); left unset, no handle
 * exists and nothing but the spawn path can run.
 */
let probeCredsRead = null;

/** Wire the store read that `probeHandle()` wraps. Called once from register(). */
export function setProbeCredsRead(fn) {
  probeCredsRead = typeof fn === "function" ? fn : null;
}

/** Test seam: the handle a handle-aware provider would receive, or null. */
export function probeCredsHandle() {
  return probeCredsRead ? probeHandle() : null;
}

/**
 * The three child-process probe commands (CONTRACT.md P4), hoisted so BOTH
 * builders — `fromChildProcess()` (path from stdout) and `fromLiveDump()` (live
 * object) — fall back to the identical command line. Bodies are verbatim from
 * the original closures; only their home moved. A row's `entry` is the only
 * input, so a live-object provider degrades to exactly the child the old code
 * would have run.
 */
function spawnResolveOf(row) {
  return (name) => execFileSync(process.execPath, [row.entry, "resolve", String(name)], {
    encoding: "utf8",
    timeout: 90_000,
    maxBuffer: 32 << 20,
    stdio: ["ignore", "pipe", "pipe"],
  });
}
function spawnHasOf(row) {
  return (name) => {
    try {
      return execFileSync(process.execPath, [row.entry, "has", String(name)], {
        encoding: "utf8", timeout: 20_000, stdio: ["ignore", "pipe", "pipe"],
      }).trim() === "yes";
    } catch {
      return false;
    }
  };
}
function spawnStatusOf(row) {
  return () => {
    try {
      return JSON.parse(execFileSync(process.execPath, [row.entry, "status"], {
        encoding: "utf8", timeout: 20_000, stdio: ["ignore", "pipe", "pipe"],
      }));
    } catch (e) {
      return { ready: false, note: "provider probe failed", hint: e.stderr?.toString?.().slice(0, 200) };
    }
  };
}

/**
 * Build provider objects from `f providers --dump` output. Exported for the test
 * harness only, so the suite can exercise THE REAL builder on a crafted dump row
 * instead of re-typing it (a re-typed copy tests the typing, not the code).
 */
export function fromChildProcess(stdout) {
  let obj;
  try {
    obj = JSON.parse(stdout);
  } catch {
    throw new Error(`providers --dump emitted unparseable JSON (${String(stdout).slice(0, 80)})`);
  }
  return (Array.isArray(obj) ? obj : [obj])
    // Presence of a name IS discovery (CONTRACT.md P8). `hasExternalApi` was
    // removed: there is no opt-out, and a uck that should not be probed
    // should not carry credentialProvider at all.
    .filter((p) => p && typeof p.name === "string")
    .map((p) => {
      // Spawn fallbacks: the hoisted helpers below, bound to this row's entry.
      const spawnResolve = spawnResolveOf(p);
      const spawnHas = spawnHasOf(p);
      const spawnStatus = spawnStatusOf(p);

      // In-process module, resolved lazily and once. `undefined` = not tried yet,
      // `null` = tried and unavailable (so we never re-import on every lookup).
      let mod;
      const inProcess = async () => {
        if (mod === undefined) mod = await importProvider(p.entry);
        return mod;
      };

      return {
        name: p.name,
        canWrite: p.canWrite === true,   // advertised by the provider; gates `creds set` dual-write
        mirrorTtlSec: typeof p.mirrorTtlSec === "number" ? p.mirrorTtlSec : undefined,
        // A handle-aware provider is called here with the C3 handle; anything
        // else (or an unimportable module) takes the spawn path unchanged.
        resolve: async (name) => {
          const m = await inProcess();
          const handle = probeCredsRead ? probeHandle() : null;
          if (m && handle && readsTrailingArg(m.resolve, 1)) return await m.resolve(String(name), handle);
          return spawnResolve(name);
        },
        has: async (name) => {
          const m = await inProcess();
          const handle = probeCredsRead ? probeHandle() : null;
          if (m && handle && readsTrailingArg(m.has, 1)) {
            try {
              return (await m.has(String(name), handle)) === true;
            } catch {
              return false; // pre-filter broke -> ask the real thing (askProviders' rule)
            }
          }
          return spawnHas(name);
        },
        // Value on stdin: the same reason `set` refuses argv (any process can read a
        // secret from `ps` for the command's lifetime). A provider that advertises
        // canWrite handles `write <name>` on its probe CLI; otherwise this throws.
        // Writes stay on the child: the brief scopes the handle to `status:` and
        // `resolve:`, and a write is not a probe.
        write: (name, value) => {
          if (p.canWrite !== true) throw new Error(`provider '${p.name}' does not accept writes`);
          return execFileSync(process.execPath, [p.entry, "write", String(name)], {
            input: String(value), encoding: "utf8", timeout: 90_000, stdio: ["pipe", "pipe", "pipe"],
          });
        },
        // THE ROW THIS IS ALL ABOUT. `f creds status` reads this, and the spawn
        // form is what reported `not ready: no creds uck in this f tree` — the
        // child had no store handle to ask with. With a handle-aware provider we
        // call it here and hand it the C3 read.
        status: async () => {
          const m = await inProcess();
          const handle = probeCredsRead ? probeHandle() : null;
          if (m && handle && readsTrailingArg(m.status, 0)) {
            try {
              return await m.status(handle);
            } catch (e) {
              // P3: a provider that cannot answer must say so, not be rewritten.
              // Report the failure the way the spawn path reports its own, and do
              // NOT silently re-run the child (that would double the probe cost).
              return { ready: false, note: "provider probe failed", hint: String(e?.message ?? e).slice(0, 200) };
            }
          }
          return spawnStatus();
        },
        external: p.entry,
      };
    });
}

/**
 * Build a provider from an IN-PROCESS dump row — one that carries `provider`,
 * the live `credentialProvider` object the providers uck imported in this
 * process.
 *
 * This is the fix. `fromChildProcess()` above receives only the dump's stdout,
 * so the best it can do is import the row's PATH — which yields a SECOND
 * instance of the provider module. The handle then goes to an instance nobody
 * prints from, the CLI shows the child's answer, and the spawn is paid anyway.
 * Here the object IS the one whose `status()` produced the row, so the
 * in-process result is the printed result and no child runs at all.
 *
 * Everything that is not a probe is deliberately unchanged: `write` still execs
 * the entry (a write is not a probe), and the fallbacks are the same hoisted
 * spawn helpers `fromChildProcess()` uses, bound to the same `entry`. A row
 * without a usable live object is handed to `fromChildProcess()` verbatim, so a
 * provider the peer could not import behaves exactly as it always has.
 */
export function fromLiveDump(rows) {
  if (!Array.isArray(rows)) return [];
  const out = [];
  for (const row of rows) {
    if (!row || typeof row.name !== "string") continue;
    const p = row.provider;
    if (!p || typeof p !== "object" || typeof p.resolve !== "function") {
      // No live object: the path builder and its spawn fallback handle this
      // exactly as before. Going through the real builder (rather than re-typing
      // its spawn code) keeps the two paths from drifting.
      out.push(...fromChildProcess(JSON.stringify([row])));
      continue;
    }
    const handle = () => (probeCredsRead ? probeHandle() : null);
    const spawnResolve = spawnResolveOf(row);
    const spawnHas = spawnHasOf(row);
    const spawnStatus = spawnStatusOf(row);
    out.push({
      name: p.name ?? row.name,
      canWrite: row.canWrite === true,
      mirrorTtlSec: typeof row.mirrorTtlSec === "number" ? row.mirrorTtlSec : undefined,
      // Same rule as fromChildProcess(): the handle is the LAST OPTIONAL
      // argument, so a provider written to the bare P4 shape is called as-is,
      // and detection stays on the parameter-list text (never fn.length).
      resolve: async (name) => {
        const h = handle();
        if (h && readsTrailingArg(p.resolve, 1)) return await p.resolve(String(name), h);
        return spawnResolve(name);
      },
      has: async (name) => {
        const h = handle();
        if (typeof p.has === "function" && h && readsTrailingArg(p.has, 1)) {
          try {
            return (await p.has(String(name), h)) === true;
          } catch {
            return false; // pre-filter broke -> ask the real thing (askProviders' rule)
          }
        }
        return spawnHas(name);
      },
      // Writes stay on the child even here: the handle is a probe credential and
      // a write is not a probe. Identical rule, identical command, to
      // fromChildProcess().write().
      write: (name, value) => {
        if (row.canWrite !== true) throw new Error(`provider '${row.name}' does not accept writes`);
        return execFileSync(process.execPath, [row.entry, "write", String(name)], {
          input: String(value), encoding: "utf8", timeout: 90_000, stdio: ["pipe", "pipe", "pipe"],
        });
      },
      // THE ROW THIS IS ALL ABOUT — `f creds status` prints this, and it now
      // comes from the same instance that produced the dump row.
      status: async () => {
        const h = handle();
        if (typeof p.status === "function" && h && readsTrailingArg(p.status, 0)) {
          try {
            return await p.status(h);
          } catch (e) {
            // P3: a provider that cannot answer must say so, not be rewritten.
            // Report it the way the spawn path reports its own failure, and do
            // NOT silently re-run the child (that would double the probe cost).
            return { ready: false, note: "provider probe failed", hint: String(e?.message ?? e).slice(0, 200) };
          }
        }
        return spawnStatus();
      },
      external: row.entry,
      // Diagnostic: which builder produced this provider. "Same instance" is
      // otherwise invisible from the outside, so the suite asserts on this.
      live: true,
    });
  }
  return out;
}

/**
 * Every registered provider: this process's own, plus anything discovered from
 * `f providers --dump` (each uck's exported `credentialProvider`, evaluated in a
 * child process so a provider never has to be imported into the creds hot path).
 * Discovery runs once per process and its failure is remembered, not thrown.
 */
export async function listProviders() {
  if (process.env.F_CREDS_FAKE_PROVIDER && !discoveryOverride) {
    if (!fakeProvider) fakeProvider = fakeProviderFromEnv();
    const fake = await fakeProvider;
    const out = [...localProviders.values()];
    if (fake && !out.some((x) => x.name === fake.name)) out.push(fake);
    return out;
  }
  const out = [...localProviders.values()];
  if (discoveryOverride) {
    for (const p of discoveryOverride) if (!out.some((x) => x.name === p.name)) out.push(p);
    return out;
  }
  // Cut the cycle here, at the edge we ourselves cross.
  //
  // Discovery spawns `f providers --dump`, which execs each provider's `status`
  // probe. A provider that reads the creds store from `status` ends up back in
  // `f creds status`, which calls listProviders(), which dumps again — unbounded.
  // That is not hypothetical: a configured vaultwarden provider reached ~2,600
  // live processes from one command.
  //
  // Honouring an inherited marker is what makes this terminate, because the
  // top-level `f providers --dump` has no marker to inherit and stops by
  // construction (it never calls listProviders).
  if (process.env.F_CREDS_NO_PROVIDER === "1") return out;
  if (!discovered) {
    discovered = true;
    // THE IN-PROCESS SHORTCUT. `f` loads every uck in ONE process, so the
    // providers uck is already here and has already imported every provider.
    // Asking it directly replaces the `f providers --dump` child entirely, and
    // — the part that actually matters — hands back the provider OBJECTS, so the
    // instance creds probes is the instance whose `status()` produced the row.
    // The dump's stdout could only ever carry a path, and a path cannot carry a
    // store handle; that is why the handle used to be built, offered, and thrown
    // away. Null (no peer, foreign ctx, peer error) falls through to the spawn.
    // THE SELF-CALL. Discovery is this module's own `collect()` now, so the fast
    // path and the old in-process peer path are ONE path, and it returns live
    // provider objects rather than paths that cannot carry a store handle.
    const live = await discoverViaPeer();
    if (live) {
      for (const p of fromLiveDump(live)) {
        if (!out.some((x) => x.name === p.name)) out.push(p);
      }
      return out;
    }
    // THE FALLBACK, and it is still reached exactly as before: any process that
    // cannot answer discovery in-process (no uck store scanned, foreign ctx, a
    // throw inside collect()) takes this child. Keeping it is not nostalgia -
    // `f creds get` must still find a provider written against the dump shape, so
    // an unanswered scan degrades to a spawn rather than to "no providers".
    try {
      const stdout = execFileSync("f", ["providers", "--dump"], {
        encoding: "utf8", timeout: 25_000, stdio: ["ignore", "pipe", "pipe"],
        // Every provider child inherits this, so any nested discovery attempt
        // returns early instead of spawning another dump. Note that the uck this
        // spawns is now a DEPRECATED SHIM that prints the same JSON shape; the
        // contract is the stdout, not which uck produced it.
        env: { ...process.env, F_CREDS_NO_PROVIDER: "1" },
      });
      for (const p of fromChildProcess(stdout)) {
        if (!out.some((x) => x.name === p.name)) out.push(p);
      }
    } catch (e) {
      discoveryError.message = e?.stderr?.toString?.().trim() || e?.message || String(e);
    }
  }
  return out;
}

/** Why discovery failed, or null. Surfaced by `f creds status`. */
export function providerDiscoveryError() {
  return discoveryError.message;
}

/* ------------------------------------------------------------------ mirror */

/** Strip the mirror prefix: `mirror:github.com` -> `github.com`. */
export function mirrorName(key) {
  return key.startsWith(MIRROR_PREFIX) ? key.slice(MIRROR_PREFIX.length) : key;
}

export function isMirrorKey(key) {
  return typeof key === "string" && key.startsWith(MIRROR_PREFIX);
}

/* ------------------------------------------------------------------- cache */

function readCache() {
  try {
    const j = JSON.parse(fs.readFileSync(CACHE, "utf8"));
    return j && typeof j === "object" ? j : {};
  } catch {
    return {};
  }
}
function writeCache(c) {
  try {
    fs.mkdirSync(path.dirname(CACHE), { recursive: true });
    // Explicit 0600: writeFileSync keeps an existing file's mode, so this has to
    // be enforced rather than only requested at creation.
    fs.writeFileSync(CACHE, JSON.stringify(c, null, 2), { mode: 0o600 });
    fs.chmodSync(CACHE, 0o600);
  } catch { /* cache is an optimisation; never fatal */ }
}

function missEntry(name) {
  const e = readCache()[MISS_PREFIX + name];
  return e && typeof e.expiresAt === "number" ? e : null;
}

/** Seconds until the negative cache for `name` lapses (0 when not cached). */
export function missBackoffLeft(name) {
  const e = missEntry(name);
  return e ? Math.max(0, Math.ceil((e.expiresAt - Date.now()) / 1000)) : 0;
}

/**
 * Record "the provider was reachable and did not know this name".
 *
 * Only when EVERY enabled provider answered definitively. If one provider threw
 * (vault locked, network down) we know nothing about what it would have said,
 * so caching a negative result would be wrong — and would mask the real error
 * behind a bare `no such cred` for the next few minutes.
 */
export function recordMiss(name, probes, ttlSec = 300) {
  if (!probes || !probes.length) return false;
  // `timeout` joins error/backoff: none of these is an answer, so none of them justifies
  // a negative cache entry. A probe that never answered cannot support "no one has it".
  const anyUnknown = probes.some((p) => p.outcome === "error" || p.outcome === "backoff" || p.outcome === "timeout");
  if (anyUnknown) return false;
  const c = readCache();
  c[MISS_PREFIX + name] = { expiresAt: Date.now() + ttlSec * 1000, reason: "provider miss" };
  writeCache(c);
  return true;
}

/**
 * How long a provider may take to answer for ONE name before the ladder gives up on
 * it. Documented value: 5000 ms, overridable with F_CREDS_PROVIDER_TIMEOUT_MS.
 *
 * Why the ladder needs a ceiling of its own: `resolve` is an arbitrary async function
 * supplied by a plugin, and there was none. Measured on the unfixed tree, a provider
 * that never settles did not produce a slow read — it produced NO read: `f creds get`
 * hung indefinitely (killed at 15s by the probe that found it), and because nothing
 * ever came back, the state was indistinguishable from a healthy long wait. "The vault
 * is unreachable" and "the vault is silent" are the same operational emergency and used
 * to have opposite symptoms: one reported an outage, the other hung the caller forever.
 *
 * 5s because a real credential read is one authenticated API round trip (the vaultwarden
 * provider prelogins once and caches its session), so anything past that is not latency
 * but a stuck process — and a CLI whose every credential read can hang indefinitely is
 * unusable from scripts, which is where `f creds` mostly runs.
 *
 * A timeout is reported as `outcome: "timeout"`, which is an UNREACHABLE provider, not a
 * "not mine" answer: it must never be cached as a miss, and it must never be read as a
 * last copy. See the unverified state (exit 6).
 */
export const PROVIDER_TIMEOUT_MS = (() => {
  const n = Number(process.env.F_CREDS_PROVIDER_TIMEOUT_MS);
  return Number.isFinite(n) && n > 0 ? n : 5000;
})();

/** Reject after ms with a marker the ladder recognises as "unreachable". */
function withTimeout(promise, ms) {
  let timer;
  const budget = new Promise((_, reject) => {
    // NOT unref()'d, and that is load-bearing. `unref()` lets node exit while the loop
    // has nothing else pending — so a provider that never settles would leave the
    // deadline unable to fire, the race unable to resolve, and `await uck.run(...)`
    // hanging forever. Node catches that and kills the process with 13 plus an
    // "unsettled top-level await" warning (measured): a CLI that answers a hung vault
    // with node internals and an undocumented exit code. The timer must be able to
    // outlive an idle loop precisely because an idle loop is what a hung provider looks
    // like from here.
    timer = setTimeout(() => reject({ __providerTimeout: true, ms }), ms);
  });
  // Whichever settles first wins. The loser's promise is left alone on purpose: a
  // provider that answers after the deadline still gets its value mirrored by the NEXT
  // read (which re-asks), rather than having a late result smuggled into this one.
  return Promise.race([promise, budget]).finally(() => clearTimeout(timer));
}

/**
 * Unverified mirror: served because it is all the box has, but it could NOT be
 * revalidated this read. The mirror's entry is stamped to expire immediately, so the
 * next read goes back to the provider instead of coasting on a value nothing confirmed.
 *
 * WHY IT TOUCHES THE MIRROR AT ALL. Freshness is a property of the ENTRY, not of this
 * conversation: `isMirrorFresh` reads the daemon's stored expiry, so a mirror inside its
 * window answers every later read locally with no provider traffic. Leaving that window
 * intact after a failed revalidation would report the value once as unverified and then
 * hand out the same unverified value at exit 0 for the rest of the TTL — which is
 * precisely the certification this issue is about, moved from one read to the next.
 *
 * The VALUE is never touched. A failed revalidation must not degrade what the store
 * holds, only how long it may be trusted without asking again, so this writes the same
 * bytes back with an expiry of now. The delete verbs are unaffected: the verdict that
 * gates them says "unknown", not "dropped", so the mirror stays an ordinary cache entry.
 */
async function markUnverified(key, value, setMirror) {
  try { await setMirror(key, value, 0); } catch { /* best effort: the read already succeeded */ }
}

/** How long a provider's answer about a name stays good (issue #18). */
const VERDICT_TTL_SEC = 300;
const VERDICT_PREFIX = "seen:";

/**
 * Record what the providers SAID about a name.
 *   "dropped"  — a provider was reached and no longer has a name it used to serve.
 *                The local mirror is therefore the last copy.
 *   "holds"    — a provider was reached and served the name (or said it has it).
 *   "unknown"  — nothing was reached, so nothing is known.
 *
 * Separate from the negative cache on purpose. That one is a BACKOFF whose job is to
 * suppress repeat traffic, and it is keyed to nothing but time; this one is an answer,
 * and a delete needs the freshest answer rather than the cheapest one.
 */
export function recordVerdict(name, verdict, ttlSec = VERDICT_TTL_SEC) {
  const c = readCache();
  c[VERDICT_PREFIX + name] = { verdict, at: Date.now(), expiresAt: Date.now() + ttlSec * 1000 };
  writeCache(c);
  return true;
}

/** The last recorded answer about `name`, or null if there is none / it expired. */
export function lastVerdict(name) {
  const e = readCache()[VERDICT_PREFIX + name];
  if (!e || typeof e.expiresAt !== "number" || e.expiresAt <= Date.now()) return null;
  return e.verdict ?? null;
}

/**
 * Was a provider reached about `name` and did it say it no longer has the name?
 * `true` means the local mirror is the LAST COPY. `false` means no such verdict is on
 * record — which includes "a provider said it has it" and "nobody was reached", so a
 * caller must never read false as "safe to delete"; it asks, or it says nothing.
 */
export function providerAnsweredNo(name) {
  return lastVerdict(name) === "dropped";
}

/** Drop any negative-cache entries (after an unlock, a retry, or manually). */
export function clearMisses(name) {
  const c = readCache();
  const keys = name ? [MISS_PREFIX + name] : Object.keys(c).filter((k) => k.startsWith(MISS_PREFIX));
  if (!keys.some((k) => k in c)) return 0;
  for (const k of keys) delete c[k];
  writeCache(c);
  return keys.length;
}

/* ----------------------------------------------------------------- resolve */

/**
 * Ask every enabled provider for `name`.
 *
 * Returns `{ value, provider }` on a hit, `{ miss: true, provider? }` when the
 * providers were reachable and did not know it, or `{ error }` when a provider
 * was reachable but could not answer. `probes` describes what happened, for
 * `--vault` diagnostics.
 */
/**
 * Ask every enabled provider for `name`, in registration order. The first
 * provider that answers wins; later ones are never consulted for that name
 * until its mirror expires (see `mirrorSource`).
 *
 * Returns `{ value, provider }` on a hit, `{ miss: true, provider }` when the
 * providers were reachable and did not know it, or `{ error }` when a provider
 * was reachable but could not answer. `probes` describes each attempt, for
 * `--vault` diagnostics and for deciding whether a negative cache entry is
 * actually justified.
 */
export async function askProviders(name, providers) {
  const probes = [];
  let lastMissProvider = null;
  for (const p of providers) {
    if (!providerConfig(p.name).enabled) continue;
    const backoff = missBackoffLeft(name);
    if (backoff > 0) {
      probes.push({ provider: p.name, outcome: "backoff", note: `${backoff}s left` });
      continue;
    }
    // Cheap pre-filter so a provider that definitively doesn't own this name
    // doesn't have to be paid for. Absent `has` = always ask.
    if (typeof p.has === "function") {
      let owned = false;
      try {
        owned = await p.has(name);
      } catch {
        owned = true; // pre-filter broke -> fall through to the real thing
      }
      if (!owned) {
        probes.push({ provider: p.name, outcome: "not-owned" });
        continue;
      }
    }
    let value;
    try {
      // Bounded (see PROVIDER_TIMEOUT_MS). A provider that hangs is an unreachable
      // provider, and must surface as one instead of hanging this read forever.
      value = await withTimeout(p.resolve(name), PROVIDER_TIMEOUT_MS);
    } catch (e) {
      const timedOut = e?.__providerTimeout === true;
      probes.push({
        provider: p.name,
        outcome: timedOut ? "timeout" : "error",
        note: timedOut ? `no answer after ${e.ms}ms` : (e?.message ?? String(e)),
      });
      // `timeout` is reported through the SAME channel as an error, deliberately: both
      // mean "this provider could not answer", which downstream is the unverified state
      // (exit 6). It is NOT a miss — a provider that stayed silent never said it lacks
      // the name, and treating silence as a denial is how a vault hiccup would become a
      // permanent "no provider has it" claim.
      return {
        error: timedOut ? `no answer within ${e.ms}ms` : (e?.message ?? String(e)),
        provider: p.name,
        timeout: timedOut || undefined,
        probes,
      };
    }
    if (value == null || value === "") {
      probes.push({ provider: p.name, outcome: "miss" });
      lastMissProvider = p.name;
      continue;
    }
    probes.push({ provider: p.name, outcome: "hit" });
    return { value: value instanceof Buffer ? value.toString("utf8") : String(value), provider: p.name, probes };
  }
  return { miss: true, provider: lastMissProvider, probes };
}

/** Which provider a mirror came from. Priority matters: once a provider answers
 *  for a name, providers registered after it are skipped until this expires. */
export function mirrorSource(key) {
  const e = readCache()[SRC_PREFIX + key];
  return e?.provider ?? null;
}
export function setMirrorSource(key, provider, ttlMs) {
  const c = readCache();
  c[SRC_PREFIX + key] = { provider, expiresAt: Date.now() + ttlMs };
  writeCache(c);
}
export function clearMirrorSource(key) {
  const c = readCache();
  if (SRC_PREFIX + key in c) { delete c[SRC_PREFIX + key]; writeCache(c); }
}

/**
 * Full miss path, owning the mirror + negative cache policy:
 *
 *   fresh mirror               -> serve it (no provider traffic)
 *   stale/none                 -> ask providers
 *     hit                      -> refresh mirror (ttl), clear negative cache, serve
 *     all reachable + no match -> serve stale mirror if present, else report the
 *                                miss; either way set a short negative cache
 *     provider unreachable     -> surface the error (serve stale mirror only when
 *                                `staleOnProviderError` is set, which is not the
 *                                default: an unreachable vault is worth hearing
 *                                about rather than silently serving old secrets)
 *
 * Every mirror-serving branch marks its result `mirror: "fresh" | "stale"`, and a
 * mirror the providers no longer stand behind additionally carries
 * `degraded: true` (fclidev/fcli-ucks#18). Degraded means: the value on its way to
 * the caller is the LAST LOCAL COPY, because every reachable provider answered
 * "I don't have that name" while a mirror exists. Callers must be able to test
 * that without scraping the warning string — `f creds get` exits non-zero on it,
 * so a script asking "is the credential store usable?" via `$?` cannot read a
 * mirror-only store as healthy. `mirror: "stale"` WITHOUT `degraded` is the milder
 * outage case (provider unreachable), which stays exit-0 on purpose: an outage is
 * not a lost source of truth, and folding the two together would turn every vault
 * hiccup into a hard failure in every caller that obeys the flag.
 * @param store.getCred   read a key raw (no provider fallback)
 * @param store.setMirror (key, value, ttlMs) -> store a mirror
 * @param store.isFresh   (mirrorKey, ttlSec) -> is that mirror still fresh?
 *                        `ttlSec` is a seconds upper bound, never a grant.
 * @param store.isUnlocked optional -> can the store be read at all? Supplying it
 *                        matters: getCred yields null for both "no mirror" and
 *                        "store locked", and conflating them means calling a
 *                        provider on a store that could not save the answer.
 */
export async function resolveViaProvider(name, { getCred, setMirror, isFresh, isUnlocked } = {}) {
  if (isUnlocked && !(await isUnlocked())) {
    return { error: `cannot look up '${name}': the creds store is locked (f creds unlock)`, provider: null };
  }
  let providers = await listProviders();
  const enabled = providers.filter((p) => providerConfig(p.name).enabled);
  if (!enabled.length) {
    return { none: true, note: discoveryError.message ? `provider discovery failed: ${discoveryError.message}` : "no credential providers registered" };
  }

  const mirrored = await getCred(MIRROR_PREFIX + name).catch(() => null);
  const key = MIRROR_PREFIX + name;
  if (mirrored != null && mirrored !== "") {
    const src = mirrorSource(key);
    // The provider that produced this mirror governs its freshness. Taking the
    // max across all providers would let a lax one extend how long a strict
    // one's value is trusted without revalidation.
    const owner = src ? enabled.find((p) => p.name === src) : null;
    const ttlSec = owner ? (mirrorTtlSec(owner.name, owner) ?? 3600) : Math.max(...enabled.map((p) => mirrorTtlSec(p.name, p) ?? 3600));
    if (ttlSec > 0 && (await isFresh(key, ttlSec))) {
      return { value: mirrored, mirror: "fresh", provider: src ?? undefined };
    }
    // Revalidate with whoever produced this mirror first — asking a different
    // provider could overwrite a value the first one still owns.
    if (src) {
      const ordered = [...enabled].sort((a, b) => (a.name === src ? -1 : b.name === src ? 1 : 0));
      const res = await askProviders(name, ordered);
      if (res.value != null) {
        await setMirror(key, res.value, mirrorTtlMs(src, enabled.find((p) => p.name === src)));
        setMirrorSource(key, src, mirrorTtlMs(src, enabled.find((p) => p.name === src)));
        clearMisses(name);
        recordVerdict(name, "holds");
        return { value: res.value, provider: src, mirrored: true, revalidated: true };
      }
      if (res.miss) {
        // A provider was REACHED and said it no longer has this name. Record that as
        // a verdict with its own reason, not as an ordinary miss.
        //
        // Not `recordMiss`: that entry is a BACKOFF, and `askProviders` honours a
        // backoff by answering later reads without contacting the provider — which
        // would return the same stale mirror without `degraded`, and `f creds get`
        // would exit 0 again (issue #18 through the side door). It is also never
        // cleared by a provider coming back, because a backoff probe is not an answer,
        // so a transient outage would leave a permanent "no provider has it" claim
        // that made every later delete look unrecoverable.
        //
        // This entry answers a different question — was a provider reached, and what
        // did it say — and it is what lets `has`, `rm` and `forget` tell a last copy
        // from an outage mirror after the ~5s degraded mirror has expired, which is
        // when an operator actually reads the warning and reaches for a delete.
        recordVerdict(name, "dropped");
        // Do NOT suggest `f creds forget <name>` here: this is the one state where
        // the mirror IS the credential (issue #18) — `forget` would delete the last copy
        // and nothing can re-serve it, so the advice points at re-provisioning instead.
        //
        // `degraded` is asked of the VERDICT, not of this branch. The verdict was just
        // written from a provider that was reached and answered "not mine", so it is
        // true here — but asking rather than assuming keeps one definition for one
        // state: `degraded` means "the provider says nothing backs this any more", and it
        // is computed the same way here as in `has`, `rm` and `forget`.
        //
        // The shipped code set this flag on `res.miss` ALONE. That is the bug: with a
        // provenance-less mirror the ladder reaches this same shape when nothing was
        // reached either, so an outage was reported as a last copy and a delete verb
        // reading the flag would have refused a perfectly ordinary cache entry.
        return { value: mirrored, mirror: "stale", degraded: providerAnsweredNo(name), provider: src, unverified: !providerAnsweredNo(name), warning: `provider '${src}' no longer has '${name}'; serving the last mirror. This mirror is the ONLY remaining copy: 'f creds forget ${name}' would delete it for good. Re-provision the authoritative value with 'f creds set ${name}'` };
      }
      // Unreachable: keep serving the last known-good mirror rather than
      // failing over to a different store for the same name.
      //
      // Record "nothing is known", NOT "dropped": nobody was reached, so nothing is
      // known about the name. That single distinction is what keeps a vault outage from
      // looking like a lost credential, and it is what keeps the mirror an ordinary,
      // deletable cache entry in `forget`.
      recordVerdict(name, "unknown");
      await markUnverified(key, mirrored, setMirror);
      // NOT `degraded`, and that distinction is the contract: `degraded` (exit 4) means
      // a provider was REACHED and says nothing backs this value any more, which is
      // unrecoverable. Here nobody answered, so the value may be perfectly current and
      // the next read will know better. `unverified` (exit 6) says exactly what is known
      // — served from a mirror, not revalidated — without claiming either outcome.
      return { value: mirrored, mirror: "stale", provider: src, unverified: true, warning: `provider '${src}' is unreachable (${res.error}); serving the last mirror UNVERIFIED — it was not revalidated, so nothing currently confirms this value is still the authoritative one` };
    }
  }

  const res = await askProviders(name, enabled);
  if (res.error) return res;
  if (res.error) {
    // No provenance to revalidate against, and a provider could not answer. If a mirror
    // is on disk it came from somewhere, and "somewhere" is currently unreachable.
    if (mirrored != null && mirrored !== "") {
      recordVerdict(name, "unknown");
      await markUnverified(key, mirrored, setMirror);
      return { value: mirrored, mirror: "stale", unverified: true, warning: `no provider could be reached (${res.error}); serving the local mirror UNVERIFIED — nothing confirms this value is still authoritative` };
    }
    return res;
  }
  if (res.miss) {
    recordMiss(name, res.probes);
    if (mirrored != null && mirrored !== "") {
      // Same rule as above: no deletion advice on the state where the mirror is
      // the only copy, `degraded: true` for machine-readable degradedness, and the
      // same "no provider has it" verdict recorded for the delete verbs to act on.
      recordVerdict(name, "dropped");
      return { value: mirrored, mirror: "stale", degraded: true, warning: `no provider has '${name}'; serving the last mirror. This mirror is the ONLY remaining copy: 'f creds forget ${name}' would delete it for good. Re-provision the authoritative value with 'f creds set ${name}'` };
    }
    return res;
  }

  const prov = enabled.find((p) => p.name === res.provider);
  const ttlSec = mirrorTtlSec(res.provider, prov) ?? 3600;
  const ttlMs = ttlSec * 1000;
  await setMirror(key, res.value, ttlMs);
  setMirrorSource(key, res.provider, ttlMs);
  clearMisses(name);
  recordVerdict(name, "holds");
  return { value: res.value, provider: res.provider, mirrored: true, ttlSec };
}


/* -------------------------------------------------- discovery (moved from the
   `providers` uck, which became `f creds providers` in this file)

   A CREDENTIAL PROVIDER is any uck that exports a `credentialProvider` object
   alongside `register()`:

     credentialProvider: {
       name: "vaultwarden",
       mirrorTtlSec?: 3600,          // floor on mirror freshness (0 = always revalidate)
       resolve(name): string|Promise<string|null>,   // null/"" = not mine; throw = unavailable
       has?(name): boolean|Promise<boolean>,         // cheap pre-filter
       status?(): { ready, note?, hint? },
     }

   A provider's index.js must also self-dispatch when Node runs it directly, so
   the probe protocol works without importing the provider into the creds hot
   path; CONTRACT.md 4.4 gives the canonical ~12-line guard and why it is an
   implied contract rather than an import. main() handles:
   --dump | resolve <name> | has <name> | status. */

/** Probe subcommands a provider entry must answer. */
export const PROBE_CMDS = ["resolve", "has", "status"];

/**
 * Is `p` a directory, FOLLOWING a symlink?
 *
 * `fs.readdirSync(..., { withFileTypes: true })` hands back `Dirent`s built from
 * the readdir entry itself, so `Dirent.isDirectory()` is FALSE for a symlink even
 * when the link points at a directory. Both scans below used it as their only
 * directory test, so a uck tree staged as symlinks (a linked checkout, a store
 * assembled out of per-uck links) came back with ZERO providers and no error of
 * any kind: the provider listing printed the no-providers line and the run went
 * hunting for a config problem that did not exist.
 *
 * `fs.statSync` follows the link, which is the question we actually care about:
 * can this path be read as a directory. A broken link throws, and is a non-dir.
 */
function isDir(p) {
  try {
    return fs.statSync(p).isDirectory();
  } catch {
    return false;
  }
}

/**
 * Warn when a bucket that EXISTS contributes nothing, so a silent zero is never
 * the only signal. Once per bucket per process, so repeated discovery does not
 * spam. Suppressed under the recursion marker: a probe child runs this code on a
 * path where an empty answer is expected, and noise on its stderr would be read
 * as a provider failure by the parent that is parsing it.
 */
const warnedBuckets = new Set();
function warnEmptyBucket(bucket, scanned) {
  if (warnedBuckets.has(bucket)) return;
  warnedBuckets.add(bucket);
  if (process.env.F_CREDS_NO_PROVIDER) return;
  process.stderr.write(
    `f creds providers: warning: bucket ${bucket} yielded 0 ucks (scanned ${scanned} entr${scanned === 1 ? "y" : "ies"})\n`,
  );
}

function buckets() {
  try {
    return fs.readdirSync(path.join(F, "ucks"), { withFileTypes: true })
      .filter((d) => isDir(path.join(F, "ucks", d.name)))
      .map((d) => path.join(F, "ucks", d.name));
  } catch {
    return [];
  }
}

/** All uck dirs across buckets: { name, dir }. Duplicates resolve first-bucket-wins. */
export function uckDirs() {
  const out = [];
  const seen = new Set();
  for (const bucket of buckets()) {
    let entries;
    try {
      entries = fs.readdirSync(bucket, { withFileTypes: true });
    } catch {
      continue;
    }
    let scanned = 0;
    let fromBucket = 0;
    for (const ent of entries.sort((a, b) => (a.name < b.name ? -1 : 1))) {
      scanned++;
      if (seen.has(ent.name)) continue;
      // Directory-ness is resolved through a symlink — see isDir().
      const dir = path.join(bucket, ent.name);
      if (!isDir(dir)) continue;
      const entry = path.join(dir, "index.js");
      if (!fs.existsSync(entry)) continue;
      seen.add(ent.name);
      fromBucket++;
      out.push({ name: ent.name, dir, entry });
    }
    // A bucket that exists but contributes nothing is the silent-zero case; say
    // so on stderr rather than letting `providers: none` stand as the whole story.
    // This is about the SCAN: a bucket of non-provider ucks is healthy here and is
    // reported by collect()'s own "(no credential providers…)" line, not by us.
    if (fromBucket === 0) warnEmptyBucket(bucket, scanned);
  }
  return out;
}

/**
 * Live `credentialProvider` objects by entry path, filled by the most recent
 * `collect()`. `found` is deliberately plain serialisable data (it is what
 * `--dump` prints and what the listing renders), so the objects themselves ride
 * alongside it here rather than inside it.
 */
const providerByEntry = new Map();

/**
 * Import every uck and collect its `credentialProvider` export.
 * Import failures are skipped with a note — a broken uck must not blind creds.
 */
export async function collect({ verbose } = {}) {
  providerByEntry.clear();
  const found = [];
  const skipped = [];
  for (const u of uckDirs()) {
    let mod;
    try {
      mod = await import(pathToFileURL(u.entry).href);
    } catch (e) {
      skipped.push({ ...u, reason: `import failed: ${e?.message ?? e}` });
      continue;
    }
    const p = mod?.credentialProvider ?? mod?.default?.credentialProvider;
    if (!p) continue;
    const problems = [];
    if (typeof p.name !== "string" || !p.name) problems.push("missing name");
    if (typeof p.resolve !== "function") problems.push("missing resolve()");
    if (problems.length) {
      skipped.push({ ...u, reason: `invalid credentialProvider (${problems.join(", ")})` });
      continue;
    }
    found.push({
      name: p.name,
      uck: u.name,
      entry: u.entry,
      // Advertised by the provider's credentialProvider; gates `creds set` dual-write.
      // Must be copied here — dropping it makes every provider look read-only to `set`.
      canWrite: p.canWrite === true,
      mirrorTtlSec: typeof p.mirrorTtlSec === "number" ? p.mirrorTtlSec : undefined,
    });
    providerByEntry.set(u.entry, p);
  }
  if (verbose) for (const s of skipped) process.stderr.write(`f creds providers: skip ${s.name}: ${s.reason}\n`);
  return { found, skipped };
}

/**
 * Every child that runs a provider probe must carry the recursion marker.
 *
 * This module honours `F_CREDS_NO_PROVIDER` and cuts discovery, and a provider
 * honours it to answer "configured" without touching the store. The listing
 * spawns the same probes, so the marker is set here once rather than left to each
 * call site: it is the single fact every probe caller needs. Skipping it is how a
 * listing came to print `not ready — creds locked` next to a `f creds status`
 * saying `unlocked` — the probe child read a live store it had been told not to.
 */
const probeEnv = () => ({ ...process.env, F_CREDS_NO_PROVIDER: "1" });

/**
 * Probe self-test (G6-adjacent): a provider whose `index.js` is not a working
 * CLI entry fails silently on first `f creds get` miss. Run `status` as a
 * child (exactly what the readiness section does) and report the wiring
 * problem at list time instead.
 *
 * Returns found[] with an extra `probe: "ok" | <problem string>` field.
 */
export async function checkProbes(found) {
  for (const p of found) {
    try {
      const out = execFileSync(process.execPath, [p.entry, "status"], {
        encoding: "utf8", timeout: 20000, stdio: ["ignore", "pipe", "pipe"],
        env: probeEnv(),
      });
      JSON.parse(out); // must be machine-readable
      p.probe = "ok";
    } catch (e) {
      const m = String(e?.stderr || e?.message || e).split("\n")[0].slice(0, 120);
      p.probe = m ? `probe failed: ${m}` : "probe failed";
    }
  }
  return found;
}

/**
 * Discovery, in-process, with the LIVE provider objects attached.
 *
 * `f` loads every uck in ONE process, so when `f creds` runs discovery it is
 * standing in the same process as every provider this scan has already imported.
 * Asking them directly replaces the child-process dump entirely, and — the part
 * that actually matters — hands back the provider OBJECTS, so the instance creds
 * probes is the instance whose `status()` produced the row. The dump's stdout
 * could only ever carry a path, and a path cannot carry a store handle; that is
 * why the handle used to be built, offered, and thrown away.
 *
 * `checkProbes` is skipped deliberately: it spawns `node <entry> status` for
 * every provider, which is exactly the child this call exists to avoid, and its
 * result (`probe`) is display-only. A caller that wants the self-test calls
 * `collect()` + `checkProbes()` itself, as the `providers` subcommand does.
 *
 * Returns null when discovery cannot be answered here (no uck store), so the
 * caller falls back to the self-spawn unchanged.
 */
export async function discoverInProcess() {
  if (!buckets().length) return null;
  const { found } = await collect({ verbose: false });
  if (!found.length) return [];
  return found.map((row) => ({ ...row, provider: providerByEntry.get(row.entry) ?? null }));
}
