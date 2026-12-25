import { afterEach, expect, spyOn, test } from "bun:test";
import { Socket } from "./helpers/gui-socket";
import { Rpc } from "../gui/src/lib/rpc";
import { answered, answers } from "../gui/src/lib/server-answer";
import { serverMessage } from "../gui/src/lib/server-message";
import { approvalChoices, approvalQuestion } from "../gui/src/lib/approval";
import type { Interaction } from "../src/server/protocol";
import { applyOp } from "../src/server/timeline";
import { RequestAges, requestNoticeMs } from "../gui/src/lib/request-age";

test("request notices use 15s / 60s thresholds and clear only when the last slow reply arrives", () => {
    const ages = new RequestAges();
    expect(requestNoticeMs("session.send")).toBe(15_000);
    expect(requestNoticeMs("models.list")).toBe(60_000);
    expect(requestNoticeMs("projects.createWorktree")).toBe(60_000);
    ages.add(1, "settings.get", 0);
    ages.add(2, "session.send", 1000);
    ages.add(3, "models.list", 0);
    expect(ages.slow(14_999)).toBe(false);
    expect(ages.nextDelay(14_999)).toBe(1);
    expect(ages.slow(15_000)).toBe(true);
    ages.remove(1);
    expect(ages.slow(15_000)).toBe(false);
    expect(ages.slow(16_000)).toBe(true);
    ages.remove(2);
    expect(ages.slow(59_999)).toBe(false);
    expect(ages.slow(60_000)).toBe(true);
    ages.clear();
    expect(ages.slow(100_000)).toBe(false);
    expect(ages.nextDelay(100_000)).toBeUndefined();
});

const originalSocket = globalThis.WebSocket;
const originalTimeout = globalThis.setTimeout;
const originalClearTimeout = globalThis.clearTimeout;
let restoreNow: (() => void) | undefined;
let rpc: Rpc | undefined;
afterEach(() => {
    rpc?.close();
    rpc = undefined;
    globalThis.WebSocket = originalSocket;
    globalThis.setTimeout = originalTimeout;
    globalThis.clearTimeout = originalClearTimeout;
    restoreNow?.();
});

function setup() {
    let now = 0;
    let id = 0;
    const timers = new Map<number, { at: number; fn: () => void }>();
    Socket.instances = [];
    globalThis.WebSocket = Socket as unknown as typeof WebSocket;
    globalThis.setTimeout = ((fn: () => void, ms: number) => {
        timers.set(++id, { at: now + ms, fn });
        return id;
    }) as unknown as typeof setTimeout;
    globalThis.clearTimeout = ((id: number) => {
        timers.delete(id);
    }) as unknown as typeof clearTimeout;
    const spy = spyOn(performance, "now").mockImplementation(() => now);
    restoreNow = () => spy.mockRestore();
    rpc = new Rpc(async () => ({ url: "ws://test", token: "test" }));
    return {
        client: rpc,
        advance(ms: number) {
            now += ms;
            for (const [id, timer] of [...timers]) {
                if (timer.at <= now) {
                    timers.delete(id);
                    timer.fn();
                }
            }
        },
    };
}

test("slow feedback never cancels work and clears on replies, errors, and disconnect", async () => {
    const { client, advance } = setup();
    let slow = false;
    client.onSlow((v) => {
        slow = v;
    });
    await client.connect();
    const ws = Socket.instances[0]!;
    ws.open();
    const first = client.call("settings.get", {});
    advance(15_000);
    expect(slow).toBe(true);
    ws.message({ id: ws.sent[0]!.id, result: {} });
    await first;
    expect(slow).toBe(false);
    const second = client.call("settings.get", {}).catch((e) => e);
    advance(15_000);
    ws.message({ id: ws.sent[1]!.id, error: { message: "test failure" } });
    expect((await second).message).toBe("test failure");
    expect(slow).toBe(false);
    const third = client.call("session.send", { id: "session", text: "once" }).catch((e) => e);
    advance(15_000);
    expect(slow).toBe(true);
    ws.close();
    expect((await third).code).toBe("disconnected");
    expect(slow).toBe(false);
});

