import { describe, expect, test } from "bun:test";
import { isolate } from "./helpers/isolate";

isolate();

const { ApiTurn } = await import("../src/agent/api-turn");
const { AskedNotes } = await import("../src/agent/asked-notes");
const { BackendAsks } = await import("../src/agent/backend-asks");
import type { ApiTurnHost } from "../src/agent/api-turn";
import type { AssistantMessage, Message } from "../src/providers/types";

const says = (text: string, more: Partial<AssistantMessage> = {}): AssistantMessage => ({ role: "assistant", content: [{ type: "text", text }], stopReason: "end_turn", ...more }) as AssistantMessage;
const calls = (id: string, more: Partial<AssistantMessage> = {}): AssistantMessage => ({ role: "assistant", content: [{ type: "tool_call", id, name: "Bash", input: { command: "ls" } }], stopReason: "tool_use", ...more }) as AssistantMessage;

/** A turn with a model that gives `answers` in order (an Error is thrown), and what became of it. */
function turn(answers: (AssistantMessage | Error | (() => AssistantMessage))[], o: { maxTurns?: number; stopHook?: (n: number) => string | undefined; steer?: string[][]; signal?: AbortSignal; denied?: boolean; onTools?: () => void } = {}) {
    const messages: Message[] = [{ role: "user", content: [{ type: "text", text: "go" }], meta: { kind: "prompt" } } as Message];
    const notices: string[] = [];
    const ends: string[] = [];
    let requests = 0;
    let hooked = 0;
    const ran: string[] = [];
    let refusing: Message[] | undefined;
    const host = {
        o: { maxTurns: o.maxTurns },
        model: { provider: "test", id: "m", name: "Model" },
        cutOff: false,
        sentAt: 0,
        session: {
            messages,
            get lastMessage() {
                return messages.at(-1);
            },
            push: (m: Message) => (messages.push(m), m),
            reportsStored() {},
            refuseImages: (list: Message[], model: string) => notices.push(`refused ${list.length} for ${model}`),
        },
        callModel: async () => {
            const a = answers[requests++];
            if (!a) throw new Error("asked once too often");
            if (a instanceof Error) throw a;
            return typeof a === "function" ? a() : a;
        },
        emit: (e: any) => {
            if (e.type === "notice") notices.push(e.message);
            if (e.type === "turn_end") ends.push(e.reason);
        },
        leaveImagesOut: (_model: string, list: Message[]) => (refusing = list),
        imagesStayOut: () => (refusing = undefined),
        forgetRefusal: () => (refusing = undefined),
        endNotice: (_level: string, message: string) => notices.push(message),
        interrupted: () => (ends.push("aborted"), "aborted"),
        lastAssistantText: () => "last",
        takeWakes: () => undefined,
        drainSteering: async () => ({ texts: o.steer?.shift() ?? [], context: [], attachments: [] }),
        checkpoint: async (_p: string, _s: boolean, record: (n?: number) => void) => record(7),
        hooks: {
            settings: () => ({ hooks: o.stopHook ? { Stop: [{}] } : {} }),
            run: async () => ({ blocked: o.stopHook!(hooked++) }),
            takeToolContext: () => [],
            tellWithResults() {},
            stoppedByHook: () => "blocked",
        },
        context: { shouldAutoCompact: () => false, recordUsage() {}, noteCache() {}, compact: async () => false },
        calls: {
            executeTools: async (list: { id: string }[]) => {
                ran.push(...list.map((c) => c.id));
                o.onTools?.();
                return { results: list.map((c) => ({ type: "tool_result", toolCallId: c.id, toolName: "Bash", content: "ok" })), denied: Boolean(o.denied) };
            },
            lateDiagnostics: () => undefined,
        },
        subagents: { takeTaskResults: () => [], noteRunningTasks() {} },
    };
    const run = new ApiTurn(host as unknown as ApiTurnHost, o.signal ?? new AbortController().signal).run();
    return { run, messages, notices, ends, ran, requests: () => requests, hooked: () => hooked };
}

const kinds = (list: Message[]) => list.map((m) => (m.role === "user" ? m.meta?.kind : "assistant"));

