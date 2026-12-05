// Which failure shapes does a build of the uck produce, and is the report still
// there afterwards? One CHILD per case, so a process.exit() inside the uck is
// evidence rather than a dead script.
//
// The instance is served by a HELPER CHILD, not by this process: a child inherits
// the parent's handles, so a server opened here would keep every case's child alive
// until it hung (that is how the first version of this script spent its timeout).
//
//   node fj/test/report-loss.mjs                 # this tree
//   node fj/test/report-loss.mjs fj/prefix.js    # the pre-fix build
import { spawn, spawnSync } from "node:child_process";
import { createServer } from "node:http";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const MOD = path.resolve(process.argv[2] || path.join(HERE, "..", "index.js"));

// A zip in the shape the Actions logs endpoint returns.
function storedZip(files) {
  const chunks = [];
  const central = [];
  let offset = 0;
  for (const [name, text] of Object.entries(files)) {
    const nb = Buffer.from(name, "utf8");
    const data = Buffer.from(text, "utf8");
    const l = Buffer.alloc(30);
    l.writeUInt32LE(0x04034b50, 0);
    l.writeUInt16LE(20, 4);
    l.writeUInt32LE(data.length, 18);
    l.writeUInt32LE(data.length, 22);
    l.writeUInt16LE(nb.length, 26);
    chunks.push(l, nb, data);
    const c = Buffer.alloc(46);
    c.writeUInt32LE(0x02014b50, 0);
    c.writeUInt16LE(20, 4);
    c.writeUInt16LE(20, 6);
    c.writeUInt32LE(data.length, 20);
    c.writeUInt32LE(data.length, 24);
    c.writeUInt16LE(nb.length, 28);
    c.writeUInt32LE(offset, 42);
    central.push(c, nb);
    offset += 30 + nb.length + data.length;
  }
  const cd = Buffer.concat(central);
  const e = Buffer.alloc(22);
  e.writeUInt32LE(0x06054b50, 0);
  e.writeUInt16LE(Object.keys(files).length, 8);
  e.writeUInt16LE(Object.keys(files).length, 10);
  e.writeUInt32LE(cd.length, 12);
  e.writeUInt32LE(offset, 16);
  return Buffer.concat([...chunks, cd, e]);
}

const home = mkdtempSync(path.join(tmpdir(), "fj-loss-"));
writeFileSync(path.join(home, "f.config.json"), "{}\n");

// ---- the instance, in its own process -------------------------------------
const srvScript = path.join(home, "instance.mjs");
writeFileSync(
  srvScript,
  `import { createServer } from "node:http";\n` +
    `const zip = ${JSON.stringify(Array.from(storedZip({ "build · lint · test · e2e-1-attempt-1.log": "step start\nFailed to update model: Error: boom\nTest Summary: 2 failed\n" })).map((b) => b[1]))};\n` +
    `const buf = Buffer.from(zip);\n` +
    `const s = createServer((req, res) => {\n` +
    `  if ((req.url||"").includes("/logs")) { res.writeHead(200, {"content-type":"application/zip"}); res.end(buf); return; }\n` +
    `  res.writeHead(404); res.end("{}");\n` +
    `});\n` +
    `s.listen(0, "127.0.0.1", () => process.stdout.write(String(s.address().port)));\n`,
);
const srv = spawn(process.execPath, [srvScript], { stdio: ["ignore", "pipe", "inherit"] });
const port = Number(
  await new Promise((res, rej) => {
    let got = "";
    srv.stdout.on("data", (d) => {
      got += d.toString();
      if (/^\d+$/.test(got.trim())) res(got.trim());
    });
    srv.on("error", rej);
    setTimeout(() => rej(new Error("instance helper never reported a port: " + got)), 10000);
  }),
);

// ---- the runner, mirroring core's dispatch --------------------------------
const script = path.join(home, "run.mjs");
writeFileSync(
  script,
  `const { register } = await import(${JSON.stringify(MOD)});\n` +
    `const a = process.argv.slice(2);\n` +
    `const u = register({ fVersion: "test", contractVersion: 2, self: "fj" });\n` +
    `try { const r = await u.run(a, { _: a }, { registry: {} });\n` +
    `  if (typeof r === "number" && r !== 0) process.exitCode = r; }\n` +
    `catch (e) { process.stderr.write("f: " + (e?.message ?? e) + "\\n"); process.exitCode = 1; }\n`,
);

function one(argv) {
  const r = spawnSync(process.execPath, [script, ...argv], {
    cwd: home,
    encoding: "utf8",
    timeout: 20000,
    env: {
      HOME: home,
      PATH: process.env.PATH,
      FORGEJO_URL: `http://127.0.0.1:${port}`,
      FORGEJO_TOKEN: "dummy",
    },
  });
  return { code: r.status, timedOut: r.signal === "SIGTERM", out: r.stdout || "", err: r.stderr || "" };
}

const cases = [
  ["shape b — --repo consumed as the pattern", ["joblogs", "19253", "FAIL", "--repo", "kensand.net/nucleotide"]],
  ["shape b — the same run, repo from a positional", ["joblogs", "19253", "kensand.net/nucleotide", "FAIL"]],
  ["shape a — a --repo value that is not a path", ["runs", "--repo", "FAIL", "19253", "--joblogs", "FAIL"]],
  ["--repo with no value at all", ["runs", "19253", "--joblogs", "FAIL", "--repo"]],
  ["a pattern equal to a flag value", ["joblogs", "19253", "build", "--job", "build", "--repo", "kensand.net/nucleotide"]],
];

console.log("build under test:", path.relative(process.cwd(), MOD));
for (const [label, argv] of cases) {
  const r = one(argv);
  const hits = (r.out.match(/Failed to update model/g) || []).length;
  const glued = /no lines matching [^\n]*(--repo|kensand\.net)/.test(r.err);
  const wrongRepo = r.err.includes("expected /repos/");
  console.log(`\n  ${label}`);
  console.log(`    argv          ${JSON.stringify(argv)}`);
  console.log(`    exit          ${r.timedOut ? "TIMED OUT" : r.code}`);
  console.log(`    hits printed  ${hits}   (the fixture log has 1 line matching /FAIL/)`);
  console.log(`    flag/repo glued into the no-match message: ${glued ? "YES (the fault)" : "no"}`);
  console.log(`    blames the caller's repo path instead:     ${wrongRepo ? "YES (the fault)" : "no"}`);
  console.log(`    stdout        ${JSON.stringify(r.out.slice(0, 120))}`);
  console.log(`    stderr        ${JSON.stringify(r.err.slice(0, 120))}`);
}

srv.kill();
rmSync(home, { recursive: true, force: true });