test("reconnect now replaces backoff and stale sockets without replaying mutations", async () => {
    const { client, advance } = setup();
    await client.connect();
    const old = Socket.instances[0]!;
    old.open();
    const sent = client.call("session.send", { id: "s", text: "once" }).catch((e) => e);
    old.close();
    await sent;
    await expect(client.call("session.send", { id: "s", text: "offline" })).rejects.toThrow("Not connected");
    client.reconnectNow();
    await Promise.resolve();
    const stale = Socket.instances[1]!;
    client.reconnectNow();
    await Promise.resolve();
    const current = Socket.instances[2]!;
    stale.open();
    expect(client.state).toBe("reconnecting");
    current.open();
    advance(100_000);
    await Promise.resolve();
    expect(Socket.instances.length).toBe(3);
    expect(current.sent).toEqual([]);
    expect(old.sent.length).toBe(1);
    expect(client.state).toBe("open");
});

test("compaction uses the long threshold regardless of activity display text", async () => {
    const { client, advance } = setup();
    let slow = false;
    client.onSlow((v) => {
        slow = v;
    });
    const heard: string[] = [];
    client.onEvent((e) => heard.push(e.type));
    await client.connect();
    const ws = Socket.instances[0]!;
    ws.open();
    const compact = client.call("session.compact", { id: "s" });
    ws.message({ event: { type: "session.ops", sessionId: "s", seq: 1, ops: [{ op: "state", patch: { activity: { label: "Compacting conversation" } } }] } });
    advance(59_999);
    expect(slow).toBe(false);
    ws.message({ event: { type: "session.ops", sessionId: "s", seq: 1, ops: [{ op: "state", patch: { activity: { label: "Reworded activity" } } }] } });
    advance(1);
    expect(slow).toBe(true);
    ws.message({ id: ws.sent[0]!.id, result: null });
    await compact;
    expect(slow).toBe(false);
    // The activity reached the window: it's the call that sets the threshold, whatever is shown.
    expect(heard).toEqual(["session.ops", "session.ops"]);
});

test("close rejects pending replies, clears feedback, and never reconnects", async () => {
    const { client, advance } = setup();
    let slow = false;
    client.onSlow((v) => {
        slow = v;
    });
    await client.connect();
    const ws = Socket.instances[0]!;
    ws.open();
    const pending = client.call("session.send", { id: "s", text: "once" }).catch((e) => e);
    advance(15_000);
    expect(slow).toBe(true);
    client.close();
    expect((await pending).code).toBe("disconnected");
    expect(slow).toBe(false);
    expect(client.state).toBe("unavailable");
    client.reconnectNow();
    advance(100_000);
    await client.connect();
    expect(Socket.instances).toHaveLength(1);
    await expect(client.call("session.send", { id: "s", text: "offline" })).rejects.toThrow("Not connected");
});

test("closing during credential lookup never opens a socket", async () => {
    setup();
    let resolve!: (value: { url: string; token: string }) => void;
    rpc = new Rpc(
        () =>
            new Promise((r) => {
                resolve = r;
            }),
    );
    const connecting = rpc.connect();
    rpc.close();
    resolve({ url: "ws://test", token: "test" });
    await connecting;
    expect(Socket.instances).toEqual([]);
});

test("reconnect during a one-time credential exchange keeps the successful result", async () => {
    setup();
    let resolve!: (value: { url: string; token: string }) => void;
    let lookups = 0;
    rpc = new Rpc(() => {
        lookups++;
        if (lookups > 1) return Promise.resolve(undefined);
        return new Promise((r) => {
            resolve = r;
        });
    });
    const states: string[] = [];
    rpc.onState((state) => states.push(state));
    const connecting = rpc.connect();
    rpc.reconnectNow();
    rpc.reconnectNow();
    expect(lookups).toBe(1);
    resolve({ url: "ws://test", token: "exchanged-once" });
    await connecting;
    expect(Socket.instances).toHaveLength(1);
    Socket.instances[0]!.open();
    expect(rpc.state).toBe("open");
    expect(states).not.toContain("unauthorized");
});


test("a window presents the same private key after reconnect, only in handshake protocols", async () => {
    setup();
    const handshakes: { url: string; protocols?: string | string[] }[] = [];
    class WindowSocket extends Socket {
        constructor(url: string, protocols?: string | string[]) {
            super();
            handshakes.push({ url, protocols });
        }
    }
    globalThis.WebSocket = WindowSocket as unknown as typeof WebSocket;
    const key = "0123456789abcdef0123456789abcdef";
    rpc = new Rpc(async () => ({ url: "ws://test/ws", token: "test-token" }), () => key);
    await rpc.connect();
    const first = Socket.instances[0]!;
    first.open();
    const list = rpc.call("terminal.list", {});
    first.message({ id: first.sent[0]!.id, result: [] });
    expect(await list).toEqual([]);
    first.close();
    rpc.reconnectNow();
    await Promise.resolve();
    const back = Socket.instances[1]!;
    back.open();
    expect(handshakes).toEqual(Array(2).fill({
        url: "ws://test/ws", protocols: ["cavvy.v1", "auth.test-token", `window.${key}`],
    }));
    expect(JSON.stringify(first.sent)).not.toContain(key);
    expect(back.sent).toEqual([]);
});

