import { afterAll, beforeEach, expect, test } from "bun:test";
import { readFileSync, writeFileSync } from "fs";
import { join } from "path";
import { isolate, tempDir } from "./helpers/isolate";
const iso = isolate();
const { initialModel } = await import("../src/providers/model-choice");
const { getProvider, writeProvidersFile } = await import("../src/providers/registry");
const { addInstance, removeInstance } = await import("../src/providers/instances");
const { clearModelSettings, fallbackNotice, forgetRemovedProvider, resetNote, unavailableReason } = await import("../src/providers/model-refs");
const { setKey, removeKey } = await import("../src/auth/credentials");

afterAll(() => iso.cleanup());
const cwd = tempDir("model-refs-");
const settingsFile = () => join(iso.home, "settings.json");
const settings = () => JSON.parse(readFileSync(settingsFile(), "utf-8"));

beforeEach(() => {
    writeProvidersFile({ agents: { "claude-code": { path: "/bin/true" } } });
    writeFileSync(settingsFile(), JSON.stringify({ model: "claude-code@router:router/a", smallModel: "openai:gpt-6-luna", reviewModel: "claude-code@router:sonnet", effort: "high" }));
});

test("a removed instance, a CLI turned off, a missing key: each said by name, never its id", async () => {
    const id = await addInstance("claude-code", { name: "My Router" });
    expect(await unavailableReason(`${id}:sonnet`)).toBeUndefined();
    await removeInstance(id);
    expect(await unavailableReason(`${id}:sonnet`)).toBe("Claude Code · My Router was removed");
    expect(await unavailableReason("openai:gpt-6-sol")).toBe("OpenAI has no key");
    expect(await unavailableReason("codex:gpt-6-sol")).toBe("Codex is turned off");
    expect(await unavailableReason("not a ref")).toBe("That model isn't available");
    expect(fallbackNotice("Claude Code · My Router was removed", { provider: "claude-code", id: "default", name: "Default (claude-test-1)" })).toBe("Claude Code · My Router was removed, so this session uses Default on Claude Code.");
});

test("only the user's saved models naming what went are reset, and the rest of the file stays", () => {
    expect(clearModelSettings(cwd, (r) => r.provider === "claude-code@router")).toEqual(["model", "reviewModel"]);
    expect(settings()).toEqual({ smallModel: "openai:gpt-6-luna", effort: "high" });
    // Nothing names it: the file isn't written.
    const before = readFileSync(settingsFile(), "utf-8");
    expect(clearModelSettings(cwd, (r) => r.provider === "gemini")).toEqual([]);
    expect(readFileSync(settingsFile(), "utf-8")).toBe(before);
    expect(resetNote(["model"])).toBe("The default model is now automatic.");
    expect(resetNote(["smallModel"])).toBe("Defaults that used it were reset.");
    expect(resetNote([])).toBe("");
});

test("a key removed resets what named it; one still usable (from the environment) doesn't", async () => {
    await setKey("openai", "sk-test-0123456789abcdef");
    expect(await forgetRemovedProvider(cwd, "openai")).toEqual([]);
    await removeKey("openai");
    expect(await forgetRemovedProvider(cwd, "openai")).toEqual(["smallModel"]);
    expect(settings().smallModel).toBeUndefined();
});

test("startup tries the session only once and refreshes only an empty list", async () => {
    const listing = { provider: getProvider("anthropic")!, status: "ok" as const, models: [{ provider: "anthropic", id: "a" }] };
    for (const cached of [true, false]) {
        const calls: string[] = [];
        const result = await initialModel({
            explicit: "old:model",
            session: "gone:model",
            saved: "gone:model",
            listings: () => cached ? [listing] : [],
            refresh: async () => {
                calls.push("refresh");
                return [listing];
            },
            take: async (ref, source) => {
                calls.push(`${source} ${ref}`);
                return source === "auto" ? ref : undefined;
            },
        });
        expect(calls).toEqual(["explicit old:model", "session gone:model", ...(cached ? [] : ["refresh"]), "auto anthropic:a"]);
        expect(result).toEqual({ choice: "anthropic:a", missed: { source: "session", ref: "gone:model" }, refreshed: !cached });
    }
});

test("a default never used in an old session does not trigger a fallback warning", async () => {
    const result = await initialModel({
        saved: "gone:model",
        quietDefault: true,
        listings: () => [],
        refresh: async () => [],
        take: async () => undefined,
    });
    expect(result.missed).toBeUndefined();
    expect(result.choice).toBeUndefined();
});

test("Home and a new GUI session both fall back to the same provider when a default disappears", async () => {
    const { Engine } = await import("../src/server/engine");
    writeProvidersFile({ custom: [{ id: "mock", name: "Mock", baseUrl: "http://127.0.0.1:1", requiresKey: false }] });
    writeFileSync(settingsFile(), JSON.stringify({ model: "gone:model" }));
    const model = { provider: "mock", id: "test", contextWindow: 10000 };
    const engine = new Engine({ listModels: async () => [{ provider: getProvider("mock")!, status: "ok", models: [model] }] });
    const client = { subs: new Set<string>(), send() {} };
    try {
        await engine.refreshListings();
        const home = await (engine as any).commandProvider(cwd);
        expect(home).toBe("mock");
        const snapshot = await engine.handle(client, "session.create", { cwd });
        expect(snapshot.state.model?.provider).toBe(home);
        expect(snapshot.state.model?.id).toBe("test");
        const notes = snapshot.turns.flatMap((t) => t.blocks.flatMap((b) => b.t === "notice" ? [b.text] : []));
        expect(notes.filter((t) => t.includes("so this session uses"))).toEqual(["gone was removed, so this session uses test on Mock."]);
        expect(settings().model).toBe("gone:model");
    } finally {
        await engine.stop();
    }
});
