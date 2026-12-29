// Compare the requests the provider receives, including reminders that the
// conversation hides. The terminal and the two apps use different launch paths.
import { afterAll, expect, test } from "bun:test";
import { mkdirSync, realpathSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { PermissionMode } from "../src/permissions/mode-list";
import { isolate, tempDir } from "./helpers/isolate";

const iso = isolate();
const { startMockLlm } = await import("../scripts/mock-llm");
const llm = startMockLlm({ delayMs: 0 });
mkdirSync(iso.home, { recursive: true });
writeFileSync(join(iso.home, "providers.json"), JSON.stringify({ custom: [{ id: "mock", name: "Mock", baseUrl: llm.url, requiresKey: false }] }));
writeFileSync(join(iso.home, "settings.json"), JSON.stringify({ model: "mock:mock-opus", smallModel: "mock:mock-haiku" }));
const { Engine } = await import("../src/server/engine");
const { App } = await import("../src/ui/app");
const { Session } = await import("../src/agent/session");
const { query } = await import("../src/sdk");

afterAll(() => { llm.stop(); iso.cleanup(); });

const first = "mock:mock-opus", second = "mock:mock-haiku";
const folder = () => realpathSync(tempDir("session-choice-"));

function lastPrompt(from: number, text: string) {
    const turns = llm.requests.slice(from).filter((r) => r.kind === "turn");
    expect(turns).toHaveLength(1);
    const body = JSON.parse(turns[0]!.body);
    const prompt = JSON.stringify(body.messages.findLast((m: { role: string }) => m.role === "user").content);
    expect(prompt).toContain(text);
    return prompt;
}

async function terminal(mode: PermissionMode, pick = true) {
    const cwd = folder();
    const app = new App({ cwd, trusted: true, mode, allowBypass: false, startupNotes: [] });
    app.session = Session.create(cwd, { persist: false });
    // Keep the real agent, model selection and permission decisions. No terminal to paint.
    Object.assign(app, { renderLive() {}, onAgentEvent() {}, notice() {} });
    if (pick) expect(await app.setModel(first, { quiet: true })).toBe(true);
    return {
        host: app,
        async send(text: string) {
            const from = llm.requests.length;
            await app.agent!.run([{ type: "text", text }], { signal: new AbortController().signal });
            return lastPrompt(from, text);
        },
        async close() { await app.agent?.dispose(); app.session.release(); },
    };
}

async function server(mode: PermissionMode) {
    const engine = new Engine({ listModels: async () => [] });
    const rt = await engine.createSession(folder(), { mode, model: first });
    return {
        host: rt,
        async send(text: string) {
            const from = llm.requests.length;
            await rt.send(text);
            for (let i = 0; i < 400 && !rt.idle; i++) await Bun.sleep(10);
            expect(rt.idle).toBe(true);
            return lastPrompt(from, text);
        },
        close: () => engine.stop(),
    };
}

test("Plan can be selected before a model exists", async () => {
    const { host, send, close } = await terminal("default", false);
    try {
        expect(host.agent).toBeUndefined();
        expect(host.setMode("plan")).toBe(true);
        expect(await host.setModel(first, { quiet: true })).toBe(true);
        const one = await send("outline before coding");
        expect(one.match(/Plan mode is now active\./g)).toHaveLength(1);
        expect(one).toContain("ExitPlanMode");
        expect(one).not.toContain("The user switched");
    } finally { await close(); }
});

for (const start of [terminal, server]) {
    test(`${start.name} only announces real model and mode switches after a prompt`, async () => {
        const { host, send, close } = await start("default");
        try {
            expect(await host.setModel(second, { quiet: true })).toBe(true);
            host.setMode("plan");
            host.setMode("acceptEdits");
            const one = await send("first choice");
            expect(one).not.toContain("The user switched");
            expect(one).not.toContain("Plan mode");
            expect(await host.setModel(first, { quiet: true })).toBe(true);
            host.setMode("default");
            const two = await send("second choice");
            expect(two.match(/The user switched the model/g)).toHaveLength(1);
            expect(two.match(/The user switched the permission mode/g)).toHaveLength(1);
            host.setMode("plan");
            host.setMode("default");
            expect(await send("back where we started")).not.toContain("The user switched");
        } finally { await close(); }
    });

    test(`${start.name} keeps unrelated reminders and the selected mode on a refusal`, async () => {
        const { host, send, close } = await start("default");
        try {
            host.agent!.addReminder("Keep the project convention.");
            host.setMode("plan");
            expect(host.setMode("bypassPermissions")).toBe(false);
            expect(host.mode).toBe("plan");
            const one = await send("read the project");
            expect(one).toContain("Keep the project convention.");
            expect(one.match(/Plan mode is now active\./g)).toHaveLength(1);
            expect(one).not.toContain("Bypass");
            expect(await send("one more")).not.toContain("Keep the project convention.");
        } finally { await close(); }
    });

    for (const initial of ["plan", "default"] as const) {
        test(`${start.name} tells the model once about starting in plan mode, starting from ${initial}`, async () => {
            const { host, send, close } = await start(initial);
            try {
                host.setMode("plan");
                host.setMode("plan");
                const one = await send("outline the steps");
                expect(one.match(/Plan mode is now active\./g)).toHaveLength(1);
                expect(one).toContain("ExitPlanMode");
                expect(await send("check the steps")).not.toContain("Plan mode is now active.");
                host.setMode("default");
                expect(await send("implement the steps")).toContain("Plan mode has ended.");
            } finally { await close(); }
        });
    }
}

test("a one-off SDK request also tells the model it is starting in plan mode", async () => {
    const from = llm.requests.length;
    const prompt = "outline a change";
    for await (const _ of query({ prompt, options: { cwd: folder(), model: first, permissionMode: "plan", persistSession: false } })) {}
    expect(lastPrompt(from, prompt)).toContain("Plan mode is now active.");
});

test("a choice before the SDK's first prompt takes precedence over its options", async () => {
    const from = llm.requests.length;
    const prompt = "look at the project";
    const q = query({ prompt, options: { cwd: folder(), model: first, permissionMode: "plan", persistSession: false } });
    await q.setPermissionMode("default");
    for await (const _ of q) {}
    const one = lastPrompt(from, prompt);
    expect(one).not.toContain("Plan mode");
    expect(one).not.toContain("The user switched");
});
