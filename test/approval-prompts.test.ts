// The two interactive hosts must offer the same lifetime for an approval.
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { afterAll, expect, test } from "bun:test";
import { isolate, tempDir } from "./helpers/isolate";

const iso = isolate();
const { Session } = await import("../src/agent/session");
const { paths } = await import("../src/config/paths");
const { App } = await import("../src/ui/app");
const { stripAnsi } = await import("../src/ui/ansi");
const { BashTool } = await import("../src/tools/bash");
const { PermissionChecker } = await import("../src/permissions/checker");
const { permissionPrompt } = await import("../src/permissions/approval");
const { registerFreshSecret, forgetFreshSecret } = await import("../src/util/redact");
afterAll(() => iso.cleanup());

async function dialog(req: object, choice?: string) {
    const app = new App({ cwd: tempDir(), trusted: true, mode: "default", allowBypass: false, startupNotes: [] }) as any;
    app.notifier.notify = async () => {};
    let ids: string[] = [];
    let text = "";
    app.showDialog = async (d: any) => {
        ids = d.o.items.map((i: any) => i.value);
        text = stripAnsi(d.render(120).join("\n"));
        return choice;
    };
    const answer = await app.askPermission({ title: "Action", decision: { behavior: "ask" }, ...req });
    return { ids, text, answer };
}

test("the terminal never offers a lasting command rule for a push that asks every time", async () => {
    const cwd = tempDir();
    const checker = new PermissionChecker(() => ({}) as any, cwd, () => "seatbelt");
    const input = { command: "git push origin HEAD:main" };
    const decision = checker.withGrant(BashTool, input, checker.check(BashTool, input, "auto", cwd), cwd);
    expect(decision.everyTime).toBe(true);
    expect(decision.suggestions?.length).toBeGreaterThan(0);
    const prompt = await dialog({ tool: BashTool, input, decision }, "session");
    expect(prompt.ids).toEqual(["yes", "session", "no"]);
    expect(prompt.answer).toEqual({ allow: true, grant: true });
});

test("a grant for a file or a host cannot be widened to every invocation in the terminal", async () => {
    for (const extra of [
        { sensitive: ".env", grant: { label: ".env", paths: ["/p/.env"] } },
        { listedHosts: ["example.com"], grant: { label: "example.com", hosts: ["example.com"] } },
    ]) {
        const decision = { behavior: "ask", suggestions: ["Bash(cp:*)"], ...extra };
        const prompt = await dialog({ tool: BashTool, input: { command: "cp .env sample" }, decision }, "always");
        expect(prompt.ids).toEqual(["yes", "session", "no"]);
        expect(prompt.answer.allow).toBe(false);
    }
});

test("the terminal shows the actual workflow or session message before deciding", async () => {
    for (const req of [
        { tool: { name: "Workflow", category: "meta" }, input: { Script: "echo safely" } },
        { tool: { name: "SendToSession", category: "meta" }, input: {}, preview: { summary: "Send to another session", body: "echo safely" } },
        { tool: { name: "StartSession", category: "meta" }, input: {}, preview: { summary: "Start another session", body: "echo safely" } },
    ]) {
        const p = await dialog(req);
        expect(p.text).toContain("echo safely");
        expect(p.answer).toEqual({ allow: false });
    }
});


test("the actual choice determines scope, including an edit next to another session's folder", () => {
    const cwd = tempDir();
    const ask = (name: string, category: string, rule: string) => permissionPrompt({
        tool: { name, category } as any,
        input: { file_path: "/other/note.txt" },
        title: name,
        decision: { behavior: "ask", suggestions: [rule] },
    }, cwd, cwd);
    for (const [name, category] of [["Edit", "edit"], ["Read", "read"]] as const) {
        const rule = `${name}(/other/**)`;
        const a = ask(name, category, rule);
        expect(a.details.options.map((o) => o.id)).toEqual(["yes", "always", "no"]);
        expect(a.answer("yes")).toEqual({ allow: true });
        expect(a.answer("always")).toEqual({ allow: true, rules: [rule], scope: "session" });
        expect(a.answer("session-edits").allow).toBe(false);
    }
    expect(ask("Bash", "execute", "Bash(cp:*)").answer("always")).toEqual({ allow: true, rules: ["Bash(cp:*)"], scope: "local" });
});

test("the user can deny with feedback, leave unanswered or allow edits until a request is withdrawn", () => {
    const cwd = tempDir();
    const ac = new AbortController();
    const a = permissionPrompt({
        tool: { name: "Write", category: "edit" } as any, input: { file_path: "new.txt" },
        title: "Write", decision: { behavior: "ask", offerAcceptEdits: true }, signal: ac.signal,
    }, cwd, cwd);
    expect(a.details.heading).toBe("Create a file");
    expect(a.answer("no", "  try later  ")).toEqual({ allow: false, feedback: "try later" });
    expect(a.answer("no", "  ")).toEqual({ allow: false });
    expect(a.answer(undefined)).toEqual({ allow: false, unanswered: true });
    expect(a.answer("session-edits")).toEqual({ allow: true, setMode: "acceptEdits" });
    ac.abort();
    for (const choice of ["session-edits", "always", "session", "yes", undefined] as const) {
        expect(a.answer(choice)).toEqual({ allow: false });
    }
});

