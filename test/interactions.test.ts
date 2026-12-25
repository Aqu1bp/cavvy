// Which answers count and which requests outlive a turn.
import { expect, test } from "bun:test";
import type { Decision } from "../src/permissions/checker";
import type { AgentRun, Interaction } from "../src/server/protocol";
import type { Tool } from "../src/tools/types";
import { isolate } from "./helpers/isolate";

const iso = isolate();
const { Interactions } = await import("../src/server/interactions");
const { BashTool } = await import("../src/tools/bash");

function fixture() {
    let next = 0;
    const log: string[] = [];
    const agents = new Map<string, AgentRun>();
    let shown: Interaction[] = [];
    const asks = new Interactions({
        newId: () => String(++next),
        cwd: () => iso.home, sessionId: () => "session", busy: () => true,
        setState: ({ interactions }) => log.push((shown = interactions).map((i: Interaction) => i.id).join(",")),
        setStatus: (status) => log.push(status),
        notify() {}, changed: () => log.push("changed"), poke: () => log.push("poke"),
        tools: {
            cwd: () => iso.home, running: () => undefined, has: () => false, patch() {},
            agent: (id) => agents.get(id),
            asking: (req) => agents.get(req.agentLabel ?? ""),
            patchAgent: (id, patch) => Object.assign(agents.get(id)!, patch),
        },
        storePlan: (_, text) => text, abort() {}, clearSecrets() {},
        signIns: { recipes: () => [], machine() { throw new Error("Unexpected sign-in"); } },
    });
    const ask = (agentLabel?: string, background?: boolean) => asks.askPermission({
        tool: BashTool, input: { command: "echo test" }, title: "Run", agentLabel, background,
        decision: { behavior: "ask", dangerous: true, suggestions: ["Bash(echo:*)"] },
    });
    return { asks, ask, agents, log, shown: () => shown };
}

test("only an offered permission choice answers the request, and only once", async () => {
    const { asks, ask, log } = fixture();
    const answer = ask();
    expect(() => asks.respond("1", { kind: "permission", choice: "always" })).toThrow("That isn't one of the choices offered.");
    expect(() => asks.respond("1", { kind: "plan", approved: true })).toThrow("The answer doesn't match the request.");
    expect(log).toEqual(["1", "waiting"]);
    expect(asks.size).toBe(1);
    asks.respond("1", { kind: "permission", choice: "yes" });
    expect(await answer).toEqual({ allow: true });
    expect(log).toEqual(["1", "waiting", "", "running", "poke"]);
    expect(() => asks.respond("1", { kind: "permission", choice: "yes" })).toThrow("That request was already answered or has expired.");
    asks.dispose();
});

test("a plan can be turned down whatever mode comes with it", async () => {
    const { asks } = fixture();
    const answer = asks.approvePlan("Do it");
    const id = (asks as any).pendingList()[0]!.id;
    expect(() => asks.respond(id, { kind: "plan", approved: true, mode: "later" })).toThrow("Unknown mode");
    asks.respond(id, { kind: "plan", approved: false, feedback: "Revise this", mode: "later" });
    expect(await answer).toMatchObject({ approved: false, feedback: "Revise this" });
    asks.dispose();
});

test("a turn ending keeps a running delegated task's nested request and a background request", async () => {
    const { asks, ask, agents, log } = fixture();
    const task: AgentRun = {
        id: "task", taskId: "delegated", turnId: "turn", status: "running", startedAt: 1,
        description: "Build", agentType: "general-purpose", toolCount: 0, tokens: 0, blocks: [],
    };
    agents.set(task.id, task);
    agents.set("child", { ...task, id: "child", taskId: undefined, parentId: task.id });
    const own = ask();
    const delegated = ask("child");
    const background = ask(undefined, true);
    asks.cancelInteractions({ keepDelegated: true, keepBackground: true });
    expect(await own).toMatchObject({ allow: false, unanswered: true });
    expect(log.slice(-2)).toEqual(["2,3", "changed"]);
    expect(asks.size).toBe(2);
    task.status = "done";
    asks.cancelInteractions({ keepDelegated: true, keepBackground: true });
    expect(await delegated).toMatchObject({ allow: false, unanswered: true });
    expect(asks.size).toBe(1);
    asks.dispose();
    expect(await background).toMatchObject({ allow: false, unanswered: true });
    expect(asks.size).toBe(0);
});

