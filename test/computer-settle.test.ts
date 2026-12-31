// When a window is done with what an action started (src/computer/settle.ts), on a clock of the test's own.
import { describe, expect, test } from "bun:test";
import { Settling, STARTS_MS, type Look } from "../src/computer/settle";
import type { OutlineNode } from "../src/computer/outline";

const text = (ref: string, label: string, depth = 1): OutlineNode => ({ ref, role: "AXStaticText", label, depth });
const button = (ref: string, label: string, more: Partial<OutlineNode> = {}): OutlineNode => ({ ref, role: "AXButton", label, depth: 1, ...more });
const page = (...nodes: OutlineNode[]): Look => ({ nodes: [{ ref: "e1", role: "AXGroup", label: "Page", depth: 0 }, ...nodes] });

let app = 0;
/** Reads every 50 ms what `at` says the window shows then, and says when it was taken as done. */
function run(before: Look | undefined, at: (ms: number) => Look, o: { none?: number; pages?: "new" | "any" | "none"; app?: number } = {}) {
    const s = new Settling(o.app ?? ++app, before, 0, o.pages);
    for (let t = 20; t < 30_000; t += 50) {
        s.take(at(t), t);
        if (s.done(t, o.none ?? STARTS_MS)) return { ms: t, changed: s.changed, unfinished: s.unfinished };
    }
    throw new Error("never done");
}

const START = page(button("e2", "Pay"), text("e3", "One bill"));

describe("a window", () => {
    test("that changed is done once it's been still for a moment; one that didn't, after the time it's given", () => {
        expect(run(START, () => page(button("e2", "Pay"), text("e3", "Paid"))).ms).toBeLessThan(250);
        const none = run(START, () => START);
        expect(none).toMatchObject({ changed: false, unfinished: false });
        expect(none.ms).toBeGreaterThanOrEqual(STARTS_MS);
        expect(run(START, () => START, { none: 250 }).ms).toBeLessThan(350);
    });

    test("where only the focus moved hasn't changed", () => {
        expect(run(START, () => page(button("e2", "Pay", { focused: true }), text("e3", "One bill"))).changed).toBe(false);
    });

    test("that changes in steps is done after the last of them", () => {
        const r = run(START, (t) => page(button("e2", "Pay"), text("e3", t < 100 ? "One bill" : t < 220 ? "Paying" : "Paid")));
        expect(r.ms).toBeGreaterThanOrEqual(350);
        expect(r.ms).toBeLessThan(500);
    });

    test("with a clock in it is still, whether its text changes or is written anew", () => {
        for (const ref of [() => "e9", (t: number) => `e${100 + t}`]) {
            const clock = (t: number) => text(ref(t), `Now ${t}`);
            expect(run(page(button("e2", "Go"), clock(0)), (t) => page(button("e2", "Go", { selected: true }), clock(t))).ms).toBeLessThan(600);
        }
    });

    test("whose one line changed again and again and then stopped has changed", () => {
        const says = (t: number) => ["Idle", "Connecting", "Connected", "Syncing", "Ready"][Math.min(4, Math.floor(t / 100))]!;
        const r = run(START, (t) => page(button("e2", "Pay"), text("e3", says(t))), { none: 20_000, pages: "any" });
        expect(r).toMatchObject({ changed: true });
        expect(r.ms).toBeLessThan(1200);
    });

    test("that never stops is given as it is after two seconds", () => {
        const r = run(START, (t) => page(button("e2", "Pay"), ...Array.from({ length: t / 50 }, (_, i) => button(`e${10 + i}`, `Row ${i}`))));
        expect(r.ms).toBeGreaterThanOrEqual(1900);
        expect(r.ms).toBeLessThan(2300);
    });

    test("that starts to say it's working is waited for, for some seconds; one that said so already isn't", () => {
        for (const busy of [text("e4", "Loading..."), { ref: "e4", role: "AXBusyIndicator", depth: 1 }, { ref: "e4", role: "AXProgressIndicator", depth: 1 }]) {
            const r = run(START, (t) => (t < 1500 ? page(button("e2", "Pay"), busy) : page(button("e2", "Pay"), text("e5", "Sent"))));
            expect(r.ms).toBeGreaterThanOrEqual(1650);
            expect(r.ms).toBeLessThan(1900);
        }
        const stuck = run(START, () => page(button("e2", "Pay"), text("e4", "Loading…")));
        expect(stuck).toMatchObject({ unfinished: true });
        expect(stuck.ms).toBeLessThan(4300);
        // One that comes and goes for ever.
        expect(run(START, (t) => page(button("e2", "Paid"), ...(t % 280 < 200 ? [text("e4", "Loading…")] : []))).ms).toBeLessThan(6500);
        const was = page(button("e2", "Pay"), button("e3", "Loading"));
        expect(run(was, () => page(button("e2", "Paid"), button("e3", "Loading"))).ms).toBeLessThan(300);
    });
});

