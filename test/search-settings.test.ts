import { afterAll, expect, spyOn, test } from "bun:test";
import type { Agent } from "../src/agent/agent";
import type { ChatRequest } from "../src/providers/types";
import { FAKE, isolate, tempDir } from "./helpers/isolate";

const iso = isolate();
const { App } = await import("../src/ui/app");
const { Engine } = await import("../src/server/engine");
const { Session } = await import("../src/agent/session");
const { AnthropicProvider } = await import("../src/providers/anthropic");
const { getProvider } = await import("../src/providers/registry");
afterAll(iso.cleanup);

const model = { provider: "anthropic", id: "claude-sonnet-4-6" };
const api = getProvider(model.provider)!;
const client = () => new AnthropicProvider(api, FAKE.anthropic);

function terminal(provider = client()) {
    const cwd = tempDir();
    const app = new App({ cwd, trusted: false, mode: "default", allowBypass: false, startupNotes: [] });
    app.session = Session.create(cwd, { persist: false });
    app.session.setSystem("test");
    app.model = model;
    app.client = provider;
    app.settings = {};
    app.makeAgent();
    return app;
}

// Inspect the adapter's final tool names. No API call or web search leaves the test.
function searches(agent: Agent) {
    const req: ChatRequest = (agent as any).request([], new AbortController().signal);
    const { params } = (agent.client as any).buildParams(req, false);
    return (params.tools ?? []).map((t: { name: string }) => t.name).filter((t: string) => t === "web_search" || t === "WebSearch");
}

test("the terminal and an open window or phone session follow settings on each request", async () => {
    const engine = new Engine({ listModels: async () => [] });
    const c = { subs: new Set<string>(), send() {} };
    engine.clients.add(c as never);
    const call = (method: string, params: unknown) => engine.handle(c as never, method as never, params) as Promise<any>;
    const app = terminal();
    try {
        const id = (await call("session.create", { cwd: tempDir() })).state.id;
        const rt = engine.runtimes.get(id)!;
        await rt.ready;
        rt.model = model;
        rt.client = client();
        (rt as any).makeAgent();
        const requests = () => [searches(rt.agent!), searches(app.agent!)];
        expect(requests()).toEqual([["web_search"], ["web_search"]]);
        expect(app.tools().some((t) => t.name === "AskUserQuestion")).toBeTrue();
        for (const [webSearch, expected] of [
            ["off", []], ["brave", ["WebSearch"]], ["anthropic", ["web_search"]], ["tavily", ["WebSearch"]],
            ["duckduckgo", ["WebSearch"]], ["off", []], ["auto", ["web_search"]],
        ] as const) {
            await call("settings.update", { patch: { webSearch } });
            app.reloadSettings();
            expect(requests()).toEqual([expected, expected]);
        }
        // Ignore unsupported settings from a different client version. String coercion would accept ["off"].
        expect((await call("settings.update", { patch: { webSearch: ["off"] } })).webSearch).toBe("auto");
        expect(requests()).toEqual([["web_search"], ["web_search"]]);
    } finally {
        await app.agent?.dispose();
        await engine.stop();
    }
});

test("the actual connection chooses native search, including after an endpoint switch", async () => {
    const proxy = new AnthropicProvider({ ...api, baseUrl: "https://example.invalid/api" }, FAKE.anthropic);
    const app = terminal(proxy);
    try {
        expect(searches(app.agent!)).toEqual(["WebSearch"]);
        app.client = client();
        app.agent!.setModel(model, app.client);
        expect(searches(app.agent!)).toEqual(["web_search"]);
        app.settings.webSearch = "off";
        expect(searches(app.agent!)).toEqual([]);
        await expect(app.agent!.options.helpers!.webSearch!("unused", new AbortController().signal)).rejects.toThrow("turned off");
    } finally {
        await app.agent?.dispose();
    }
});

