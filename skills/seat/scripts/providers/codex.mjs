import { existsSync, readdirSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { lookupServed } from "./router-served.mjs";

/** @type {import("../seat-run.mjs").Provider} */
export const codex = {
  id: "codex",
  launch(req) {
    const cache = join(homedir(), ".claude/plugins/cache/openai-codex/codex");
    const companions = existsSync(cache)
      ? readdirSync(cache).filter(version => !version.startsWith("."))
        .map(version => join(cache, version, "scripts/codex-companion.mjs"))
        .filter(path => existsSync(path))
      : [];
    const companion = companions.sort((a, b) => a.localeCompare(b, "en", { numeric: true })).pop();
    if (companion === undefined) throw new Error(`no companion found at ${cache}/*/scripts/codex-companion.mjs`);
    const args = [companion, "task", "--cwd", req.cwd, "--effort", req.effort, "--prompt-file", req.combinedPromptFile];
    if (req.model !== "default") args.push("--model", req.model);
    if (req.mode !== "read-only") args.push("--write");
    return { command: "node", args, finalAnswer: stdout => stdout, served: lookupServed };
  },
};
