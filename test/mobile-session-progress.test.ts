import { expect, test } from "bun:test";
import type { SessionState } from "../src/server/protocol";
import { startMachine, startPhone, until } from "./helpers/phone-core";

test("steps follow the session, yield to an approval, and show the next change after it closes", async () => {
    const machine = await startMachine();
    const p = startPhone(machine);
    const pending = Promise.withResolvers<void>();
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
        update({ schedules: [{ ...job, due: true }] });
        await until(() => p.views.get("schedules").rows[0]?.due);
        expect(p.views.get("schedules").rows[0]).toMatchObject({ when: "Runs when this turn ends", paused: true, toggle: "resume", canRun: false });
        const calls: string[] = [];
        const handle = machine.engine.handle;
        machine.engine.handle = async (c, method, params) => {
            if (method === "session.resumeAfterLimit") {
                calls.push("continue");
                await pending.promise;
                return null as never;
            }
            if (method === "session.schedule") calls.push((params as { action: string }).action);
            return handle.call(machine.engine, c, method, params);
        };
        await p.run("schedule", { id, schedule: job.id, do: "run" });
        p.tell("open", "time", "page:snooze", JSON.stringify({ id }));
        const sheet = () => p.views.get("time");
        const [save, choice] = sheet().sections[0].rows[0].do;
        update({ status: "waiting", interactions: [{ id: "a", kind: "permission", title: "Show", toolName: "Read", heading: "Read a file", path: "report", options: [{ id: "no", label: "Deny" }] }] });
        await until(() => session()?.card?.id === "a");
        expect(session().steps).toBeUndefined();
        expect(session().noSnooze).toBe(true);
        expect(sheet().buttons[0].off).toBe(true);
        expect(sheet().sections[0].rows[0].off).toBe(true);
        expect(sheet().sections[1].foot).toContain("waiting");
        expect((await p.run(save, choice))?.close).toBeUndefined();
        update({ status: "idle", busy: false, interactions: [], goal: { ...goal, canPause: true }, schedules: [{ ...job, kind: "resume", prompt: "Hidden instruction", paused: false, due: true }] });
        await until(() => session()?.steps?.now === "Check");
        expect(session().noSnooze).toBeUndefined();
        expect(sheet().buttons[0].off).toBe(false);
        p.tell("close", "time");
        expect(session().steps.list[1]).toEqual({ text: "Check", s: "in_progress" });
        expect(p.views.get("goal").line).toBe("Paused · 1 check");
        const resume = p.views.get("schedules").rows[0];
        expect(resume).toMatchObject({ text: "Continues when this turn ends", remove: "Don't continue", canRun: false });
        expect(resume.toggle).toBeUndefined();
        expect(JSON.stringify(p.views.get("schedules"))).not.toContain("Hidden instruction");
        for (const action of ["pause", "resume", "run"]) await p.run("schedule", { id, schedule: job.id, do: action });
        expect(calls).toEqual([]);
        await p.run("schedule", { id, schedule: job.id, do: "delete" });
        expect(calls).toEqual(["delete"]);
        update({ schedules: [] });
        await until(() => !p.views.get("schedules").rows.length);
        const a = p.run("resumeAfterLimit", { id });
        await until(() => calls.length > 1);
        const b = p.run("resumeAfterLimit", { id });
        pending.resolve();
        await Promise.all([a, b]);
        expect(calls).toEqual(["delete", "continue"]);
        update({ title: "New title", todos: todos.map((step) => ({ ...step, status: "completed" })) });
        await until(() => session()?.title === "New title");
        expect(session().steps).toMatchObject({ done: 3, all: true, now: "All steps done" });
    } finally { pending.resolve(); p.end(); await machine.stop(); }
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
        const snooze = async () => {
            p.tell("open", "snooze", "page:snooze", JSON.stringify({ id }));
            const [name, args] = p.views.get("snooze").sections[0].rows[0].do;
            const reply = await p.run(name, args);
            p.tell("close", "snooze");
            return reply;
        };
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
        expect(await snooze()).toEqual({ close: 1 });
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
        expect((await snooze())?.close).toBeUndefined();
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

test("two taps on the same schedule send once and leave a different schedule working", async () => {
    const m = await startMachine();
    const p = startPhone(m);
    const gate = Promise.withResolvers<void>();
    try {
        const id = m.session;
        await until(() => p.views.get("list")?.rows.length);
        p.tell("open", "schedules", "schedules", JSON.stringify({ id }));
        await p.run("activate", { id });
        const jobs = m.engine.runtimes.get(id)!.schedules.scheduler;
        const loop = (prompt: string) => jobs.add({ kind: "loop", prompt, everyMs: 3_600_000 }).id;
        const first = loop("Check one");
        const second = loop("Check two");
        const row = (key: string) => p.views.get("schedules")?.rows.find((s: any) => s.id === key);
        await until(() => row(first) && row(second));
        const calls: string[] = [];
        const handle = m.engine.handle;
        m.engine.handle = async (c, method, params) => {
            if (method === "session.schedule") {
                const { scheduleId, action } = params as { scheduleId: string; action: string };
                calls.push(`${scheduleId}:${action}`);
                if (scheduleId === first) await gate.promise;
            }
            return handle.call(m.engine, c, method, params);
        };
        const act = (schedule: string, action: string) => p.run("schedule", { id, schedule, do: action });
        const a = act(first, "pause"), b = act(first, "pause");
        await until(() => calls.length);
        await act(second, "pause");
        await until(() => row(second)?.paused);
        expect(calls).toEqual([`${first}:pause`, `${second}:pause`]);
        expect(row(first).busy).toBeTrue();
        expect(row(second).busy).toBeFalsy();
        gate.resolve();
        await Promise.all([a, b]);
        await until(() => row(first)?.paused && !row(first).busy);
        expect(row(first)).toMatchObject({ when: "Paused", toggle: "resume", canRun: true });
        await act(first, "pause");
        expect(calls).toHaveLength(2);
        await act(first, "resume");
        await until(() => row(first)?.toggle === "pause");
        await act(second, "delete");
        await until(() => !row(second));
        p.tell("open", "toasts", "toasts", "{}");
        await act(second, "delete");
        await until(() => p.views.get("toasts")?.some((t: any) => t.text === "That schedule has already finished"));
        expect(calls).toEqual([`${first}:pause`, `${second}:pause`, `${first}:resume`, `${second}:delete`]);
    } finally {
        gate.resolve();
        p.end();
        await m.stop();
    }
}, 20_000);

test("a failed schedule change releases its own row, even across two sessions with the same schedule id", async () => {
    const m = await startMachine({ older: 1, archived: 0 });
    const p = startPhone(m);
    const gate = Promise.withResolvers<void>();
    try {
        const first = m.session, second = m.older[0]!, schedule = "cafe";
        p.tell("open", "toasts", "toasts", "{}");
        await until(() => p.views.get("list")?.rows.length);
        const row = (id: string) => p.views.get(id)?.rows[0];
        for (const id of [second, first]) {
            p.tell("open", id, "schedules", JSON.stringify({ id }));
            await p.run("activate", { id });
            const now = Date.now();
            m.engine.runtimes.get(id)!.schedules.scheduler.restore([{
                kind: "cron", id: schedule, prompt: "Check", durable: true, paused: true,
                cron: "0 12 * * *", recurring: true, createdAt: now, expiresAt: now + 86_400_000, runs: 0,
            }]);
            await until(() => row(id)?.id === schedule);
        }
        const calls: string[] = [];
        const handle = m.engine.handle;
        m.engine.handle = async (c, method, params) => {
            if (method === "session.schedule") {
                calls.push((params as { id: string }).id);
                if (calls.length === 1) {
                    await gate.promise;
                    throw new Error("Schedule refused");
                }
            }
            return handle.call(m.engine, c, method, params);
        };
        const resume = (id: string) => p.run("schedule", { id, schedule, do: "resume" });
        const held = resume(first);
        await until(() => calls.length && row(first).busy);
        await resume(second);
        await until(() => row(second).toggle === "pause");
        expect(row(first).busy).toBeTrue();
        gate.resolve();
        await held;
        await until(() => !row(first).busy && p.views.get("toasts")?.some((t: any) => t.text === "Schedule refused"));
        expect(row(first).paused).toBeTrue();
        await resume(first);
        await until(() => row(first).toggle === "pause");
        expect(calls).toEqual([first, second, first]);
    } finally {
        gate.resolve();
        p.end();
        await m.stop();
    }
}, 25_000);

test("a snooze action belongs to one page and one choice, including while the machine is busy", async () => {
    const m = await startMachine();
    const p = startPhone(m);
    const held = Promise.withResolvers<void>();
    try {
        const id = m.session;
        await until(() => p.views.get("list")?.rows.some((r: any) => r.id === id));
        const calls: number[] = [];
        const handle = m.engine.handle;
        m.engine.handle = async (client, name, params) => {
            if (name === "session.snooze") {
                calls.push((params as { until: number }).until);
                if (calls.length === 1) await held.promise;
            }
            return handle.call(m.engine, client, name, params);
        };
        const page = () => p.views.get("time");
        const open = () => p.tell("open", "time", "page:snooze", JSON.stringify({ id }));
        const close = () => p.tell("close", "time");
        const button = () => page().buttons[0];
        const date = () => page().sections[1].rows[0];
        const tap = (row: any, extra = {}) => p.run(row.do[0], { ...row.do[1], ...extra });
        open();
        const old = date();
        const first = button();
        close();
        open();
        await expect(tap(old, { value: 1 })).rejects.toThrow("no action");
        await expect(tap(first)).rejects.toThrow("no action");
        const stale = button();
        await tap(date(), { value: 1 });
        expect(button().off).toBe(true);
        await tap(button());
        await tap(stale);
        expect(calls).toEqual([]);
        const at = Date.now() + 7_200_000;
        await tap(date(), { value: at });
        expect(button().off).toBe(false);
        const now = button();
        const pending = tap(now);
        await until(() => calls.length === 1);
        expect(date().off).toBe(true);
        await tap(date(), { value: 1 });
        expect(date().pct).toBe(at);
        await tap(now);
        expect(calls).toEqual([at]);
        close();
        open();
        held.resolve();
        expect((await pending)?.close).toBeUndefined();
        expect(page().title).toBe("Snooze until");
        const beforeArchive = button();
        await m.handle("session.archive", { id, archived: true });
        await until(() => p.views.get("list")?.archived === 1);
        expect(button().off).toBe(true);
        expect(page().sections[1].foot).toContain("archived");
        await tap(beforeArchive);
        expect(calls).toEqual([at]);
    } finally { held.resolve(); p.end(); await m.stop(); }
}, 30_000);
