import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { setTimeout as pause } from "node:timers/promises";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const script = join(root, "skills/seat/scripts/seat-run.mjs");
const usage = "Usage: seat-run.mjs <provider> <cwd> <model|default> <effort> <prompt-file> [read-only] [--agent <path>] (providers: codex)\n";

function fixture(t, { versions = ["1.0.2", "1.0.10", "1.0.9"], exitCode = 0, promptName = "brief draft.md", stderr = "companion progress\n", emptyRuns = 0 } = {}) {
  const home = mkdtempSync(join(tmpdir(), "model-seats-run-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const cwd = join(home, "project.with spaces");
  mkdirSync(cwd);
  const prompt = join(cwd, promptName);
  writeFileSync(prompt, "Inspect the project.\n");
  const log = join(cwd, promptName.replace(/\.[^.]*$/, "") + ".seat.log");
  for (const version of versions) {
    const companion = join(home, ".claude/plugins/cache/openai-codex/codex", version, "scripts/codex-companion.mjs");
    mkdirSync(dirname(companion), { recursive: true });
    writeFileSync(companion, `
import { existsSync, readFileSync, writeFileSync } from "node:fs";
const counter = ${JSON.stringify(join(home, "companion-runs"))};
const runs = existsSync(counter) ? Number(readFileSync(counter, "utf8")) : 0;
writeFileSync(counter, String(runs + 1));
if (runs < ${emptyRuns}) process.exit(0);
const input = readFileSync(0, "utf8");
const argv = process.argv.slice(2);
const promptContents = readFileSync(argv[argv.indexOf("--prompt-file") + 1], "utf8");
console.log(JSON.stringify({ version: ${JSON.stringify(version)}, argv, stdinEOF: true, input, promptContents }));
writeFileSync(2, ${JSON.stringify(stderr)});
process.exit(${exitCode});
`);
  }
  const agent = join(home, "agent prompts", "reviewer.md");
  mkdirSync(join(home, ".claude-plugin"));
  writeFileSync(join(home, ".claude-plugin/plugin.json"), "{}");
  mkdirSync(dirname(agent));
  writeFileSync(agent, "---\r\nname: reviewer\r\ndescription: Review a project.\r\n---\r\n\r\n# Reviewer\r\nRead ${CLAUDE_PLUGIN_ROOT}/instructions.md.\r\n");
  const args = ["codex", cwd, "gpt-5.4", "high", prompt];
  const options = { env: { ...process.env, HOME: home }, encoding: "utf8", timeout: 5000 };
  delete options.env.CLAUDE_PLUGIN_ROOT;
  const run = (argv = args) => {
    const result = spawnSync(script, argv, options);
    assert.ifError(result.error);
    return result;
  };
  const combined = prompt.replace(/\.[^.]*$/, "") + ".prompt.md";
  const expected = ["task", "--cwd", cwd, "--effort", "high", "--prompt-file", combined];
  return { home, agent, cwd, prompt, combined, log, args, options, run, expected };
}

test("picks version 1.0.10 over 1.0.9 and 1.0.2", (t) => {
  const f = fixture(t);
  const result = f.run();
  assert.equal(result.status, 0);
  assert.equal(JSON.parse(result.stdout).version, "1.0.10");
});

for (const provider of ["gemini", "toString", "__proto__", ""]) {
  test(`unknown provider ${JSON.stringify(provider)} exits 2 and lists codex`, (t) => {
    const f = fixture(t);
    const result = f.run([provider, ...f.args.slice(1)]);
    assert.deepEqual([result.status, result.stdout, result.stderr], [2, "", usage]);
  });
}

test("write mode passes the exact argv", (t) => {
  const f = fixture(t);
  const result = f.run();
  assert.equal(result.status, 0);
  assert.deepEqual(JSON.parse(result.stdout).argv, [...f.expected, "--model", "gpt-5.4", "--write"]);
  assert.equal(JSON.parse(result.stdout).promptContents, readFileSync(f.prompt, "utf8"));
});

test("a seat without --agent sends its verbatim brief without a preamble", (t) => {
  const f = fixture(t);
  const brief = "Review the diff.\r\nKeep ${CLAUDE_PLUGIN_ROOT} verbatim.";
  writeFileSync(f.prompt, brief);
  const result = f.run([...f.args, "read-only"]);
  assert.equal(result.status, 0, result.stderr);
  const { argv, promptContents } = JSON.parse(result.stdout);
  assert.deepEqual(argv, [...f.expected, "--model", "gpt-5.4"]);
  assert.equal(promptContents, brief);
  assert.equal(readFileSync(f.combined, "utf8"), promptContents);
  assert.equal(readFileSync(f.prompt, "utf8"), brief);
});

test("--agent sends the resolved agent body and verbatim brief through a combined prompt", (t) => {
  const f = fixture(t);
  f.options.env.CLAUDE_PLUGIN_ROOT = "/caller/plugin root";
  const brief = "Inspect the project.\r\nKeep `literal $text` verbatim without a final newline.";
  writeFileSync(f.prompt, brief);
  const result = f.run([...f.args, "--agent", f.agent]);
  assert.equal(result.status, 0, result.stderr);
  const { argv, promptContents } = JSON.parse(result.stdout);
  const combined = f.prompt.replace(/\.[^.]*$/, ".reviewer.prompt.md");
  assert.deepEqual(argv, [...f.expected.slice(0, -1), combined, "--model", "gpt-5.4", "--write"]);
  assert.ok(promptContents.startsWith("# Reviewer\r\n"));
  const body = promptContents.slice(0, -brief.length);
  assert.doesNotMatch(body, /^name:|^description:|^---\r?\nname:/m);
  assert.ok(body.includes(`${f.home}/instructions.md`));
  assert.ok(!promptContents.includes("${CLAUDE_PLUGIN_ROOT}"));
  assert.ok(promptContents.endsWith(`\n---\n${brief}`));
  assert.equal(readFileSync(combined, "utf8"), promptContents);
  assert.equal(readFileSync(f.prompt, "utf8"), brief);
  assert.equal(result.stderr, `seat progress log: ${f.log}\n`);
  writeFileSync(combined, "stale combined prompt");
  const rerun = f.run([...f.args, "--agent", f.agent]);
  assert.equal(rerun.status, 0, rerun.stderr);
  assert.equal(JSON.parse(rerun.stdout).promptContents, promptContents);
});

test("--agent preserves plugin-root placeholders in the brief verbatim", (t) => {
  const f = fixture(t);
  f.options.env.CLAUDE_PLUGIN_ROOT = "/caller/plugin root";
  const brief = "Keep ${CLAUDE_PLUGIN_ROOT} in the brief.\n";
  writeFileSync(f.prompt, brief);
  const result = f.run([...f.args, "--agent", f.agent]);
  assert.equal(result.status, 0, result.stderr);
  assert.ok(JSON.parse(result.stdout).promptContents.endsWith(`\n---\n${brief}`));
});

test("--agent resolves plugin-root placeholders when the environment is unset", (t) => {
  const f = fixture(t);
  const result = f.run([...f.args, "--agent", f.agent]);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(JSON.parse(result.stdout).promptContents,
    `# Reviewer\r\nRead ${f.home}/instructions.md.\r\n\n---\nInspect the project.\n`);
});

test("--agent uses the nearest plugin root and ignores an empty environment value", (t) => {
  const f = fixture(t);
  f.options.env.CLAUDE_PLUGIN_ROOT = "";
  const owner = dirname(f.agent);
  mkdirSync(join(owner, ".claude-plugin"));
  writeFileSync(join(owner, ".claude-plugin/plugin.json"), "{}");
  writeFileSync(f.agent, "Read ${CLAUDE_PLUGIN_ROOT}/instructions.md.");
  const result = f.run([...f.args, "--agent", f.agent]);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(JSON.parse(result.stdout).promptContents,
    `Read ${owner}/instructions.md.\n---\nInspect the project.\n`);
});

test("--agent with a placeholder but no owning plugin exits 2 and names the agent", (t) => {
  const f = fixture(t);
  rmSync(join(f.home, ".claude-plugin"), { recursive: true });
  f.options.env.CLAUDE_PLUGIN_ROOT = "/caller/plugin root";
  const result = f.run([...f.args, "--agent", f.agent]);
  assert.deepEqual([result.status, result.stdout, result.stderr], [2, "",
    `error: no owning plugin root for agent file: ${f.agent}\n`]);
});

test("--agent without a placeholder does not require an owning plugin", (t) => {
  const f = fixture(t);
  rmSync(join(f.home, ".claude-plugin"), { recursive: true });
  writeFileSync(f.agent, "Review the project.");
  const result = f.run([...f.args, "--agent", f.agent]);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(JSON.parse(result.stdout).promptContents,
    "Review the project.\n---\nInspect the project.\n");
});

test("--agent resolves a relative path against the caller, not the seat cwd", (t) => {
  const f = fixture(t);
  const result = spawnSync(script, [...f.args, "--agent", "agent prompts/reviewer.md"],
    { ...f.options, cwd: f.home });
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(JSON.parse(result.stdout).promptContents,
    `# Reviewer\r\nRead ${realpathSync(f.home)}/instructions.md.\r\n\n---\nInspect the project.\n`);
});

test("--agent resolves an extensionless relative brief beside its combined prompt", (t) => {
  const f = fixture(t, { promptName: "brief" });
  const result = spawnSync(script, ["codex", f.cwd, "default", "high", "brief", "--agent", f.agent],
    { ...f.options, cwd: f.cwd });
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stderr);
  const prompt = join(realpathSync(f.cwd), "brief.reviewer.prompt.md");
  assert.deepEqual(JSON.parse(result.stdout).argv,
    ["task", "--cwd", f.cwd, "--effort", "high", "--prompt-file", prompt, "--write"]);
  assert.equal(readFileSync(prompt, "utf8"), JSON.parse(result.stdout).promptContents);
});

for (const readOnlyFirst of [true, false]) {
  test(`--agent accepts read-only first=${readOnlyFirst}`, (t) => {
    const f = fixture(t);
    const extra = readOnlyFirst ? ["read-only", "--agent", f.agent] : ["--agent", f.agent, "read-only"];
    const result = f.run([...f.args, ...extra]);
    assert.equal(result.status, 0, result.stderr);
    assert.deepEqual(JSON.parse(result.stdout).argv,
      [...f.expected.slice(0, -1), f.prompt.replace(/\.[^.]*$/, ".reviewer.prompt.md"), "--model", "gpt-5.4"]);
  });
}

for (const name of ["missing-agent.md", "nested/agent.md", "..", ""]) {
  test(`missing agent file ${JSON.stringify(name)} exits 2 before running the companion`, (t) => {
    const f = fixture(t, { versions: [] });
    const result = f.run([...f.args, "--agent", name]);
    assert.deepEqual([result.status, result.stdout, result.stderr], [2, "",
      `error: agent file not found: ${name}\n`]);
  });
}

for (const extra of [["--agent"], ["read-only", "read-only"], ["--agent", "agent.md", "--agent", "agent.md"], ["--agent", "agent.md", "--background"]]) {
  test(`invalid options ${extra.join(" ")} produce a usage error`, (t) => {
    const f = fixture(t);
    const result = f.run([...f.args, ...extra]);
    assert.deepEqual([result.status, result.stdout, result.stderr], [2, "", usage]);
  });
}

test("cwd validation precedes optional argument validation", (t) => {
  const f = fixture(t);
  const missing = join(f.home, "missing project");
  const result = f.run(["codex", missing, ...f.args.slice(2), "--agent", "../agent"]);
  assert.deepEqual([result.status, result.stdout, result.stderr], [2, "", `error: cwd not found: ${missing}\n`]);
});

test("read-only mode passes the exact argv without --write", (t) => {
  const f = fixture(t);
  const result = f.run([...f.args, "read-only"]);
  assert.equal(result.status, 0);
  assert.deepEqual(JSON.parse(result.stdout).argv, [...f.expected, "--model", "gpt-5.4"]);
  assert.match(readFileSync(f.log, "utf8"), /^\[seat\] start provider=codex model=gpt-5.4 effort=high mode=read-only\n/);
});

test("default model passes the exact argv without --model", (t) => {
  const f = fixture(t);
  const result = f.run(["codex", f.cwd, "default", "high", f.prompt]);
  assert.equal(result.status, 0);
  assert.deepEqual(JSON.parse(result.stdout).argv, [...f.expected, "--write"]);
});

test("stdout contains only companion output and progress appends to the log", (t) => {
  const f = fixture(t);
  writeFileSync(f.log, "earlier progress\n");
  const result = f.run();
  assert.equal(result.status, 0);
  assert.equal(result.stdout, JSON.stringify({
    version: "1.0.10", argv: [...f.expected, "--model", "gpt-5.4", "--write"], stdinEOF: true, input: "", promptContents: "Inspect the project.\n",
  }) + "\n");
  assert.equal(result.stderr, `seat progress log: ${f.log}\n`);
  assert.equal(readFileSync(f.log, "utf8"), "earlier progress\n[seat] start provider=codex model=gpt-5.4 effort=high mode=write\ncompanion progress\n[seat] end status=completed exit=0\n");
});

test("unterminated stderr leaves the end marker on its own line in the pane tail", (t) => {
  const f = fixture(t, { stderr: "partial progress".repeat(400) });
  const result = f.run();
  assert.equal(result.status, 0, result.stderr);
  const log = readFileSync(f.log);
  assert.deepEqual(log.toString("utf8").split("\n").slice(-2), ["[seat] end status=completed exit=0", ""]);
  assert.match(log.subarray(-4096).toString("utf8"), /^\[seat\] end status=(completed|failed) exit=\d+$/gm);
});

test("an unterminated existing log leaves the start marker on its own line", (t) => {
  const f = fixture(t);
  writeFileSync(f.log, "earlier progress");
  const result = f.run();
  assert.equal(result.status, 0, result.stderr);
  assert.equal(readFileSync(f.log, "utf8"), "earlier progress\n[seat] start provider=codex model=gpt-5.4 effort=high mode=write\ncompanion progress\n[seat] end status=completed exit=0\n");
});

test("extensionless prompt in a dotted directory gets a .seat.log suffix", (t) => {
  const f = fixture(t, { promptName: "brief" });
  const result = f.run();
  assert.equal(result.status, 0);
  assert.equal(result.stderr, `seat progress log: ${f.log}\n`);
  assert.equal(readFileSync(f.log, "utf8"), "[seat] start provider=codex model=gpt-5.4 effort=high mode=write\ncompanion progress\n[seat] end status=completed exit=0\n");
});

test("regression: an unclosed stdin pipe still gives the companion immediate EOF", { timeout: 10000 }, async (t) => {
  const f = fixture(t);
  const child = spawn(script, f.args, { ...f.options, timeout: undefined, stdio: ["pipe", "pipe", "pipe"] });
  t.after(() => child.kill("SIGKILL"));
  let stdout = "";
  let stderr = "";
  child.stdout.on("data", (data) => (stdout += data));
  child.stderr.on("data", (data) => (stderr += data));
  const code = await new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      reject(new Error("timed out waiting for EOF with the parent stdin pipe still open"));
    }, 3000);
    child.once("error", (error) => { clearTimeout(timer); reject(error); });
    child.once("close", (status) => { clearTimeout(timer); resolve(status); });
  });
  assert.equal(code, 0, stderr);
  assert.equal(child.stdin.writableEnded, false);
  assert.equal(JSON.parse(stdout).stdinEOF, true);
  assert.equal(JSON.parse(stdout).input, "");
});

