// A provider can finish reading its credentials after the user has changed models or left a session.
import { afterAll, expect, test } from "bun:test";
import { mkdirSync, realpathSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { isolate, tempDir } from "./helpers/isolate";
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
