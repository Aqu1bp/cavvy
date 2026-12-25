// What answers outside the conversation (src/agent/one-shot.ts), the same in both apps: the auto-mode reviewer, titles,
// summaries, an MCP server's sampling.
import { afterAll, expect, test } from "bun:test";
import { isolate, tempDir } from "./helpers/isolate";
import type { ProviderClient, ChatRequest } from "../src/providers/types";

const { cleanup } = isolate();
afterAll(cleanup);
const { OneShot } = await import("../src/agent/one-shot");
const { Session } = await import("../src/agent/session");

function oneShot() {
    const session = Session.create(tempDir());
    const asked: ChatRequest[] = [];
    let counted = 0;
    const client: ProviderClient = {
        listModels: async () => [],
        async stream(req) {
            asked.push(req);
            return { role: "assistant", provider: model.provider, model: model.id, content: [{ type: "text", text: "Done" }], stopReason: "end_turn", usage: { inputTokens: 3, outputTokens: 1 } };
        },
    };
    const model = { provider: "claude-code", id: "opus", name: "Opus" };
    return { session, asked, counted: () => counted, it: new OneShot({ model: () => model, client: () => client, session: () => session, listings: () => [], settings: () => ({}), used: () => counted++ }) };
}

test("it goes through the session's account, with secrets taken out, and is counted", async () => {
    const { it, session, asked, counted } = oneShot();
    session.setAccount("claude-code", "work");
    expect(await it.complete("system", "key sk-ant-api03-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa", undefined, { main: true })).toBe("Done");
    expect(asked[0]).toMatchObject({ account: "work", model: { id: "opus" }, lightweight: true });
    expect(JSON.stringify(asked[0]!.messages)).not.toContain("aaaaaaaa");
    expect(session.usageByModel.get("claude-code:opus")?.usage.inputTokens).toBe(3);
    expect(counted()).toBe(1);
});

test("stopped before its model is picked, nothing starts", async () => {
    const { it, asked } = oneShot();
    const stop = new AbortController();
    const waiting = it.complete("system", "prompt", stop.signal);
    stop.abort();
    await expect(waiting).rejects.toThrow();
    expect(asked).toEqual([]);
});

test("sampling says which model answered and why it stopped", async () => {
    const { it } = oneShot();
    expect(await it.sample("system", "prompt", new AbortController().signal, 100)).toEqual({ text: "Done", model: "claude-code:opus", stopReason: "end_turn" });
});

test("with no model it says so", async () => {
    const it = new OneShot({ model: () => undefined, client: () => undefined, session: () => Session.create(tempDir()), listings: () => [], settings: () => ({}) });
    await expect(it.sample("system", "prompt", new AbortController().signal)).rejects.toThrow("No model is selected.");
    await expect(it.complete("system", "prompt")).rejects.toThrow("No model is selected.");
});