describe("a turn of an API model", () => {
    test("runs the calls, gives their results back, and ends with the answer", async () => {
        const t = turn([calls("a"), says("done")]);
        expect(await t.run).toBe("done");
        expect(t.ran).toEqual(["a"]);
        expect(kinds(t.messages)).toEqual(["prompt", "assistant", "tool_results", "assistant"]);
        expect(t.ends).toEqual(["done"]);
    });

    test("stops at the most rounds it may take, and says so", async () => {
        const t = turn([calls("a"), calls("b"), says("never")], { maxTurns: 2 });
        expect(await t.run).toBe("max_turns");
        expect(t.requests()).toBe(2);
        expect(t.notices).toEqual(["Stopped after 2 model turns (max turns)."]);
    });

    test("a call cut off at the output limit is answered but never run; the third in a row ends the turn", async () => {
        const cut = { stopReason: "max_tokens" as const };
        const t = turn([calls("a", cut), calls("b", cut), calls("c", cut)]);
        expect(await t.run).toBe("error");
        expect(t.ran).toEqual([]);
        // Each call has its result: the history stays one a provider accepts.
        expect(kinds(t.messages)).toEqual(["prompt", "assistant", "tool_results", "assistant", "tool_results", "assistant", "tool_results"]);
        const again = turn([calls("a", cut), calls("b", cut), calls("ok"), calls("c", cut), says("done")]);
        expect(await again.run).toBe("done");
        expect(again.ran).toEqual(["ok"]);
    });

    test("an answer cut off is asked to go on, three times at most", async () => {
        const cut = () => says("part", { stopReason: "max_tokens" });
        const t = turn([cut(), cut(), cut(), cut()]);
        expect(await t.run).toBe("done");
        expect(kinds(t.messages).filter((k) => k === "continuation")).toHaveLength(3);
        expect(t.notices).toEqual(["Response was cut off at the output token limit."]);
    });

    test("a Stop hook can keep it going three times, not a fourth", async () => {
        const t = turn([says("1"), says("2"), says("3"), says("4")], { stopHook: () => "more" });
        expect(await t.run).toBe("done");
        expect(t.requests()).toBe(4);
        expect(t.hooked()).toBe(3);
    });

    test("a message sent as it finishes is answered in the same turn; one sent during its calls goes with their results", async () => {
        const late = turn([says("done"), says("and that")], { steer: [["one more"]] });
        expect(await late.run).toBe("done");
        expect(kinds(late.messages)).toEqual(["prompt", "assistant", "prompt", "assistant"]);
        const during = turn([calls("a"), says("done")], { steer: [["look here"]] });
        expect(await during.run).toBe("done");
        const results = during.messages[2]!;
        expect(results.role === "user" && results.meta).toEqual({ kind: "tool_results", checkpoint: 7 });
        expect(JSON.stringify(results.content)).toContain("look here");
    });

    test("stopped while its calls ran: their results are kept with the stop, and the model isn't asked again", async () => {
        const stop = new AbortController();
        const t = turn([calls("a"), says("never")], { signal: stop.signal, onTools: () => stop.abort() });
        expect(await t.run).toBe("aborted");
        expect(t.requests()).toBe(1);
        expect(JSON.stringify(t.messages.at(-1)!.content)).toContain("interrupted by user");
    });

    test("a call the user said no to ends the turn", async () => {
        const t = turn([calls("a"), says("never")], { denied: true });
        expect(await t.run).toBe("denied");
        expect(t.requests()).toBe(1);
    });

    test("a failed request ends it with the error; an empty answer isn't passed off as one", async () => {
        const failed = turn([new Error("no such model")]);
        expect(await failed.run).toBe("error");
        expect(failed.notices).toEqual(["no such model"]);
        const empty = turn([says("")]);
        expect(await empty.run).toBe("done");
        expect(empty.notices[0]).toContain("Model sent back an empty response");
    });
});