test("an empty answer is retried once and the retry's answer is returned", (t) => {
  const f = fixture(t, { emptyRuns: 1 });
  const result = f.run();
  assert.equal(result.status, 0);
  assert.match(result.stdout, /"promptContents":"Inspect the project.\\n"/);
  assert.equal(readFileSync(join(f.home, "companion-runs"), "utf8"), "2");
  assert.match(readFileSync(f.log, "utf8"), /\[seat\] empty answer; retrying once\n[\s\S]*\[seat\] end status=completed exit=0\n$/);
});

test("two empty answers fail with exit 3 and say so", (t) => {
  const f = fixture(t, { emptyRuns: 2 });
  const result = f.run();
  assert.equal(result.status, 3);
  assert.equal(result.stdout, "");
  assert.match(result.stderr, /error: the provider returned no answer twice\n$/);
  assert.equal(readFileSync(join(f.home, "companion-runs"), "utf8"), "2");
  assert.match(readFileSync(f.log, "utf8"), /\[seat\] end status=failed exit=3 reason=empty-answer\n$/);
});

test("a failing companion is not retried", (t) => {
  const f = fixture(t, { exitCode: 37 });
  f.run();
  assert.equal(readFileSync(join(f.home, "companion-runs"), "utf8"), "1");
});

test("companion exit code passes through", (t) => {
  const f = fixture(t, { exitCode: 37 });
  assert.equal(f.run().status, 37);
  assert.match(readFileSync(f.log, "utf8"), /\[seat\] end status=failed exit=37\n$/);
});

