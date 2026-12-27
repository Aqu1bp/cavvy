// One session's screen, but for its turns (views/turn.ts): what it's called and where it is, what it waits for you
// on, what's queued, its steps and background work, and the message box.

import { createEffect, createMemo, createSignal, on, onCleanup, untrack } from "solid-js";
import { MODE_LABELS, type BackgroundTaskInfo, type Interaction, type SessionState, type TextBlock, type Turn } from "@shared/protocol";
import { sessionTitle } from "../../../../gui/src/components/Header";
import { listedModel, modelName, refLabel } from "../../../../gui/src/lib/model-catalog";
import { MODES } from "../../../../gui/src/components/ModePicker";
import { stepsTrayShown } from "../../../../gui/src/components/StepsTray";
import { goalStatus } from "../../../../gui/src/components/GoalTab";
import { nextText, resumeText } from "../../../../gui/src/components/ScheduleTab";
import { agentProvider, agentStep } from "../../../../gui/src/lib/agent-marks";
import { approvalChoices, approvalQuestion } from "../../../../gui/src/lib/approval";
import { agentRows, backgroundOf, commandRows, rowLive, rowMeta, rowProvider, rowTone, runnerName, stopAllOf, stopTarget, workSection, type Placed, type WorkRow } from "../../../../gui/src/lib/background";
import { uncleared } from "../../../../gui/src/lib/background-cleared";
import { now } from "../../../../gui/src/lib/clock";
import { signInCardFor, signInPressed } from "../../../../gui/src/lib/card-keys";
import { contextView } from "../../../../gui/src/lib/context";
import { effortOf, effortOn, effortStep, effortSteps, takesEffort } from "../../../../gui/src/lib/effort";
import { duration, plural } from "../../../../gui/src/lib/format";
import { createLiveLine, liveLine, type LiveLineState, specialActivity, workSegments } from "../../../../gui/src/lib/live-line";
import { listedSchedules } from "../../../../gui/src/lib/notices";
import { stepsLine } from "../../../../gui/src/lib/plan-chat";
import { queueRow } from "../../../../gui/src/lib/queue";
import { splitComments } from "../../../../gui/src/lib/review-comments";
import { canStop } from "../../../../gui/src/lib/session-status";
import { shortModelRef } from "../../../../gui/src/lib/tool-words";
import { prefs } from "../../../../gui/src/state/prefs";
import { homeIn } from "../paths";
import { whereWorks, workingBranch } from "../../../../gui/src/lib/working-in";
import { activate, app, connFor, connOn, handleFor, loadAgent, loadAgentList, machineOf, modelsFor, openBeside, providersFor, rpc, setApp, wasDeleted } from "../../../../gui/src/state/app";
import { respond } from "../../../../gui/src/state/actions";
import { act } from "../act";
import { boxView } from "../composer";
import { short } from "../paths";
import { pace } from "../pace";
import { diffOf, itemRows, liveStep, runRows, saidLive, todos, words, type Row, type Where } from "../rows";
import { groupBlocks } from "../../../../gui/src/lib/activity";
import { outsideWords } from "../outside";
import { watchTurns } from "../turns";
import { view } from "../view";
import { cutOff } from "../hub";
import { unsentOf } from "../unsent";
import { fromBefore, show } from "../saved";
import { awayLine, listProgress, nameOn, requestAllRows, useRows } from "./sessions";
import { tagged } from "./turn";

