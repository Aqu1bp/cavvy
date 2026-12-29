// Only used in an isolated test session. A thought streams, a steer carries
// work forward, and a tool on the previous turn starts and finishes.
import type { SessionOp, TextBlock, TodoEntry, ToolBlock, Turn } from "../../src/server/protocol";

export function steering(n: number, calls = 0) {
    const last = "reply", previous = "prev";
    const tool: ToolBlock = { id: "reading", t: "tool", name: "Read", title: "Read(src/main.ts)", input: { file_path: "src/main.ts" }, status: "running", startedAt: Date.now() };
    const todos: TodoEntry[] = [
        { content: "Collect notes", status: "completed" },
        { content: "Review notes", status: "in_progress", activeForm: "Reviewing notes" },
        { content: "Share notes", status: "pending" },
    ];
    const state = (label: string): SessionOp => ({ op: "state", patch: { busy: true, activity: { label, since: Date.now() } } });
    const history = Array.from({ length: n - 1 }, (_, i): Turn => ({
        id: i === n - 2 ? previous : "turn-" + i,
        status: "done", prompt: { text: "Question " + i },
        blocks: [{ id: "text-" + i, t: "text", text: "Reply " + i }],
    }));
    // A large run before the thought. Its summary should be stable while the last block changes.
    const reads = Array.from({ length: calls }, (_, i): ToolBlock => ({
        id: "file-" + i, t: "tool", name: "Read", title: "Read(" + i + ".ts)", input: { file_path: i + ".ts" }, status: "ok",
    }));
    const initial: Turn = { id: last, status: "running", prompt: { text: "Continue" }, blocks: [...reads, { id: "thought", t: "thinking", text: "Start" }] };
    const label = "Checking the test report";
    return {
        reset: [{ op: "reset", turns: [...history, initial] }, state("Thinking"), { op: "state", patch: { todos } }] satisfies SessionOp[],
        thought: (i: number): SessionOp[] => [{ op: "append", turnId: last, blockId: "thought", field: "text", text: "\nThinking step " + i }],
        steer: [{ op: "turn.patch", turnId: last, patch: { prompt: { text: "Continue", steered: true } } }, { op: "block.remove", turnId: last, blockId: "thought" }, state(label)] satisfies SessionOp[],
        tool: [{ op: "block", turnId: previous, block: tool }] satisfies SessionOp[],
        done: [{ op: "block.patch", turnId: previous, blockId: tool.id, patch: { status: "ok" } }] satisfies SessionOp[],
        finish: [{ op: "turn.patch", turnId: last, patch: { status: "done" } }, { op: "state", patch: { busy: false } }] satisfies SessionOp[],
        code: { t: "text", id: "syntax", text: "```cts sample\nconst tide = 7;\n```" } satisfies TextBlock,
        todos, label, last, previous,
    };
}

// Both packaged apps. Wait for each thought to reach a row before sending
// another. Measure only the callback doing the work, excluding frame waits.
export async function stream(sample: ReturnType<typeof steering>, update: (ops: SessionOp[]) => void, detail: () => string | undefined, clock: (wrap: (fn: () => void) => void) => () => void) {
    const wait = async (ready: () => boolean) => {
        const start = Date.now();
        while (!ready()) {
            if (Date.now() - start > 10_000) throw new Error("No thought on the running turn");
            await new Promise((r) => setTimeout(r, 4));
        }
    };
    update(sample.reset);
    await wait(() => detail() === "Start");
    let expected = "", ms = -1;
    const restore = clock((fn) => {
        if (!expected) return fn();
        const start = performance.now();
        fn();
        const duration = performance.now() - start;
        if (detail() === expected) { ms = duration; expected = ""; }
    });
    try {
        const samples: number[] = [];
        for (let i = 0; i < 23; i++) {
            expected = "Thinking step " + i;
            update(sample.thought(i));
            await wait(() => !expected);
            if (i >= 3) samples.push(ms);
        }
        update(sample.steer);
        return samples;
    } finally {
        restore();
    }
}