test("four arguments produce a one-line usage error and exit 2", (t) => {
  const f = fixture(t);
  const result = f.run(f.args.slice(0, 4));
  assert.deepEqual([result.status, result.stdout, result.stderr], [2, "", usage]);
});

test("a bad sixth argument produces a one-line usage error and exit 2", (t) => {
  const f = fixture(t);
  const result = f.run([...f.args, "--background"]);
  assert.deepEqual([result.status, result.stdout, result.stderr], [2, "", usage]);
});

test("a nonexistent cwd names the path, exits 2, and never runs the companion", (t) => {
  const f = fixture(t);
  const missing = join(f.home, "missing project");
  const result = f.run(["codex", missing, "gpt-5.4", "high", f.prompt]);
  assert.deepEqual([result.status, result.stdout, result.stderr], [2, "", `error: cwd not found: ${missing}\n`]);
});

test("a missing companion names the path pattern and exits 1", (t) => {
  const f = fixture(t, { versions: [] });
  const result = f.run();
  assert.deepEqual([result.status, result.stdout, result.stderr], [1, "",
    `seat progress log: ${f.log}\nerror: no companion found at ${f.home}/.claude/plugins/cache/openai-codex/codex/*/scripts/codex-companion.mjs\n`]);
  assert.match(readFileSync(f.log, "utf8"), /\[seat\] end status=failed exit=1\n$/);
});

