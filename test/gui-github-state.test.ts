import { afterAll, describe, expect, test } from "bun:test";
import { app, dismissToast, setApp, toasts } from "../gui/src/state/app";
import { RpcError } from "../gui/src/lib/rpc";
import type { Place } from "../gui/src/state/github";
import type { GhPull } from "../src/server/github/types";

// What it reads and listens to as it's loaded; nothing is left for the test files after this one.
const none = { document: { hidden: false, addEventListener() {} }, window: { addEventListener() {} }, localStorage: { getItem: () => null, setItem() {} } };
const was = Object.keys(none).map((k) => [k, Object.getOwnPropertyDescriptor(globalThis, k)] as const);
for (const [k, value] of Object.entries(none)) Object.defineProperty(globalThis, k, { configurable: true, value });
const { act, filesEntry, inView, listEntry, moreOf, placeOf, pullEntry, rerun, sendReview, setReviewDrafts } = await import("../gui/src/state/github");
const back = (these: typeof was) => { for (const [k, d] of these) d ? Object.defineProperty(globalThis, k, d) : Reflect.deleteProperty(globalThis, k); };
back(was.filter(([k]) => k !== "document"));
afterAll(() => {
    for (const t of [...toasts]) dismissToast(t.id);
    back(was);
});

test("Home's folder is only used when no session is requested", () => {
    const was = { activeId: app.activeId, homeCwd: app.homeCwd };
    try {
        setApp({ activeId: undefined, homeCwd: "/other-project" });
        expect(inView("unknown")).toBeUndefined();
        expect(inView()?.cwd).toBe("/other-project");
    } finally {
        setApp(was);
    }
});

const pull = (over: object = {}) => ({
    number: 12, title: "One", body: "", state: "open", headOid: "a", base: "main", mine: false, events: [], threads: [], reviewers: [], checkRuns: [], merge: { status: "ready" },
    about: { repo: "me/one", me: "me", canWrite: true, methods: ["squash"] }, ...over,
}) as unknown as GhPull;
let n = 0;
/** A project on a machine that answers with `answers`, and what it was asked. */
function setup(answers: Record<string, (p: any) => unknown>) {
    const asked: { method: string; p: any }[] = [];
    const link = { call: async (method: string, p: any) => (asked.push({ method, p }), answers[method]!(p)) };
    const place = placeOf(`/repo${++n}`, { there: { on: "box", link: link as never }, mode: undefined } as never) as Place;
    return { place, asked, of: (m: string) => asked.filter((a) => a.method === m) };
}

describe("a pull request in the app", () => {
    test("written for one repository, it isn't sent to another the folder has moved to", async () => {
        let now = pull();
        const { place, of } = setup({ "github.pull": () => now, "github.act": (p) => { if (p.repo !== now.about.repo) throw new RpcError("moved", "moved"); return {}; } });
        const e = pullEntry(place, 12);
        await e.load();
        const { repo } = e.data!.about;
        now = pull({ about: { ...now.about, repo: "me/two" } });
        await e.load();
        await expect(act(place, 12, { do: "edit", body: "for one" }, { repo, quiet: true })).rejects.toThrow("moved");
        expect(of("github.act")[0]!.p.repo).toBe("me/one");
        await act(place, 12, { do: "comment", body: "for two" });
        expect(of("github.act")[1]!.p.repo).toBe("me/two");
    });

    test("an approval begun on one commit isn't given to the next", async () => {
        let now = pull();
        const { place, of } = setup({ "github.pull": () => now, "github.files": () => ({ headOid: now.headOid, base: "main", files: [], more: 0 }), "github.act": () => ({}) });
        const e = pullEntry(place, 12);
        await e.load();
        const seen = e.data!.headOid;
        now = pull({ headOid: "b" });
        await e.load();
        expect(await sendReview(place, e.data!, "approve", seen)).toBe("moved");
        expect(of("github.act")).toEqual([]);
        expect(toasts.at(-1)?.message).toStartWith("New commits were pushed");
        expect(await sendReview(place, e.data!, "approve", "b")).toBe(true);
        expect(of("github.act")[0]!.p.action.head).toBe("b");
        expect(toasts.some((t) => t.message.startsWith("New commits were pushed"))).toBe(false);
    });

    test("sent before its files are there, it's still of the commit it was begun on", async () => {
        let now = pull();
        let files: () => unknown = () => { throw new RpcError("Not yet"); };
        const { place, of } = setup({ "github.pull": () => now, "github.files": () => files(), "github.act": () => ({}) });
        const e = pullEntry(place, 12);
        await e.load();
        setReviewDrafts(place, e.data!, () => [{ id: "d", path: "a.ts", text: "hm", snippet: "x", start: { side: "new", line: 1 }, end: { side: "new", line: 1 }, created: 1 } as never]);
        now = pull({ headOid: "b" });
        await e.load();
        expect(await sendReview(place, e.data!, "approve", "a")).toBe(false);
        files = () => ({ headOid: "b", base: "main", files: [], more: 0 });
        await filesEntry(place, 12).load();
        expect(await sendReview(place, e.data!, "approve", "a")).toBe("moved");
        expect(of("github.act")).toEqual([]);
    });

    test("run again, its checks wait: what's read right after says there are none", async () => {
        const failed = { checks: { passed: 1, failed: 1, pending: 0 }, checkRuns: [{ id: "c", name: "c", group: "CI", status: "failed", run: 5 }] };
        let answer: (() => void) | undefined;
        let slow = false;
        const { place, of } = setup({ "github.pull": () => (slow ? new Promise((r) => (answer = () => r(pull()))) : pull(failed)), "github.act": () => ({}) });
        const e = pullEntry(place, 12);
        await e.load();
        slow = true;
        // One is being read as it's run again.
        void e.load();
        await Promise.resolve();
        await rerun(place, e.data!);
        answer!();
        await new Promise((r) => setTimeout(r, 50));
        expect(e.data!.checks).toMatchObject({ failed: 0, pending: 1 });
        expect(of("github.pull").length).toBe(2);
        // Something done meanwhile that GitHub needs less time for doesn't cut that short.
        await act(place, 12, { do: "comment", body: "hi" }, { settles: 1 });
        await new Promise((r) => setTimeout(r, 50));
        expect(of("github.pull").length).toBe(2);
    });
});

