// What the terminal app puts on screen to be decided on (a plan, a question, an approval) and the calls it prints
// never hold a key it knows. What the answer is about stays as asked: the option picked, the rule saved.

import { afterAll, expect, test } from "bun:test";
import { isolate, tempDir } from "./helpers/isolate";

const { cleanup } = isolate();
const { App, renderTodos } = await import("../src/ui/app");
const { hidesChange } = await import("../src/util/hidden-change");
const { redactValues, registerSecret, unregisterSecret } = await import("../src/util/redact");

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
    const { app, text } = testApp((dialog) => dialog.list.items.find((item: { label: string }) => item.label.includes("manually approve edits"))?.value);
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

test("who asks, a confirmation's title, a to-do list and why it was approved", async () => {
    const ask = testApp(() => "yes");
    await ask.app.askPermission(request("Read", "read", { file_path: "/x" }, { req: { agentLabel: `Try ${KEY}` } }));
    hidden(ask.text());
    const confirm = testApp(() => "yes");
    expect(await confirm.app.confirm({ title: `Create it with ${KEY}`, yes: "Create", no: "Cancel" }, new AbortController().signal)).toBe("yes");
    hidden(confirm.text());
    const todos = renderTodos([{ content: `Use ${KEY}`, status: "pending" }, { content: "a", activeForm: `Using ${KEY}`, status: "in_progress" }] as any, 100).join("\n");
    hidden(todos);
    const stopped = renderTodos([{ content: `Check ${KEY}`, status: "in_progress", activeForm: "Checking" }], 100, false).join("");
    expect(stopped).toContain("Check ");
    expect(stopped).not.toContain("Checking");
    hidden(stopped);
    // What a model left out or got wrong of a row that doesn't show it changes nothing.
    expect(renderTodos([{ content: "Review", status: "pending", activeForm: true }] as any, 100).join("")).toContain("Review");
    const { app, text } = testApp();
    const call = { type: "tool_call", id: "1", name: "Bash", input: {} };
    app.onAgentEvent({ type: "tool_start", call, title: "Bash(x)" });
    app.onAgentEvent({ type: "tool_approved", id: "1", reason: `only prints ${KEY}` });
    app.onAgentEvent({ type: "tool_end", call, result: { content: "ok" }, durationMs: 1 });
    hidden(text());
});

test("an edit that changes the secret itself says so, on its approval", async () => {
    const diff = { path: "a.txt", before: `key=${KEY}\n`, after: "key=[REDACTED demo]\n" };
    const { app, text } = testApp(() => "yes");
    await app.askPermission(request("Edit", "edit", { file_path: "a.txt" }, { req: { preview: { summary: "", diff } } }));
    expect(text()).toContain("This changes a secret, hidden here");
    expect(text()).not.toContain("no changes");
    // Beside another change too; not where the secret stays as it is, or its line changes on screen anyway.
    expect(hidesChange(`a\nkey=${KEY}\n`, "b\nkey=[REDACTED demo]\n")).toBe(true);
    expect(hidesChange(`a\nkey=${KEY}\n`, `b\nkey=${KEY}\n`)).toBe(false);
    expect(hidesChange(`key=${KEY}\n`, "key=other\n")).toBe(false);
    expect(hidesChange("a\n", "b\n")).toBe(false);
    // Nor where its line only moves, but where it moves and changes.
    expect(hidesChange(`mode=test\nkey=${KEY}\n`, `key=${KEY}\nmode=test\n`)).toBe(false);
    expect(hidesChange(`mode=test\nkey=${KEY}\n`, "key=[REDACTED demo]\nmode=test\n")).toBe(true);
    // A line there already, twice now, is no cover for the one it replaced.
    expect(hidesChange(`x\ny\n${KEY}\n[REDACTED demo]\n`, "[REDACTED demo]\n[REDACTED demo]\nx\ny\n")).toBe(true);
    expect(hidesChange(`${KEY}\n${KEY}\na\n`, `a\n${KEY}\n${KEY}\n`)).toBe(false);
});

test("two arguments named by two secrets both show", () => {
    const OTHER = "tui-test-other-9876543210";
    registerSecret(OTHER, "demo");
    expect(redactValues({ [KEY]: "read", [OTHER]: "delete" })).toEqual({ "[REDACTED demo]": "read", "[REDACTED demo] (2)": "delete" });
    unregisterSecret(OTHER);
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

test("a registered value in a command is hidden in the terminal transcript and in the next reminder", async () => {
    const { Session } = await import("../src/agent/session");
    const { app, text } = testApp();
    app.session = Session.create(app.cwd, { persist: false });
    const notes: string[] = [];
    app.agent = { addReminder: (s: string) => notes.push(s), cwdChanged() {} };
    try {
        await app.runBashMode(`printf %s '${KEY}'`);
        hidden(text());
        expect(notes).toHaveLength(1);
        hidden(notes[0]!);
        expect(notes[0]).toContain("<bash-stdout>[REDACTED demo]</bash-stdout>");
    } finally {
        app.session.release();
    }
});
