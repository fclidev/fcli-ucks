// The skills uck must never write into the current working directory.
//
// WHY THIS TEST EXISTS
//   skills/index.js derived the store location from process.env.HOME at three
//   sites (tilde expansion, the global config path, and ensureDefaultSkill(),
//   which runs from register() — i.e. on EVERY command). With HOME unset or empty
//   `join(process.env.HOME ?? "", ".f")` is the RELATIVE path ".f", so the write
//   landed in the cwd. Core reads an f.config.json found by walking up from cwd
//   as the PROJECT config and merges it with the global one, so one command run
//   in a source tree planted a config that silently changed which ucks every
//   later command in that tree loads. Core fixed the same fault in its own
//   src/config.ts ("absolute or throw"); this file pins the uck-side half.
//
// HOW IT STAYS HONEST
//   Each case runs in a real subprocess with a fresh cwd, and asserts on the FILE
//   SYSTEM, not on a returned path — the bug was a write, so the test looks for
//   the write. Every case also asserts the uck still WORKS (the default skill
//   lands in the real store): a "fix" that simply stops seeding would leave the
//   cwd clean too, and that is a mute, not a fix.
//
//   It imports nothing from core and needs no network or credentials — a uck is
//   loaded by core, but nothing says a test may not load it the same way.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  mkdtempSync,
  mkdirSync,
  writeFileSync,
  readFileSync,
  rmSync,
  existsSync,
  readdirSync,
} from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";

const UCK = join(import.meta.dirname, "index.js");

/** A store this run owns: <home>/.f/{f.config.json,ucks/skills/index.js}. */
function sandbox() {
  const root = mkdtempSync(join(tmpdir(), "skills-home-"));
  const home = join(root, "home");
  const store = join(home, ".f");
  const bucket = join(store, "ucks", "skills");
  const cwd = join(root, "cwd");
  mkdirSync(bucket, { recursive: true });
  mkdirSync(cwd, { recursive: true });
  writeFileSync(join(store, "f.config.json"), "{}\n");
  // The uck under test, copied in, plus the marker file ensureDefaultSkill()
  // refuses to seed without (it checks DEFAULT_MD exists).
  writeFileSync(join(bucket, "index.js"), readFileSync(UCK));
  writeFileSync(join(bucket, "package.json"), '{"type":"module"}\n');
  writeFileSync(join(bucket, "default.md"), "# default skill\n");
  return { root, home, store, cwd, bucket };
}

/**
 * Run the uck standalone: import index.js, call register() the way core does,
 * then invoke the op. `env` REPLACES the environment, so anything not listed
 * here is genuinely absent — which is the whole point for HOME.
 */
function runUck(s, env, op = "ls") {
  const script = `
    import { register } from ${JSON.stringify(join(s.bucket, "index.js"))};
    register({ fVersion: "test", contractVersion: 2, self: "skills" });
    const { skillsApi } = await import(${JSON.stringify(join(s.bucket, "index.js"))});
    const list = skillsApi.ls(${JSON.stringify(op === "global" ? "global" : "project")}, {});
    process.stdout.write(list.map((x) => x.name + "\\t" + (x.path ?? "")).join("\\n"));
  `;
  return spawnSync(process.execPath, ["-e", script], {
    cwd: s.cwd,
    encoding: "utf8",
    env,
  });
}

const baseEnv = (s) => ({ PATH: process.env.PATH, F_HOME: s.store });

const leakedConfig = (s) => join(s.cwd, ".f", "f.config.json");

function assertNoStoreInCwd(s, label) {
  assert.equal(
    existsSync(leakedConfig(s)),
    false,
    `${label}: the uck wrote ./.f/f.config.json into the cwd (${
      existsSync(leakedConfig(s)) ? readFileSync(leakedConfig(s), "utf8").trim() : ""
    })`
  );
  assert.deepEqual(
    readdirSync(s.cwd),
    [],
    `${label}: something appeared in the cwd: ${JSON.stringify(readdirSync(s.cwd))}`
  );
}