// A window on another machine whose link drops is refused the same way a stale token is: it says it's signed out only
// if the server answers.
for (const [what, answers, expected] of [["a link that's down", false, "reconnecting"], ["a server that refuses the token", true, "unauthorized"]] as const) {
    test(`refused before opening, again and again: ${what} → ${expected}`, async () => {
        const { client, advance } = setup();
        const realFetch = globalThis.fetch;
        const asked: string[] = [];
        globalThis.fetch = (async (url: string) => {
            asked.push(String(url));
            if (!answers) throw new TypeError("Failed to fetch");
            return new Response(null, { status: 200 });
        }) as unknown as typeof fetch;
        try {
            await client.connect();
            for (let i = 0; i < 4; i++) {
                Socket.instances.at(-1)!.close();
                await Promise.resolve();
                advance(20_000);
                await Promise.resolve();
            }
            for (let i = 0; i < 5; i++) await Promise.resolve();
            await new Promise((r) => queueMicrotask(() => r(undefined)));
            expect(asked).toContain("http://test/healthz");
            expect(client.state).toBe(expected);
            const tries = Socket.instances.length;
            advance(20_000);
            await Promise.resolve();
            expect(Socket.instances.length > tries).toBe(!answers);
        } finally {
            globalThis.fetch = realFetch;
        }
    });
}

test("what isn't an answer or an event is dropped, and an error always has words", () => {
    for (const raw of ["", "{", "null", "4", "[]", "{}", '{"id":"1","result":{}}', '{"event":null}', '{"event":{"sessionId":"s"}}']) expect(serverMessage(raw)).toBeUndefined();
    const event = { event: { type: "session.removed", sessionId: "s" } };
    expect(serverMessage(JSON.stringify(event))).toEqual(event as any);
    expect(serverMessage('{"id":1,"result":null}')).toEqual({ id: 1, result: null } as any);
    for (const error of [undefined, null, "No", {}, { message: 5 }]) expect(serverMessage(JSON.stringify({ id: 1, error }))).toEqual({ id: 1, error: { message: "Something went wrong." } } as any);
    expect(serverMessage('{"id":1,"error":{"message":"No","code":"busy"}}')).toEqual({ id: 1, error: { message: "No", code: "busy" } } as any);
    expect(serverMessage('{"id":1,"error":{"message":"No","code":{},"folder":7}}')).toEqual({ id: 1, error: { message: "No" } } as any);
});

