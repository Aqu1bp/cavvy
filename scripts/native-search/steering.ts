// Only used in an isolated test session. A thought streams, a steer carries
// work forward, and a tool on the previous turn starts and finishes.
import type { SessionOp, ToolBlock, Turn } from "../../src/server/protocol";

export function steering(n: number, calls = 0) {
    const last = "reply", previous = "prev";
    const tool: ToolBlock = { id: "reading", t: "tool", name: "Read", title: "Read(src/main.ts)", input: { file_path: "src/main.ts" }, status: "running", startedAt: Date.now() };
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
        reset: [{ op: "reset", turns: [...history, initial] }, state("Thinking")] satisfies SessionOp[],
        thought: (i: number): SessionOp[] => [{ op: "append", turnId: last, blockId: "thought", field: "text", text: "\nThinking step " + i }],
        steer: [{ op: "turn.patch", turnId: last, patch: { prompt: { text: "Continue", steered: true } } }, { op: "block.remove", turnId: last, blockId: "thought" }, state(label)] satisfies SessionOp[],
        tool: [{ op: "block", turnId: previous, block: tool }] satisfies SessionOp[],
        done: [{ op: "block.patch", turnId: previous, blockId: tool.id, patch: { status: "ok" } }] satisfies SessionOp[],
        finish: [{ op: "turn.patch", turnId: last, patch: { status: "done" } }, { op: "state", patch: { busy: false } }] satisfies SessionOp[],
        label, last, previous,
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
    const update = (ops: SessionOp[]) => ws.dispatchEvent(new MessageEvent("message", { data: JSON.stringify({ event: { type: "session.ops", sessionId: id, seq: ++seq, ops } }) }));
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
    update(sample.tool);
    await wait("Working");
    update(sample.done);
    await wait(sample.label);
    update(sample.finish);
    await wait();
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
    phone.call = (id: number, name: string, json: string) => {
        if (name === "inside" && !JSON.parse(json || "{}").id && sessionId) {
            phone.call = call;
            native.emit = (key: string, text: string) => {
                emit(key, text);
                if (text.startsWith('{"id":"' + sample.last + '",')) detail = JSON.parse(text).rows.find((r: any) => r.k === "live")?.detail;
            };
            setTimeout(() => run(sample, update, () => detail, (wrap) => {
                phone.fire = (timer: number) => wrap(() => fire(timer));
                return () => { phone.fire = fire; native.emit = emit; };
            }).then((ms) => native.store("stream", JSON.stringify(ms))), 0);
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