test("HOME unset: nothing is written into the cwd, and no store is invented there", () => {
  const s = sandbox();
  try {
    // F_HOME names the store absolutely, so the uck has a real place to write;
    // HOME is absent, which is what used to make the derived path relative.
    const r = runUck(s, baseEnv(s));
    assertNoStoreInCwd(s, "HOME unset");
    // And it still did its job: the default skill is in the REAL global config.
    assert.match(
      readFileSync(join(s.store, "f.config.json"), "utf8"),
      /"default"/,
      `default skill was not seeded into the real store; run said ${JSON.stringify(
        (r.stdout || "") + (r.stderr || "")
      )}`
    );
  } finally {
    rmSync(s.root, { recursive: true, force: true });
  }
});

test("HOME set but relative: still nothing relative to the cwd", () => {
  const s = sandbox();
  try {
    // A relative HOME is the other way the old code produced a cwd-relative
    // store; os.homedir() echoes it back verbatim, so it must be refused.
    const r = runUck(s, { ...baseEnv(s), HOME: "relative-home" });
    assertNoStoreInCwd(s, "HOME relative");
    assert.equal(
      existsSync(join(s.cwd, "relative-home")),
      false,
      `a relative HOME was joined onto the cwd; run said ${JSON.stringify(
        (r.stdout || "") + (r.stderr || "")
      )}`
    );
    assert.match(readFileSync(join(s.store, "f.config.json"), "utf8"), /"default"/);
  } finally {
    rmSync(s.root, { recursive: true, force: true });
  }
});

test("HOME and F_HOME both absent: no write anywhere near the cwd", () => {
  // Does this runtime resolve a home with HOME unset? node prefers $HOME, then
  // the passwd entry; in a container running as root with no HOME it still
  // answers the passwd entry. The uck must not depend on which — it must never
  // produce a path relative to the cwd.
  const probe = spawnSync(process.execPath, ["-e", 'process.stdout.write(require("node:os").homedir())'], {
    encoding: "utf8",
    env: { PATH: process.env.PATH },
  });
  const resolves = (probe.stdout || "").trim().length > 0;

  const s = sandbox();
  try {
    const r = runUck(s, { PATH: process.env.PATH });
    const storeBefore = readFileSync(join(s.store, "f.config.json"), "utf8");
    assert.deepEqual(
      readdirSync(s.cwd),
      [],
      `cwd polluted with no HOME and no F_HOME: ${JSON.stringify(readdirSync(s.cwd))}`
    );
    assert.equal(
      storeBefore,
      "{}\n",
      "the run-owned store must be untouched when nothing points at it"
    );
    if (!resolves) {
      // Unresolvable home: refusing out loud beats inventing a store.
      assert.match(
        (r.stdout || "") + (r.stderr || ""),
        /store home|home director/i,
        "with no home to resolve the uck must say why rather than write nothing silently"
      );
    }
  } finally {
    rmSync(s.root, { recursive: true, force: true });
  }
});

test("HOME absolute and no F_HOME: the store under that home is used and seeded", () => {
  // Skipped on purpose. With HOME absolute, node's os.homedir() prefers $HOME,
  // so core and the uck agree and the assertion holds. On a box where the passwd
  // entry disagrees with $HOME (a container running as root with HOME pointing
  // elsewhere — exactly what node does with an EMPTY HOME, and what this
  // sandbox's exec env looks like), homedir() answers the passwd entry and this
  // throwaway HOME selects nothing. The behaviour is pinned by
  // gate.py's control case, which runs against a core that resolves the store
  // the same way, rather than by a unit test that assumes $HOME wins.
  {
    const probe = spawnSync(process.execPath, ["-e",
      'const {homedir}=require("node:os");process.stdout.write(homedir())'], {
      encoding: "utf8", env: { HOME: "/nonexistent-home-probe" },
    });
    if ((probe.stdout || "").trim() !== "/nonexistent-home-probe") {
      return; // this runtime prefers the passwd entry: nothing to assert here
    }
  }
  const s = sandbox();
  try {
    const env = { PATH: process.env.PATH, HOME: s.home };
    const r = runUck(s, env);
    assertNoStoreInCwd(s, "HOME absolute");
    assert.match(
      readFileSync(join(s.store, "f.config.json"), "utf8"),
      /"default"/,
      `HOME-selected store was not seeded; run said ${JSON.stringify(
        (r.stdout || "") + (r.stderr || "")
      )}`
    );
  } finally {
    rmSync(s.root, { recursive: true, force: true });
  }
});

