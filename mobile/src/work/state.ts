// A session's work beyond its turns, as the desktop's side panel lists it
// (gui/src/components/BackgroundTasks.tsx, RightPanel.tsx): its sub-agents
// (each once, with the background tasks that are it), its background commands
// (shells and monitors), and the pull requests it watches. The rows, their
// words and what Stop stops are the desktop's own (gui/src/lib/background.ts).

import { useEffect } from "react";
import type { AgentRun, Block, ProviderInfo, Turn, WatchInfo } from "@shared/protocol";
import { findTurn, type SessionView } from "@shared/timeline";
import { agentRows, backgroundOf, clearKey, commandRows, endedAllCleared, rowLive, stopAllOf, stopOutcome, stopTarget, stopTasks, type WorkRow } from "../../../gui/src/lib/background";
import { say, type OpenSession } from "../state/app";
import type { Machine } from "../state/machine";
import { Store, useStore } from "../state/store";

export interface Work {
    /** The Agents list's rows: every sub-agent once, and tasks given to other models. */
    agents: WorkRow[];
    /** The background commands: shells and monitors, whoever runs them. */
    commands: WorkRow[];
    /** Pull requests the agent watches (monitors are commands of their own). */
    watches: WatchInfo[];
}

const NONE: Work = { agents: [], commands: [], watches: [] };

/** Rows cleared from a session's Finished lists, by session key and clearKey: the server keeps no list of sub-agents to clear. */
export const cleared = new Store<Record<string, readonly string[]>>({});

/** The last answer for each session, kept while what it's made from is the same objects (immer keeps those that didn't change). */
const memo = new Map<string, { tasks: unknown; shells: unknown; agents: unknown; watches: unknown; gone: unknown; work: Work }>();

export function workOf(key: string, view: SessionView | undefined, gone: readonly string[] | undefined): Work {
    if (!view) return NONE;
    const st = view.state;
    const m = memo.get(key);
    if (m && m.tasks === st.backgroundTasks && m.shells === st.shells && m.agents === view.agents && m.watches === st.watches && m.gone === gone) return m.work;
    const tasks = backgroundOf(st);
    const hidden = new Set(gone ?? []);
    const keep = (rows: WorkRow[]) => (hidden.size ? rows.filter((r) => rowLive(r) || !hidden.has(clearKey(r))) : rows);
    const work: Work = {
        agents: keep(agentRows(tasks, view.agents)),
        commands: keep(commandRows(tasks)),
        watches: (st.watches ?? []).filter((w) => w.kind !== "monitor" && w.kind !== "sign-in"),
    };
    memo.set(key, { tasks: st.backgroundTasks, shells: st.shells, agents: view.agents, watches: st.watches, gone, work });
    return work;
}

/** The session's work, drawn again only when it changes. */
export function useWork(s: OpenSession): Work {
    const gone = useStore(cleared, (c) => c[s.key]);
    return useStore(s.store, (x) => workOf(s.key, x.view, gone));
}

export const running = (rows: readonly WorkRow[]) => rows.filter(rowLive).length;

// ---------------------------------------------------------------------------
// Who runs a row: the provider's name, as the machine names it.

const providerLists = new Store<Record<string, ProviderInfo[]>>({});

/** The machine's providers, asked for once (their names say who runs a row). */
export function useProviders(machine: Machine, online: boolean): readonly { id: string; name: string }[] {
    const list = useStore(providerLists, (all) => all[machine.id]);
    useEffect(() => {
        if (list || !online || asked.has(machine.id)) return;
        asked.add(machine.id);
        machine
            .call("providers.list", {})
            .then((r) => providerLists.set((all) => ({ ...all, [machine.id]: r })))
            .catch(() => asked.delete(machine.id));
    }, [machine, online, list === undefined]);
    return list ?? EMPTY;
}
const asked = new Set<string>();
const EMPTY: { id: string; name: string }[] = [];

// ---------------------------------------------------------------------------
// Sub-agents the phone has only part of.

const loadingAgent = new Map<string, Promise<AgentRun | null>>();

/**
 * A sub-agent whole (its steps, instructions and report), for one the session was sent only as its list shows it
 * (AgentRun.partial), or not at all: put in its place. Null when the machine no longer has it.
 */
export function loadAgent(s: OpenSession, agentId: string): Promise<AgentRun | null> {
    const k = `${s.key}:${agentId}`;
    const going = loadingAgent.get(k);
    if (going) return going;
    const run = s.machine
        .call("session.agent", { id: s.id, agentId })
        .then((a) => {
            if (a)
                s.store.set((x) => {
                    if (!x.view) return x;
                    const i = x.view.agents.findIndex((y) => y.id === agentId);
                    // Whole by now (its turn came, or it ran again): that's the latest.
                    if (i >= 0 && !x.view.agents[i]!.partial) return x;
                    const agents = i >= 0 ? x.view.agents.map((y, j) => (j === i ? a : y)) : [...x.view.agents, a];
                    return { ...x, view: { ...x.view, agents } };
                });
            return a;
        })
        .finally(() => loadingAgent.delete(k));
    loadingAgent.set(k, run);
    return run;
}

const loadingList = new Map<string, Promise<void>>();