/** The first thing a session waits for you on, as a card. */
export function cardOf(session: string, it: Interaction, count: number): Record<string, unknown> {
    const card = { id: it.id, kind: it.kind, waiting: count > 1 ? `1 of ${count} waiting` : undefined };
    const h = handleFor(session);
    switch (it.kind) {
        case "permission": {
            const q = approvalQuestion(it);
            const run = it.agentId ? h?.view.agents.find((a) => a.id === it.agentId) : undefined;
            const shell = it.toolName === "Bash" || it.toolName === "Monitor";
            const lines: string[] = [];
            if (it.command !== undefined && it.description && !shell) lines.push(it.description);
            if (it.command !== undefined && it.hosts?.length) lines.push(`Sandboxed, with network access to ${it.hosts.join(", ")}`);
            if (it.command !== undefined && it.secrets?.length) lines.push(`It gets \`${it.secrets.map((n) => `$${n}`).join(", ")}\` in its environment.`);
            if (it.url && it.description) lines.push(it.description);
            if (it.json) lines.push(it.title);
            if (!it.command && !it.diff && !it.path && !it.url && !it.json && (it.description || it.heading === "Use a tool")) lines.push(it.description ?? it.title);
            if (!it.dangerous && it.reason && !shell) lines.push(it.reason);
            return {
                ...card, before: q.before, code: q.code, danger: it.dangerous ? (it.reason ?? "This action looks potentially destructive.") : undefined,
                sub: it.agentLabel ? undefined : it.where, asker: it.agentLabel ? { name: it.agentLabel.replace(/ \([^()\s]+:[^()\s]+\)$/, ""), id: it.agentId, provider: run && agentProvider(run, h?.view.state.model?.provider, h?.view.agents) } : undefined,
                note: it.classifierReason ? `Auto mode asked because: ${it.classifierReason}` : undefined, plain: it.plain, plainLabel: it.plain ? (it.plainLabel ?? "AI summary") : undefined,
                command: it.command !== undefined && !q.inline ? it.command : undefined, diff: it.diff && diffOf(it.diff), body: !it.diff && it.path && !q.inline ? it.path : (it.url ?? it.json), lines,
                choices: approvalChoices(it.options).row.map(({ o }) => ({ id: o.id, label: o.short ?? o.label, full: o.label })),
            };
        }
        case "question":
            return { ...card, title: it.question, multi: it.multi || undefined, options: it.options.map((o) => ({ label: o.label, detail: o.description })), sub: !it.options.length ? "Type your answer below" : it.multi ? "Pick any, or add your own below" : "Pick one, or type your own below" };
        case "plan": {
            const m = /^\s*#{1,3}\s+(.+)\n+/.exec(it.plan);
            return { ...card, title: "Go ahead with this plan?", sub: "Nothing has been changed yet", plan: m?.[1]!.trim(), md: words({ session }, m ? it.plan.slice(m[0].length) : it.plan), tool: it.toolId ?? it.id };
        }
        case "secret": return { ...card, title: it.name, sub: "Only its shell commands see the value", text: it.purpose };
        case "confirm": return { ...card, title: `${it.title}?`, facts: it.facts, commands: it.commands, yes: it.yes, other: it.other, no: it.no };
        case "signin": return { ...card, step: it.step, name: it.name, target: it.target, on: it.machine ?? nameOn(app.sessions.find((s) => s.id === session)?.machine), warning: it.warning, error: it.error, ended: it.ended || undefined, expired: it.expired || undefined, busy: it.busy || undefined, canToken: it.canToken || undefined, canSave: it.canSave || undefined, ran: it.ran || undefined, back: it.back || undefined, url: it.url, open: it.open || undefined, site: it.site, code: it.code, tokenUrl: it.tokenUrl, term: it.term, command: it.command, rows: it.rows };
    }
}

/** The model in use, as its chip says it; and what it takes. */
export function modelView(session: string | undefined, state: SessionState | undefined, saved?: string, savedEffort = app.settings.effort) {
    const listed = modelsFor(session);
    const ref = state?.model?.ref ?? saved;
    const m = state?.model ?? listedModel(ref, listed);
    const effort = effortOn(m, state?.effort ?? savedEffort);
    const gone = state?.model?.unavailable || (!m && ref && listed.length > 0 && refLabel(ref, listed).unavailable);
    return {
        ref, provider: m?.provider ?? ref?.split(":")[0], name: gone ? "Unavailable model" : m ? modelName(m).replace(/^claude[- ]/i, "") : ref ? refLabel(ref, listed).name : "No model",
        efforts: takesEffort(m) ? effortSteps(m).map((e) => ({ id: e.id, name: e.label })) : [], effort, step: effortStep(m, effort, prefs.effortBefore[session ?? "new"]), persistent: effortOn(m, "persistent") && { on: effort === "persistent" }, fastOk: m?.supportsFastMode || undefined, fast: state?.fastMode || undefined, effortName: takesEffort(m) ? effortOf(effort)?.label : undefined,
    };
}
export const modeView = (mode: SessionState["mode"], bypass: boolean) => ({ id: mode, name: MODE_LABELS[mode].label, all: MODES.map((m) => ({ id: m, name: MODE_LABELS[m].label, detail: m === "bypassPermissions" && !bypass ? "Turn on “Allow bypass mode” in Settings first." : MODE_LABELS[m].description, off: (m === "bypassPermissions" && !bypass) || undefined })) });

