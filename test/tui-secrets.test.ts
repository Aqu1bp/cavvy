// What the terminal app puts on screen to be decided on (a plan, a question, an approval) and the calls it prints
// never hold a key it knows. What the answer is about stays as asked: the option picked, the rule saved.

import { afterAll, expect, test } from "bun:test";
import { isolate, tempDir } from "./helpers/isolate";

const { cleanup } = isolate();
const { App } = await import("../src/ui/app");
const { registerSecret, unregisterSecret } = await import("../src/util/redact");

const KEY = "tui-test-secret-0123456789";
registerSecret(KEY, "demo");
afterAll(() => {
    unregisterSecret(KEY);
    cleanup();
});

function testApp(answer: (d: any) => unknown = () => undefined) {
    const app = new App({ cwd: tempDir(), trusted: true, mode: "default", allowBypass: false, startupNotes: [] }) as any;
    const seen: string[] = [];
    app.screen = { print: (l: any) => (seen.push(...(typeof l === "function" ? l(100) : Array.isArray(l) ? l : [l])), {}), replace() {}, redraw() {}, setLive() {}, settle() {}, flushNow() {}, stop() {}, clearScreen() {} };
    app.renderLive = () => {};
    app.showDialog = async (d: any) => {
        seen.push(d.title ?? d.o?.title ?? "", ...(d.header ?? d.o?.header ?? []), ...(d.list?.items ?? d.o?.items ?? []).flatMap((i: any) => [i.label, i.description ?? ""]));
        return answer(d);
    };
    return { app, text: () => seen.join("\n").replace(/\x1b\[[0-9;]*m/g, "") };
}
const hidden = (text: string) => {
    expect(text).not.toContain(KEY);
    expect(text).toContain("[REDACTED demo]");
};
const request = (name: string, category: string, input: any, more: any = {}) => ({ tool: { name, category }, input, title: `${name}(${JSON.stringify(input)})`, decision: { behavior: "ask", ...more.decision }, ...more.req });

test("a plan to approve", async () => {
    const { app, text } = testApp(() => "manual");
    expect(await app.approvePlan(`# Plan\n\nCall the API with ${KEY}`)).toEqual({ approved: true, mode: "default" });
    hidden(text());
});

test("a question: hidden in what's shown, the option picked comes back as it was", async () => {
    const label = `Use ${KEY}`;
    const { app, text } = testApp(() => label);
    expect(await app.askQuestion(`Which key?\n${KEY} is set`, [{ label, description: `the one ending ${KEY}` }, { label: "Another" }], false)).toEqual([label]);
    hidden(text());
});

test("approving a command, an edit, an MCP call; the rule saved is the one asked about", async () => {
    const rule = `Bash(curl -H ${KEY}:*)`;
    const shell = testApp(() => "always");
    expect(await shell.app.askPermission(request("Bash", "execute", { command: `curl -H "X-Key: ${KEY}" https://example.com`, description: `Call it with ${KEY}` }, { decision: { suggestions: [rule], reason: `names ${KEY}` }, req: { summary: `Sends ${KEY}` } }))).toEqual({ allow: true, rules: [rule], scope: "local" });
    hidden(shell.text());
    const edit = testApp(() => "yes");
    await edit.app.askPermission(request("Write", "edit", { file_path: "a.txt", content: KEY }, { req: { preview: { summary: "New file", diff: { path: "a.txt", before: "", after: `key=${KEY}\n` } } } }));
    hidden(edit.text());
    const mcp = testApp(() => "yes");
    await mcp.app.askPermission(request("mcp__x__send", "mcp", { headers: { auth: [KEY] } }));
    hidden(mcp.text());
});

test("a call as it's printed, its diff and its output", () => {
    const { app, text } = testApp();
    const call = (id: string, name: string, input: any) => ({ type: "tool_call", id, name, input });
    const run = (c: any, title: string, result: any) => {
        app.onAgentEvent({ type: "tool_start", call: c, title });
        app.onAgentEvent({ type: "tool_end", call: c, result, durationMs: 1 });
    };
    run(call("1", "Bash", {}), `Bash(echo ${KEY})`, { content: `out ${KEY}` });
    run(call("2", "Edit", {}), "Update(a.txt)", { content: "ok", display: { summary: "Updated", diff: { path: "a.txt", before: "a\n", after: `${KEY}\n` } } });
    hidden(text());
    expect(text().match(/\[REDACTED demo\]/g)!.length).toBeGreaterThanOrEqual(3);
});
