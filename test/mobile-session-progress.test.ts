import { expect, test } from "bun:test";
import type { SessionState } from "../src/server/protocol";
import { startMachine, startPhone, until } from "./helpers/phone-core";

test("steps follow the session, yield to an approval, and show the next change after it closes", async () => {
    const machine = await startMachine();
    const p = startPhone(machine);
    try {
        const id = machine.session, session = () => p.views.get("session");
        await until(() => p.views.get("list")?.rows.length);
        for (const name of ["session", "goal", "schedules"]) p.tell("open", name, name, JSON.stringify({ id }));
        await p.run("activate", { id });
        await until(() => session()?.turns?.length && !session().busy);
        const socket = [...p.sockets].find(([, w]) => w.opens.includes(id))![0];
        let seq = 10_000;
        const update = (patch: Partial<SessionState>) => {
            const ops = [{ op: "state", patch }];
            p.tell("socket", socket, "message", JSON.stringify({ event: { type: "session.ops", sessionId: id, ops, seq: ++seq } }));
        };
        const goal = { condition: "All tests pass", state: "paused", judge: "native", turns: 1, tokens: 0, since: Date.now() } as const;
        const job = { id: "job", kind: "cron", prompt: "Check the report", when: "Every day", paused: true, runs: 0, recurring: true, durable: true, due: false } as const;
        const todos: SessionState["todos"] = [
            { status: "completed", content: "Read" },
            { status: "in_progress", content: "Check", activeForm: "Checking" },
            { status: "pending", content: "Report" },
        ];
        update({ todos, busy: true, goal, schedules: [job] });
        await until(() => session()?.steps?.now === "Checking");
        expect(session().steps.list[1]).toEqual({ text: "Checking", s: "in_progress" });
        expect(session().steps).toMatchObject({ done: 1, total: 3 });
        expect(p.views.get("goal")).toMatchObject({ text: goal.condition, line: "Waiting for you · 1 check" });
        expect(p.views.get("schedules").rows[0]).toMatchObject({ when: "Paused", text: job.prompt });
        update({ interactions: [{ id: "a", kind: "permission", title: "Show", toolName: "Read", heading: "Read a file", path: "report", options: [{ id: "no", label: "Deny" }] }] });
        await until(() => session()?.card?.id === "a");
        expect(session().steps).toBeUndefined();
        update({ busy: false, interactions: [], goal: { ...goal, canPause: true }, schedules: [{ ...job, kind: "resume", prompt: "Hidden instruction", paused: false, due: true }] });
        await until(() => session()?.steps?.now === "Check");
        expect(session().steps.list[1]).toEqual({ text: "Check", s: "in_progress" });
        expect(p.views.get("goal").line).toBe("Paused · 1 check");
        expect(p.views.get("schedules").rows[0].text).toBe("Continues when this turn ends");
        expect(JSON.stringify(p.views.get("schedules"))).not.toContain("Hidden instruction");
        update({ title: "New title", todos: todos.map((step) => ({ ...step, status: "completed" })) });
        await until(() => session()?.title === "New title");
        expect(session().steps).toMatchObject({ done: 3, all: true, now: "All steps done" });
    } finally { p.end(); await machine.stop(); }
}, 30_000);

test("failed row actions restore the previous state and a repeated request for a title runs once", async () => {
    const m = await startMachine();
    const p = startPhone(m);
    const held = Promise.withResolvers<void>();
    try {
        const id = m.session;
        const handle = m.engine.handle;
        const calls: string[] = [];
        let refuse = false, restored: string | undefined;
        m.engine.handle = async (client, name, params) => {
            if (name === "session.regenerateTitle") {
                calls.push(name);
                await held.promise;
                return { title: "A report" } as never;
            }
            if (name === "session.rename") {
                restored = (params as { title: string }).title;
                return {} as never;
            }
            if (name === "session.neverSettle" || name === "session.snooze") {
                calls.push(name);
                if (refuse) throw new Error("Could not change this session");
            }
            return handle.call(m.engine, client, name, params);
        };
        p.tell("open", "toasts", "toasts", "{}");
        const toast = (text: string) => p.views.get("toasts")?.find((t: any) => t.text.includes(text));
        const listed = (key = "rows") => p.views.get("list")?.[key]?.find((s: any) => s.id === id);
        await until(() => listed());
        const title = listed().title;
        const pending = p.run("regenerateTitle", { id });
        await until(() => calls.length > 0);
        await p.run("regenerateTitle", { id });
        held.resolve();
        await pending;
        expect(calls).toEqual(["session.regenerateTitle"]);
        expect(toast("Title regenerated")?.actions).toEqual(["Undo"]);
        await p.run("toast.do", { id: toast("Title regenerated").id });
        expect(restored).toBe(title);
        await p.run("snooze", { id, at: Date.now() + 3_600_000 });
        await until(() => listed("snoozed") && toast("Snoozed until"));
        refuse = true;
        await p.run("toast.do", { id: toast("Snoozed until").id });
        expect(listed("snoozed")).toBeDefined();
        await p.run("wake", { id });
        expect(listed("snoozed")).toBeDefined();
        refuse = false;
        await p.run("wake", { id });
        await until(() => listed());
        refuse = true;
        await p.run("snooze", { id, at: Date.now() + 3_600_000 });
        expect(listed()).toBeDefined();
        await p.run("neverSettle", { id, on: true });
        expect(listed().neverSettle).toBeUndefined();
        expect(toast("Could not change this session")).toBeDefined();
    } finally { held.resolve(); p.end(); await m.stop(); }
}, 30_000);

test("regenerating an unopened archived session's title can restore its listed name", async () => {
    const m = await startMachine({ older: 0, archived: 1, titles: ["Earlier title"] });
    const p = startPhone(m);
    try {
        const id = m.archived[0]!;
        p.tell("open", "toasts", "toasts", "{}");
        await until(() => p.views.get("list")?.archived === 1);
        const handle = m.engine.handle;
        let title = "Later title", restored: unknown;
        m.engine.handle = async (client, name, params) => {
            if (name === "session.regenerateTitle") return { title } as never;
            if (name === "session.rename") { restored = params; return {} as never; }
            return handle.call(m.engine, client, name, params);
        };
        await p.run("regenerateTitle", { id });
        const toast = p.views.get("toasts").find((t: any) => t.text === "Title regenerated");
        expect(toast?.actions).toEqual(["Undo"]);
        await p.run("toast.do", { id: toast.id });
        expect(restored).toEqual({ id, title: "Earlier title" });
        title = "Earlier title";
        await p.run("regenerateTitle", { id });
        expect(p.views.get("toasts").some((t: any) => t.text === "Title unchanged")).toBe(true);
    } finally { p.end(); await m.stop(); }
}, 30_000);