const liveWork = (s: SessionState, agents: NonNullable<ReturnType<typeof handleFor>>["view"]["agents"]) => {
    const tasks = backgroundOf(s);
    return { agents: agentRows(tasks, agents).filter(rowLive).length, commands: commandRows(tasks).filter(rowLive).length };
};

view<{ id: string }>("session", (p) => {
    const id = p.id;
    const h = createMemo(() => handleFor(id));
    const tracked = watchTurns(h);
    const row = createMemo(() => app.sessions.find((s) => s.id === id) ?? app.archived.find((s) => s.id === id));
    // A notification can arrive before even the saved rows. Once the machine is
    // known, read the saved chat just as for a tap, including while offline.
    const located = async () => {
        setApp("opening", "waitingFor", undefined);
        if (await show(id) && app.activeId === id && app.opening?.id === id) await activate(id);
    };
    createEffect(() => {
        const opening = app.opening;
        if (app.activeId !== id || opening?.id !== id) return;
        const key = machineOf(id);
        if (opening.waitingFor === "machine") {
            if (key !== undefined) untrack(() => void located().catch(() => undefined));
            else requestAllRows();
        } else if (opening.waitingFor === "connection" && key !== undefined && connOn(key) === "open") {
            // A drop during the first open leaves no handle for reopen. The list
            // may have stayed up, or the chat be back before the error was shown.
            untrack(() => void activate(id).catch(() => undefined));
        }
    });
    // A sign-in's page calls back on the machine: its port is brought over to this phone while the card asks (SignInCard.tsx).
    const asks = createMemo(() => { const it = h()?.view.state.interactions[0]; return it?.kind === "signin" && it.forward && it.target ? { it: it.id, port: it.forward, target: it.target } : undefined; }, undefined, { equals: (a, b) => a?.it === b?.it && a?.port === b?.port && a?.target === b?.target });
    createEffect(on(asks, (a) => {
        // Only for a sign-in the user started here just now: a card can't have this phone listen by itself.
        if (!a || Date.now() - signInPressed.at > 60_000) return;
        const name = row()?.machine ?? "";
        const said = (error?: string) => asking && void respond(id, a.it, { kind: "signin", action: "port", ...(error && { error }) });
        let asking = true;
        rpc.call("servers.forward", { name, port: a.port, target: a.target }).then(() => said(), (e: Error) => said(e.message));
        onCleanup(() => {
            asking = false;
            void rpc.call("servers.unforward", { name, port: a.port }).catch(() => undefined);
        });
    }));
    // What it missed is on its way: said when that takes long enough to wonder.
    const [late, setLate] = createSignal(false);
    createEffect(on(() => h()?.ready() ?? true, (ready) => {
        setLate(false);
        if (ready) return;
        const timer = setTimeout(() => setLate(true), 700);
        onCleanup(() => clearTimeout(timer));
    }));
    return () => {
        const handle = h();
        const s = handle?.view.state;
        const r = row();
        const on = nameOn(r?.machine);
        const conn = connFor(id);
        const opening = app.opening?.id === id ? app.opening : undefined;
        const base = { id, title: handle ? sessionTitle(handle) : (r?.title ?? ""), project: s?.projectName ?? r?.projectName, machine: r?.machine, on, pinned: r?.pinned, archived: r?.archived, settled: r?.settled, conn, problem: awayLine(id) };
        if (opening?.waitingFor === "machine" && !r) {
            const progress = listProgress();
            return { ...base, loading: progress === "loading", error: progress === "loading" ? undefined : progress === "offline" ? "Can't reach that machine." : "Couldn't find this session." };
        }
        // With no line, that's the trouble, not its machine: said above, and opened once there is one.
        if (!handle || !s) return { ...base, gone: wasDeleted(id) || undefined, loading: !opening?.error || cutOff(r?.machine), error: cutOff(r?.machine) ? undefined : opening?.error };
        const turns = handle.view.turns;
        // Kept from before: what it asked then may have been answered since.
        const first = fromBefore(id) ? undefined : s.interactions[0];
        const works = whereWorks(s);
        const ctx = contextView(s, true);
        const steps = stepsTrayShown(id, handle.view) ? stepsLine(s.todos, s.busy) : undefined;
        const gap = handle.view.gap;
        return {
            ...base, unsent: unsentOf(id) && { text: unsentOf(id)!.text, maybe: Boolean(unsentOf(id)!.maybe) || undefined }, updating: (!base.problem && late()) || undefined, cwd: s.cwd, folder: short(s.cwd), branch: s.branch, worksIn: works && workingBranch(works), busy: s.busy || undefined, stops: canStop(s) || undefined,
            turns: [...tracked()!.positions().keys()], held: [...tracked()!.held()], earlier: handle.view.earlier || undefined, gap: gap && { after: gap.after, label: plural(gap.count, "later turn") }, more: (gap && gap.count) || undefined,
            // Work that isn't a turn (a compaction, one while idle): said at the end, as a turn's would be.
            live: s.busy && !fromBefore(id) && specialActivity(s.activity?.label) && !turns.some((t) => t.status === "running") ? liveLine({ blocks: [], activity: s.activity, interactions: [], showThinking: false }) : undefined,
            card: first && cardOf(id, first, s.interactions.length),
            queue: s.queued.map((text, i) => {
                const q = queueRow(s.queuedModes?.[i], s.busy, s.queuedWhy?.[i] || undefined), said = splitComments(text).text;
                return { id: s.queueIds[i], text: (said.startsWith("!") ? said : tagged(said).text) || (s.queuedAttached?.[i] ?? ""), with: s.queuedAttached?.[i] || undefined, hint: q.hint, detail: q.detail, action: q.action?.label, joining: q.joining || undefined };
            }),
            steps: steps && { done: steps.done, total: steps.total, now: steps.now, all: steps.all || undefined, list: todos(s.todos) },
            work: liveWork(s, handle.view.agents), hasWork: Boolean(handle.view.agents.length || backgroundOf(s).length) || undefined,
            goal: s.goal ? true : undefined, schedules: listedSchedules(s.schedules ?? [], turns.at(-1)?.blocks).length || undefined,
            watches: s.watches?.filter((w) => !s.interactions.some((i) => i.kind === "signin" && w.kind === "sign-in" && signInCardFor(w.id, i))).map((w) => ({ id: w.id, kind: w.kind, label: w.label, detail: w.detail, url: w.url })),
            suggested: (s.suggestions ?? []).filter((x) => x.state === "pending").map((x) => ({ id: x.id, turn: turns.find((t) => t.blocks.some((b) => b.id === x.id))?.id })),
            context: { pct: ctx.pct === undefined ? undefined : Math.round(Math.min(1, ctx.pct) * 100), line: ctx.line, tone: (ctx.pct ?? 0) >= 0.85 ? "danger" : (ctx.pct ?? 0) >= 0.7 ? "warning" : undefined },
            model: modelView(id, s), mode: modeView(s.mode, Boolean(s.bypassAllowed || app.settings.allowBypass)), forkOf: s.forkOf, sideChat: s.sideChat, secrets: s.secrets?.length ? s.secrets : undefined, accountNeeded: s.accountNeeded, trusted: s.trusted,
            mcp: s.mcp?.length ? { on: s.mcp.filter((m) => m.status === "connected").length, all: s.mcp.length, bad: s.mcp.filter((m) => m.status === "failed" || m.status === "needs-auth").length || undefined } : undefined,
        };
    };
});