// What the user is asked, with every field its card can have (Whole: one added to the protocol has to be added here).
// Each is taken as it is and without what it can go without, and refused with a text that isn't one.
type Whole<T> = { [K in keyof T]-?: K extends "diff" ? T[K] : NonNullable<T[K]> extends readonly (infer E)[] ? (E extends object ? readonly Whole<E>[] : NonNullable<T[K]>) : NonNullable<T[K]> };
type AskedAs<K extends Interaction["kind"]> = Whole<Extract<Interaction, { kind: K }>>;
const PERMISSION: AskedAs<"permission"> = {
    kind: "permission", id: "p", toolId: "t", since: 1, toolName: "Bash", category: "execute", title: "Run ls", heading: "Run a shell command", where: "here", command: "ls", description: "List", path: "a.txt", url: "https://a.com", hosts: ["a.com"], json: "{}",
    diff: { path: "a.txt", status: "added", added: 0, removed: 0, hunks: [{ oldStart: 1, oldLines: 0, newStart: 1, newLines: 1, lines: [{ t: "add", text: "a" }] }] }, preview: "p", summary: "s", dangerous: false, reason: "r", classifierReason: "c", plain: "Lists", plainLabel: "AI summary", agentLabel: "explore (codex:luna)", agentId: "a", secrets: ["A_KEY"], options: [{ id: "yes", label: "Allow once", short: "Allow" }],
};
const QUESTION: AskedAs<"question"> = { kind: "question", id: "q", toolId: "t", since: 1, nonblocking: true, question: "Tea?", options: [{ label: "Yes", description: "Black" }], multi: false, attach: true };
const PLAN: AskedAs<"plan"> = { kind: "plan", id: "l", toolId: "t", since: 1, plan: "One" };
const SECRET: AskedAs<"secret"> = { kind: "secret", id: "k", toolId: "t", since: 1, name: "A_KEY", purpose: "To test" };
const SIGNIN: AskedAs<"signin"> = {
    kind: "signin", id: "g", toolId: "t", since: 1, machine: "box", rows: [{ target: "gh", name: "GitHub", state: "in", who: "me" }], target: "gh", name: "GitHub", step: "ask", warning: "w", canToken: true, forward: 80, url: "https://a.com", site: "a.com", open: true, code: "1", expired: false,
    tokenUrl: "https://a.com", term: "$", command: "gh auth login", ran: false, canSave: true, error: "e", ended: false, busy: false, back: false,
};
const CONFIRM: AskedAs<"confirm"> = { kind: "confirm", id: "c", toolId: "t", since: 1, title: "Create it", facts: [["Size", "1 GB"]], commands: ["ls"], yes: "Create", other: "Change…", no: "Cancel", danger: false };
const CAN_GO = { permission: ["toolId", "category", "where", "command", "description", "path", "url", "hosts", "json", "diff", "preview", "summary", "reason", "classifierReason", "plain", "plainLabel", "agentLabel", "agentId", "secrets"], question: ["toolId"], plan: ["toolId"], secret: ["toolId"], signin: ["toolId", "machine", "rows", "target", "name", "warning", "url", "site", "code", "tokenUrl", "term", "command", "error"], confirm: ["toolId", "facts", "commands", "other"] };
const FULL = [PERMISSION, QUESTION, PLAN, SECRET, SIGNIN, CONFIRM];
const ASKED: unknown[] = [...FULL, ...FULL.map((i) => ({ ...i, ...Object.fromEntries(CAN_GO[i.kind].map((k) => [k, undefined])) })), { ...PERMISSION, hosts: null }, { ...QUESTION, options: [] }, { kind: "newer", id: "n" }];
/** What an entry of a list can't be, in place of `e`. */
function spoiltEntry(e: unknown): unknown[] {
    if (typeof e === "string") return [42, null];
    if (Array.isArray(e)) return [null, ["One"], ["One", 2], ["One", "Two", "Three"]];
    return [null, ...spoilt(e as object)];
}
/** Copies of `v`, each with one of its texts, lists or things made what it can't be. */
function spoilt(v: object): object[] {
    return Object.entries(v).flatMap(([k, had]): object[] => {
        const wrong = typeof had === "string" ? [42, {}] : Array.isArray(had) ? ["x", ...had.flatMap(spoiltEntry).map((e) => [e])] : typeof had === "object" ? ["x"] : [];
        return k === "kind" ? [] : wrong.map((w) => ({ ...v, [k]: w }));
    });
}
const ASKED_WRONG: object[] = [...FULL.flatMap(spoilt), ...FULL.flatMap((i) => Object.entries(i).filter(([k, v]) => typeof v !== "boolean" && typeof v !== "number" && k !== "kind" && !(CAN_GO[i.kind] as string[]).includes(k)).map(([k]) => ({ ...i, [k]: undefined })))];

test("an approval taken is one its card can draw", () => {
    for (const i of ASKED as Interaction[]) if (i.kind === "permission") expect([approvalQuestion(i), approvalQuestion({ ...i, toolName: "Fetch" }), approvalChoices(i.options)]).toBeTruthy();
    expect(ASKED_WRONG.length).toBeGreaterThan(90);
});

