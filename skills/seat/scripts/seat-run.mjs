#!/usr/bin/env node
import { spawn } from "node:child_process";
import { appendFileSync, closeSync, constants, existsSync, fstatSync, openSync, readFileSync, readSync, statSync, writeFileSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { constants as osConstants } from "node:os";
import { PROVIDERS } from "./providers/index.mjs";

/** @typedef {"codex"} ProviderId */
/** @typedef {"read-only" | "write"} Mode */
/** @typedef {{ provider: ProviderId; cwd: string; model: string; effort: string; promptFile: string; mode: Mode; agentFile?: string }} SeatRequest */
/** @typedef {SeatRequest & { combinedPromptFile: string; logFile: string }} Prepared */
/** @typedef {{ models: Array<{ model: string; count: number }>; partial: boolean }} Served */
/** @typedef {{ log: string; startedAt: number; endedAt: number; request: SeatRequest; signal: AbortSignal }} ServedRun */
/** @typedef {{ command: string; args: string[]; env?: Record<string, string>; finalAnswer(stdout: string): string; served?(run: ServedRun): Promise<Served | undefined>; cleanup?(): void }} Launch */
/** @typedef {{ id: ProviderId; launch(req: Prepared): Launch }} Provider */

const MAX_RUN_LOG_BYTES = 8 * 1024 * 1024;
const SIGNALS = /** @type {const} */ (["SIGINT", "SIGTERM", "SIGHUP"]);

/** @returns {never} */
function usage() {
  console.error(`Usage: seat-run.mjs <provider> <cwd> <model|default> <effort> <prompt-file> [read-only] [--agent <path>] (providers: ${Object.keys(PROVIDERS).join(", ")})`);
  process.exit(2);
}

/** @param {string} path */
function isFile(path) {
  try { return statSync(path).isFile(); }
  catch { return false; }
}

/** @param {string[]} args @returns {SeatRequest} */
function parse(args) {
  const [provider, cwd, model, effort, promptFile, ...rest] = args;
  if (provider === undefined || !Object.hasOwn(PROVIDERS, provider) || cwd === undefined || model === undefined || effort === undefined || promptFile === undefined) usage();
  try {
    if (!statSync(cwd).isDirectory()) throw new Error();
  } catch {
    console.error(`error: cwd not found: ${cwd}`);
    process.exit(2);
  }
  /** @type {Mode} */
  let mode = "write";
  let agentFile;
  for (let i = 0; i < rest.length; i++) {
    if (rest[i] === "read-only" && mode === "write") mode = "read-only";
    else if (rest[i] === "--agent" && agentFile === undefined && rest[i + 1] !== undefined) agentFile = rest[++i];
    else usage();
  }
  if (agentFile !== undefined && !isFile(agentFile)) {
    console.error(`error: agent file not found: ${agentFile}`);
    process.exit(2);
  }
  return {
    provider: /** @type {ProviderId} */ (provider), cwd, model, effort,
    promptFile: promptFile.startsWith("/") ? promptFile : `${process.cwd()}/${promptFile}`,
    mode, agentFile,
  };
}

/** @param {SeatRequest} req @returns {Prepared} */
function prepare(req) {
  const stem = req.promptFile.replace(/\.[^./]*$/, "");
  const combinedPromptFile = req.agentFile === undefined
    ? `${stem}.prompt.md`
    : `${stem}.${basename(req.agentFile).replace(/\.md$/, "")}.prompt.md`;
  let body = req.agentFile
    ? readFileSync(req.agentFile, "utf8").replace(/^---\r?\n[\s\S]*?\r?\n---\r?\n/, "").replace(/^\r?\n/, "")
    : "";
  if (req.agentFile && body.includes("${CLAUDE_PLUGIN_ROOT}")) {
    let root = dirname(resolve(req.agentFile));
    while (!existsSync(join(root, ".claude-plugin/plugin.json"))) {
      const parent = dirname(root);
      if (parent === root) {
        console.error(`error: no owning plugin root for agent file: ${req.agentFile}`);
        process.exit(2);
      }
      root = parent;
    }
    body = body.replaceAll("${CLAUDE_PLUGIN_ROOT}", root);
  }
  if (req.agentFile) body += "\n---\n";
  writeFileSync(combinedPromptFile, Buffer.concat([Buffer.from(body), readFileSync(req.promptFile)]));
  return { ...req, combinedPromptFile, logFile: `${stem}.seat.log` };
}

/** @param {string} path @param {string} line */
function appendLifecycleLine(path, line) {
  const log = openSync(path, "a+");
  try {
    const size = fstatSync(log).size;
    const lastByte = Buffer.alloc(1);
    if (size > 0) readSync(log, lastByte, 0, 1, size - 1);
    const separator = size > 0 && lastByte[0] !== 10 ? "\n" : "";
    appendFileSync(log, `${separator}${line}\n`);
    return size + separator.length;
  } finally {
    closeSync(log);
  }
}

/** @param {string} path @param {number} offset */
function readRunLog(path, offset) {
  const log = openSync(path, constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW);
  try {
    const stat = fstatSync(log);
    if (!stat.isFile()) throw new Error("seat log is not a regular file");
    const size = stat.size - offset;
    if (size < 0 || size > MAX_RUN_LOG_BYTES) throw new Error("invalid seat log size");
    const bytes = Buffer.alloc(size);
    for (let read = 0; read < size;) {
      const count = readSync(log, bytes, read, size - read, offset + read);
      if (count === 0) throw new Error("incomplete seat log");
      read += count;
    }
    return bytes.toString("utf8");
  } finally {
    closeSync(log);
  }
}

/** @param {Launch} launch @param {string} logFile @returns {Promise<{ code: number; stdout: string }>} */
async function runOnce(launch, logFile) {
  const log = openSync(logFile, "a");
  let child;
  try {
    child = spawn(launch.command, launch.args, {
      env: { ...process.env, ...launch.env },
      stdio: ["ignore", "pipe", log],
    });
  } finally {
    closeSync(log);
  }
  const output = /** @type {import("node:stream").Readable} */ (child.stdout);
  output.setEncoding("utf8");
  let stdout = "";
  output.on("data", data => { stdout += data; });
  /** @param {NodeJS.Signals} signal */
  const forward = signal => { child.kill(signal); };
  for (const signal of SIGNALS) process.on(signal, forward);
  try {
    const code = await new Promise((resolveCode, reject) => {
      child.once("error", reject);
      child.once("close", (status, signal) => resolveCode(status ?? (signal ? 128 + osConstants.signals[signal] : 1)));
    });
    return { code, stdout };
  } finally {
    for (const signal of SIGNALS) process.off(signal, forward);
  }
}

async function main() {
  const req = prepare(parse(process.argv.slice(2)));
  console.error(`seat progress log: ${req.logFile}`);
  const startedAt = Date.now();
  const logOffset = appendLifecycleLine(req.logFile, `[seat] start provider=${req.provider} model=${req.model} effort=${req.effort} mode=${req.mode}`);
  /** @type {Launch | undefined} */
  let launch;
  let code = 1;
  let reason = "";
  let endedAt;
  try {
    launch = PROVIDERS[req.provider].launch(req);
    let run = await runOnce(launch, req.logFile);
    endedAt = Date.now();
    let answer = launch.finalAnswer(run.stdout);
    if (run.code === 0 && answer.trim() === "") {
      appendLifecycleLine(req.logFile, "[seat] empty answer; retrying once");
      run = await runOnce(launch, req.logFile);
      endedAt = Date.now();
      answer = launch.finalAnswer(run.stdout);
    }
    code = run.code;
    if (code === 0 && answer.trim() === "") {
      code = 3;
      reason = " reason=empty-answer";
      console.error("error: the provider returned no answer twice");
    } else {
      process.stdout.write(answer);
    }
  } catch (error) {
    code = 1;
    console.error(`error: ${error instanceof Error ? error.message : String(error)}`);
  } finally {
    if (launch?.served && endedAt !== undefined) {
      const lookup = new AbortController();
      const stopLookup = () => lookup.abort();
      for (const signal of SIGNALS) process.on(signal, stopLookup);
      try {
        let served;
        try {
          served = await launch.served({ log: readRunLog(req.logFile, logOffset), startedAt, endedAt, request: req, signal: lookup.signal });
        } finally {
          for (const signal of SIGNALS) process.off(signal, stopLookup);
        }
        if (served?.models.length) {
          const models = served.models.map(({ model, count }) => `${model}=${count}`).join(" ");
          appendLifecycleLine(req.logFile, `[seat] served ${models}${served.partial ? " partial" : ""}`);
        }
      } catch {
      }
    }
    appendLifecycleLine(req.logFile, `[seat] end status=${code === 0 ? "completed" : "failed"} exit=${code}${reason}`);
    launch?.cleanup?.();
  }
  process.exitCode = code;
}

main().catch(error => {
  console.error(`error: ${error instanceof Error ? error.message : String(error)}`);
  process.exitCode = 1;
});