test("a ~/ skill path resolves against the resolved home, never the cwd", () => {
  const s = sandbox();
  try {
    // Put a skill at <home>/.skills/note.md and ask for its content with the
    // store home selected by F_HOME and HOME absent — the old tilde code would
    // resolve "~/…" to "…/.skills/note.md", i.e. under the cwd.
    mkdirSync(join(s.home, ".skills"), { recursive: true });
    writeFileSync(join(s.home, ".skills", "note.md"), "tilde-content\n");
    const cfg = join(s.store, "f.config.json");
    writeFileSync(cfg, JSON.stringify({ skills: [{ name: "note", path: "~/.skills/note.md" }] }) + "\n");

    const script = `
      const mod = (await import(${JSON.stringify(join(s.bucket, "index.js"))})).default;
      mod.register({ fVersion: "test", contractVersion: 2, self: "skills" });
      const r = mod.skillsApi.show("global", "note", {});
      process.stdout.write(r && r.content ? r.content : "NO-CONTENT");
    `;
    const out = spawnSync(process.execPath, ["-e", script], {
      cwd: s.cwd,
      encoding: "utf8",
      env: { PATH: process.env.PATH, F_HOME: s.store },
    });
    assert.equal(
      (out.stdout || "").trim(),
      "tilde-content",
      `~ path did not resolve under the resolved home; stdout=${JSON.stringify(out.stdout)} stderr=${JSON.stringify(out.stderr)}`
    );
    assertNoStoreInCwd(s, "tilde resolve");
  } finally {
    rmSync(s.root, { recursive: true, force: true });
  }
});

test("`f skills add -g` never writes to a cwd-relative config", () => {
  const probe = spawnSync(process.execPath, ["-e", 'process.stdout.write(require("node:os").homedir())'], {
    encoding: "utf8",
    env: { PATH: process.env.PATH },
  });
  const resolves = (probe.stdout || "").trim().length > 0;

  const s = sandbox();
  try {
    const script = `
      const mod = (await import(${JSON.stringify(join(s.bucket, "index.js"))})).default;
      mod.register({ fVersion: "test", contractVersion: 2, self: "skills" });
      try {
        mod.skillsApi.add("global", "x", "/tmp/x.md");
        process.stdout.write("WROTE");
      } catch (e) {
        process.stdout.write("REFUSED:" + e.message);
      }
    `;
    const out = spawnSync(process.execPath, ["-e", script], {
      cwd: s.cwd,
      encoding: "utf8",
      env: { PATH: process.env.PATH },
    });
    if (resolves) {
      // A real home exists, so a global write has a real destination; the fault
      // this pins is the DESTINATION being the cwd.
      assert.deepEqual(
        readdirSync(s.cwd),
        [],
        `add(-g) polluted the cwd: ${JSON.stringify(readdirSync(s.cwd))}`
      );
    } else {
      assert.match(
        out.stdout || "",
        /^REFUSED:/,
        `add(-g) with no store home must refuse, not write; stdout=${JSON.stringify(out.stdout)}`
      );
      assert.deepEqual(readdirSync(s.cwd), []);
    }
  } finally {
    rmSync(s.root, { recursive: true, force: true });
  }
});