test("an event without what it's acted on for is dropped; a session's steps that can't be read have it read again", () => {
    const heard = (event: unknown) => serverMessage(JSON.stringify({ event })) as any;
    const ops = { type: "session.ops", sessionId: "s", seq: 4, ops: [{ op: "state", patch: {} }] };
    expect(heard(ops)).toEqual({ event: ops });
    for (const bad of [{ seq: "4" }, { seq: undefined }, { ops: undefined }, { ops: {} }, { ops: [null] }, { ops: [{}] }, { ops: [ops.ops[0], { op: "state" }] }, { ops: [{ op: "append", turnId: "t", blockId: "b", field: "text", text: null }] }, { ops: [{ op: "reset", turns: {} }] }]) expect(heard({ ...ops, ...bad })).toEqual({ event: { type: "session.reload", sessionId: "s" } });
    // Looked into: a turn or a sub-agent with nowhere to put its steps, a step that has no name.
    const turn = { id: "t", blocks: [], status: "running" };
    for (const op of [{ op: "turn", turn: { id: "t" } }, { op: "turn", turn: { ...turn, blocks: [{ t: "text" }] } }, ...[{ text: 42 }, {}, "One", { text: "One", from: "me" }, { text: "One", files: "a" }, { text: "One", images: 1, imageSizes: [42] }, { text: "One", images: 1, imageSizes: [["a", 2]] }].flatMap((prompt) => [{ op: "turn", turn: { ...turn, prompt } }, { op: "turn.patch", turnId: "t", patch: { prompt } }]), { op: "agent.patch", id: "a", patch: { prompt: { text: "One" } } }, { op: "agent", agent: { id: "a", blocks: [], report: 7 } }, { op: "block", turnId: "t", block: { id: "b" } }, { op: "reset", turns: [null] }, { op: "reset", turns: [], agents: [{ id: "a" }] }, { op: "agent", agent: { id: "a", blocks: {} } }, { op: "state", patch: { interactions: {} } }, ...["todos", "queued", "queueIds", "mcp", "shells", "secrets", "schedules"].map((k) => ({ op: "state", patch: { [k]: null } })), { op: "state", patch: { todos: [null] } }, ...ASKED_WRONG.map((i) => ({ op: "state", patch: { interactions: [i] } })), { op: "block.patch", turnId: "t", blockId: "b", patch: { summary: 7 } }, { op: "agent.block.patch", id: "a", blockId: "b", patch: { output: {} } }, { op: "block.patch", turnId: "t", blockId: "b", patch: { progress: {} } }, ...["summary", "output", "progress"].map((k) => ({ op: "block", turnId: "t", block: { t: "tool", id: "b", name: "Bash", title: "ls", status: "error", [k]: 7 } })), { op: "state", patch: { id: "x" } },
        // What it's found by, and what other steps add to, no patch changes.
        { op: "turn.patch", turnId: "t", patch: { blocks: null } }, { op: "turn.patch", turnId: "t", patch: { id: null } }, { op: "agent.patch", id: "a", patch: { blocks: [] } }, { op: "block.patch", turnId: "t", blockId: "b", patch: { t: null } }, { op: "block.patch", turnId: "t", blockId: "b", patch: { text: null } }, { op: "block.patch", turnId: "t", blockId: "b", patch: { sub: {} } }, ...[{ from: null }, { answers: [{}] }, { diff: { path: "a", hunks: [{}] } }, { diff: { path: "a", hunks: [{ lines: [{}] }] } }, { diff: { path: "a", hunks: [{ lines: [null] }] } }, { stopped: { tasks: [null] } }, { answered: { question: "Tea?" } }].map((patch) => ({ op: "block.patch", turnId: "t", blockId: "b", patch })), { op: "block.patch", turnId: "t", blockId: "b", patch: { source: null } }, { op: "block.patch", turnId: "t", blockId: "b", patch: { sub: { tools: [null] } } }, { op: "state", patch: { cwd: null } }, { op: "block", turnId: "t", block: { t: "tool", id: "b", name: "Task", title: "Task", status: "done", sub: { tools: [{ t: "tool", id: "c" }] } } }, { op: "agent.block.patch", id: "a", blockId: "b", patch: { id: "c" } },
        ...[{ t: "text" }, { t: "tool", name: "Read", title: "Read" }, { t: "notice", text: null }, { t: "shell", command: "ls" }, { t: "peer", text: "hi" }, { t: "notice", text: "", limit: {} }, { t: "notice", text: "", account: { name: 1 } }].map((b) => ({ op: "block", turnId: "t", block: { id: "b", ...b } }))]) expect(heard({ ...ops, ops: [op] })).toEqual({ event: { type: "session.reload", sessionId: "s" } });
    for (const op of [{ op: "turn", turn }, { op: "turn", turn: { ...turn, prompt: { text: "One", from: null, files: [] } } }, { op: "turn.patch", turnId: "t", patch: { prompt: { text: "", images: 2, imageSizes: [[0, 0], [640, 480]] } } }, { op: "agent.patch", id: "a", patch: { prompt: "One", report: null } }, ...ASKED.map((i) => ({ op: "state", patch: { interactions: [i] } })), { op: "block.patch", turnId: "t", blockId: "b", patch: { summary: null, output: "" } }, { op: "reset", turns: [turn], agents: null }, { op: "state", patch: { interactions: [], todos: [{ content: "One", status: "pending" }], goal: null } }, { op: "turn.patch", turnId: "t", patch: { status: "done", endedAt: null } }, { op: "block.patch", turnId: "t", blockId: "b", patch: { text: "", output: null, sub: null, diff: null, answers: [{ question: "Tea?", answer: "Yes" }] } }, { op: "block", turnId: "t", block: { t: "newer", id: "b" } }]) expect(heard({ ...ops, ops: [op] })).toEqual({ event: { ...ops, ops: [op] } });
    for (const bad of [{ ...ops, sessionId: 1 }, { type: "sessions.upsert" }, { type: "sessions.upsert", session: [] }, { type: "toast", message: {} }, { type: "limits", limits: null }, { type: "themes.changed", themes: {} }]) expect(heard(bad)).toBeUndefined();
    // Said by an older or a newer server: no more is asked of it than that, and one not known here goes on.
    for (const event of [{ type: "toast", message: "Saved" }, { type: "toString" }, { type: "new.event", x: 1 }, { ...ops, ops: [{ op: "new.op" }] }]) expect(heard(event)).toEqual({ event });
});

