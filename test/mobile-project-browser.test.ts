import { expect, test } from "bun:test";
import { startMachine, startPhone, until } from "./helpers/phone-core";

test("the first message takes the phone's current Home pages over the connection that opened them", async () => {
    const m = await startMachine();
    const p = startPhone(m);
    const original = m.engine.handle;
    const moves: { sessionId: string; projectId: string }[] = [];
    const order: string[] = [];
    const first = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const state = { status: "ready", active: 7, tabs: [{ id: 7, url: "https://example.org/", title: "Table", owner: "human", loading: false }] };
    let opened = 0;
    m.engine.handle = async (client, method, params) => {
        if (method === "projects.browser") {
            const id = "project-" + ++opened;
            if (opened === 1) { first.resolve(); await release.promise; }
            return { id };
        }
        if (method === "browser.command") return state;
        if (method === "projects.browserMove") {
            moves.push(params as typeof moves[number]);
            order.push("move");
            return { state };
        }
        if (method === "session.send") order.push("send");
        return original.call(m.engine, client, method, params);
    };
    try {
        await until(() => p.views.get("list")?.rows?.length);
        p.tell("open", "home", "home", "{}");
        await p.run("start.on", {});
        await p.run("project", { path: m.cwd });
        await until(() => p.views.get("home")?.cwd === m.cwd);
        p.tell("open", "box", "box", "{}");
        const old = p.run("browser.folder", {});
        await first.promise;
        const current = await p.run("browser.folder", {});
        expect(current.id).toBe("project-2");
        release.resolve();
        expect((await old)?.id).toBeUndefined();
        await p.run("browser.do", { id: current.id, command: "goto", url: state.tabs[0]!.url });
        const sent = await p.run("submit", { text: "Hello from Home" });
        expect(order).toEqual(["move", "send"]);
        expect(moves).toEqual([{ sessionId: sent.id, projectId: current.id }]);
    } finally {
        release.resolve();
        p.end();
        await m.stop();
    }
}, 20_000);