view<{ id?: string }>("box", (p) => () => boxView(p.id));

// What ticks, apart, so the clock doesn't send the whole session again.
view<{ id: string }>("goal", (p) => () => {
    const g = handleFor(p.id)?.view.state.goal;
    return g && { text: g.condition, state: g.state, line: goalStatus(g, now()), by: g.judge === "native" ? g.by : undefined, details: [g.note, g.lastReason ? `Last check: ${g.lastReason}` : undefined].filter(Boolean), pausable: g.judge !== "native" || g.canPause || undefined };
});
view<{ id: string }>("schedules", (p) => () => {
    const h = handleFor(p.id);
    const list = listedSchedules(h?.view.state.schedules ?? [], h?.view.turns.at(-1)?.blocks);
    return { rows: list.map((s) => ({ id: s.id, kind: s.kind, text: s.kind === "resume" ? resumeText(s, now()) : s.prompt, when: s.kind === "resume" ? undefined : nextText(s, now()) || s.when, every: s.when, paused: s.paused || undefined, due: s.due || undefined, recurring: s.recurring || undefined })) };
});

/** The background work: sub-agents and commands, running then finished. */
/** Its label is the command (or the start of it), not words for it. */
const isCommand = (t: BackgroundTaskInfo | undefined) => Boolean(t && (!t.command || t.command.startsWith(t.label.replace(/…$/, "").trim())));
/** The step that started a command here, where it can be read. */
const launched = (turns: readonly Turn[], t: BackgroundTaskInfo | undefined) => t && turns.some((x) => x.blocks.some((b) => b.id === t.toolUseId)) ? t.toolUseId : undefined;
view<{ id: string }>("work", (p) => {
    const [asked, ask] = createSignal(false);
    return () => {
        const h = handleFor(p.id);
        if (!h) return null;
        if (h.view.agentsMore && !asked()) queueMicrotask(() => (ask(true), void loadAgentList(h)));
        const s = h.view.state;
        const tasks = backgroundOf(s);
        const line = (at: Placed) => {
            const r: WorkRow = at.row;
            return { key: r.key, depth: at.depth, kind: r.kind, label: r.label, status: r.status, meta: rowMeta(r, s.shells, now(), duration, r.tasks[0] && runnerName(r.tasks[0], providersFor(p.id))), tone: rowTone(r) || undefined, provider: rowProvider(r, s.model?.provider, h.view.agents), model: r.agent?.model && shortModelRef(r.agent.model), step: r.agent && rowLive(r) ? agentStep(r.agent)?.text : undefined, agent: r.agent?.id, code: !r.agent && isCommand(r.tasks[0]) || undefined, call: launched(h.view.turns, r.tasks[0]), stops: stopTarget(r) };
        };
        const part = (rows: WorkRow[]) => {
            const w = workSection(uncleared(p.id, rows));
            return { running: w.running.map(line), finished: w.finished.map(line), live: w.live, failed: w.failed || undefined, stops: w.stoppable > 1 ? stopAllOf(w.running.map((x) => x.row)) : undefined };
        };
        return { agents: part(agentRows(tasks, h.view.agents)), commands: part(commandRows(tasks)) };
    };
});

