// Session rules the GUI's state decides, through the real functions in gui/src/state (compiled from their source,
// the app around them stood in for): when a session can't commit or publish, when a switch of model waits, what a
// fork starts from, and which sessions a restart leaves unread.
import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { libImports } from "./helpers/gui-imports";

const SKIP = ["../lib/platform", "../lib/clock"];
/** A function of a GUI module, compiled from its source with `scope` (and the module's own lib imports) around it. */
async function fnFrom<T>(path: string, name: string, scope: Record<string, unknown>): Promise<T> {
    const file = new URL(`../gui/src/${path}`, import.meta.url);
    const source = readFileSync(file, "utf8");
    const start = source.search(new RegExp(`^(?:export )?(?:async )?function ${name}\\b`, "m"));
    if (start < 0) throw new Error(`No ${name} in ${path}`);
    const ts = source.slice(start, source.indexOf("\n}\n", start) + 2).replace(/^export /, "");
    const js = new Bun.Transpiler({ loader: "ts" }).transformSync(ts);
    const all = { ...(await libImports(file, SKIP)), ...scope };
    return new Function(...Object.keys(all), `${js}\nreturn ${name};`)(...Object.values(all));
}

const idle = { label: "Compacting while idle", since: 0, idle: true };
const WAIT = "Wait for the session's responses, questions, shells, and tasks to finish before committing.";
const TRUST = "Trust this folder before committing: Git runs the repository's hooks.";

test("committing waits for the session's work, an idle compaction aside, and needs a trusted folder", async () => {
    const commitUnavailable = await fnFrom<(h: unknown) => string | undefined>("state/changes.ts", "commitUnavailable", {});
    const handle = (state: object = {}, agents: object[] = []) => ({ view: { state: { busy: false, queued: [], interactions: [], shells: [], trusted: true, ...state }, agents } });
    expect(commitUnavailable(undefined)).toBe("This session is no longer open.");
    expect(commitUnavailable(handle())).toBeUndefined();
    expect(commitUnavailable(handle({ busy: true }))).toBe(WAIT);
    expect(commitUnavailable(handle({ busy: true, activity: { label: "Thinking", since: 0 } }))).toBe(WAIT);
    expect(commitUnavailable(handle({ busy: true, activity: idle }))).toBeUndefined();
    expect(commitUnavailable(handle({ busy: false, activity: idle }))).toBeUndefined();
    expect(commitUnavailable(handle({ queued: [{}] }))).toBe(WAIT);
    expect(commitUnavailable(handle({ interactions: [{}] }))).toBe(WAIT);
    expect(commitUnavailable(handle({ shells: [{ running: true }] }))).toBe(WAIT);
    expect(commitUnavailable(handle({ shells: [{ running: true, monitor: true }, { running: false }] }))).toBeUndefined();
    expect(commitUnavailable(handle({}, [{ status: "running" }]))).toBe(WAIT);
    expect(commitUnavailable(handle({}, [{ status: "waiting" }]))).toBe(WAIT);
    expect(commitUnavailable(handle({}, [{ status: "running", replayed: true }, { status: "done" }]))).toBeUndefined();
    expect(commitUnavailable(handle({ trusted: false }))).toBe(TRUST);
    expect(commitUnavailable(handle({ trusted: false, busy: true }))).toBe(WAIT);
});

test("a switch of model waits for the reply, not for an idle compaction", async () => {
    const toasts: unknown[][] = [], calls: unknown[] = [];
    let state: object | undefined;
    const setModel = await fnFrom<(ref: string, id?: string, persist?: boolean) => Promise<void>>("state/actions.ts", "setModel", {
        app: { activeId: "s1", settings: {} }, handleFor: () => (state ? { view: { state } } : undefined), toast: (...a: unknown[]) => void toasts.push(a),
        rpc: { call: async (method: string, params: unknown) => void calls.push([method, params]) }, updateHomeSettings: async () => true, setApp() {}, reportError(e: unknown) { throw e; },
    });
    for (const s of [{ busy: true }, { busy: true, activity: { label: "Thinking", since: 0 } }, { busy: true, activity: idle }, { busy: false }, undefined]) {
        toasts.length = 0; calls.length = 0; state = s;
        await setModel("a:m", "s1");
        expect([toasts, calls]).toEqual(s?.busy && !(s as { activity?: { idle?: boolean } }).activity?.idle
            ? [[["Switch models after this reply", "warn"]], []]
            : [[], [["session.setModel", { id: "s1", ref: "a:m", persist: true }]]]);
    }
});

