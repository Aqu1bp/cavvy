// A provider can finish reading its credentials after the user has changed models or left a session.
import { afterAll, expect, test } from "bun:test";
import { mkdirSync, realpathSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { isolate, tempDir } from "./helpers/isolate";
import { modelSetup } from "./helpers/model-setup";
import type { ModelInfo } from "../src/providers/types";

const iso = isolate();
mkdirSync(iso.home, { recursive: true });
const custom = ["north", "south"].map((id) => ({ id, name: id, baseUrl: "http://127.0.0.1:1", requiresKey: false }));
writeFileSync(join(iso.home, "providers.json"), JSON.stringify({ custom }));
writeFileSync(join(iso.home, "settings.json"), JSON.stringify({ model: "north:test" }));
const { Session } = await import("../src/agent/session");
const { Engine } = await import("../src/server/engine");
const { App } = await import("../src/ui/app");
const { clientFor, forgetClient } = await import("../src/providers/models");

afterAll(() => {
    for (const { id } of custom) forgetClient(id);
    iso.cleanup();
});

function terminal() {
    const cwd = realpathSync(tempDir("terminal-model-"));
    const app = new App({ cwd, trusted: true, mode: "default", allowBypass: false, startupNotes: [] });
    app.session = Session.create(cwd, { persist: false });
    (app as any).renderLive = () => {};
    return app;
}

for (const side of ["terminal", "server"] as const) {
    for (const provider of ["north", "removed"]) {
        test(`${side}: a late ${provider} key refresh cannot replace or dispose a newer selection`, async () => {
            const engine = new Engine({ listModels: async () => [] });
            const app = side === "terminal" ? terminal() : await engine.createSession(realpathSync(tempDir("model-choice-")), {});
            try {
                if ("ready" in app) await app.ready;
                const client = await clientFor("south");
                const next = { provider: "south", id: "new", contextWindow: 4096 } as ModelInfo;
                app.model = { ...next, provider };
                // Install another selection in the same tick, before the credential promise can finish.
                const reading = app.keyChanged(provider);
                app.model = next;
                app.client = client;
                const agent = app.agent;
                agent?.setModel(next, client);
                await reading;
                expect(app.model).toBe(next);
                expect(app.client).toBe(client);
                expect(app.agent).toBe(agent);
                if (agent) expect(agent.client).toBe(client);
            } finally {
                if (app instanceof App) app.session.release();
                await engine.stop();
            }
        });
    }
}

test("switching sessions in the terminal invalidates a credential reply, even on the same provider", async () => {
    const app = terminal(), first = app.session;
    try {
        app.model = { provider: "north", id: "test" } as ModelInfo;
        const newer = await clientFor("north");
        forgetClient("north");
        const reading = app.keyChanged("north");
        app.session = Session.create(app.cwd, { persist: false });
        app.client = newer;
        await reading;
        expect(app.client).toBe(newer);
    } finally {
        app.session.release();
        first.release();
    }
});

test("overlapping credential refreshes update the agent only for the last request", async () => {
    const app = terminal();
    try {
        app.model = { provider: "north", id: "test" } as ModelInfo;
        let notifications = 0;
        app.agent = { setModel() { notifications++; } } as typeof app.agent;
        await Promise.all([app.keyChanged("north"), app.keyChanged("north")]);
        expect(notifications).toBe(1);
        expect(app.client).toBe(await clientFor("north"));
    } finally { app.session.release(); }
});

test("an older CLI goal pause cannot undo the user's next model choice", async () => {
    const { getProvider } = await import("../src/providers/registry");
    const engine = new Engine({ listModels: async () => [] });
    const started = Promise.withResolvers<void>(), pause = Promise.withResolvers<void>();
    try {
        const rt = await engine.createSession(realpathSync(tempDir("model-pause-")), {});
        await rt.ready;
        const entry = (provider: string) => ({ provider: getProvider(provider)!, status: "ok" as const, models: [{ provider, id: "test", contextWindow: 4096 } as ModelInfo] });
        engine.listings = [entry("north"), entry("south")];
        const agent = rt.agent!;
        let switches = 0;
        rt.cliGoals.switched = async () => {
            if (++switches === 1) {
                started.resolve();
                await pause.promise;
            }
        };
        const first = rt.setModel("south:test", { persist: true });
        await started.promise;
        expect(agent.client).toBe(await clientFor("south"));
        expect(await rt.setModel("north:test")).toBe(true);
        pause.resolve();
        expect(await first).toBe(false);
        expect(rt.model?.provider).toBe("north");
        expect(rt.client).toBe(await clientFor("north"));
        expect(agent.client).toBe(rt.client);
        expect(rt.snapshot().state.model?.provider).toBe("north");
    } finally {
        pause.resolve();
        await engine.stop();
    }
});

for (const side of ["terminal", "server"] as const) {
    test(`${side}: a prompt waits for a second model setup that began during the first`, async () => {
        const engine = new Engine({ listModels: async () => [] });
        const app = side === "terminal" ? terminal() : await engine.createSession(realpathSync(tempDir("model-wait-")), {});
        const first = Promise.withResolvers<void>(), second = Promise.withResolvers<void>();
        try {
            if ("ready" in app) await app.ready;
            const sent: string[] = [];
            const record = async (text: string) => { sent.push(text); };
            if (app instanceof App) app.startTurn = record;
            else app["dispatch"] = record;
            const models = modelSetup(app);
            const old = models.track(first.promise);
            const send = app instanceof App ? app.submitText("Question") : app.send("Question");
            const current = models.track(second.promise);
            first.reject(new Error("Model unavailable"));
            await expect(old).rejects.toThrow("Model unavailable");
            await Bun.sleep(0);
            expect(sent).toEqual([]);
            second.resolve();
            await current;
            await send;
            expect(sent).toEqual(["Question"]);
        } finally {
            first.resolve();
            second.resolve();
            if (app instanceof App) app.session.release();
            await engine.stop();
        }
    });
}

test("a finished selection never waits for an obsolete setup or leaves a failed one pending", async () => {
    const app = terminal();
    const models = modelSetup(app);
    const old = Promise.withResolvers<void>();
    try {
        const earlier = models.track(old.promise);
        expect(await models.track(Promise.resolve("selected"))).toBe("selected");
        expect(models.setup).toBeUndefined();
        const failed = models.track(Promise.reject(new Error("Could not select model")));
        const next = models.afterSetup(() => "previous selection");
        await expect(failed).rejects.toThrow("Could not select model");
        expect(await next).toBe("previous selection");
        expect(models.setup).toBeUndefined();
        old.resolve();
        await earlier;
    } finally {
        old.resolve();
        app.session.release();
    }
});

test("terminal: a prompt during /model waits for the typed model's listing", async () => {
    const { getProvider } = await import("../src/providers/registry");
    const app = terminal();
    const client = await clientFor("south");
    const list = client.listModels;
    const asked = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
    try {
        app.listings = [{ provider: getProvider("north")!, status: "ok", models: [{ provider: "north", id: "first", contextWindow: 4096 } as ModelInfo] }];
        app.print = () => {};
        app.screen.print = () => ({});
        expect(await app.setModel("north:first", { quiet: true })).toBe(true);
        client.listModels = async () => {
            asked.resolve();
            await release.promise;
            return [{ provider: "south", id: "next", contextWindow: 4096 } as ModelInfo];
        };
        const sent: string[] = [];
        app.startTurn = async (text) => { sent.push(`${app.model?.provider}:${app.model?.id} ${text}`); };
        const choosing = app.submitText("/model south:next");
        await asked.promise;
        const sending = app.submitText("Question");
        await Bun.sleep(0);
        const early = sent.slice();
        release.resolve();
        await Promise.all([choosing, sending]);
        expect(early).toEqual([]);
        expect(sent).toEqual(["south:next Question"]);
    } finally {
        release.resolve();
        client.listModels = list;
        app.session.release();
    }
});

test("a prompt already waiting can use a newer choice while the old request is still pending", async () => {
    const app = terminal();
    const models = modelSetup(app);
    const old = Promise.withResolvers<void>();
    const earlier = models.track(old.promise);
    try {
        const sent: string[] = [];
        const send = models.afterSetup(() => sent.push("sent"));
        await models.track(Promise.resolve("selected"));
        await Bun.sleep(0);
        expect(sent).toEqual(["sent"]);
        old.resolve();
        await Promise.all([earlier, send]);
        expect(sent).toEqual(["sent"]);
    } finally {
        old.resolve();
        app.session.release();
    }
});