describe("a list in the app", () => {
    test("read again, it keeps the pages that were shown", async () => {
        let all = Array.from({ length: 130 }, (_, i) => ({ number: 200 - i, title: "x" }));
        const { place, of } = setup({ "github.list": (p) => { const from = Number(p.after ?? 0); return { repo: "me/one", total: all.length, issues: all.slice(from, from + 50), ...(from + 50 < all.length ? { next: String(from + 50) } : {}) }; } });
        const e = listEntry(place, "issue", "is:open");
        const numbers = () => e.data!.issues!.map((x) => x.number);
        await e.load();
        expect(of("github.list").length).toBe(1);
        await e.load();
        expect(of("github.list").length).toBe(2);
        await moreOf(place, "issue", "is:open");
        expect(numbers().length).toBe(100);
        all = [{ number: 201, title: "new" }, ...all];
        await e.load();
        expect(numbers()).toEqual(all.slice(0, 100).map((x) => x.number));
        await moreOf(place, "issue", "is:open");
        expect(numbers()).toEqual(all.map((x) => x.number));
        // Fewer now: it ends where they end.
        all = all.slice(0, 40);
        await e.load();
        expect(numbers().length).toBe(40);
        expect(e.data!.next).toBeUndefined();
    });

    test("read again, it's as many pages, however many rows the first one has", async () => {
        // Yours come with the first page, wherever they are: it can have more than the rest.
        let mine: { number: number; title: string }[] = [];
        const all = Array.from({ length: 120 }, (_, i) => ({ number: 200 - i, title: "x" }));
        const { place, of } = setup({ "github.list": (p) => { const from = Number(p.after ?? 0); return { repo: "me/one", total: 120, pulls: [...(from ? [] : mine), ...all.slice(from, from + 50)], ...(from + 50 < 120 ? { next: String(from + 50) } : {}) }; } });
        const e = listEntry(place, "pr", "is:open");
        await e.load();
        await moreOf(place, "pr", "is:open");
        mine = Array.from({ length: 60 }, (_, i) => ({ number: 60 - i, title: "mine" }));
        await e.load();
        expect(e.data!.pulls!.some((x) => x.number === 101)).toBe(true);
        expect(e.data!.next).toBe("100");
        const asked = of("github.list").length;
        mine = [];
        all.splice(0, 3);
        await e.load();
        await e.load();
        expect(of("github.list").length).toBe(asked + 4);
    });

    test("another repository's rows aren't put under the first one's", async () => {
        let repo = "me/one";
        const rows = (from: number) => Array.from({ length: 50 }, (_, i) => ({ number: from - i, title: repo }));
        const { place } = setup({ "github.list": (p) => { const got = { repo, total: 200, issues: rows(p.after ? 150 : 200), next: "50" }; if (moving) repo = "me/two"; return got; } });
        let moving = false;
        const e = listEntry(place, "issue", "is:open");
        await e.load();
        await moreOf(place, "issue", "is:open");
        moving = true;
        await e.load();
        expect(e.data!.repo).toBe("me/two");
        expect(e.data!.issues!.every((x) => x.title === "me/two")).toBe(true);
        expect(e.data!.issues!.length).toBe(50);
    });

    test("asked twice for its next page, it has that page once", async () => {
        const { place, of } = setup({ "github.list": async (p) => { await Bun.sleep(1); const from = Number(p.after ?? 0); return { repo: "me/one", total: 200, issues: Array.from({ length: 50 }, (_, i) => ({ number: 200 - from - i, title: "x" })), ...(from < 150 ? { next: String(from + 50) } : {}) }; } });
        const e = listEntry(place, "issue", "is:open");
        await e.load();
        await Promise.all([moreOf(place, "issue", "is:open"), moreOf(place, "issue", "is:open")]);
        const asked = of("github.list").length;
        await e.load();
        expect(of("github.list").length).toBe(asked + 2);
        expect(e.data!.issues!.length).toBe(100);
    });
});
