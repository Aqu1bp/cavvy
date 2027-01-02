// A team with agents on a server, for tests: a second Cavvy stands for the server's (src/server/outpost.ts). Call after
// isolate(): it loads the app.

import { existsSync, readdirSync } from "fs";
import { join } from "path";
import { call, teamKit, used } from "./team";

export async function serverKit(home: string, kit: Awaited<ReturnType<typeof teamKit>>) {
    const { Engine } = await import("../../src/server/engine");
    const trees = `${home}-teams`;
    const left = () => (existsSync(trees) ? readdirSync(trees).flatMap((r) => readdirSync(join(trees, r)).filter((d) => d !== "repo").map((d) => join(r, d))) : []);
    const tasks = (n: number, more: Record<string, unknown> = {}) => Array.from({ length: n }, (_, i) => ({ title: `f${i + 1}.txt`, brief: `Write f${i + 1}.txt`, done_when: "it's there", ...more }));

    /** Around what the lead's machine asks: throws for an answer that's lost. */
    type Hook = ((method: string, params: Record<string, any>) => void | Promise<void>) | undefined;
    /** The server's Cavvy, and how the lead's reaches it. */
    async function box(room = 2) {
        const make = async () => {
            const e = new Engine({ away: true, log: () => {}, problem: (p: { message: string }) => void said.push(p.message) } as never);
            await e.start();
            return e;
        };
        const said: string[] = [];
        const b = { up: true, engine: await make(), said, refuse: undefined as string | undefined, started: 0, together: 0, waiting: [] as (() => void)[], before: undefined as Hook, after: undefined as Hook };
        const client = { subs: new Set<string>(), watching: false, send: () => {} } as never;
        const ask = async (method: string, params: Record<string, unknown>) => {
            if (!b.up) throw new Error("box went away before it answered.");
            if (method === "team.start" && b.refuse) throw Object.assign(new Error(b.refuse), { code: "model" });
            if (method === "team.start") b.started++;
            // The first ones are all started at the same moment.
            if (method === "team.start" && b.started <= b.together) await new Promise<void>((go) => (b.waiting.push(go), b.waiting.length === b.together && b.waiting.forEach((f) => f())));
            await b.before?.(method, params);
            if (!b.up) throw new Error("box went away before it answered.");
            const r = (await b.engine.handle(client, method as never, JSON.parse(JSON.stringify(params)))) as any;
            await b.after?.(method, params);
            if (!b.up) throw new Error("box went away before it answered.");
            return JSON.parse(JSON.stringify(method === "team.place" ? { ...r, most: room, load: 0 } : r));
        };
        const links = { entries: () => [{ name: "box", destination: "me@box.example", addedAt: "" }], connectedServers: () => new Map(b.up ? [["box", { ask }]] : []), stopWatching: () => {}, stopAll: async () => {}, resyncAll: () => {}, relend: () => {}, watchAll: () => [] };
        const join = (engine: unknown) => ((engine as any).serverLinks = links);
        return Object.assign(b, { join, restart: async () => (await b.engine.stop(), (b.engine = await make())) });
    }

    async function start(name: string, b: Awaited<ReturnType<typeof box>>, machines?: string[]) {
        const app = await kit.open();
        b.join(app.engine);
        const main = kit.repo(name);
        const { id } = await app.ask("orchestrate.start", { cwd: main, text: "Write the files", mode: "bypassPermissions", ...(machines ? { machines } : {}) });
        return { ...app, id: id as string, main, team: (app.engine as any).orchestrator };
    }
    const plan = (list: unknown[]) => (x: { messages: any[] }) => (used(x as never, "PlanTasks") ? undefined : call("PlanTasks", { tasks: list }));
    const files = (main: string, branch: string) => kit.git(main, "ls-tree", "--name-only", branch).split("\n").filter((f) => f.startsWith("f"));

    return { left, tasks, box, start, plan, files, trees };
}
