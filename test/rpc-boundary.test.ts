import { afterAll, describe, expect, test } from "bun:test";
import { writeFileSync } from "fs";
import { join } from "path";
import { isolate, tempDir } from "./helpers/isolate";

const iso = isolate();
const { Engine } = await import("../src/server/engine");
const { readStore } = await import("../src/server/gui-store");
const { handlers } = await import("../src/server/rpc/index");
const engine = new Engine({ listModels: async () => [], startCwd: tempDir() });
const client = { subs: new Set<string>(), send: () => {} };
engine.clients.add(client as never);
afterAll(async () => {
    await engine.stop();
    iso.cleanup();
});

/** Parameters with `v` under every name a handler reads. */
const all = (v: unknown, id?: string) => new Proxy({}, { get: (_, k) => (typeof k !== "string" ? undefined : k === "id" && id ? id : v), has: () => true });
/** A fault: something a handler didn't expect, which the window is told of as one of Cavvy's own errors. */
const fault = (e: unknown) => e instanceof TypeError || e instanceof RangeError || e instanceof SyntaxError;
const BAD = [["nothing", undefined], ["numbers", 42], ["objects", {}], ["lists", [null]], ["NULs", "\0"]] as const;
/** These reach outside this process with whatever they're sent: the update server, a CLI, the network. */
const OUTSIDE = new Set(["app.update.check", "app.update.start"]);

describe("requests", () => {
    test("a method that isn't one is refused, an object's own names too", async () => {
        for (const m of ["nope", "constructor", "toString", "__proto__"]) await expect(engine.handle(client as never, m as never, {})).rejects.toMatchObject({ code: "unknown_method" });
    });

    for (const [what, value] of BAD) {
        test(`${what} for every parameter is answered or refused, never a fault`, async () => {
            const faults: string[] = [];
            for (const method of Object.keys(handlers)) {
                if (OUTSIDE.has(method)) continue;
                const e = await engine.handle(client as never, method as never, value === undefined ? undefined : all(value)).then(() => undefined, (e: unknown) => e);
                if (fault(e)) faults.push(`${method}: ${e}`);
            }
            expect(faults).toEqual([]);
        }, 60_000);

        test(`${what} for every parameter but an open session's id, too`, async () => {
            const faults: string[] = [];
            for (const method of Object.keys(handlers).filter((m) => m.startsWith("session."))) {
                const rt = await engine.createSession(tempDir());
                engine.watch(client as never, rt.id);
                const e = await engine.handle(client as never, method as never, all(value, rt.id)).then(() => undefined, (e: unknown) => e);
                if (fault(e)) faults.push(`${method}: ${e}`);
            }
            expect(faults).toEqual([]);
        }, 60_000);
    }

    test("one field of the wrong kind refuses a request that would otherwise be done, and changes nothing", async () => {
        const dir = tempDir();
        writeFileSync(join(dir, "CLAUDE.md"), "# notes\n");
        const rt = await engine.createSession(dir);
        engine.watch(client as never, rt.id);
        const now = () => {
            const { pinned, archived, settled, neverSettle } = readStore();
            return { store: JSON.stringify([pinned, archived, settled, neverSettle]), mode: rt.mode, trusted: engine.inspectProject(dir).trusted, turns: rt.view.turns.length };
        };
        await engine.handle(client as never, "session.neverSettle", { id: rt.id, on: true });
        const stops: (string | undefined)[] = [];
        rt.runs.stop = (agentId) => (stops.push(agentId), 0);
        const before = now();
        const bad: [string, object, string][] = [
            ["session.pin", { id: rt.id, pinned: "false" }, "pinned must be true or false"],
            ["session.settle", { id: rt.id, settled: 0 }, "settled must be true or false"],
            ["session.archive", { id: rt.id, archived: "false" }, "archived must be true or false"],
            ["session.setMode", { id: rt.id, mode: "bypass" }, "Unknown mode"],
            ["session.setModel", { id: rt.id, ref: "claude-code:opus", persist: "false" }, "persist must be a boolean"],
            ["session.neverSettle", { id: rt.id }, "on must be true or false"],
            ["session.neverSettle", { id: rt.id, on: "true" }, "on must be true or false"],
            // Which one, where none is every one: left out only.
            ...[5, null, "", {}].map((agentId): [string, object, string] => ["session.stopAgent", { id: rt.id, agentId }, "agentId must be a non-empty string"]),
            ["servers.sync", { name: 5 }, "name must be a non-empty string"],
            ["session.rewindUndo", { id: rt.id, undo: null }, "undo must be a non-empty string"],
            ["computer.ask", { what: "camera" }, "what must be screen or control"],
            ["computer.ask", {}, "what must be screen or control"],
            ["projects.trust", { path: dir, trust: "no" }, "trust must be true or false"],
            ["session.rewind", { id: rt.id, index: 0, planId: "p", code: "false", conversation: true }, "code must be true or false"],
            ["session.rewind", { id: rt.id, index: 0, planId: "p", code: false, conversation: 1 }, "conversation must be true or false"],
            ["servers.forward", { name: "far", port: "8085", target: "gh" }, "port must be a port's number"],
            ["servers.unforward", { name: "far", port: 8085.5 }, "port must be a port's number"],
        ];
        for (const [method, params, why] of bad) await expect(engine.handle(client as never, method as never, params), method).rejects.toThrow(why);
        // Parameters that aren't any aren't none: without a name, servers.sync does every server.
        const synced: unknown[] = [];
        engine.machines.servers = (async () => ({ syncNow: async (name?: string) => (synced.push(name), []) })) as never;
        for (const raw of [42, null, "far", [], true]) await expect(engine.handle(client as never, "servers.sync", raw)).rejects.toThrow("params must be an object");
        expect(synced).toEqual([]);
        await engine.handle(client as never, "servers.sync", undefined);
        await engine.handle(client as never, "servers.sync", { name: "far" });
        expect(synced).toEqual([undefined, "far"]);
        expect(now()).toEqual(before);
        expect(stops).toEqual([]);
        await engine.handle(client as never, "session.stopAgent", { id: rt.id });
        await engine.handle(client as never, "session.stopAgent", { id: rt.id, agentId: "a1" });
        expect(stops).toEqual([undefined, "a1"]);
        // The same requests with the right kind are done: what refused them was that one field.
        await engine.handle(client as never, "session.pin", { id: rt.id, pinned: true });
        await engine.handle(client as never, "projects.trust", { path: dir, trust: true });
        expect(now()).not.toEqual(before);
        expect(engine.inspectProject(dir).trusted).toBe(true);
    });
});