test("a companion spawn error logs a failed end marker", (t) => {
  const f = fixture(t);
  const result = spawnSync(process.execPath, [script, ...f.args], {
    ...f.options, env: { ...f.options.env, PATH: "" },
  });
  assert.ifError(result.error);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /spawn node ENOENT/);
  assert.match(readFileSync(f.log, "utf8"), /\[seat\] end status=failed exit=1\n$/);
});

test("SIGTERM reaches the companion and records its exit", { timeout: 10000 }, async (t) => {
  const f = fixture(t, { versions: ["1.0.10"] });
  const companion = join(f.home, ".claude/plugins/cache/openai-codex/codex/1.0.10/scripts/codex-companion.mjs");
  const ready = join(f.home, "ready");
  writeFileSync(companion, `
import { writeFileSync } from "node:fs";
process.on("SIGTERM", () => process.exit(42));
setInterval(() => {}, 1000);
writeFileSync(${JSON.stringify(ready)}, String(process.pid));
`);
  const child = spawn(script, f.args, { ...f.options, timeout: undefined });
  t.after(() => child.kill("SIGKILL"));
  let didClose = false;
  const closed = new Promise((resolve, reject) => {
    child.once("error", reject);
    child.once("close", code => { didClose = true; resolve(code); });
  });
  for (let tries = 0; ; tries++) {
    try { readFileSync(ready); break; }
    catch {
      assert.ok(tries < 300, "companion did not start");
      await pause(10);
    }
  }
  const companionPid = Number(readFileSync(ready, "utf8"));
  t.after(() => {
    try { if (!didClose) process.kill(companionPid, "SIGKILL"); }
    catch {}
  });
  child.kill("SIGTERM");
  assert.equal(await closed, 42);
  assert.match(readFileSync(f.log, "utf8"), /\[seat\] end status=failed exit=42\n$/);
});

