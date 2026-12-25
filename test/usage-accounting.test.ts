import { afterAll, afterEach, beforeEach, expect, test } from "bun:test";
import { chmodSync, mkdirSync, readFileSync, rmSync, utimesSync, writeFileSync } from "fs";
import { join } from "path";
import { isolate, tempDir } from "./helpers/isolate";
import { fakeEnvFile, stopLiveCodex } from "./helpers/fake-env";

const iso = isolate();
const { usageSummary, usageBounds, clearUsageCache } = await import("../src/server/usage");
const { costText } = await import("../gui/src/lib/usage-limits");
const { Session } = await import("../src/agent/session");
const { Agent } = await import("../src/agent/agent");
const { clientFor, forgetClient } = await import("../src/providers/models");
const { saveAgentConfig } = await import("../src/providers/registry");
const { PermissionChecker } = await import("../src/permissions/checker");
const { BUILTIN_TOOLS } = await import("../src/tools/index");
const { trustForSession } = await import("../src/config/trust");
const dir = join(iso.home, "projects", "accounting");
const cwd = tempDir("usage-accounting-");
const now = Date.now();
const bounds = { ...usageBounds };

beforeEach(() => {
    rmSync(join(iso.home, "projects"), { recursive: true, force: true });
    mkdirSync(dir, { recursive: true });
    clearUsageCache();
    Object.assign(usageBounds, bounds);
    for (const k of Object.keys(process.env)) if (k.startsWith("FAKE_")) delete process.env[k];
});
afterEach(() => stopLiveCodex());
afterAll(() => {
    Object.assign(usageBounds, bounds);
    clearUsageCache();
    iso.cleanup();
    rmSync(cwd, { recursive: true, force: true });
    for (const k of Object.keys(process.env)) if (k.startsWith("FAKE_")) delete process.env[k];
});

function records(name: string, rows: object[], mtime = now) {
    const file = join(dir, `${name}.jsonl`);
    writeFileSync(file, rows.map((r) => JSON.stringify({ t: "usage", at: now - 10_000, ...r })).join("\n") + "\n");
    utimesSync(file, mtime / 1000, mtime / 1000);
    return file;
}

function alias(model: string) {
    const cache = join(iso.home, "cache");
    mkdirSync(cache, { recursive: true });
    writeFileSync(join(cache, "models.json"), JSON.stringify({ version: 3, providers: { "claude-code": { fetchedAt: now, fp: "test", models: [{ provider: "claude-code", id: "opus", name: `Opus (${model})` }] } } }));
}

test("Cavvy CLI records are excluded even when native transcripts are unavailable", async () => {
    records("api", [{ model: "codex:gpt-6-astra", usage: { inputTokens: 1_000_000, outputTokens: 0 }, cost: 0 }]);
    records("plan", [{ model: "codex:gpt-6-astra", usage: { inputTokens: 1_000_000, outputTokens: 0, cost: 0 }, cost: 0 }]);
    const summary = await usageSummary(1, now);
    expect(summary.rows).toEqual([]);
    expect(summary.totals).toMatchObject({ cost: 0, planEquivalent: 0 });
});

test("PR 11's undated top-level unknown flag remains unpriced in Usage", async () => {
    const file = join(dir, "pr11-unknown.jsonl");
    // Exactly the record PR 11 writes, before usage lines acquired timestamps and resolved models.
    // Use a model priced today so losing the flag would incorrectly turn this into known spend.
    writeFileSync(file, JSON.stringify({ t: "usage", usage: { inputTokens: 1_000_000, outputTokens: 100 }, cost: 0, model: "anthropic:claude-opus-5-5", unknown: true }) + "\n");
    utimesSync(file, now / 1000, now / 1000);
    const summary = await usageSummary(1, now);
    expect(summary.rows).toHaveLength(1);
    expect(summary.rows[0]).toMatchObject({ inputTokens: 1_000_000, outputTokens: 100, cost: 0, unknown: true });
    expect(summary.totals).toMatchObject({ cost: 0, unknown: true });
    expect(summary.approxDated).toBe(1);
});