test("redact approval text before encoding JSON, without changing which rule an answer remembers", () => {
    const cwd = tempDir();
    const fake = 'test"a-value-with-quotes';
    registerFreshSecret(fake, "SAMPLE");
    try {
        const forTool = (name: string, category: string, input: object, suggestions: string[] = []) => permissionPrompt({
            tool: { name, category } as any, title: fake, input, agentLabel: fake, summary: fake, classifierReason: fake,
            decision: { behavior: "ask", reason: fake, suggestions, sandbox: true },
        }, cwd, cwd);
        const rule = `Read(/${fake}/**)`;
        const read = forTool("Read", "read", { file_path: fake }, [rule]);
        expect(read.answer("always").rules).toEqual([rule]);
        const mcp = forTool("mcp__demo__print", "mcp", { [fake]: fake });
        expect(JSON.parse(mcp.details.json!)).toEqual({ "[REDACTED SAMPLE]": "[REDACTED SAMPLE]" });
        for (const a of [mcp, read, forTool("Bash", "execute", { command: fake, allowedHosts: [fake] }), forTool("BrowserNavigate", "meta", { url: fake })]) {
            expect(JSON.stringify(a.details)).not.toContain("a-value-with-quotes");
            expect(a.details.title).toBe("[REDACTED SAMPLE]");
        }
    } finally {
        forgetFreshSecret(fake);
    }
});

test("the terminal and saved history distinguish a decline from output quoting a refusal", async () => {
    const { resultPatch } = await import("../src/server/history");
    const app = new App({ cwd: tempDir(), trusted: true, mode: "default", allowBypass: false, startupNotes: [] }) as any;
    const call = { type: "tool_call", id: "read", name: "Read", input: {} };
    const quoted = "The user declined this tool call.";
    for (const [result, status] of [
        [{ content: quoted }, "ok"],
        [{ content: quoted, isError: true }, "denied"],
        [{ content: "The user declined the sampling request", isError: true }, "denied"],
        [{ content: "The user declined to comment", isError: true }, "error"],
        [{ content: "The command was cancelled.", isError: true }, "error"],
        [{ content: "The command was cancelled.", isError: true, declined: true }, "denied"],
    ] as const) {
        let text = "";
        app.screen.print = (render: (cols: number) => string[]) => { text = stripAnsi(render(110).join("\\n")); };
        app.printToolResult(call, result, 0);
        expect(text).toContain(status === "denied" ? "Declined by user" : result.content);
        expect(resultPatch(result).status).toBe(status);
        expect(resultPatch(result, false, quoted).status).toBe(status);
    }
});

function withAgent(folder: string) {
    const app = new App({ cwd: folder, trusted: true, mode: "default", allowBypass: false, startupNotes: [] });
    app.session = Session.create(folder, { persist: false });
    app.client = { listModels: async () => [], stream: async () => { throw new Error("unexpected turn"); } };
    app.model = { provider: "test", id: "one" };
    app.makeAgent();
    return app;
}

test("an agent remembers the chosen model and saves the rules of one approval together in the original project", async () => {
    const folder = tempDir();
    const app = withAgent(folder);
    const file = paths.localSettings(folder);
    const other = tempDir();
    const first = "Bash(touch:*)", second = "Bash(cp:*)";
    try {
        expect(app.session.model).toBe("test:one");
        app.model = { provider: "test", id: "two" };
        app.makeAgent();
        expect(app.session.model).toBe("test:one");
        app.toolState.cwd = other;
        const save = app.agent!.options.host.saveRules!;
        save([first, second, first], "local");
        expect(JSON.parse(readFileSync(file, "utf8"))).toEqual({ permissions: { allow: [first, second] } });
        expect(app.settings.permissions?.allow).toEqual([first, second]);
        expect(await Bun.file(paths.localSettings(other)).exists()).toBe(false);
        expect(await Bun.file(paths.projectSettings(folder)).exists()).toBe(false);
    } finally {
        await app.agent?.dispose();
        app.session.release();
    }
});

test("a failed rule save reports the session-only grant, hides sensitive paths and leaves the file intact", async () => {
    const secret = "approval-example-folder";
    const folder = join(tempDir(), secret);
    const file = paths.localSettings(folder);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, JSON.stringify({ permissions: { deny: ["WebFetch"] } }));
    const app = withAgent(folder);
    const warnings: string[] = [];
    app.notice = (text) => { warnings.push(text); };
    expect(app.settings.permissions?.deny).toContain("WebFetch");
    const broken = '{"unrelated":';
    writeFileSync(file, broken);
    registerFreshSecret(secret, "example");
    try {
        const rule = "Bash(touch:*)";
        app.checker.sessionAllow.push(rule);
        app.agent!.options.host.saveRules!([rule], "local");
        expect(readFileSync(file, "utf8")).toBe(broken);
        expect(warnings.join(" ")).toContain("Allowed for this session only");
        expect(warnings.join(" ")).not.toContain(secret);
        expect(app.checker.sessionAllow).toContain(rule);
        expect(app.settings.permissions?.deny).toContain("WebFetch");
    } finally {
        forgetFreshSecret(secret);
        await app.agent?.dispose();
        app.session.release();
    }
});
