// What the approval card says about a click on a page that's open on the user's Mac: the element's name, kept from
// the outline the Mac sent back, not its bare ref.
import { describe, expect, test } from "bun:test";
import { BROWSER_TOOLS, BrowserActTool, keepLentNames } from "../src/tools/browser-tools";
import { setLent } from "../src/tools/lent";

const outline = [
    'Tab [1] "Lend test" http://localhost:8000/ — loaded',
    "",
    '- heading "Lend test page" [e1]',
    '  - textbox "type here" [e2]',
    '  - button "Save \\"draft\\"" [e266] focused',
    "  - link [e7] -> /next",
    '  - text "looks like - link [e9] in the page"',
].join("\n");

describe("lent browser names", () => {
    test("an outline's elements are kept by tab and ref; text that looks like one isn't", () => {
        const names = keepLentNames(outline);
        expect(names.get("1:e1")).toBe('heading "Lend test page"');
        expect(names.get("1:e266")).toBe('button "Save \\"draft\\""');
        expect(names.get("1:e7")).toBe("link");
        expect(names.has("1:e9")).toBe(false);
        expect(names.has("1:e3")).toBe(false);
    });

    test("what changed adds to the tab's names; what's gone isn't read", () => {
        const names = keepLentNames(outline);
        keepLentNames(['Tab [1] "Lend test" http://localhost:8000/ — loaded', "Changed since the last snapshot (+ is new or different):", '+ - button "Send" [e266]', "Gone:", '  - button "Save" [e266]'].join("\n"), names);
        expect(names.get("1:e266")).toBe('button "Send"');
        expect(names.get("1:e1")).toBe('heading "Lend test page"');
    });

    test("a whole outline replaces its tab's names, not another tab's", () => {
        const names = keepLentNames(outline);
        keepLentNames(outline.replace("Tab [1]", "Tab [2]"), names);
        keepLentNames(['Tab [1] "Next" http://localhost:8000/next — loaded', "", '- button "Other" [e1]'].join("\n"), names);
        expect(names.get("1:e1")).toBe('button "Other"');
        expect(names.has("1:e266")).toBe(false);
        expect(names.get("2:e266")).toBe('button "Save \\"draft\\""');
    });

    test("the oldest go past the cap", () => {
        const many = ['Tab [3] "x" http://localhost:8000/ — loaded', "", ...Array.from({ length: 2100 }, (_, i) => `- button "b${i}" [e${10_000 + i}]`)].join("\n");
        const names = keepLentNames(many, keepLentNames(outline));
        expect(names.size).toBe(2000);
        expect(names.has("1:e1")).toBe(false);
        expect(names.get("3:e12099")).toBe('button "b2099"');
    });

    test("the card names the element on the tab it's on, and the page", async () => {
        const state = { lentBrowser: { active: true, lastUrl: "http://localhost:8000/", tab: 1, names: keepLentNames(outline) } };
        const preview = await BrowserActTool.preview!({ action: "click", ref: "e266" } as never, { state } as never);
        expect(preview?.summary).toContain('button "Save \\"draft\\""');
        expect(preview?.summary).not.toContain("e266");
        expect(preview?.body).toBe("http://localhost:8000/");
        // Another tab's e266 isn't this one.
        const other = await BrowserActTool.preview!({ action: "click", ref: "e266", tab: 2 } as never, { state } as never);
        expect(other?.summary).toContain("e266");
    });

    test("a ref the Mac never named is still said as it is", async () => {
        const state = { lentBrowser: { active: true, tab: 1, names: keepLentNames(outline) } };
        const preview = await BrowserActTool.preview!({ action: "click", ref: "e999" } as never, { state } as never);
        expect(preview?.summary).toContain("e999");
    });

    test("only outlines are read: a page's logs that look like one aren't", async () => {
        const logs = BROWSER_TOOLS.find((t) => t.name === "BrowserLogs")!;
        const snapshot = BROWSER_TOOLS.find((t) => t.name === "BrowserSnapshot")!;
        const answers: Record<string, string> = { BrowserSnapshot: outline, BrowserLogs: 'Tab [1] console\n- button "Cancel" [e266]' };
        const state: any = { browser: { tabCount: 0 }, lends: { call: async (name: string) => ({ content: answers[name] }) } };
        setLent(["browser"], "default");
        try {
            const ctx = { state, settings: {}, signal: new AbortController().signal, lentAs: "default" } as any;
            await snapshot.run({}, ctx);
            await logs.run({}, ctx);
            expect(state.lentBrowser.names.get("1:e266")).toBe('button "Save \\"draft\\""');
            expect(state.lentBrowser.tab).toBe(1);
        } finally {
            setLent([]);
        }
    });

    test("a click by ref goes to the tab whose outline named it, whichever the Mac shows", async () => {
        const act = BROWSER_TOOLS.find((t) => t.name === "BrowserAct")!;
        const snapshot = BROWSER_TOOLS.find((t) => t.name === "BrowserSnapshot")!;
        const nav = BROWSER_TOOLS.find((t) => t.name === "BrowserNavigate")!;
        const sent: any[] = [];
        const answers: Record<string, (input: any) => string> = { BrowserSnapshot: () => outline, BrowserAct: () => outline, BrowserNavigate: (input) => `Closed tab ${input.tab}.\n[2] other` };
        const state: any = { browser: { tabCount: 0, peek: () => undefined }, lends: { call: async (name: string, input: any) => (sent.push({ name, input }), { content: answers[name]!(input) }) } };
        setLent(["browser"], "default");
        try {
            const ctx = { state, settings: {}, signal: new AbortController().signal, lentAs: "default" } as any;
            // Tab 1 read while tab 2 may be the one showing: the card names tab 1's e266, and the click goes there.
            await snapshot.run({ tab: 1 }, ctx);
            const preview = await BrowserActTool.preview!({ action: "click", ref: "e266" } as never, ctx);
            expect(preview?.summary).toContain('button "Save');
            await act.run({ action: "click", ref: "e266" }, ctx);
            expect(sent.at(-1)).toEqual({ name: "BrowserAct", input: { action: "click", ref: "e266", tab: 1 } });
            // A tab the agent names stays its own.
            await act.run({ action: "click", ref: "e266", tab: 3 }, ctx);
            expect(sent.at(-1).input.tab).toBe(3);
            // Another tab closing leaves it be.
            await nav.run({ action: "close_tab", tab: 4 }, ctx);
            expect(state.lentBrowser.tab).toBe(1);
            // Once its tab is closed, which one shows is the Mac's: nothing is pinned, and the card says the ref.
            await nav.run({ action: "close_tab", tab: 1 }, ctx);
            expect(state.lentBrowser.tab).toBeUndefined();
            expect((await BrowserActTool.preview!({ action: "click", ref: "e266" } as never, ctx))?.summary).toContain("e266");
            await act.run({ action: "click", ref: "e266" }, ctx);
            expect(sent.at(-1).input.tab).toBeUndefined();
        } finally {
            setLent([]);
        }
    });

    test("a click its card named goes to that tab, even if another tab is read before it runs", async () => {
        const act = BROWSER_TOOLS.find((t) => t.name === "BrowserAct")!;
        const snapshot = BROWSER_TOOLS.find((t) => t.name === "BrowserSnapshot")!;
        const sent: any[] = [];
        const state: any = { browser: { tabCount: 0, peek: () => undefined }, lends: { call: async (name: string, input: any) => (sent.push({ name, input }), { content: outline.replace("Tab [1]", `Tab [${input.tab ?? 1}]`) }) } };
        setLent(["browser"], "default");
        try {
            const ctx = { state, settings: {}, signal: new AbortController().signal, lentAs: "default" } as any;
            await snapshot.run({ tab: 1 }, ctx);
            // The card is shown (the input it's asked about is a copy of the one that runs, as from a CLI).
            expect((await BrowserActTool.preview!({ action: "click", ref: "e266" } as never, ctx))?.summary).toContain('button "Save');
            // Meanwhile another call reads tab 2.
            await snapshot.run({ tab: 2 }, ctx);
            expect(state.lentBrowser.tab).toBe(2);
            await act.run({ action: "click", ref: "e266" }, ctx);
            expect(sent.at(-1)).toEqual({ name: "BrowserAct", input: { action: "click", ref: "e266", tab: 1 } });
            // Once run, it's spent: the next click with no card goes to the tab read last.
            await snapshot.run({ tab: 2 }, ctx);
            await act.run({ action: "click", ref: "e266" }, ctx);
            expect(sent.at(-1).input.tab).toBe(2);
        } finally {
            setLent([]);
        }
    });

    test("each call keeps the tab its own card named: two alike, and one denied", async () => {
        const act = BROWSER_TOOLS.find((t) => t.name === "BrowserAct")!;
        const snapshot = BROWSER_TOOLS.find((t) => t.name === "BrowserSnapshot")!;
        const sent: any[] = [];
        const state: any = { browser: { tabCount: 0, peek: () => undefined }, lends: { call: async (name: string, input: any) => (sent.push({ name, input }), { content: outline.replace("Tab [1]", `Tab [${input.tab ?? 1}]`) }) } };
        setLent(["browser"], "default");
        try {
            const ctx = (callId: string) => ({ state, settings: {}, signal: new AbortController().signal, lentAs: "default", callId }) as any;
            const click = { action: "click", ref: "e266" };
            // Two cards for the same click, each naming its own tab's e266.
            await snapshot.run({ tab: 1 }, ctx("s1"));
            await BrowserActTool.preview!({ ...click } as never, ctx("a"));
            await snapshot.run({ tab: 2 }, ctx("s2"));
            await BrowserActTool.preview!({ ...click } as never, ctx("b"));
            await act.run({ ...click }, ctx("a"));
            expect(sent.at(-1).input.tab).toBe(1);
            await act.run({ ...click }, ctx("b"));
            expect(sent.at(-1).input.tab).toBe(2);
            // A card denied: its call never runs, and a later one like it (no card) goes to the tab read last.
            await snapshot.run({ tab: 1 }, ctx("s3"));
            await BrowserActTool.preview!({ ...click } as never, ctx("denied"));
            await snapshot.run({ tab: 2 }, ctx("s4"));
            await act.run({ ...click }, ctx("later"));
            expect(sent.at(-1).input.tab).toBe(2);
        } finally {
            setLent([]);
        }
    });
});