describe("a browser's page", () => {
    const REST = "Seite neu laden", GOING = "Laden dieser Seite abbrechen";
    const web = (reload: string, ...nodes: OutlineNode[]): Look => ({ reload, page: nodes[0]!.ref === "e10" ? 1 : 2, nodes: [{ ref: "e1", role: "AXGroup", label: "Chrome", depth: 0 }, { ref: "e2", role: "AXToolbar", depth: 1 }, { ref: "e3", role: "AXButton", label: reload, depth: 2 }, ...nodes] });
    const login = [button("e10", "Log in"), text("e11", "Welcome"), button("e12", "Help")], home = [button("e20", "Pay"), text("e21", "One bill is due"), button("e22", "Help")];

    test("on its way is waited for, in any language, though what was clicked shows at once", () => {
        for (const first of [login, [button("e10", "Logging in", { disabled: true }), ...login.slice(1)]]) {
            const r = run(web(REST, ...login), (t) => (t < 2500 ? web(GOING, ...first) : web(REST, ...home)));
            expect(r).toMatchObject({ changed: true, unfinished: false });
            expect(r.ms).toBeGreaterThanOrEqual(2650);
            expect(r.ms).toBeLessThan(2900);
        }
    });

    test("whose bar alone changed hasn't", () => {
        const bar = web(REST, ...login);
        expect(run(bar, () => ({ ...bar, nodes: bar.nodes.map((n) => (n.ref === "e3" ? { ...n, role: "AXPopUpButton" } : n)) })).changed).toBe(false);
    });

    test("that has come but goes on loading is given once it's been still for longer", () => {
        const r = run(web(REST, ...login), (t) => web(GOING, ...(t < 500 ? login : home)));
        expect(r.unfinished).toBe(false);
        expect(r.ms).toBeGreaterThanOrEqual(1300);
        expect(r.ms).toBeLessThan(1500);
    });

    test("that goes on loading for a second after it has come doesn't change what the button is known to say at rest", () => {
        const id = ++app;
        for (let i = 0; i < 2; i++) expect(run(web(REST, ...login), (t) => (t < 500 ? web(GOING, ...login) : web(GOING, ...home)), { app: id }).ms).toBeLessThan(1500);
        expect(run(web(REST, ...login), (t) => (t < 3000 ? web(GOING, ...login) : web(REST, ...home)), { app: id }).ms).toBeGreaterThanOrEqual(3150);
    });

    test("that never comes is given up on after ten seconds, and is said to be loading", () => {
        const r = run(web(REST, ...login), () => web(GOING, ...login));
        expect(r).toMatchObject({ changed: false, unfinished: true });
        expect(r.ms).toBeLessThan(10_100);
    });

    test("that was loading before the action doesn't hold it up, but a wait goes on until it's there", () => {
        const id = ++app;
        run(web(REST, ...login), () => web(REST, ...login), { app: id });
        expect(run(web(GOING, ...login), () => web(GOING, ...login), { app: id }).ms).toBeLessThan(700);
        const waited = run(web(GOING, ...login), (t) => (t < 3000 ? web(GOING, ...login) : web(REST, ...home)), { app: id, pages: "any", none: 8000 });
        expect(waited.ms).toBeLessThan(3300);
        // Come and gone without the page looking any different.
        expect(run(web(GOING, ...login), (t) => web(t < 1000 ? GOING : REST, ...login), { app: id, pages: "any", none: 8000 }).ms).toBeLessThan(1800);
    });

    test("first seen while it was loading doesn't have Stop taken for what the button says at rest", () => {
        const id = ++app;
        const r = run(web(GOING, ...login), (t) => web(t < 300 ? GOING : REST, ...(t < 300 ? login : home)), { app: id });
        expect(r.ms).toBeLessThan(1400);
        // What the button says at rest is known once it has said so for longer than a page takes; then another page is waited for.
        run(web(REST, ...home), () => web(REST, ...home), { app: id, pages: "any", none: 16_000 });
        expect(run(web(REST, ...home), (t) => (t < 2000 ? web(GOING, ...home) : web(REST, ...login)), { app: id }).ms).toBeGreaterThanOrEqual(2150);
    });
});