test("a relative prompt path resolves against the caller's directory, not the cwd argument", (t) => {
  const f = fixture(t);
  mkdirSync(join(f.home, "caller dir"));
  const caller = realpathSync(join(f.home, "caller dir"));
  const prompt = join(caller, "relative brief.md");
  writeFileSync(prompt, "Inspect the project.\n");
  const log = join(caller, "relative brief.seat.log");
  const result = spawnSync(script, ["codex", f.cwd, "gpt-5.4", "high", "relative brief.md"], { ...f.options, cwd: caller });
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(JSON.parse(result.stdout).argv,
    ["task", "--cwd", f.cwd, "--effort", "high", "--prompt-file", join(caller, "relative brief.prompt.md"), "--model", "gpt-5.4", "--write"]);
  assert.equal(result.stderr, `seat progress log: ${log}\n`);
  assert.equal(readFileSync(log, "utf8"), "[seat] start provider=codex model=gpt-5.4 effort=high mode=write\ncompanion progress\n[seat] end status=completed exit=0\n");
});

const turn = "10000000-0000-4000-8000-000000000001";
const otherTurn = "10000000-0000-4000-8000-000000000002";
const turnLine = (id) => `[codex] Turn started (${id}).\n`;
const sol = "gpt-6.2-sol";
const astra = "gpt-6.3-astra";
const event = (n, provider_model = sol) => ({
  id: `20000000-0000-4000-8000-${String(n).padStart(12, "0")}`,
  model: "subagent-auto", provider_model,
});
const detail = (item, turn_id = turn) => ({
  data: [{ id: item.id, provider_model: item.provider_model, request_metadata: { turn_id } }],
});
const page = (items, cursor = null) => ({
  data: [{ items, next_cursor: null }], pagination: cursor === null ? null : { next_cursor: cursor },
});