/** The sub-agents the session was only told the number of (agentsMore), as their rows show them: for the Finished list. */
export function loadAgentList(s: OpenSession): Promise<void> {
    const going = loadingList.get(s.key);
    if (going) return going;
    const run = s.machine
        .call("session.agentList", { id: s.id })
        .then((list) => {
            s.store.set((x) => {
                if (!x.view) return x;
                const have = new Set(x.view.agents.map((a) => a.id));
                return { ...x, view: { ...x.view, agents: [...x.view.agents, ...list.filter((a) => !have.has(a.id))], agentsMore: undefined } };
            });
        })
        .catch(() => undefined)
        .finally(() => loadingList.delete(s.key));
    loadingList.set(s.key, run);
    return run;
}

// ---------------------------------------------------------------------------
// Stopping and clearing, with the desktop's toasts (gui/src/state/actions.ts).

const failed = (e: unknown) => say((e as Error).message || "Couldn't stop it", "error");

async function stopAgentRun(s: OpenSession, agentId: string) {
    const { stopped } = await s.machine.call("session.stopAgent", { id: s.id, agentId });
    say(stopped ? `Stopping ${stopped === 1 ? "the task" : `${stopped} tasks`}` : "Nothing was running");
}

async function stopBackground(s: OpenSession, ids: string[], left?: boolean) {
    const results = await stopTasks(s.machine.call.bind(s.machine) as never, s.id, s.store.get().view?.state, ids, left);
    const { message, level } = stopOutcome(results);
    say(message, level === "warn" ? "error" : "info");
}

/** A row's Stop: its running tasks, else its delegated run. */
export async function stopRow(s: OpenSession, row: WorkRow) {
    const t = stopTarget(row);
    if (!t) return;
    try {
        if ("tasks" in t) await stopBackground(s, t.tasks);
        else await stopAgentRun(s, t.agent);
    } catch (e) {
        failed(e);
    }
}

/** Stop all: every running row's own target, its tasks together. `commands`: and what those commands left running. */
export async function stopAll(s: OpenSession, rows: readonly WorkRow[], commands: boolean) {
    const { tasks, agents } = stopAllOf(rows);
    try {
        await Promise.all([...(tasks.length ? [stopBackground(s, tasks, commands)] : []), ...agents.map((id) => stopAgentRun(s, id))]);
    } catch (e) {
        failed(e);
    }
}

/**
 * Clears a list's finished rows (those not here yet too). The server keeps one list of finished tasks for both lists:
 * it's cleared once neither shows one.
 */
export async function clearFinished(s: OpenSession, tab: "agents" | "commands") {
    if (tab === "agents" && s.store.get().view?.agentsMore) await loadAgentList(s);
    const view = s.store.get().view;
    if (!view) return;
    const before = cleared.get()[s.key];
    const work = workOf(s.key, view, before);
    const finished = (tab === "agents" ? work.agents : work.commands).filter((r) => !rowLive(r));
    const keys = [...(before ?? []), ...finished.map(clearKey)];
    cleared.set((c) => ({ ...c, [s.key]: keys }));
    const tasks = backgroundOf(view.state);
    if (endedAllCleared([...agentRows(tasks, view.agents), ...commandRows(tasks)], new Set(keys))) {
        void s.machine.call("session.clearBackground", { id: s.id }).catch((e: Error) => say(e.message || "Couldn't clear", "error"));
    }
}

// ---------------------------------------------------------------------------
// A sub-agent as a turn, so the conversation's own rendering draws it: what it was asked as the prompt, its steps,
// and what it reported. The steps sheet and a call's details find it by its id, "agent:<id>".

export const AGENT_TURN = "agent:";

const live = (a: AgentRun) => a.status === "running" || a.status === "waiting";

/** The words it ended on, in its latest turn. */
export function lastText(a: AgentRun): Extract<Block, { t: "text" }> | undefined {
    for (let i = a.blocks.length - 1; i >= 0; i--) {
        const b = a.blocks[i]!;
        // Its earlier turns' words aren't what its latest turn ended on.
        if (b.id === a.turnAfter) return undefined;
        if (b.t === "text") return b;
        if (b.t === "tool") return undefined;
    }
    return undefined;
}

const turns = new WeakMap<AgentRun, Turn>();

/** The agent as a turn: the same object while the agent is. */
export function agentAsTurn(a: AgentRun): Turn {
    let t = turns.get(a);
    if (t) return t;
    const report = live(a) ? undefined : a.report?.trim();
    const words = lastText(a);
    // What it handed back, when it isn't the words it ended on: after its steps, as its reply.
    const blocks: Block[] = report && report !== words?.text.trim() ? [...a.blocks, { t: "text", id: `${a.id}:report`, text: report } as Block] : a.blocks;
    t = {
        id: `${AGENT_TURN}${a.id}`,
        prompt: { text: a.prompt || a.description || "" },
        blocks,
        status: live(a) ? "running" : "done",
        startedAt: a.startedAt,
        ...(a.endedAt !== undefined ? { endedAt: a.endedAt } : {}),
    };
    turns.set(a, t);
    return t;
}

/** A turn of the session by its id, or a sub-agent's (AGENT_TURN). */
export function turnOf(view: SessionView, id: string): Turn | undefined {
    if (!id.startsWith(AGENT_TURN)) return findTurn(view, id);
    const a = view.agents.find((x) => x.id === id.slice(AGENT_TURN.length));
    return a ? agentAsTurn(a) : undefined;
}