test("a fork starts from the latest finished turn with a prompt, else says there's nothing to fork", async () => {
    const forks: unknown[] = [], toasts: unknown[][] = [];
    let turns: object[] = [];
    const fork = await fnFrom<(id: string, at?: object) => Promise<void>>("state/actions.ts", "fork", {
        handleFor: () => ({ view: { turns } }), toast: (...a: unknown[]) => void toasts.push(a), reportError(e: unknown) { throw e; },
        forkSession: async (_id: string, at: unknown) => (forks.push(at), { view: { state: { title: "Copy" } } }),
    });
    const p = (index: number, text: string) => ({ prompt: { index, text } });
    const cases: [object[], unknown][] = [
        [[{ id: "a", status: "done", ...p(0, "one") }, { id: "b", status: "done", ...p(2, "two") }], { index: 2, text: "two", turn: "b" }],
        // A running turn isn't finished; one without a prompt goes to the prompt it answers.
        [[{ id: "a", status: "done", ...p(0, "one") }, { id: "b", status: "running", ...p(2, "two") }], { index: 0, text: "one", turn: "a" }],
        [[{ id: "a", status: "done", ...p(0, "one") }, { id: "b", status: "done" }], { index: 0, text: "one", turn: "a" }],
        // Imported: its place in the history. Archived: not one to fork from, so the one before it.
        [[{ id: "a", status: "done", imported: true, prompt: { text: "old" }, pos: { index: 4 } }], { index: 4, text: "old", turn: "a" }],
        [[{ id: "a", status: "done", ...p(0, "one") }, { id: "b", status: "done", archived: true, ...p(2, "two") }], { index: 0, text: "one", turn: "a" }],
        [[{ id: "a", status: "done", archived: true, ...p(0, "one") }], undefined],
        [[{ id: "a", status: "running", ...p(0, "one") }], undefined],
        [[], undefined],
    ];
    for (const [t, at] of cases) {
        forks.length = 0; toasts.length = 0; turns = t;
        await fork("s1");
        expect(forks).toEqual(at ? [at] : []);
        expect(toasts).toEqual(at ? [["Forked into “Copy”", "success"]] : [["Nothing to fork yet", "warn"]]);
    }
    // Asked for a turn: that one.
    forks.length = 0; turns = [];
    await fork("s1", { index: 9, text: "x", turn: "t" });
    expect(forks).toEqual([{ index: 9, text: "x", turn: "t" }]);
});

test("a session a restart stopped mid-work comes back unread, unless it's open or already unread", async () => {
    const marks: [string, number][] = [];
    const app = { activeId: "open", sessions: [] as object[], seen: {} as Record<string, number | undefined> };
    const noteStopped = await fnFrom<(next: object[]) => void>("state/app.ts", "noteStopped", { app, markSeen: (id: string, at: number) => void marks.push([id, at]) });
    const row = (id: string, o: object = {}) => ({ id, status: "idle", stopped: true, updatedAt: 10_000, ...o });
    app.sessions = [row("a", { status: "running" }), row("b", { status: "waiting" }), row("c", { status: "idle" }), row("d", { status: "running" }), row("e", { status: "running" }), row("open", { status: "running" }), row("f", { status: "running" }), row("g", { status: "running" })];
    app.seen = { b: 8_500, d: 8_499, e: 9_000 };
    noteStopped([row("a"), row("b"), row("c"), row("d"), row("e"), row("open"), row("f", { stopped: false }), row("g", { status: "error" }), row("new")]);
    // a: never seen; b and e: seen within 1.5s of its last change, so read; d: already unread (seen before that).
    expect(marks).toEqual([["a", 8_499], ["b", 8_499], ["e", 8_499]]);
    marks.length = 0;
    noteStopped([]);
    expect(marks).toEqual([]);
});
