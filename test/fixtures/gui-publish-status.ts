// Real Solid updates. Only the clock, connection, GitHub and dialog are substitutes.
import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { createSignal } from "../../gui/node_modules/solid-js/dist/solid.js";
import { all, component, node, renderer, text } from "../helpers/gui-render";

const read = (file: string) => readFileSync(new URL(`../../gui/src/${file}`, import.meta.url), "utf8").replace(/^import .*;$/gm, "");
const source = read("state/pull-request.ts") + "\n" + read("components/PublishStatus.tsx");
const tick = () => new Promise((r) => setTimeout(r, 0));
const pull = (number: number) => ({ number, url: `https://github.com/example/project/pull/${number}`, title: "Topic", checks: 2, state: "open" });

function mounted() {
    const events = new Map<string, () => void>();
    const calls: ReturnType<typeof Promise.withResolvers<any>>[] = [];
    const [branch, checkout] = createSignal("topic");
    const [label, header] = createSignal("topic");
    const [connected, connect] = createSignal(true);
    const [trusted, trust] = createSignal(true);
    const handle = { id: "one", view: { state: { get branch() { return label(); }, cwd: "/example", get trusted() { return trusted(); } } } };
    const document = {
        visibilityState: "visible",
        addEventListener: (key: string, callback: () => void) => events.set(key, callback),
        removeEventListener: (key: string) => events.delete(key),
    };
    let timer: (() => void) | undefined, now = 0;
    let publish!: (pr: ReturnType<typeof pull> | undefined, branch: string) => void;
    const opened: number[] = [];
    const Status = component(source, "PublishStatus", {
        rpc: { call(method: string, params: unknown) {
            expect(method).toBe("session.gitPrState");
            expect(params).toEqual({ id: handle.id });
            const d = Promise.withResolvers<any>();
            calls.push(d);
            return d.promise;
        } },
        sessionReadReady: connected, Date: { now: () => now }, document, window: document,
        setInterval(callback: () => void, ms: number) { expect(ms).toBe(60_000); timer = callback; return 1; },
        clearInterval(id: number) { expect(id).toBe(1); timer = undefined; },
        openGithub: (p: any) => opened.push(p.number),
        PublishDialog(p: any) { publish = p.onPublished; return node("dialog"); },
        GitPullRequest: () => node("icon"),
    });
    const root = node("root");
    const dispose = renderer.render(() => Status({ handle, get branch() { return branch(); }, shown: true, onClose() {} }), root);
    return {
        events, calls, checkout, header, connect, trust, document, dispose, opened, publish,
        time: (ms: number) => { now += ms; }, timer: () => timer,
        shown: () => text(root), link: () => all(root).find((n) => n.tag === "button"),
    };
}

test("focus, visibility and timer share one minute, never overlap and release their listeners", async () => {
    const v = mounted();
    try {
        expect(v.calls).toHaveLength(1);
        v.time(65_000);
        v.timer()!();
        expect(v.calls).toHaveLength(1);
        v.calls[0]!.resolve({ pr: pull(7) });
        await tick();
        v.document.visibilityState = "hidden";
        v.timer()!();
        expect(v.calls).toHaveLength(1);
        v.document.visibilityState = "visible";
        v.events.get("visibilitychange")!();
        expect(v.calls).toHaveLength(2);
        v.calls[1]!.resolve({ pr: pull(8) });
        await tick();
        v.time(59_999);
        v.events.get("focus")!();
        expect(v.calls).toHaveLength(2);
        v.link()!.props.onClick();
        expect(v.opened).toEqual([8]);
        v.time(1);
        v.events.get("focus")!();
        expect(v.calls).toHaveLength(3);
        v.calls[2]!.reject(new Error("offline"));
        await tick();
        expect(v.link()).toBeUndefined();
        expect(v.shown()).toContain("Couldn't check the pull request");
    } finally {
        v.dispose();
    }
    expect(v.timer()).toBeUndefined();
    expect(v.events.size).toBe(0);
});

test("a read cannot replace a published PR or a later checkout's answer", async () => {
    const v = mounted();
    try {
        v.publish(pull(7), "topic");
        v.calls[0]!.resolve({});
        await tick();
        expect(v.shown()).toContain("#7");
        v.checkout("release");
        expect(v.link()).toBeUndefined();
        expect(v.calls).toHaveLength(2);
        v.publish(pull(8), "topic");
        expect(v.link()).toBeUndefined();
        v.checkout("next");
        v.calls[2]!.resolve({ pr: pull(9) });
        await tick();
        v.calls[1]!.reject(new Error("late"));
        await tick();
        expect(v.shown()).toContain("#9");
        v.connect(false);
        expect(v.link()).toBeUndefined();
        v.trust(false);
        v.connect(true);
        expect(v.calls).toHaveLength(3);
        v.trust(true);
        expect(v.calls).toHaveLength(4);
        v.calls[3]!.resolve({ pr: pull(10) });
        await tick();
        expect(v.shown()).toContain("#10");
        v.publish(undefined, "next");
        expect(v.link()).toBeUndefined();
    } finally {
        v.dispose();
    }
});

test("one read when the branch and the header catch up in either order", async () => {
    const v = mounted();
    try {
        v.calls[0]!.resolve({ pr: pull(1) });
        await tick();
        v.checkout("release");
        expect(v.link()).toBeUndefined();
        v.calls[1]!.resolve({ pr: pull(2) });
        await tick();
        v.header("release");
        expect(v.calls).toHaveLength(2);
        expect(v.shown()).toContain("#2");
        v.header("topic");
        expect(v.link()).toBeUndefined();
        v.checkout("topic");
        expect(v.calls).toHaveLength(3);
        v.calls[2]!.resolve({ pr: pull(3) });
        await tick();
        expect(v.shown()).toContain("#3");
    } finally {
        v.dispose();
    }
});