/** A sub-agent's own conversation: what it was asked, and its work as rows. */
view<{ id: string; agent: string }>("agent", (p) => {
    let asked = false;
    const run = createMemo(() => handleFor(p.id)?.view.agents.find((x) => x.id === p.agent));
    const busy = createMemo(() => run()?.status === "running");
    const activeLine = createLiveLine(() => busy() ? run()?.blocks ?? [] : undefined, () => {
        const cwd = handleFor(p.id)?.view.state.cwd;
        return { interactions: [], showThinking: prefs.showThinking, cwd, home: cwd && homeIn(cwd) };
    });
    // Being written while nothing has come after it: once a step has, all of it is shown.
    const last = createMemo(() => {
        const end = busy() ? run()?.blocks?.at(-1) : undefined;
        // Asked something more, what it ended on before is said already.
        return end?.t === "text" && end.id !== run()?.turnAfter ? end.id : undefined;
    });
    const paced = pace((id) => run()?.blocks?.find((b): b is TextBlock => b.id === id && b.t === "text")?.text ?? "", (id) => last() === id);
    return () => {
        const h = handleFor(p.id);
        const a = h?.view.agents.find((x) => x.id === p.agent);
        if (!h || !a) return null;
        if (!asked) (asked = true), queueMicrotask(() => void loadAgent(h, a.id));
        const live = a.status === "running" || a.status === "waiting";
        const w: Where = { session: p.id, state: h.view.state, agents: h.view.agents, writing: last(), hideLive: live, paced: (id) => paced(id, live) };
        const rows: Row[] = [];
        for (const s of workSegments(groupBlocks(a.blocks ?? []))) rows.push(...(s.kind === "work" ? runRows(w, s.items) : itemRows(w, s.item)));
        const report = live ? undefined : a.report?.trim();
        const ended = a.blocks?.at(-1);
        // What it handed back, unless that's the words it ended on (a hook's note can come after them).
        const spoke = a.blocks?.findLast((b) => b.t !== "notice");
        if (report && !(spoke?.t === "text" && spoke.id !== a.turnAfter && spoke.text.trim() === report)) rows.push({ k: "text", id: "report", md: words(w, report) });
        const now = a.status === "waiting" ? { key: "wait", kind: "wait", label: "Waiting for you" } : activeLine();
        const thought = ended?.t === "thinking" && ended.durationMs === undefined ? ended.id : undefined;
        if (now && !("toolId" in now && saidLive(rows, now.toolId as string))) rows.push({ k: "live", id: "live", ...now, steps: undefined, opens: undefined, step: "toolId" in now || now.kind === "think" ? liveStep(now as LiveLineState, a.blocks ?? [], thought) : undefined });
        const took = duration(Math.max(0, (a.endedAt ?? a.startedAt) - a.startedAt));
        return { name: a.description?.trim() || "Sub-agent", status: a.status, provider: agentProvider(a, h.view.state.model?.provider, h.view.agents), model: a.model && shortModelRef(a.model), prompt: a.prompt, since: live ? a.startedAt : undefined, time: live ? undefined : a.status === "failed" ? `Failed after ${took}` : a.status === "stopped" ? `Stopped after ${took}` : took, rows, stops: (live && a.taskId) || undefined };
    };
});