describe("what a CLI asked, in the history", () => {
    const note = (text: string) => ({ role: "user", content: [{ type: "text", text }] }) as any;
    const notes = (running: boolean) => {
        const pushed: string[] = [];
        const host = { running, cutOff: false, o: { host: {} }, session: { push: (m: any) => pushed.push(m.content[0].text) } };
        return { host, pushed, asked: new AskedNotes(host as any) };
    };

    test("written at once in the turn it was asked in, and from background work once no other turn runs", () => {
        const { host, pushed, asked } = notes(true);
        asked.noteAsked(note("own"), () => true);
        asked.noteAsked(note("background"), () => false);
        expect(pushed).toEqual(["own"]);
        host.running = false;
        asked.placeAsked();
        expect(pushed).toEqual(["own", "background"]);
    });

    test("waits while something holds the history, even when that fails; two holds count", async () => {
        const { pushed, asked } = notes(false);
        let release!: () => void;
        const outer = asked.holdingAsked(() => new Promise<void>((r) => (release = r)));
        const inner = asked.holdingAsked(async () => {
            asked.noteAsked(note("meanwhile"), () => true);
            throw new Error("failed");
        });
        await expect(inner).rejects.toThrow("failed");
        expect(pushed).toEqual([]);
        release();
        await outer;
        expect(pushed).toEqual(["meanwhile"]);
    });

    test("a session let go of writes what still waits; one cut off adds nothing by itself", () => {
        const { host, pushed, asked } = notes(true);
        host.cutOff = true;
        asked.noteAsked(note("late"), () => true);
        expect(pushed).toEqual([]);
        asked.placeAsked(true);
        expect(pushed).toEqual(["late"]);
    });
});

describe("a CLI's questions", () => {
    const setup = (answer: { allow: boolean; stop?: boolean }, ui: Record<string, unknown> = {}) => {
        const noted: any[] = [];
        const turnStop = new AbortController();
        const session = new AbortController();
        let over = false;
        const host = { asks: { backendPermission: async () => answer }, lifetime: session, asked: { noteAsked: (m: any) => noted.push(m) }, o: { host: { ui } }, runningCliTasks: () => [] };
        const asks = new BackendAsks(host as any, { provider: "codex", name: "Codex", signal: turnStop.signal, over: () => over });
        return { asks, noted, turnStop, session, end: () => (over = true) };
    };

    test("a no with stop declines the turn, unless it was a sub-agent's, withdrawn, or the turn was stopped", async () => {
        const no = { allow: false, stop: true };
        const plain = setup(no);
        await plain.asks.cards().permission({} as any);
        expect(plain.asks.declined).toBe(true);
        const sub = setup(no);
        await sub.asks.cards().permission({ agentLabel: "helper" } as any);
        expect(sub.asks.declined).toBeFalsy();
        const withdrawn = setup(no);
        await withdrawn.asks.cards().permission({ signal: AbortSignal.abort() } as any);
        expect(withdrawn.asks.declined).toBeFalsy();
        const stopped = setup(no);
        stopped.turnStop.abort();
        await stopped.asks.cards().permission({} as any);
        expect(stopped.asks.declined).toBeFalsy();
    });

    test("once its turn is over, only the session's end ends a question", () => {
        const s = setup({ allow: true });
        s.end();
        s.turnStop.abort();
        expect(s.asks.signal().aborted).toBe(false);
        s.session.abort();
        expect(s.asks.signal().aborted).toBe(true);
    });

    test("one of two questions answered, then closed: the CLI gets no answer, the history has the one that was given", async () => {
        const replies = [["blue"], undefined];
        const s = setup({ allow: true }, { askQuestion: async () => replies.shift() });
        const q = (question: string) => ({ question, options: [], attach: true });
        expect(await s.asks.cards().askQuestions([q("Colour?"), q("Size?")] as any)).toBeUndefined();
        expect(s.noted).toHaveLength(1);
        expect(JSON.stringify(s.noted[0])).toContain("blue");
    });

    test("with nobody to ask, a plan isn't approved", async () => {
        const s = setup({ allow: true });
        expect((await s.asks.cards().approvePlan("plan")).approved).toBe(false);
        expect(s.noted).toEqual([]);
    });
});
