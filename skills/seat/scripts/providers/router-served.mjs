import { execFile } from "node:child_process";
import { closeSync, constants, fstatSync, openSync, readSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { setTimeout as pause } from "node:timers/promises";

const WINDOW_PADDING_MS = 5000;
const PAGE_SIZE = 50;
const MAX_PAGES = 10;
const DETAIL_CONCURRENCY = 8;
const CALL_TIMEOUT_MS = 10000;
const LOOKUP_BUDGET_MS = 20000;
const SETTLE_MS = 4000;
const PASS_DELAY_MS = 2000;
const MAX_PASSES = 5;
const MAX_CONFIG_BYTES = 64 * 1024;
const MAX_CURSOR_LENGTH = 4096;
const UUID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const MODEL = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,79}$/;
const REQUESTS = ["--agent", "router", "requests", "--rationale", "Identify the models that served this Codex seat"];

/** @param {string} line */
function opensMultilineString(line) {
  return line.includes('"""') || line.includes("'''");
}

/** @param {string} home */
function usesRouter(home) {
  const config = openSync(join(home, ".codex/config.toml"), constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW);
  try {
    const stat = fstatSync(config);
    const { size } = stat;
    if (!stat.isFile() || size > MAX_CONFIG_BYTES) return false;
    const bytes = Buffer.alloc(size);
    if (readSync(config, bytes, 0, size, 0) !== size) return false;
    for (const line of bytes.toString("utf8").split(/\r?\n/)) {
      const trimmed = line.trimStart();
      if (trimmed.startsWith("#")) continue;
      if (trimmed.startsWith("[")) break;
      if (/^model_provider[ \t]*=/.test(trimmed)) {
        return /^model_provider[ \t]*=[ \t]*"ramp-router"[ \t]*(?:#.*)?$/.test(trimmed);
      }
      if (opensMultilineString(trimmed)) return false;
    }
    return false;
  } finally {
    closeSync(config);
  }
}

/** @param {unknown} value @returns {Record<string, unknown>} */
function record(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("invalid Router object");
  return /** @type {Record<string, unknown>} */ (value);
}

/** @param {unknown} value @param {RegExp} pattern */
function validate(value, pattern) {
  if (typeof value !== "string" || !pattern.test(value)) throw new Error("invalid Router identifier");
  return value;
}

/** @param {string[]} args @param {AbortSignal} signal @returns {Promise<string>} */
function callRamp(args, signal) {
  return new Promise((resolve, reject) => {
    signal.throwIfAborted();
    const abort = () => {
      child.kill("SIGKILL");
      reject(signal.reason);
    };
    const child = execFile("ramp", args, { timeout: CALL_TIMEOUT_MS, killSignal: "SIGKILL" }, (error, stdout) => {
      signal.removeEventListener("abort", abort);
      if (error) reject(error);
      else resolve(stdout);
    });
    signal.addEventListener("abort", abort, { once: true });
  });
}

/**
 * @param {import("../seat-run.mjs").ServedRun} run
 * @param {{ home?: string; budgetMs?: number; call?: typeof callRamp; now?: () => number; sleep?: (ms: number, signal: AbortSignal) => Promise<void> }} [options]
 * @returns {Promise<import("../seat-run.mjs").Served | undefined>}
 */
export async function lookupServed(run, {
  home = homedir(), budgetMs = LOOKUP_BUDGET_MS, call = callRamp,
  now = Date.now, sleep = (ms, signal) => pause(ms, undefined, { signal }),
} = {}) {
  const controller = new AbortController();
  const { signal } = controller;
  const deadline = new Error("Router lookup budget elapsed");
  const stopped = new Error("Router lookup stopped");
  const timer = setTimeout(() => controller.abort(deadline), budgetMs);
  const stop = () => controller.abort(stopped);
  if (run.signal.aborted) stop();
  else run.signal.addEventListener("abort", stop, { once: true });
  /** @type {Map<string, number>} */
  const counts = new Map();
  let settled = false;

  try {
    if (!usesRouter(home)) return undefined;
    const turns = new Set(Array.from(run.log.matchAll(/^\[codex\] Turn started \(([^\r\n]*)\)\.\r?$/gm),
      match => validate(match[1], UUID).toLowerCase()));
    if (turns.size === 0) return undefined;

    /** @param {string[]} args */
    const read = async args => {
      signal.throwIfAborted();
      const stdout = await call([...REQUESTS, ...args], signal);
      signal.throwIfAborted();
      const response = record(JSON.parse(stdout));
      if (!Array.isArray(response.data) || response.data.length !== 1) throw new Error("invalid Router data");
      return { item: record(response.data[0]), pagination: response.pagination };
    };

    const listArgs = ["--start_at", new Date(run.startedAt - WINDOW_PADDING_MS).toISOString(),
      "--end_at", new Date(run.endedAt + WINDOW_PADDING_MS).toISOString(), "--limit", String(PAGE_SIZE)];
    if (run.request.model !== "default") listArgs.push("--model", validate(run.request.model, MODEL));

    /** @param {string} id */
    const checkRequest = async id => {
      const { item } = await read(["--event_id", id]);
      if (validate(item.id, UUID).toLowerCase() !== id.toLowerCase()) throw new Error("mismatched Router request");
      const model = validate(item.provider_model, MODEL);
      const turn = item.request_metadata == null ? undefined : record(item.request_metadata).turn_id;
      if (turn !== undefined && turns.has(validate(turn, UUID).toLowerCase())) {
        counts.set(model, (counts.get(model) ?? 0) + 1);
      }
    };

    const seen = new Set();
    for (let pass = 0; pass < MAX_PASSES; pass++) {
      if (pass > 0) await sleep(PASS_DELAY_MS, signal);
      /** @type {string[]} */
      const ids = [];
      const cursors = new Set();
      const passStartedAt = now();
      let truncated = false;
      let cursor;
      for (let page = 0; page < MAX_PAGES; page++) {
        const { item, pagination } = await read(cursor === undefined ? listArgs : [...listArgs, "--cursor", cursor]);
        if (!Array.isArray(item.items) || item.items.length > PAGE_SIZE) throw new Error("invalid Router request list");
        for (const value of item.items) {
          const request = record(value);
          const id = validate(request.id, UUID);
          const key = id.toLowerCase();
          if (seen.has(key)) continue;
          seen.add(key);
          ids.push(id);
        }
        const next = pagination === null ? null : record(pagination).next_cursor;
        if (next !== null && (typeof next !== "string" || !next || next.length > MAX_CURSOR_LENGTH
          || /[\x00-\x1f\x7f]/.test(next) || next.startsWith("-") || cursors.has(next))) {
          throw new Error("invalid Router cursor");
        }

        if (next === null) break;
        if (page === MAX_PAGES - 1) {
          truncated = true;
          break;
        }
        cursors.add(next);
        cursor = next;
      }
      let index = 0;
      await Promise.all(Array.from({ length: Math.min(DETAIL_CONCURRENCY, ids.length) }, async () => {
        while (index < ids.length) await checkRequest(ids[index++]);
      }));
      if (truncated) break;
      if (ids.length === 0 && passStartedAt - run.endedAt >= SETTLE_MS) {
        settled = true;
        break;
      }
    }
  } catch (error) {
    const halted = [deadline, stopped].some(reason => error === reason || (error instanceof Error && error.cause === reason));
    if (!halted) return undefined;
  } finally {
    clearTimeout(timer);
    run.signal.removeEventListener("abort", stop);
    controller.abort();
  }

  if (counts.size === 0) return undefined;
  const models = Array.from(counts, ([model, count]) => ({ model, count }));
  models.sort((a, b) => b.count - a.count || (a.model < b.model ? -1 : a.model > b.model ? 1 : 0));
  return { models, partial: !settled };
}