function routerFixture(t, { config = 'model_provider = "ramp-router"\n', stderr = turnLine(turn), ...options } = {}) {
  const f = fixture(t, { stderr, ...options });
  mkdirSync(join(f.home, ".codex"));
  writeFileSync(join(f.home, ".codex/config.toml"), config);
  const bin = join(f.home, "bin");
  mkdirSync(bin);
  symlinkSync(process.execPath, join(bin, "node"));
  f.options.env.PATH = bin;
  f.options.timeout = 25000;
  f.args[2] = "subagent-auto";
  const callsPath = join(f.home, "ramp-calls");
  const installRamp = (pages, details, failure) => {
    writeFileSync(join(bin, "ramp"), `#!/usr/bin/env node
const { appendFileSync } = require("node:fs");
const args = process.argv.slice(2);
appendFileSync(${JSON.stringify(callsPath)}, JSON.stringify(args) + "\\n");
if (${failure === "non-zero"}) process.exit(41);
if (${failure === "invalid JSON"}) { console.log("{broken"); process.exit(0); }
const arg = (name) => args.includes(name) ? args[args.indexOf(name) + 1] : "";
console.log(JSON.stringify(arg("--event_id")
  ? ${JSON.stringify(details)}[arg("--event_id")]
  : ${JSON.stringify(pages)}[arg("--cursor")]));
`, { mode: 0o755 });
  };
  const calls = () => existsSync(callsPath) ? readFileSync(callsPath, "utf8").trim().split("\n").map(JSON.parse) : [];
  const run = () => {
    const result = spawnSync(process.execPath, [script, ...f.args], f.options);
    assert.ifError(result.error);
    return result;
  };
  return { ...f, run, installRamp, calls, readLog: () => readFileSync(f.log, "utf8") };
}

test("counts only this run's turns and writes one sorted served line before end", (t) => {
  const f = routerFixture(t);
  writeFileSync(f.log, turnLine(otherTurn));
  const items = [event(1, astra), event(2), event(3), event(4, "other-seat-model"), event(5, "aaa")];
  f.installRamp({ "": page(items) }, Object.fromEntries(items.map((item, i) => [item.id, detail(item, i === 3 ? otherTurn : turn)])));
  const result = f.run();
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(f.readLog().match(/^\[seat\] served.*$/gm), [`[seat] served ${sol}=2 aaa=1 ${astra}=1`]);
  assert.match(f.readLog(), /\[seat\] served [^\n]+\n\[seat\] end status=completed exit=0\n$/);
});

test("follows a cursor with the same padded window and model filter", (t) => {
  const f = routerFixture(t);
  const item = event(1);
  f.installRamp({ "": page([], "opaque-cursor"), "opaque-cursor": page([item]) }, { [item.id]: detail(item) });
  const before = Date.now();
  assert.equal(f.run().status, 0);
  const after = Date.now();
  const [first, second, request] = f.calls();
  assert.deepEqual(first.slice(0, 4), ["--agent", "router", "requests", "--rationale"]);
  assert.ok(first[4]);
  assert.deepEqual(first.slice(5).filter((_, i) => i % 2 === 0), ["--start_at", "--end_at", "--limit", "--model"]);
  const [start, end, limit, model] = first.slice(5).filter((_, i) => i % 2 === 1);
  assert.ok(before - 5000 <= Date.parse(start) && Date.parse(start) <= after - 5000);
  assert.ok(before + 5000 <= Date.parse(end) && Date.parse(end) <= after + 5000);
  assert.deepEqual([limit, model], ["50", "subagent-auto"]);
  assert.deepEqual(second, [...first, "--cursor", "opaque-cursor"]);
  assert.deepEqual(request, [...first.slice(0, 5), "--event_id", item.id]);
  assert.match(f.readLog(), /^\[seat\] served gpt-6\.2-sol=1$/m);
});

for (const failure of ["not on Router", "nested provider", "missing ramp", "non-zero", "invalid JSON", "invalid list id", "invalid detail model", "invalid detail id", "invalid detail turn", "invalid log turn"]) {
  test(`no served line for ${failure}`, (t) => {
    const f = routerFixture(t, {
      ...(failure === "not on Router" ? { config: 'model_provider = "openai"\n' } : {}),
      ...(failure === "nested provider" ? { config: '[profile]\nmodel_provider = "ramp-router"\n' } : {}),
      ...(failure === "invalid log turn" ? { stderr: turnLine("not-a-uuid") + turnLine(turn) } : {}),
    });
    const item = event(1);
    const listed = failure === "invalid list id" ? { ...item, id: "--all" } : item;
    const info = detail({ ...item,
      ...(failure === "invalid detail model" ? { provider_model: "bad\nmodel" } : {}),
      ...(failure === "invalid detail id" ? { id: "not-a-uuid" } : {}),
    }, failure === "invalid detail turn" ? "not-a-uuid" : turn);
    if (failure !== "missing ramp") f.installRamp({ "": page([listed]) }, { [item.id]: info }, failure);
    assert.equal(f.run().status, 0);
    assert.doesNotMatch(f.readLog(), /^\[seat\] served/m);
    assert.equal(f.calls().length, /invalid detail/.test(failure) ? 2
      : /non-zero|invalid JSON|invalid list/.test(failure) ? 1 : 0);
  });
}

