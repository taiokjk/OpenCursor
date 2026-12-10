/*
 * Copyright (c) 2026 Pawan Osman <https://github.com/PawanOsman>
 *
 * This file is part of OpenCursor — AI coding agent chat inside VS Code.
 * https://github.com/PawanOsman/OpenCursor
 *
 * Licensed under the MIT License. See LICENSE file in the project root.
 */

import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { buildContinuationMessage, cacheTtlMs, carryCollaborators, idleCheckpointDelay, isCacheCold, writeCheckpointFile } from "./checkpoint";
import type { Collaborator } from "./collaborationState";

const HOUR = 3_600_000;
const dirs: string[] = [];
afterEach(async () => { await Promise.all(dirs.splice(0).map(dir => fs.rm(dir, { recursive: true, force: true }))); });
const tempDir = async () => { const dir = await fs.mkdtemp(path.join(os.tmpdir(), "oc-checkpoint-")); dirs.push(dir); return dir; };

describe("cache lifetime", () => {
  it("uses the 1-hour cache only for Claude subscription requests", () => {
    expect(cacheTtlMs("claude-code")).toBe(HOUR);
    expect(cacheTtlMs(undefined)).toBe(300_000);
  });

  it("treats a cache as cold a minute before nominal expiry", () => {
    expect(isCacheCold(0 + 1, HOUR, HOUR - 120_000)).toBe(false);
    expect(isCacheCold(1, HOUR, HOUR - 59_000)).toBe(true);
    expect(isCacheCold(undefined, HOUR, HOUR * 5)).toBe(false);
  });

  it("schedules the idle checkpoint while the cache is warm, only for large contexts", () => {
    const t = 1_700_000_000_000;
    const state = { lastPromptAt: t, lastPromptTokens: 150_000, cacheTtlMs: HOUR };
    expect(idleCheckpointDelay(state, t)).toBe(HOUR * 0.9);
    expect(idleCheckpointDelay(state, t + HOUR * 0.95)).toBe(0);
    expect(idleCheckpointDelay(state, t + HOUR)).toBeUndefined();
    expect(idleCheckpointDelay({ ...state, lastPromptTokens: 20_000 }, t)).toBeUndefined();
  });
});

describe("checkpoint files", () => {
  it("writes timestamped files that never collide between agents and ignores them in git", async () => {
    const base = await tempDir();
    const dir = path.join(base, "chain");
    const main = await writeCheckpointFile(dir, { reason: "quota-guard", content: "## Goal\nShip it", at: 1000 });
    const child = await writeCheckpointFile(dir, { agentId: "call/1", reason: "quota-guard", content: "## Goal\nHelp", at: 1000 });
    expect(main.path).not.toBe(child.path);
    expect(path.basename(child.path)).toContain("agent-call_1");
    expect(await fs.readFile(main.path, "utf8")).toContain("## Goal\nShip it");
    expect(await fs.readFile(path.join(base, ".gitignore"), "utf8")).toBe("*\n");
  });
});

describe("continuation", () => {
  const agent = (over: Partial<Collaborator>): Collaborator => ({
    id: "a1", title: "Explore", model: "m", readonly: false, status: "interrupted", mailbox: [], updatedAt: 0,
    history: [{ kind: "user", text: "Find the parser" }, { kind: "assistant", text: "Looking", calls: [] }], ...over,
  });

  it("shrinks a paused agent's history to its own checkpoint and keeps its id", async () => {
    const dir = await tempDir();
    const record = await writeCheckpointFile(dir, { agentId: "a1", reason: "quota-guard", content: "## Next step\nOpen parser.ts" });
    const { agents, carried } = await carryCollaborators([agent({ checkpoint: record.path }), agent({ id: "a2", status: "completed", result: "Done" })]);
    expect(agents[0].id).toBe("a1");
    expect(agents[0].history).toHaveLength(1);
    expect(agents[0].history[0].kind === "user" && agents[0].history[0].text).toContain("Open parser.ts");
    expect(agents[0].history[0].kind === "user" && agents[0].history[0].text).toContain("Find the parser");
    expect(agents[1].history.map(step => step.kind)).toEqual(["user", "assistant"]);
    expect(carried.map(c => c.id)).toEqual(["a1", "a2"]);
  });

  it("states the latest checkpoint, where older ones are, and how to resume agents", () => {
    const text = buildContinuationMessage({
      reason: "quota-guard", checkpoint: "## Goal\nX", checkpointPath: "/c/2.md", checkpointDir: "/c",
      agents: [{ id: "a1", title: "Explore", status: "interrupted", checkpoint: "/c/a1.md" }], request: "Also add tests",
    });
    expect(text).toContain("Latest checkpoint: /c/2.md");
    expect(text).toContain("Earlier checkpoints may exist in /c");
    expect(text).toContain('Task {"resume": "<id>"');
    expect(text).toContain("- a1: Explore");
    expect(text).toContain("<checkpoint>\n## Goal\nX\n</checkpoint>");
    expect(text.endsWith("New request:\nAlso add tests")).toBe(true);
  });
});