test("a call takes only the kind of answer it reads", async () => {
    const { client, advance } = setup();
    await client.connect();
    const ws = Socket.instances[0]!;
    ws.open();
    const list = client.call("sessions.list", {} as any);
    const other = client.call("settings.get", {});
    const opening = client.call("session.open", { id: "s" } as any);
    const nothing = client.call("session.interrupt", { id: "s" });
    ws.message({ id: ws.sent[0]!.id, result: { sessions: [] } });
    ws.message({ id: ws.sent[1]!.id, result: { theme: "dark" } });
    expect(await list.catch((e) => e.message)).toBe("Something went wrong.");
    ws.message({ id: ws.sent[2]!.id, result: null });
    ws.message({ id: ws.sent[3]!.id, result: null });
    expect(await other).toEqual({ theme: "dark" } as any);
    expect(await opening.catch((e) => e.message)).toBe("Something went wrong.");
    expect(await nothing).toBeNull();
    // Answered with neither: ended, as nothing else would, and another still waits for its own.
    const slow: boolean[] = [];
    client.onSlow((s) => slow.push(s));
    const [lost, next] = [client.call("settings.get", {}), client.call("settings.get", {})];
    advance(60_000);
    expect(slow.at(-1)).toBe(true);
    ws.message({ id: ws.sent[4]!.id });
    expect(await lost.catch((e) => e.message)).toBe("Something went wrong.");
    ws.message({ id: ws.sent[5]!.id, result: { theme: "dark" } });
    expect(await next).toEqual({ theme: "dark" } as any);
    expect(slow.at(-1)).toBe(false);
});

test("what a session is shown from is looked into before it's taken", () => {
    const state = { id: "s", cwd: "/app", interactions: [], todos: [], queued: [], queueIds: [], mcp: [], shells: [], secrets: [], schedules: [] };
    const snap = { state, turns: [{ id: "t", blocks: [{ t: "text", id: "b", text: "hi" }] }], agents: [], seq: 3, epoch: "e" };
    const opened = (r: unknown) => answers("session.open", r);
    // An older server's has no sub-agents, and what's unset travels as null.
    for (const r of [snap, { ...snap, state: { ...state, backgroundTasks: null } }, { ...snap, agents: undefined }, { ...snap, agents: null }, { resumed: true, seq: 4, ops: [] }, { resumed: true, seq: 4, ops: [{ op: "new.op" }] }]) expect(opened(r)).toBe(true);
    for (const r of [{}, { ...snap, state: {} }, { ...snap, turns: [{ id: "t" }] }, { ...snap, agents: [{}] }, { ...snap, seq: null }, { ...snap, state: { ...snap.state, interactions: 4 } }, { ...snap, state: { ...state, todos: {} } }, { ...snap, state: { ...state, todos: [null] } }, { ...snap, state: { ...state, shells: [null] } }, { ...snap, state: { ...state, backgroundTasks: [null] } }, { ...snap, state: { ...state, queued: [{}] } }, { ...snap, resumed: false }, { resumed: false, seq: 4, ops: [] }, { resumed: true, seq: 4 }, { resumed: true, seq: 4, ops: [{ op: "turn", turn: {} }] }]) expect(opened(r)).toBe(false);
    expect(["session.create", "session.fork", "cliSessions.import"].map((m) => [answers(m as never, snap), answers(m as never, {})])).toEqual([[true, false], [true, false], [true, false]]);
    expect([answers("session.turn", null), answers("session.turn", { turn: snap.turns[0], agents: [] }), answers("session.turn", { turn: snap.turns[0] }), answers("session.block", {}), answers("sessions.list", [{ id: "s", cwd: "/app" }]), answers("sessions.list", [{}])]).toEqual([true, true, false, false, true, false]);
});