test("a failing lookup leaves the seat's exit code, answer, and end status alone", (t) => {
  const f = routerFixture(t, { exitCode: 37 });
  const baseline = f.run();
  const end = "[seat] end status=failed exit=37\n";
  assert.ok(f.readLog().endsWith(end));
  f.installRamp({}, {}, "non-zero");
  const result = f.run();
  assert.deepEqual([result.status, result.stdout, result.stderr], [baseline.status, baseline.stdout, baseline.stderr]);
  assert.ok(f.readLog().endsWith(end));
  assert.equal(f.calls().length, 1);
});

test("the overall budget returns the models already counted as partial", async (t) => {
  const { lookupServed } = await import("../skills/seat/scripts/providers/router-served.mjs");
  const f = routerFixture(t);
  const first = event(1);
  const slow = event(2);
  const served = await lookupServed({ log: turnLine(turn), startedAt: 0, endedAt: 1000, request: { model: "default" }, signal: new AbortController().signal }, {
    home: f.home,
    budgetMs: 50,
    call: async (args, signal) => {
      assert.ok(!args.includes("--model"));
      if (!args.includes("--event_id")) return JSON.stringify(page([first, slow]));
      if (args.at(-1) === first.id) return JSON.stringify(detail(first));
      await pause(5000, undefined, { signal });
      assert.fail("the slow request was not cancelled");
    },
  });
  assert.deepEqual(served, { models: [{ model: sol, count: 1 }], partial: true });
});

async function lookupWithPasses(t, listItems, { elapsedMs = 0, listMs = 0 } = {}) {
  const { lookupServed } = await import("../skills/seat/scripts/providers/router-served.mjs");
  const f = routerFixture(t);
  const endedAt = 1000;
  let now = endedAt + elapsedMs;
  const lists = [];
  const detailIds = [];
  const delays = [];
  const itemsById = new Map();
  const served = await lookupServed({ log: turnLine(turn), startedAt: 0, endedAt, request: { model: "default" }, signal: new AbortController().signal }, {
    home: f.home,
    now: () => now,
    sleep: async (ms) => { delays.push(ms); now += ms; },
    call: async (args) => {
      if (args.includes("--event_id")) {
        const id = args.at(-1);
        detailIds.push(id);
        return JSON.stringify(detail(itemsById.get(id)));
      }
      const items = listItems(lists.length);
      for (const item of items) itemsById.set(item.id, item);
      lists.push({ elapsed: now - endedAt, end: Date.parse(args[args.indexOf("--end_at") + 1]) });
      now += listMs;
      return JSON.stringify(page(items));
    },
  });
  return { served, lists, detailIds, delays };
}

test("Router settlement counts a request that appears in the second pass", async (t) => {
  const first = event(1);
  const late = event(2, astra);
  const { served, lists } = await lookupWithPasses(t, pass => pass === 0 ? [first] : [first, late]);
  assert.deepEqual(served, { models: [{ model: sol, count: 1 }, { model: astra, count: 1 }], partial: false });
  assert.deepEqual(lists.map(({ end }) => end), [6000, 6000, 6000]);
});

test("Router settlement waits at least four seconds from seat end even when the first pass matches", async (t) => {
  const { served, lists, delays } = await lookupWithPasses(t, () => [event(1)]);
  assert.deepEqual(lists.map(({ elapsed }) => elapsed), [0, 2000, 4000]);
  assert.deepEqual(delays, [2000, 2000]);
  assert.equal(served.partial, false);
});

test("Router settlement reads and counts a repeated request id only once", async (t) => {
  const item = event(1);
  const { served, lists, detailIds } = await lookupWithPasses(t, () => [item], { elapsedMs: 4000 });
  assert.equal(lists.length, 2);
  assert.deepEqual(detailIds, [item.id]);
  assert.deepEqual(served, { models: [{ model: sol, count: 1 }], partial: false });
});

test("Router settlement returns partial counts when the pass bound is reached", async (t) => {
  const { served, lists, delays } = await lookupWithPasses(t, pass => [event(pass + 1)]);
  assert.deepEqual(served, { models: [{ model: sol, count: 5 }], partial: true });
  assert.equal(lists.length, 5);
  assert.deepEqual(delays, [2000, 2000, 2000, 2000]);
});