test("PR 11's partially priced child record retains its known subtotal without estimating the rest", async () => {
    const file = join(dir, "pr11-partial.jsonl");
    // PR 11 folds a child's known cost and unpriced tokens into this exact shape.
    writeFileSync(file, JSON.stringify({ t: "usage", usage: { inputTokens: 1_000_000, outputTokens: 100 }, cost: 1, model: "anthropic:claude-opus-5-5", unknown: true }) + "\n");
    utimesSync(file, now / 1000, now / 1000);
    const summary = await usageSummary(1, now);
    expect(summary.rows).toHaveLength(1);
    expect(summary.rows[0]).toMatchObject({ cost: 1, unknown: true, planEquivalent: 0 });
    expect(summary.totals).toMatchObject({ cost: 1, unknown: true, planEquivalent: 0 });
    expect(costText(summary.rows[0]!)).toBe("$1.00 + unknown");
    expect(costText(summary.totals)).toBe("$1.00 + unknown");
});

test("new usage lines retain time and resolved model alongside unknown pricing through reload", async () => {
    const session = Session.create(cwd);
    session.push({ role: "user", content: [{ type: "text", text: "hello" }] });
    const usage = { inputTokens: 100, outputTokens: 20, resolvedModel: "codex:gpt-unpriced", billing: "api" as const };
    const before = Date.now();
    session.recordUsage("codex:default", usage, 0, true);
    const line = usageLines(session).at(-1);
    expect(line).toEqual({ t: "usage", model: "codex:default", usage, cost: 0, unknown: true, at: expect.any(Number) });
    expect(line.at).toBeGreaterThanOrEqual(before);
    expect(line.at).toBeLessThanOrEqual(Date.now());
    expect(session.costUnknown).toBe(true);
    const loaded = Session.load(session.path);
    expect(loaded.costUnknown).toBe(true);
    expect(loaded.usageByModel.get("codex:default")).toMatchObject({ unknown: true, cost: 0 });
    const summary = await usageSummary(1);
    // Persistence still retains this record; the dashboard uses native CLI transcripts.
    expect(summary.rows).toEqual([]);
    expect(summary.approxDated).toBe(0);
    expect(summary.approxPriced).toBe(0);
});

test("native concrete models keep historical prices when Claude aliases move", async () => {
    const native = join(process.env.CLAUDE_CONFIG_DIR!, "projects", "fixture");
    mkdirSync(native, { recursive: true });
    const file = join(native, "resolved.jsonl");
    writeFileSync(file, JSON.stringify({ type: "assistant", timestamp: new Date(now - 1000).toISOString(), sessionId: "fixture", message: { id: "m1", model: "claude-opus-4-1", usage: { input_tokens: 1_000_000, output_tokens: 0 } } }) + "\n");
    try {
        alias("claude-opus-4-1");
        const before = await usageSummary(1, now);
        expect(before.rows[0]).toMatchObject({ model: "claude-opus-4-1", cost: 15 });
        expect(before.approxPriced).toBe(0);
        alias("claude-opus-5-5");
        expect((await usageSummary(1, now)).rows).toEqual(before.rows);
    } finally { rmSync(native, { recursive: true, force: true }); }
});

test("cache evicts least recently used files even when every file is still in range", async () => {
    usageBounds.maxFiles = 2;
    const row = (cost: number) => ({ model: "anthropic:claude-opus-5-5", usage: { inputTokens: 1, outputTokens: 0 }, cost });
    const a = records("a", [row(1)], now - 1000);
    records("b", [row(1)], now - 2000);
    const c = records("c", [row(1)], now - 3000);
    expect((await usageSummary(1, now)).totals.cost).toBe(2); // caches a, b
    utimesSync(c, now / 1000, now / 1000);
    expect((await usageSummary(1, now)).totals.cost).toBe(2); // caches c, a; b must be evicted
    // Same size and mtime: a retained b would incorrectly keep its cached cost.
    records("b", [row(9)], now - 2000);
    utimesSync(a, (now - 4000) / 1000, (now - 4000) / 1000);
    utimesSync(c, (now - 5000) / 1000, (now - 5000) / 1000);
    expect((await usageSummary(1, now)).totals.cost).toBe(10);
});