test("a child on the same provider gets native search only when its tool list permits it", async () => {
    const provider = client();
    const app = terminal(provider);
    const seen: boolean[] = [];
    provider.stream = async (req) => {
        seen.push(Boolean(req.webSearch));
        return { role: "assistant", provider: model.provider, model: model.id, content: [{ type: "text", text: "done" }], stopReason: "end_turn", usage: { inputTokens: 2, outputTokens: 1 } };
    };
    app.agent!.options.host.emit = () => {};
    try {
        for (const limits of [{ tools: ["WebSearch"] }, { tools: ["Read"] }, { disallowedTools: ["WebSearch"] }]) {
            const name = "research";
            const result = await (app.agent as any).runChild("probe", {
                agent: name, prompt: "answer", description: "search check", def: { name, source: "user", prompt: "answer", ...limits },
            }, new AbortController().signal);
            expect(result.status).toBe("done");
        }
        // A different provider with an Anthropic-compatible client cannot borrow the parent's native tool.
        app.agent!.options.helpers!.resolveModel = async () => ({ model: { ...model, provider: "another" }, client: provider });
        const other = await (app.agent as any).runChild("other", {
            agent: "general-purpose", prompt: "answer", description: "search check", model: "another:model",
        }, new AbortController().signal);
        expect(other.status).toBe("done");
        expect(seen).toEqual([true, false, false, false]);
    } finally {
        await app.agent?.dispose();
    }
});

test("SDK and print use the same backend policy and keep interactive questions out", async () => {
    const { createRunAgent, setupRun, endRun } = await import("../src/run-setup");
    const { forgetClient } = await import("../src/providers/models");
    const { forgetCachedKeys } = await import("../src/auth/credentials");
    forgetCachedKeys();
    const listing = spyOn(AnthropicProvider.prototype, "listModels").mockResolvedValue([model]);
    process.env.ANTHROPIC_API_KEY = FAKE.anthropic;
    try {
        for (const disallowedTools of [[], ["WebSearch"], ["*"]]) {
            const run = await setupRun({
                cwd: tempDir(), persist: false, trusted: false, modelRef: `anthropic:${model.id}`,
                allowedTools: [], disallowedTools, addDirs: [], settings: { webSearch: "auto" }, warn() {},
            });
            const agent = createRunAgent(run, { host: { emit() {}, drainQueued: () => [], ui: {} }, mode: { get: () => "default", set() {} } });
            try {
                expect(run.tools().some((t) => t.name === "AskUserQuestion")).toBeFalse();
                expect(searches(agent)).toEqual(disallowedTools.length ? [] : ["web_search"]);
                run.settings.webSearch = "off";
                expect(searches(agent)).toEqual([]);
                run.settings.webSearch = "duckduckgo";
                expect(searches(agent)).toEqual(["WebSearch"]); // a local tool still has to pass the checker
            } finally {
                await endRun(run, agent, undefined, () => {});
            }
        }
    } finally {
        delete process.env.ANTHROPIC_API_KEY;
        forgetCachedKeys();
        forgetClient("anthropic");
        listing.mockRestore();
    }
});

test("searching on the provider cannot skip a required confirmation or change its destination", async () => {
    const app = terminal();
    try {
        app.settings.permissions = { ask: ["Bash", "WebSearch"] };
        expect(searches(app.agent!)).toEqual([]);
        app.agent!.options.mode.get = () => "bypassPermissions";
        expect(searches(app.agent!)).toEqual(["web_search"]);
        app.settings.permissions.deny = ["WebSearch"];
        expect(searches(app.agent!)).toEqual([]);
        app.agent!.options.mode.get = () => "default";
        app.settings.permissions = { ask: ["WebFetch", "Read(*)"] };
        expect(searches(app.agent!)).toEqual(["web_search"]);
    } finally {
        await app.agent?.dispose();
    }
});

test("a running child drops the local search tool when the preference is turned off", async () => {
    const provider = client();
    const app = terminal(provider);
    const seen: boolean[] = [];
    app.settings.webSearch = "duckduckgo";
    provider.stream = async (req) => {
        seen.push(req.tools.some((t) => t.name === "WebSearch"));
        const first = seen.length === 1;
        app.settings.webSearch = "off";
        return {
            role: "assistant", provider: model.provider, model: model.id,
            content: first ? [{ type: "tool_call", id: "list", name: "LS", input: { path: app.cwd } }] : [{ type: "text", text: "done" }],
            stopReason: first ? "tool_use" : "end_turn", usage: { inputTokens: 2, outputTokens: 1 },
        };
    };
    app.agent!.options.host.emit = () => {};
    try {
        const result = await (app.agent as any).runChild("probe", {
            agent: "general-purpose", prompt: "answer", description: "search check",
        }, new AbortController().signal);
        expect(result.status).toBe("done");
        expect(seen).toEqual([true, false]);
    } finally {
        await app.agent?.dispose();
    }
});