test("a pass that starts before the settle time does not settle the lookup", async (t) => {
  const late = event(1);
  const { served, lists } = await lookupWithPasses(t, pass => pass === 0 ? [] : [late], { elapsedMs: 3000, listMs: 2000 });
  assert.deepEqual(lists.map(({ elapsed }) => elapsed), [3000, 7000, 11000]);
  assert.deepEqual(served, { models: [{ model: sol, count: 1 }], partial: false });
});

test("the page bound keeps the counts already read and reports them as partial", async (t) => {
  const { lookupServed } = await import("../skills/seat/scripts/providers/router-served.mjs");
  const f = routerFixture(t);
  const items = new Map();
  let lists = 0;
  const served = await lookupServed({ log: turnLine(turn), startedAt: 0, endedAt: 0, request: { model: "default" }, signal: new AbortController().signal }, {
    home: f.home,
    now: () => 10000,
    sleep: async () => {},
    call: async (args) => {
      if (args.includes("--event_id")) return JSON.stringify(detail(items.get(args.at(-1))));
      const n = lists++;
      const item = event(n + 1);
      items.set(item.id, item);
      return JSON.stringify(page([item], `cursor-${n + 1}`));
    },
  });
  assert.equal(lists, 10);
  assert.deepEqual(served, { models: [{ model: sol, count: 10 }], partial: true });
});

test("a model_provider line inside a multiline TOML string is not read as a setting", (t) => {
  const f = routerFixture(t, { config: 'notes = """\nmodel_provider = "ramp-router"\n"""\n' });
  const item = event(1);
  f.installRamp({ "": page([item]) }, { [item.id]: detail(item) });
  assert.equal(f.run().status, 0);
  assert.doesNotMatch(f.readLog(), /^\[seat\] served/m);
  assert.deepEqual(f.calls(), []);
});

async function waitForFile(path) {
  for (let tries = 0; ; tries++) {
    try { return readFileSync(path, "utf8"); }
    catch {
      assert.ok(tries < 500, `${path} was not written`);
      await pause(10);
    }
  }
}

async function waitForExit(pid) {
  for (let tries = 0; tries < 200; tries++) {
    try { process.kill(pid, 0); }
    catch { return true; }
    await pause(10);
  }
  return false;
}

function stubbornRamp(f) {
  const ready = join(f.home, "ramp-ready");
  writeFileSync(join(f.home, "bin/ramp"), `#!/usr/bin/env node
process.on("SIGTERM", () => {});
require("node:fs").writeFileSync(${JSON.stringify(ready)}, String(process.pid));
setTimeout(() => {}, 60000);
`, { mode: 0o755 });
  return ready;
}

test("an aborted lookup kills a ramp call that ignores SIGTERM", { timeout: 15000 }, async (t) => {
  const { lookupServed } = await import("../skills/seat/scripts/providers/router-served.mjs");
  const f = routerFixture(t);
  const ready = stubbornRamp(f);
  const path = process.env.PATH;
  process.env.PATH = `${join(f.home, "bin")}:${path}`;
  t.after(() => { process.env.PATH = path; });
  const stop = new AbortController();
  const started = Date.now();
  const lookup = lookupServed({ log: turnLine(turn), startedAt: 0, endedAt: 0, request: { model: "default" }, signal: stop.signal }, { home: f.home });
  const pid = Number(await waitForFile(ready));
  t.after(() => { try { process.kill(pid, "SIGKILL"); } catch {} });
  stop.abort();
  assert.equal(await lookup, undefined);
  assert.ok(Date.now() - started < 3000);
  assert.ok(await waitForExit(pid), "ramp is still running");
});

test("SIGTERM during the lookup ends the seat with the provider's outcome and kills ramp", { timeout: 15000 }, async (t) => {
  const f = routerFixture(t, { exitCode: 0 });
  const ready = stubbornRamp(f);
  const child = spawn(process.execPath, [script, ...f.args], { ...f.options, timeout: undefined });
  t.after(() => child.kill("SIGKILL"));
  const closed = new Promise((resolve, reject) => {
    child.once("error", reject);
    child.once("close", (code, signal) => resolve({ code, signal }));
  });
  let stdout = "";
  child.stdout.on("data", data => { stdout += data; });
  const pid = Number(await waitForFile(ready));
  t.after(() => { try { process.kill(pid, "SIGKILL"); } catch {} });
  child.kill("SIGTERM");
  assert.deepEqual(await closed, { code: 0, signal: null });
  assert.equal(JSON.parse(stdout).version, "1.0.10");
  assert.match(f.readLog(), /\n\[seat\] end status=completed exit=0\n$/);
  assert.ok(await waitForExit(pid), "ramp is still running");
});