async function agentFor(provider: "claude-code" | "codex", id = "default") {
    const bin = join(cwd, `${provider}-fake`);
    writeFileSync(bin, `#!/bin/sh\nexec "${process.execPath}" --no-env-file "${join(import.meta.dir, "fixtures", provider === "codex" ? "fake-codex.ts" : "fake-claude.ts")}" "$@"\n`);
    chmodSync(bin, 0o755);
    saveAgentConfig(provider, { path: bin });
    forgetClient(provider);
    trustForSession(cwd);
    const settings = {};
    let mode: import("../src/permissions/modes").PermissionMode = "bypassPermissions";
    const session = Session.create(cwd);
    const agent = new Agent({
        session,
        model: { provider, id },
        client: await clientFor(provider),
        settings: () => settings,
        checker: new PermissionChecker(() => settings, cwd),
        tools: BUILTIN_TOOLS,
        mode: { get: () => mode, set: (m) => (mode = m) },
        toolState: { cwd, projectRoot: cwd, fileState: new Map(), todos: [], shells: new Map() },
        host: { drainQueued: () => [], emit: () => {}, ui: {} },
    });
    return { agent, session };
}
const usageLines = (session: InstanceType<typeof Session>) => readFileSync(session.path, "utf8").trim().split("\n").map((l) => JSON.parse(l)).filter((l) => l.t === "usage");

test("Claude result model and plan/API billing are recorded and survive folding a delegated child", async () => {
    process.env.FAKE_RESOLVED_MODEL = "claude-opus-4-1";
    const { agent, session } = await agentFor("claude-code", "opus");
    expect(await agent.run([{ type: "text", text: "hello" }], { signal: new AbortController().signal })).toBe("done");
    expect(usageLines(session).at(-1).usage).toMatchObject({ resolvedModel: "claude-code:claude-opus-4-1", billing: "plan", cost: 0 });
    const planned = await (agent as any).subagents.runChild("plan-child", { prompt: "hello", description: "plan accounting", agent: "general-purpose" }, new AbortController().signal);
    expect(planned.status).toBe("done");
    expect(usageLines(session).at(-1).usage).toMatchObject({ resolvedModel: "claude-code:claude-opus-4-1", billing: "plan", cost: 0 });
    process.env.FAKE_API_KEY_SOURCE = "user";
    const child = await (agent as any).subagents.runChild("accounting-child", { prompt: "hello", description: "accounting", agent: "general-purpose" }, new AbortController().signal);
    expect(child.status).toBe("done");
    expect(usageLines(session).at(-1).usage).toMatchObject({ resolvedModel: "claude-code:claude-opus-4-1", billing: "api", cost: 0.5 });
});

test("Codex thread model is recorded for its default alias, including reroutes and API-key billing", async () => {
    const fakeEnv = fakeEnvFile(tempDir("usage-accounting-env-"));
    const { agent, session } = await agentFor("codex");
    expect(await agent.run([{ type: "text", text: "hello" }], { signal: new AbortController().signal })).toBe("done");
    expect(usageLines(session).at(-1).usage).toMatchObject({ resolvedModel: "codex:gpt-test", billing: "plan", cost: 0 });
    // Signed in with an API key now, on the same app-server (#219): the next turn reads it again.
    process.env.FAKE_ACCOUNT = "apikey";
    process.env.FAKE_CODEX_REROUTED = "gpt-6-astra";
    fakeEnv.write();
    expect(await agent.run([{ type: "text", text: "again" }], { signal: new AbortController().signal })).toBe("done");
    const usage = usageLines(session).at(-1).usage;
    expect(usage).toMatchObject({ resolvedModel: "codex:gpt-6-astra", billing: "api" });
    expect(usage.cost).toBeUndefined();
});

test("delegated unpriced usage retains unknown pricing and resolved model in its parent's transcript", async () => {
    process.env.FAKE_ACCOUNT = "apikey";
    const { agent, session } = await agentFor("codex");
    session.push({ role: "user", content: [{ type: "text", text: "delegate a task" }] });
    const child = await (agent as any).subagents.runChild("unpriced-child", { prompt: "hello", description: "unpriced accounting", agent: "general-purpose" }, new AbortController().signal);
    expect(child.status).toBe("done");
    expect(usageLines(session)).toHaveLength(1);
    expect(usageLines(session)[0]).toMatchObject({
        model: "codex:default",
        at: expect.any(Number),
        unknown: true,
        cost: 0,
        usage: { resolvedModel: "codex:gpt-test", billing: "api" },
    });
    expect(session.costUnknown).toBe(true);
    expect(Session.load(session.path).costUnknown).toBe(true);
});