test("the terminal and the window offer the same rules to keep: none that would allow far more than what's asked", async () => {
    const { Requests } = await import("../src/ui/requests");
    const { WebFetchTool } = await import("../src/tools/web-tools");
    const ask = (more: Partial<Decision>, tool: Tool<any> = BashTool, input: object = { command: "cat .env" }) => ({ tool, input, title: "Run", decision: { behavior: "ask" as const, suggestions: ["Bash(cat:*)"], ...more } });
    const inWindow = async (req: ReturnType<typeof ask>) => {
        const { asks, shown } = fixture();
        void asks.askPermission(req);
        const it = shown().find((i) => i.kind === "permission")!;
        const ids = it.kind === "permission" ? it.options.map((o) => o.id) : [];
        asks.dispose();
        return ids;
    };
    const inTerminal = async (req: ReturnType<typeof ask>) => {
        const requests = new Requests({ cwd: iso.home, toolState: { cwd: iso.home }, notifier: { async notify() {} }, schedules: { poke() {} }, renderLive() {} } as never);
        const asked = requests.askPermission(req);
        while (!requests.dialogs.length) await Bun.sleep(1);
        const dialog = requests.dialogs[0] as unknown as { o: { items: { value: string }[] }; cancel(): void };
        const ids = dialog.o.items.map((i) => i.value);
        dialog.cancel();
        await asked;
        return ids;
    };
    const cases: [string, ReturnType<typeof ask>, Awaited<ReturnType<typeof inWindow>>][] = [
        ["a plain command", ask({}), ["yes", "always"]],
        ["a command that names a sensitive file", ask({ sensitive: ".env" }), ["yes"]],
        ["a command that opens a host", ask({ listedHosts: ["example.com"] }), ["yes"]],
        ["a push to the main branch", ask({ everyTime: true }), ["yes"]],
        ["a dangerous command", ask({ dangerous: true }), ["yes"]],
        ["a web page", ask({ suggestions: ["WebFetch(domain:example.com)"] }, WebFetchTool, { url: "https://example.com" }), ["yes", "always"]],
        ["publishing, in auto", ask({ everyTime: true, suggestions: ["GitPush"] }, WebFetchTool, { url: "https://example.com" }), ["yes"]],
    ];
    for (const [what, req, offered] of cases) {
        expect(await inWindow(req), what).toEqual([...offered, "no"]);
        expect(await inTerminal(req), what).toEqual([...offered, "no"]);
    }
});

test("a workflow an agent CLI asks to run shows its script, in the window and in the terminal", async () => {
    const { Requests } = await import("../src/ui/requests");
    const tool = { name: "Workflow", category: "agent" } as unknown as Tool<any>;
    const req = { tool, input: { Script: "step one\nstep two", Description: "Two steps" }, title: "Workflow: Two steps", decision: { behavior: "ask" as const, suggestions: [] } };
    const { asks, shown } = fixture();
    void asks.askPermission(req);
    expect(shown()[0]).toMatchObject({ heading: "Run a workflow", command: "step one\nstep two", description: "Two steps" });
    asks.dispose();
    const requests = new Requests({ cwd: iso.home, toolState: { cwd: iso.home }, notifier: { async notify() {} }, schedules: { poke() {} }, renderLive() {} } as never);
    const asked = requests.askPermission(req);
    while (!requests.dialogs.length) await Bun.sleep(1);
    const dialog = requests.dialogs[0] as unknown as { o: { title: string; header: string[] }; cancel(): void };
    const said = Bun.stripANSI(dialog.o.header.join("\n"));
    expect(dialog.o.title).toBe("Run workflow");
    for (const part of ["step one", "step two", "Two steps"]) expect(said).toContain(part);
    dialog.cancel();
    await asked;
});