/** What a session asks to do, for outside the app (outside.ts). */
function askedOutside(id: string, wide: number, most: number): { detail?: string; it?: string } {
    const s = fromBefore(id) ? undefined : handleFor(id)?.view.state;
    const it = s?.interactions[0];
    return it?.kind === "permission" ? outsideWords(it, cardOf(id, it, s!.interactions.length), wide, most) : {};
}
act({
    /** A session that has just asked for something: what, for its notification. Opened to know; nothing if that takes too long. */
    async asked(p) {
        const r = app.sessions.find((x) => x.id === p.id);
        if (r?.waitingKind !== "permission") return {};
        const until = Date.now() + 6000;
        void openBeside(p.id).catch(() => undefined);
        while (Date.now() < until && (fromBefore(p.id) || !handleFor(p.id)?.view.state.interactions.length)) await new Promise((f) => setTimeout(f, 60));
        return askedOutside(p.id, 38, 12);
    },
});

/**
 * The one session worth showing outside the app: what waits on you first, else the one last looked at while it works,
 * else another that works, else that one, finished. An approval is opened, so what's allowed from the Lock Screen is
 * what's written there.
 */
const [followed, follow] = createSignal<string>();
act({ follow: (p) => void follow(p.id) });
view("outside", () => {
    const list = useRows();
    const mine = createMemo(() => list().filter(({ s }) => !s.archived && !s.settled).map(({ row }) => row));
    const one = createMemo(() => {
        const last = mine().find((r) => r.id === followed());
        const of = (status: string) => (last?.status === status ? last : mine().find((r) => r.status === status));
        return of("needs") ?? of("working") ?? last;
    });
    createEffect(on(() => { const r = one(); return r && (r.allows || r.status === "working") && connFor(r.id) === "open" && !handleFor(r.id) ? r.id : undefined; }, (id) => id && void openBeside(id).catch(() => undefined)));
    return () => {
        const r = one();
        if (!r) return null;
        const h = handleFor(r.id);
        const s = h?.view.state;
        const { detail, it } = r.status === "needs" ? askedOutside(r.id, 34, 4) : {};
        const steps = s && stepsLine(s.todos, s.busy);
        return {
            id: r.id, title: r.title, project: r.project, on: r.on, status: r.status, since: r.at, fresh: r.fresh, off: r.off,
            line: r.ask ?? (r.status === "working" ? (steps?.now || "Working") : r.status === "failed" ? "Stopped with an error" : r.status === "stopped" ? "Stopped" : "Finished"),
            detail, it,
            others: mine().filter((x) => x.status === "needs" || x.status === "working").length - (r.status === "needs" || r.status === "working" ? 1 : 0),
        };
    };
});