test("a plan CLI's usage that Cavvy recorded is its plan's, priced at what the API would cost, not money spent", async () => {
    const file = join(dir, "antigravity-plan.jsonl");
    // As Cavvy saves an Antigravity turn: no cost, and no price known when it was saved.
    const line = (model: string, extra: object = {}) => JSON.stringify({ t: "usage", usage: { inputTokens: 1_000_000, outputTokens: 100_000 }, cost: 0, model, at: now - 1000, unknown: true, ...extra });
    writeFileSync(file, [line("antigravity:gemini-4-neon-high"), line("antigravity:no-such-model")].join("\n") + "\n");
    utimesSync(file, now / 1000, now / 1000);
    const summary = await usageSummary(1, now);
    const row = summary.rows.find((r) => r.model === "gemini-4-neon-high")!;
    // At gemini-4-neon's list price, whatever the catalog has it at: a million tokens in, a tenth of that out.
    const { catalogPrice } = await import("../src/providers/price-catalog");
    const list = catalogPrice("gemini", "gemini-4-neon")!.pricing;
    const want = list.input + list.output / 10;
    expect(row).toMatchObject({ plan: true, unknown: false, provider: "antigravity" });
    expect(row.cost).toBeCloseTo(want);
    expect(row.planEquivalent).toBeCloseTo(want);
    // A model nobody lists a price for stays unpriced, and says so.
    expect(summary.rows.find((r) => r.model === "no-such-model")).toMatchObject({ plan: true, unknown: true, cost: 0 });
    // Under "Other plans", not under API providers.
    expect(summary.sources.find((s) => s.source === "plans")!.cost).toBeCloseTo(want);
    expect(summary.sources.find((s) => s.source === "api")!.cost).toBe(0);
    expect(summary.accounts.filter((a) => a.provider === "antigravity").every((a) => a.source === "plans")).toBe(true);
    rmSync(file);
});

test("Claude Code's and Codex's named instances, and OpenCode, aren't Other plans: only what Cavvy records for a plan CLI is", async () => {
    const file = join(dir, "not-other-plans.jsonl");
    const line = (model: string) => JSON.stringify({ t: "usage", usage: { inputTokens: 1000, outputTokens: 100 }, cost: 0, model, at: now - 1000, unknown: true });
    writeFileSync(file, [line("opencode:openai/gpt-6-sol"), line("antigravity:gemini-4-neon")].join("\n") + "\n");
    utimesSync(file, now / 1000, now / 1000);
    const summary = await usageSummary(1, now);
    expect(summary.accounts.find((a) => a.provider === "opencode")?.source).toBe("api");
    expect(summary.accounts.find((a) => a.provider === "antigravity")?.source).toBe("plans");
    rmSync(file);
});

test("GPT-6.2 Astra and Sol are priced, at their long-prompt rates past 272K tokens", async () => {
    const { responsesModelInfo } = await import("../src/providers/openai-responses");
    const { costOf } = await import("../src/providers/pricing");
    const astra = responsesModelInfo("openai", "gpt-6.2-astra", "https://api.openai.com/v1");
    const sol = responsesModelInfo("openai", "gpt-6.2-sol", "https://api.openai.com/v1");
    const use = (inputTokens: number) => ({ inputTokens, outputTokens: 1_000_000, cacheReadTokens: 0, cacheWriteTokens: 0 });
    expect(costOf(use(100_000), astra)).toMatchObject({ usd: 0.8 + 40, unknown: false });
    expect(costOf(use(300_000), astra)).toMatchObject({ usd: 4.8 + 60, unknown: false });
    expect(costOf(use(100_000), sol)).toMatchObject({ usd: 0.2 + 10, unknown: false });
    // GPT-6 Astra keeps its own price.
    expect(responsesModelInfo("openai", "gpt-6-astra", "https://api.openai.com/v1").pricing).toMatchObject({ input: 10, output: 50 });
});