export async function windowStream(ws: WebSocket, id: string, sample: ReturnType<typeof steering>, run: typeof stream) {
    let seq = 10_000;
    // Match the wire format when the synthetic goal clears.
    const update = (ops: SessionOp[]) => {
        const event = { type: "session.ops", sessionId: id, seq: ++seq, ops };
        const data = JSON.stringify({ event }, (_, v) => v === undefined ? null : v);
        ws.dispatchEvent(new MessageEvent("message", { data }));
    };
    const layer = () => document.querySelector(".transcript .live-line .layer:not(.leaving)");
    const wait = async (label?: string) => {
        for (let i = 0; i < 500; i++) {
            if (label ? layer()?.textContent?.includes(label) : !layer()) return;
            await new Promise((r) => setTimeout(r, 10));
        }
        throw new Error("Unexpected activity after steering");
    };
    const samples = await run(sample, update, () => layer()?.querySelector(".det")?.textContent ?? undefined, (wrap) => {
        const raf = window.requestAnimationFrame;
        window.requestAnimationFrame = (cb) => raf((at) => wrap(() => cb(at)));
        return () => { window.requestAnimationFrame = raf; };
    });
    await wait(sample.label);
    if (!document.querySelector('.turn[data-turn="reply"] .tools-summary')?.textContent?.includes("Read 200 files")) throw new Error("Missing tool summary");
    const step = () => document.querySelector('.tray-main[aria-label="Steps"] .tray-text')?.textContent;
    if (step() !== "Reviewing notes") throw new Error("Missing step after steering");
    document.querySelector<HTMLButtonElement>('[aria-label="Hide the steps"]')!.click();
    if (step()) throw new Error("Step did not hide");
    update(sample.tool);
    await wait("Working");
    update(sample.done);
    await wait(sample.label);
    update(sample.finish);
    await wait();
    if (step()) throw new Error("Unchanged steps came back");
    const todos = sample.todos.map((s, i): TodoEntry => i === 1 ? { ...s, status: "completed" } : s);
    // Synthetic state on this connection only. Do not start a goal or a schedule.
    update([{ op: "state", patch: {
        todos,
        goal: { condition: "Review complete", state: "paused", judge: "model", since: Date.now(), turns: 1, tokens: 0 },
        schedules: [{ id: "job", kind: "cron", prompt: "Collect the next report", when: "Daily", due: false, paused: true, durable: true, recurring: true, runs: 0 }],
    } }]);
    for (let i = 0; i < 250 && step() !== "Share notes"; i++) await new Promise((r) => setTimeout(r, 10));
    if (step() !== "Share notes") throw new Error("Changed steps did not return");
    if (!document.querySelector(".crow-goal .crow-when")?.textContent?.includes("Paused · 1 check")) throw new Error("Missing goal status");
    if (document.querySelector(".crow-schedule .crow-when")?.textContent !== "Paused") throw new Error("Missing schedule status");
    update([{ op: "state", patch: { todos: [], goal: undefined, schedules: [] } }]);

    // An unused steer arrives while a command is in the box. It belongs
    // after the next ordinary draft, never in the command's arguments.
    const field = document.querySelector<HTMLTextAreaElement>(".composer-field textarea");
    if (!field || field.value) throw new Error("Expected an empty reply box");
    const type = (s: string) => {
        field.value = s;
        field.dispatchEvent(new Event("input", { bubbles: true }));
    };
    type("!pwd");
    ws.dispatchEvent(new MessageEvent("message", { data: JSON.stringify({ event: { type: "draft", sessionId: id, text: "Recovered note", after: true } }) }));
    await new Promise((r) => requestAnimationFrame(r));
    if (field.value !== "!pwd") throw new Error("A steer landed in a command");
    type("My message");
    for (let i = 0; i < 500 && !field.value.includes("Recovered"); i++) await new Promise((r) => setTimeout(r, 10));
    if (String(field.value) !== "My message\n\nRecovered note") throw new Error("Missing returned draft");
    type("");
    // The real worker should colour a TypeScript module without changing the code.
    update([{ op: "block", turnId: sample.last, block: sample.code }]);
    const code = () => document.querySelector('.turn[data-turn="reply"] .codeblock-body');
    for (let i = 0; i < 500 && !code()?.querySelector(".sk-keyword"); i++) await new Promise((r) => setTimeout(r, 10));
    if (code()?.querySelector(".sk-keyword")?.textContent !== "const" || code()?.textContent !== "const tide = 7;") throw new Error("Missing TypeScript sample");
    update([{ op: "block.remove", turnId: sample.last, blockId: sample.code.id }]);
    return samples;
}

// In the simulator's private core only. Closing Find after opening the
// search result starts the fixture on the same socket as the open session.
export function phoneStream(sample: ReturnType<typeof steering>, run: typeof stream) {
    const { native, phone } = globalThis as any, { wsSend, emit } = native, { call, fire } = phone;
    let socket: number, sessionId: string, seq = 10_000, detail: string | undefined;
    native.wsSend = (id: number, json: string) => {
        if (json.includes('"session.open"')) {
            const msg = JSON.parse(json);
            if (msg.method === "session.open") { socket = id; sessionId = msg.params.id; }
        }
        wsSend(id, json);
    };
    const update = (ops: SessionOp[]) => phone.socket(socket, "message", JSON.stringify({ event: { type: "session.ops", sessionId, seq: ++seq, ops } }));
    let printed = false;
    phone.call = (id: number, name: string, json: string) => {
        if (!printed && sessionId && name === "typed" && JSON.parse(json).text === "31415") {
            // In the draft test only, show a reply without sending the message.
            printed = true;
            const turn: Turn = { id: "sample", status: "done", prompt: { text: "Example" }, blocks: [sample.code] };
            setTimeout(() => update([{ op: "reset", turns: [turn] }]), 0);
        }
        if (name === "inside" && !JSON.parse(json || "{}").id && sessionId) {
            phone.call = call;
            native.emit = (key: string, text: string) => {
                emit(key, text);
                if (text.startsWith('{"id":"' + sample.last + '",')) detail = JSON.parse(text).rows.find((r: any) => r.k === "live")?.detail;
            };
            setTimeout(() => run(sample, update, () => detail, (wrap) => {
                phone.fire = (timer: number) => wrap(() => fire(timer));
                return () => { phone.fire = fire; native.emit = emit; };
            }).then((ms) => {
                // Opening Steps subscribes to the session again. End the turn
                // with an unfinished step while that sheet is on screen.
                const open = phone.open;
                phone.open = (view: string, kind: string, params: string) => {
                    open(view, kind, params);
                    if (kind !== "session" || JSON.parse(params).id !== sessionId) return;
                    phone.open = open;
                    update(sample.finish);
                };
                native.store("stream", JSON.stringify(ms));
            }), 0);
        }
        return call(id, name, json);
    };
}

export const inWindow = `(ws, id) => (${windowStream})(ws, id, (${steering})(100, 200), ${stream})`;
export const inPhone = `\n;(${phoneStream})((${steering})(100, 200), ${stream});`;

export function thoughtMs(times: number[]) {
    if (times.length !== 20 || !times.every(Number.isFinite)) throw new Error("Missing thought samples");
    return +(times.reduce((a, b) => a + b, 0) / times.length).toFixed(3);
}