test("what models, plans and servers are shown from is looked into too", () => {
    const deleted = { id: "s", title: "Old", deletedAt: 1 };
    const model = { ref: "p:m", id: "m", name: "M" };
    const good: [string, unknown][] = [
        // This computer's, and its servers' with the ones that didn't say; an older Cavvy's sent those rows alone.
        ["sessions.trash", []], ["sessions.trash", [deleted]], ["sessions.trash", { rows: [deleted], silent: ["far"] }],
        ["models.list", [{ provider: "p", models: [model] }]], ["models.list", [{ provider: "p", status: "no-key", models: [] }]],
        ["limits.get", [{ provider: "claude-code", windows: [{ id: "five_hour", label: "5-hour", usedPercent: null }] }]], ["limits.get", [{ provider: "codex" }]],
        ["served.get", [{ provider: "p", accountId: "default", model: "a", served: "b" }]], ["offers.asking", [{ sessionId: "s", lent: { offered: true, asks: [] } }]],
        ["themes.list", [{ id: "a" }]], ["fs.exists", ["/a", null]], ["fs.children", ["src/"]], ["session.turn", null], ["projects.browserMove", null], ["browser.watch", { status: "idle", tabs: [] }],
        // A list an older server leaves out is empty (below), and one that isn't always there may be missing.
        ["session.gitChanges", { files: [{ path: "a", hunks: [] }, { path: "b", hunks: [{ lines: [{ t: "new", text: "x" }] }] }], bases: ["main"], baseTokens: ["t", null] }], ["session.changes", { files: [{ path: "a", hunks: [] }] }], ["session.gitChanges", { files: [{ path: "a", hunks: [], pieces: [{ label: "Turn 1", hunks: 0 }] }] }], ["session.gitLog", { commits: [{ sha: "a1", subject: "", author: "" }] }], ["github.files", { files: [{ path: "a", hunks: [] }] }], ["session.gitChanges", { files: [], commit: null }], ["session.gitChanges", { files: [], commit: { sha: "a1", subject: "", author: "" } }], ["github.act", { moved: [1] }], ["session.archive", { archived: true, removed: false }], ["session.archive", { archived: false, ignored: ["a"], total: 1, confirm: "x" }], ["projects.removeWorktree", { removed: true }], ["git.fetch", { remote: "origin" }], ["git.branches", { local: [{ name: "a", worktree: null }], remote: [{ name: "origin/a" }] }],
        ["session.rewindCanUndo", true], ["session.rewindCanUndo", false], ["session.askSignIn", "later"], ["session.pin", null], ["peers.read", null], ["fs.search", { matches: 1, files: [{ path: "a", hits: [{ line: 1, preview: { text: "x", ranges: [[0, 1]] } }] }] }],
    ];
    const bad: [string, unknown][] = [
        ["sessions.trash", [null]], ["sessions.trash", [{ id: "s" }]], ["sessions.trash", { rows: [null], silent: [] }], ["sessions.trash", { rows: [] }], ["sessions.trash", {}],
        ["models.list", [null]], ["models.list", [{ provider: "p" }]], ["models.list", [{ provider: "p", models: [null] }]], ["models.list", [{ provider: "p", models: [{ ref: "p:m" }] }]],
        ["limits.get", [null]], ["limits.get", [{ provider: "codex", windows: [null] }]], ["served.get", [null]], ["offers.asking", [{ sessionId: "s", lent: {} }]], ["offers.session", { offered: true, asks: [ASKED_WRONG[0]] }],
        ["themes.list", [null]], ["fs.exists", {}], ["fs.exists", [1]], ["fs.children", [null]], ["fs.mentions", [{}]], ["sessions.trash", null], ["session.create", null], ["projects.browserMove", { state: {} }],
        ["browser.watch", { status: "idle" }], ["simulator.command", { status: "off", devices: [null] }], ["phones.state", {}], ["app.update.check", { changes: [null] }], ["offers.session", { offered: true }], ["servers.overview", { machines: [{ name: "far" }] }],
        ["git.branches", { local: [null], remote: [] }], ["git.branches", { local: [{}], remote: [] }], ["git.branches", { local: [], remote: [{ name: "origin/a", worktree: 7 }] }], ["fs.files", { paths: [null] }], ["session.gitChanges", { files: [], bases: [{}] }], ["session.gitChanges", { files: [{ path: "a", hunks: [], pieces: [null] }] }], ["session.gitLog", { commits: [{}] }], ["session.gitChanges", { files: [], commit: {} }], ...["session.changes", "session.gitChanges", "git.changes", "github.files"].flatMap((m) => [{ path: "a" }, { hunks: [] }, { path: "a", hunks: [{}] }, { path: "a", hunks: [{ lines: [null] }] }, { path: "a", hunks: [{ lines: [{ t: "add" }] }] }].map((f): [string, unknown] => [m, { files: [f] }])), ["session.archive", { archived: false, ignored: [null], total: 1, confirm: "x" }], ["session.archive", {}], ["session.archive", { archived: true }], ["session.archive", { archived: "false", removed: false, ignored: ["a"], total: 1, confirm: "x" }], ["projects.removeWorktree", { removed: false, total: 2, confirm: "x" }], ["projects.removeWorktree", { removed: "false", ignored: ["a"], total: 1, confirm: "x" }], ["fs.search", { matches: 1, files: [{ path: "a" }] }], ["fs.search", { matches: 1, files: [{ path: "a", hits: [{ line: 1 }] }] }], ["fs.search", { files: [] }], ["sessions.search", {}], ["github.pull", { threads: [null] }],
        ["session.rewindCanUndo", "false"], ["session.rewindCanUndo", null], ["session.askSignIn", false], ["peers.read", "x"], ["fs.files", { paths: "x" }], ["session.rewind", { files: {} }], ["projects.recent", [{ path: "/a", needsTrust: [null] }]], ["usage.summary", { limits: [{ provider: "codex", windows: [null] }] }],
    ];
    expect(good.filter(([m, r]) => !answers(m as never, r))).toEqual([]);
    expect(bad.filter(([m, r]) => answers(m as never, r))).toEqual([]);
    expect(["session.gitChanges", "fs.files", "projects.recent"].map((m) => answered(m as never, m === "projects.recent" ? [{ path: "/a" }] : { paths: null }))).toEqual([{ result: { paths: null, files: [], bases: [] } }, { result: { paths: [] } }, { result: [{ path: "/a", needsTrust: [] }] }]);
    // A search takes the good hits of a reply with bad ones: every field that's shown is there.
    const hit = { id: "s", title: "S", cwd: "/a", projectName: "a", archived: false, seg: 0, index: 1, role: "user", snippet: "words", at: 5 };
    expect(answered("sessions.search", { partial: false, hits: [null, { id: "s", at: 1 }, hit, { ...hit, at: 1e99 }, { ...hit, role: "tool" }, { ...hit, match: [0] }, { ...hit, match: [0, 2] }] })).toEqual({ result: { partial: false, hits: [hit, { ...hit, match: [0, 2] }] } });
    const heard = (event: object) => serverMessage(JSON.stringify({ event })) !== undefined;
    const limits = (l: object) => heard({ type: "limits", limits: l });
    expect([limits({ provider: "codex", windows: [{ id: "w", label: "Weekly" }] }), limits({ provider: "codex", windows: null }), limits({ provider: "codex", windows: [null] }), limits({ provider: "codex", windows: [{ id: "w" }] }), limits({ windows: [] })]).toEqual([true, true, false, false, false]);
    const machine = { name: "far", state: "connected", sessions: [{ id: "s", cwd: "/app" }] };
    expect([heard({ type: "servers.overview", machine }), heard({ type: "servers.overview", machine: { ...machine, sessions: [null] } })]).toEqual([true, false]);
    expect([heard({ type: "browser.state", sessionId: "s", state: { status: "idle", tabs: [] } }), heard({ type: "browser.state", sessionId: "s", state: { status: "idle" } })]).toEqual([true, false]);
    expect([heard({ type: "simulator.state", sessionId: "s", state: { status: "off", devices: [] } }), heard({ type: "simulator.state", sessionId: "s", state: { status: "off", devices: [null] } })]).toEqual([true, false]);
});

test("only the fields that grow are added to", () => {
    const view = { state: {}, turns: [{ id: "t", blocks: [{ t: "text", id: "b", text: "a" }] }], agents: [] } as any;
    applyOp(view, { op: "append", turnId: "t", blockId: "b", field: "id", text: "x" } as never);
    applyOp(view, { op: "append", turnId: "t", blockId: "b", field: "text", text: "b" });
    expect(view.turns[0].blocks).toEqual([{ t: "text", id: "b", text: "ab" }]);
});
