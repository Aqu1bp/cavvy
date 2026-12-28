import { expect, test } from "bun:test";
import { initProject } from "../scripts/native-search/project";
import type { GitPublishInfo, GitPublishRequest } from "../src/server/protocol";
import { startMachine, startPhone, until } from "./helpers/phone-core";

// A fresh repo with no remote. The three publish requests never leave this fixture.
async function publishing(check: (state: Awaited<ReturnType<typeof controls>>) => Promise<void>) {
    const m = await startMachine(undefined, { project: initProject });
    const p = startPhone(m);
    try {
        const state = await controls(m, p);
        await check(state);
    } finally { p.end(); await m.stop(); }
}

async function controls(m: Awaited<ReturnType<typeof startMachine>>, p: ReturnType<typeof startPhone>) {
    const id = m.session, handle = m.engine.handle;
    const info: GitPublishInfo = {
        fingerprint: "f".repeat(64), branch: "topic", remote: "origin", target: "topic", destination: "https://example.invalid/topic.git",
        base: "main", protected: true, defaultUnknown: false, gh: true, title: "First", body: "Original", hasUpstream: false,
    };
    const drafts: ReturnType<typeof Promise.withResolvers<{ title: string; body: string; model: string }>>[] = [];
    const pushes: { request: GitPublishRequest; result: ReturnType<typeof Promise.withResolvers<{}>> }[] = [];
    m.engine.handle = async (c, method, params) => {
        if (method === "session.gitPublishInfo") return info as never;
        if (method === "session.gitPrText") {
            const next = Promise.withResolvers<{ title: string; body: string; model: string }>();
            drafts.push(next);
            return next.promise as never;
        }
        if (method === "session.gitPublish") {
            const result = Promise.withResolvers<{}>();
            pushes.push({ request: params as GitPublishRequest, result });
            return result.promise as never;
        }
        return handle.call(m.engine, c, method, params);
    };
    const page = () => p.views.get("publish");
    const row = (key: string) => [...(page()?.sections ?? []).flatMap((s: any) => s.rows), ...(page()?.buttons ?? [])].find((r) => r.id === key);
    const run = (r: any, extra = {}) => p.run(r.do[0], { ...r.do[1], ...extra });
    const open = async () => {
        p.tell("open", "publish", "page:publish", JSON.stringify({ id }));
        await until(() => row("push"));
    };
    await until(() => p.views.get("list")?.rows?.length);
    for (const name of ["session", "toasts"]) p.tell("open", name, name, JSON.stringify({ id }));
    await p.run("activate", { id });
    await until(() => p.views.get("session")?.turns?.length && !p.views.get("session").busy);
    await open();
    return { p, id, info, drafts, pushes, page, row, run, open };
}

test("a disabled or repeated phone tap cannot publish, and a late failure leaves the next form alone", async () => {
    await publishing(async ({ p, pushes, id, info, row, run, open }) => {
        const pr = row("pr"), push = row("push");
        expect(pr.off && push.off).toBeTrue();
        await run(push);
        expect(pushes).toHaveLength(0);
        await run(row("sure"), { on: true });
        await run(row("title"), { text: "   " });
        await run(pr);
        expect(pushes).toHaveLength(0);
        await run(row("title"), { text: "My title" });
        await run(row("body"), { text: "Details" });
        await run(row("draft"), { on: true });
        await run(row("base"), { text: "release" });
        const first = run(pr);
        await until(() => pushes.length === 1);
        await run(push);
        expect(pushes).toHaveLength(1);
        expect(pushes[0]!.request).toMatchObject({ id, action: "pr", fingerprint: info.fingerprint, confirmProtected: true, title: "My title", body: "Details", draft: true, base: "release" });
        p.tell("close", "publish");
        await open();
        pushes[0]!.result.reject(new Error("The remote refused this push"));
        await first;
        await until(() => p.views.get("toasts")?.some((t: any) => t.text.includes("remote refused")));
        expect(row("error")).toBeUndefined();
        expect(row("title").value).toBe("First");
        expect(row("sure").on).toBeFalse();
        await expect(run(push)).rejects.toThrow("no action");
        expect(pushes).toHaveLength(1);
    });
}, 30_000);

test("a plain push during Generate cannot close a newer phone form or change its draft", async () => {
    await publishing(async ({ p, row, run, drafts, pushes, open }) => {
        await run(row("sure"), { on: true });
        const text = run(row("generate"));
        await until(() => drafts.length === 1);
        expect(row("pr").off).toBeTrue();
        expect(row("push").off).toBeFalse();
        const first = run(row("push"));
        await until(() => pushes.length === 1);
        expect(pushes[0]!.request.action).toBe("push");
        p.tell("close", "publish");
        await open();
        await run(row("title"), { text: "Next" });
        pushes[0]!.result.resolve({});
        drafts[0]!.resolve({ title: "Old", body: "Older", model: "test" });
        expect((await first)?.close).toBeUndefined();
        await text;
        expect(row("title").value).toBe("Next");
        expect(row("sure").on).toBeFalse();
    });
}, 30_000);

test("typing during a generated pull request wins, Undo keeps the last handwritten pair and a new base cancels a suggestion", async () => {
    await publishing(async ({ row, run, page, drafts, pushes }) => {
        const generate = async (title: string, edit?: () => Promise<void>) => {
            const n = drafts.length;
            const pending = run(row("generate"));
            await until(() => drafts.length > n);
            await edit?.();
            drafts[n]!.resolve({ title, body: "Generated", model: "test" });
            await pending;
        };
        await run(row("sure"), { on: true });
        await generate("Old suggestion", async () => {
            expect(row("pr").off).toBeTrue();
            await run(row("title"), { text: "Edited", edit: 1 });
            await run(row("body"), { text: "My notes", edit: 2 });
        });
        expect(row("title").value).toBe("Edited");
        expect(row("body").value).toBe("My notes");
        expect(JSON.stringify(page())).toContain("Changed while generating");
        await generate("First suggestion");
        await generate("Another suggestion");
        expect(row("title").value).toBe("Another suggestion");
        await run(row("title"), { text: "Another suggestion!", edit: 3 });
        await run(row("undo"));
        expect(row("title")).toMatchObject({ value: "Edited", ack: 3 });
        expect(row("body")).toMatchObject({ value: "My notes", ack: 2 });
        await generate("Wrong base", () => run(row("base"), { text: "release" }));
        expect(row("title").value).toBe("Edited");
        expect(pushes).toHaveLength(0);
    });
}, 30_000);
