import { batch, createRoot, createSignal } from "solid-js";
import { createStore, produce, reconcile, unwrap } from "solid-js/store";
import type { AgentRun, AgentsMore, SessionOp, SessionResumed, SessionSnapshot } from "@shared/protocol";
import { applyOp, fromWireState, type SessionView } from "@shared/timeline";
import { prefs } from "./prefs";
import { mayCreateFiles } from "../lib/pathcache";
import { paths } from "./filelinks";
import { onStep } from "../lib/stream-clock";
import { keyedTurn, placeBefore, restoredShown, transcriptPositions, type TurnKey } from "../lib/transcript-scroll";
import { rpc, app, rowOf, OPEN_BYTES, type Draft, type SessionHandle } from "./app";

export const handles = new Map<string, SessionHandle>();
/** Each handle's fetch of earlier turns under way: one at a time, so a page is never put in twice. */
const loadingEarlier = new Map<string, Promise<boolean>>();
export const [handleVersion, setHandleVersion] = createSignal(0);
const KEEP_OPEN = 8;
/** Sessions on screen besides the one in view (two side by side, state/split.ts sets it): kept open, as that one is. */
export const onScreen: { beside: () => readonly string[] } = { beside: () => [] };

export function handleFor(id: string | undefined): SessionHandle | undefined {
    handleVersion();
    return id ? handles.get(id) : undefined;
}

export function adopt(snap: SessionSnapshot): SessionHandle {
    const id = snap.state.id;
    // Its unset fields come as null (an unset goal would be read as one).
    const state = fromWireState(snap.state);
    // Ops missed while it wasn't open (or the connection was down) may have created files.
    paths.sawSnapshot(id);
    // There after all (brought back while this window was away).
    sessionPresent(id);
    const existing = handles.get(id);
    if (existing) {
        const fresh = existing.epoch !== snap.epoch || !snap.epoch;
        existing.seq = snap.seq;
        existing.epoch = snap.epoch;
        existing.queue = [];
        const after = [...(renewing.get(id) ?? [])].map((fn) => fn());
        // A message shown as sent stays until its turn comes, unless the snapshot has it (working, or queued).
        const shown = sending.get(id);
        // (A fork shown before it was made, that is: what it had shown was this window's own.)
        const kept = shown && forksMaking.has(id) && !state.busy && !state.queued?.length ? existing.view.turns.find((t) => t.id === shown) : undefined;
        if (shown && !kept) sending.delete(id);
        batch(() => {
            if (fresh) setHandleVersion((v) => v + 1);
            existing.set(reconcile({ state, turns: kept ? [...snap.turns, { ...unwrap(kept) }] : snap.turns, agents: snap.agents ?? [], earlier: snap.earlier ?? 0, agentsMore: snap.agentsMore }, { key: "id", merge: false }));
            existing.setReady(true);
        });
        for (const fn of after) fn?.();
        return existing;
    }
    const h = createRoot(() => {
        const [view, set] = createStore<SessionView>({ state, turns: snap.turns, agents: snap.agents ?? [], earlier: snap.earlier ?? 0, agentsMore: snap.agentsMore });
        const [draft, setDraft] = createSignal<Draft | undefined>();
        const [ready, setReady] = createSignal(true);
        // While no input box has taken it (the session isn't shown), another draft adds to it rather than replacing it.
        const addDraft = (d: Draft) => setDraft((prev) => (prev ? { text: [prev.text, d.text].filter((t) => t).join("\n"), images: [...(prev.images ?? []), ...(d.images ?? [])], files: [...(prev.files ?? []), ...(d.files ?? [])], after: prev.after || d.after } : d));
        return { id, ready, setReady, view, set, seq: snap.seq, epoch: snap.epoch, queue: [] as SessionOp[], scheduled: false, draft, setDraft, addDraft, lastUsed: Date.now() };
    });
    handles.set(id, h);
    for (const d of draftsFor.get(id) ?? []) h.addDraft(d);
    draftsFor.delete(id);
    trim(id);
    setHandleVersion((v) => v + 1);
    return h;
}

/**
 * What came back to the input box of a session this window hasn't opened (a suggested task started from here whose
 * first message a hook stopped): it's there when the session is opened. The latest few sessions'.
 */
const draftsFor = new Map<string, Draft[]>();
export function keepDraft(id: string, d: Draft) {
    draftsFor.set(id, [...(draftsFor.get(id) ?? []), d]);
    if (draftsFor.size > 20) draftsFor.delete(draftsFor.keys().next().value!);
}

/**
 * A session this window had open, back after its connection dropped with only what it missed (SessionResumed): those
 * ops, after any still waiting, on the view as it is; where it was read, the turns it had paged in, all kept.
 */
export function caughtUp(h: SessionHandle, r: SessionResumed): SessionHandle {
    const after = [...(renewing.get(h.id) ?? [])].map((fn) => fn());
    h.queue.push(...r.ops);
    h.seq = r.seq;
    flush(h);
    // Ops missed may have created files.
    if (mayCreateFiles(r.ops)) paths.forgetMissing(h.id);
    sessionPresent(h.id);
    h.setReady(true);
    for (const fn of after) fn?.();
    return h;
}

/** `fn` among those told of the session `id`. Returns what takes it out. */
function addTo<T>(told: Map<string, Set<T>>, id: string, fn: T): () => void {
    let set = told.get(id);
    if (!set) told.set(id, (set = new Set()));
    set.add(fn);
    return () => {
        set.delete(fn);
        if (!set.size && told.get(id) === set) told.delete(id);
    };
}

/** What's shown of each session, told when it comes again (adopt): read with the turns it had, it returns what to do with those it has now. */
const renewing = new Map<string, Set<() => (() => void) | void>>();

/**
 * `fn` runs as `h` comes again from the server (a reconnect, a reload), with its turns as they were; what it returns,
 * with them as they are now. They may be numbered anew: the server may have read the session in again meanwhile.
 * Returns what stops it.
 */
export function onRenew(h: SessionHandle, fn: () => (() => void) | void): () => void {
    return addTo(renewing, h.id, fn);
}

/** What's shown of each session, told when its turns are replaced (a rewind's reset) after they're applied. */
const resetting = new Map<string, Set<() => void>>();

/** `fn` runs once `h`'s turns have been replaced by the server's (a reset op). Returns what stops it. */
export function onReset(h: SessionHandle, fn: () => void): () => void {
    return addTo(resetting, h.id, fn);
}

/** No longer open here. */
export function letGo(h: SessionHandle) {
    handles.delete(h.id);
}

/**
 * Few sessions stay subscribed; the rest are closed (the server keeps running them). Those working or waiting on the
 * user stay, and aren't counted: KEEP_OPEN is of the others. Counted, twelve waiting on plans had every other session
 * closed, the one just left too, each opened afresh on the way back (another machine's: 119-137 ms, against 14-19).
 * Not one holding a message handed back that no box has taken yet: it'd be lost. Nor `opened`, just made or opened to
 * be shown (not yet the one in view): with the others all working or waiting on the user, it was the one closed, and
 * what was typed into it went nowhere. Nor one with a side chat open, which closing it would throw away.
 */
function trim(opened: string) {
    const kept = (h: SessionHandle) => h.view.state.busy || h.draft() !== undefined || h.view.state.sideChat !== undefined;
    let idle = 0;
    for (const h of handles.values()) if (!kept(h)) idle++;
    if (idle <= KEEP_OPEN) return;
    const shown = onScreen.beside();
    const old = [...handles.values()].filter((h) => h.id !== opened && h.id !== app.activeId && !shown.includes(h.id) && !kept(h)).sort((a, b) => a.lastUsed - b.lastUsed);
    for (const h of old.slice(0, idle - KEEP_OPEN)) {
        letGo(h);
        void rpc.call("session.close", { id: h.id }).catch(() => undefined);
    }
}

/**
 * A message shown as sent before the server has it (showSending): its turn, by session, until the server's own comes.
 * Shown only once the server's turn came, the prompt was on screen a round trip after Enter (13-16 ms here; a remote
 * link's round trip there).
 */
const sending = new Map<string, string>();
let sendingIds = 0;

/** `text`, sent to session `id` that isn't working, shown at once as its turn: undone by what's returned. */
export function showSending(id: string, text: string): (taken: boolean) => void {
    const h = handles.get(id);
    if (!h) return () => undefined;
    const turnId = `sending-${++sendingIds}`;
    // One still shown (taken, its turn not here yet) gives way: two at once would leave the first for good.
    const was = sending.get(id);
    if (was) dropSending(h, was);
    sending.set(id, turnId);
    h.set(produce((v) => {
        v.turns.push({ id: turnId, status: "running", prompt: { text }, blocks: [], startedAt: Date.now() });
    }));
    // Answered: what came before the answer (its turn, as a rule) is applied first, so no frame has neither. Taken but
    // its turn not here yet (a session still starting answers first): it stays until its turn or its place in the
    // queue comes (flush), for a moment at most.
    return (taken) => {
        if (h.queue.length) flush(h);
        if (!taken) return dropSending(h, turnId);
        if (sending.get(h.id) === turnId) setTimeout(() => dropSending(h, turnId), SENDING_WAIT_MS);
    };
}

/** How long a message shown as sent waits for its turn after the server took it. */
const SENDING_WAIT_MS = 15_000;

function dropSending(h: SessionHandle, turnId: string) {
    if (sending.get(h.id) !== turnId) return;
    sending.delete(h.id);
    h.set(produce((v) => {
        const i = v.turns.findIndex((t) => t.id === turnId);
        if (i >= 0) v.turns.splice(i, 1);
    }));
}

function flush(h: SessionHandle) {
    h.scheduled = false;
    if (!h.queue.length) return;
    const ops = h.queue;
    h.queue = [];
    // The server's turn for a message shown as sent takes its place, in the same update.
    const shown = sending.get(h.id);
    if (shown && ops.some((op) => op.op === "turn" || op.op === "reset" || (op.op === "state" && "queued" in op.patch))) batch(() => dropSending(h, shown));
    batch(() =>
        h.set(
            produce((v) => {
                for (const op of ops) applyOp(v, op);
            }),
        ),
    );
    if (ops.some((op) => op.op === "reset")) for (const fn of resetting.get(h.id) ?? []) fn();
    if (ops.some((op) => op.op === "turn")) letGoOutOfSight(h);
}

/**
 * A session open but out of sight keeps only the turns it shows when it's back; those before go, and come back as "Show
 * earlier" or scrolling up brings them, as for one opened anew. Left at its end (or never shown): what opening it anew
 * takes (openedKeeps), one turn at least. Left being read higher up: the pages down from there (restoredShown). Only the
 * one on screen let go of them (back at its end, nothing running): one working out of sight kept every turn it did, with
 * each step's input and output, about 190 KB a turn of sub-agent work (a real run, 8 sessions, 30 minutes: 48 MB of
 * window heap and climbing).
 * Measured only when the session has another turn (or its view has just gone): a step streaming in changes none before it.
 * Not one whose view is in the window: the one shown just before, which Panes keeps built out of sight (parked) to be
 * shown again as it was left, or one held on the stage while another opens. It's let go of once its view goes, after
 * that's kept where it was read (transcriptMounted).
 */
function letGoOutOfSight(h: SessionHandle, left = false) {
    if (h.id === app.activeId || onScreen.beside().includes(h.id) || handles.get(h.id) !== h) return;
    if (mountedViews.get(h.id)) return;
    const turns = h.view.turns;
    if (!left && trimmedAt.get(h) === turns.length) return;
    const saved = transcriptPositions.get(h.id);
    const reading = saved && !saved.bottom && saved.anchor;
    forgetEarlier(h, reading ? restoredShown(turns.map((t) => t.id), saved) : openedKeeps(turns));
    trimmedAt.set(h, h.view.turns.length);
}

/** How many transcript views each session has in the window (Panes: shown, parked, or held while another opens). */
const mountedViews = new Map<string, number>();

/**
 * A session's transcript view put in the window, or taken out (after it's kept where it was read): taken out, the
 * session is out of sight, and keeps only what opening it anew takes.
 */
export function transcriptMounted(h: SessionHandle, mounted: boolean) {
    const n = (mountedViews.get(h.id) ?? 0) + (mounted ? 1 : -1);
    if (n > 0) return void mountedViews.set(h.id, n);
    mountedViews.delete(h.id);
    if (!mounted) setTimeout(() => letGoOutOfSight(h, true), 0);
}

/** Each session's count of turns when letGoOutOfSight last looked. */
const trimmedAt = new WeakMap<SessionHandle, number>();

/**
 * How many of the latest turns a session opened anew is sent: as many as fit OPEN_BYTES back from the latest, one at
 * least, measured as the server measures them (Runtime.snapshot: each as JSON). What's here can be more than what's sent
 * (a step's whole output, not folded), so this keeps no more than an open would.
 */
export function openedKeeps(turns: readonly unknown[]): number {
    let size = 0;
    for (let i = turns.length - 1; i > 0; i--) {
        size += JSON.stringify(unwrap(turns[i])).length;
        if (size >= OPEN_BYTES) return turns.length - i;
    }
    return turns.length;
}

export function schedule(h: SessionHandle) {
    if (h.scheduled) return;
    h.scheduled = true;
    // Frames don't run in a hidden window; don't let updates wait for it to come back.
    if (document.visibilityState !== "visible") setTimeout(() => flush(h), 200);
    // On screen: in step with the frames. Not on screen: at once, asking for no frame (10 streaming out of sight drew
    // 20 frames a second that showed nothing).
    else if (h.id === app.activeId || onScreen.beside().includes(h.id)) onStep(() => flush(h));
    else setTimeout(() => flush(h), 0);
}

/** At the next frame, with whatever came before it (in order). */
export function flushSoon(h: SessionHandle) {
    if (document.visibilityState !== "visible") return schedule(h);
    requestAnimationFrame(() => flush(h));
}

/** The server closed the session (archived with its worktree): this window no longer has it open. */
export function dropHandle(id: string) {
    if (!handles.delete(id)) return;
    setHandleVersion((v) => v + 1);
}

/**
 * Turns before those the window has (it opened with its last OPEN_TURNS), put in before them: `count` more, back to
 * the turn holding message `through`, or `all` of them. False when they couldn't be had (the session's turns were
 * replaced meanwhile, as by a rewind: then it has them all already) or the server didn't answer.
 */
export function loadEarlier(h: SessionHandle, how: { count?: number; through?: { seg: number; index: number }; all?: boolean; upTo?: number } = {}): Promise<boolean> {
    const going = loadingEarlier.get(h.id);
    // One at a time: the next asks from where that one left off.
    const run = (going ?? Promise.resolve(true)).then(async () => {
        // A page far up asked for while one is here already (with its gap): that one goes back into the gap first.
        if (how.upTo !== undefined && h.view.gap) dropPage(h);
        if (!h.view.earlier) return true;
        const first = h.view.turns[0]?.id;
        if (!first) return false;
        const page = await rpc.call("session.turns", { id: h.id, before: first, fold: !prefs.expandActivity, ...how });
        // Ops sent before this answer are in it: those still queued go first, to the turns already here.
        flush(h);
        if (h.view.turns[0]?.id !== first) return false;
        batch(() => h.set(produce((v) => {
            v.turns.unshift(...page.turns);
            v.earlier = page.earlier;
            if (page.skipped && page.turns.length) v.gap = { after: page.turns.at(-1)!.id, count: page.skipped };
            takeAgents(v, page.agents);
        })));
        return true;
    });
    const settled = run.catch(() => false);
    loadingEarlier.set(h.id, settled);
    void settled.finally(() => { if (loadingEarlier.get(h.id) === settled) loadingEarlier.delete(h.id); });
    return settled;
}

/**
 * The sub-agents of turns fetched since, whole: the window had only what its list shows of them (AgentRun.partial), or
 * only counted them (agentsMore). One listed, of a turn sent folded, doesn't take the place of one whole.
 */
function takeAgents(v: SessionView, agents: AgentRun[] | undefined) {
    for (const a of agents ?? []) {
        const i = v.agents.findIndex((x) => x.id === a.id);
        if (i < 0) {
            v.agents.push(a);
            if (v.agentsMore) v.agentsMore = lessAgents(v.agentsMore, a);
        } else if (!a.partial || v.agents[i]!.partial) v.agents[i] = a;
    }
}

/** The page before a gap let go of: its turns are the gap's (earlier than them, `earlier`'s), and no gap is left. */
function dropPage(h: SessionHandle) {
    const gap = h.view.gap;
    if (!gap) return;
    const at = h.view.turns.findIndex((t) => t.id === gap.after);
    batch(() => h.set(produce((v) => {
        v.turns.splice(0, at + 1);
        v.earlier = (v.earlier ?? 0) + at + 1 + gap.count;
        v.gap = undefined;
    })));
}

/** The gap's next page (those after the page fetched far up), in one request: false when it couldn't be had, "moved" when the gap changed meanwhile. */
const fillingGap = new Map<string, Promise<boolean | "moved">>();
/** `put`: told, in the same update, how many turns went in (a view counting what it shows from the end shows them too). */
export function fillGap(h: SessionHandle, count = 40, put?: (n: number) => void): Promise<boolean | "moved"> {
    const going = fillingGap.get(h.id);
    if (going) return going;
    const run = (async () => {
        const gap = h.view.gap;
        if (!gap) return true;
        const at = h.view.turns.findIndex((t) => t.id === gap.after);
        const next = h.view.turns[at + 1]?.id;
        if (at < 0 || !next) return "moved";
        const page = await rpc.call("session.turns", { id: h.id, before: next, after: gap.after, count, fold: !prefs.expandActivity });
        flush(h);
        const now = h.view.gap;
        if (!now || now.after !== gap.after || h.view.turns[at + 1]?.id !== next) return "moved";
        batch(() => {
            put?.(page.turns.length);
            h.set(produce((v) => {
            v.turns.splice(at + 1, 0, ...page.turns);
            v.gap = page.skipped && page.turns.length ? { after: page.turns.at(-1)!.id, count: page.skipped } : undefined;
            takeAgents(v, page.agents);
            }));
        });
        return true;
    })().catch(() => false);
    fillingGap.set(h.id, run);
    void run.finally(() => { if (fillingGap.get(h.id) === run) fillingGap.delete(h.id); });
    return run;
}

/** Whole before its view opens (a sub-agent of a turn the window doesn't have): the view's first frame is all of it. */
export function agentReady(agentId: string): Promise<void> {
    for (const h of handles.values()) {
        const a = h.view.agents.find((x) => x.id === agentId);
        if (a) return a.partial ? loadAgent(h, agentId) : Promise.resolve();
    }
    return Promise.resolve();
}

/**
 * The window keeps only the last `keep` of a session's turns (the reader's back at its end after reading far up): the
 * rest are as the session opened without them (`earlier`, session.turns has them), and their sub-agents as their list
 * shows them. What it holds stays what's on screen, not all it was ever scrolled through.
 */
export function forgetEarlier(h: SessionHandle, keep: number) {
    const drop = h.view.turns.length - keep;
    // Not while a page of them is coming: it's put in before the first it has.
    if (drop <= 0 || loadingEarlier.has(h.id)) return;
    batch(() => h.set(produce((v) => {
        // Past a gap: what's let go of before it, and the gap with it, are earlier ones now.
        const gapAt = v.gap ? v.turns.findIndex((t) => t.id === v.gap!.after) : -1;
        const gone = new Set(v.turns.splice(0, drop).map((t) => t.id));
        v.earlier = (v.earlier ?? 0) + drop;
        if (v.gap && gapAt >= 0 && drop > gapAt) {
            v.earlier += v.gap.count;
            v.gap = undefined;
        }
        v.agents = v.agents.map((a) => {
            if (!gone.has(a.turnId) || a.partial || a.status === "running" || a.status === "waiting") return a;
            const { blocks: _b, prompt: _p, report: _r, ...listed } = a;
            return { ...listed, blocks: [], partial: true };
        });
    })));
}

/** A count of sub-agents not sent, less one that has come (with its turn). */
function lessAgents(more: AgentsMore, a: AgentRun): AgentsMore | undefined {
    const count = more.count - 1;
    return count > 0 ? { count, failed: Math.max(0, more.failed - (a.status === "failed" ? 1 : 0)) } : undefined;
}

/** Each session's fetch of its sub-agents' list under way (loadAgentList). */
const loadingAgentList = new Map<string, Promise<void>>();

/**
 * The sub-agents a session's window was only told the number of (agentsMore: finished, of turns it hasn't been sent),
 * as their rows show them: for its Agents list's Finished fold, as that's shown.
 */
export function loadAgentList(h: SessionHandle): Promise<void> {
    const going = loadingAgentList.get(h.id);
    if (going) return going;
    const run = rpc.call("session.agentList", { id: h.id }).then((list) => {
        h.set(produce((v) => {
            const have = new Set(v.agents.map((a) => a.id));
            // In the server's order (as they started), those the window has kept where they are.
            for (const a of list) if (!have.has(a.id)) v.agents.push(a);
            v.agentsMore = undefined;
        }));
    }, () => undefined).finally(() => loadingAgentList.delete(h.id));
    loadingAgentList.set(h.id, run);
    return run;
}

/** Each turn's fetch under way (loadTurn). */
const loadingTurn = new Map<string, Promise<void>>();

/**
 * A turn whole, and its sub-agents, for one sent with its work folded (Turn.folded), put in its place: as its work is
 * about to be shown (opened, found in), which waits for it.
 */
export function loadTurn(h: SessionHandle | undefined, turnId: string): Promise<void> {
    if (!h || !h.view.turns.some((t) => t.id === turnId && t.folded)) return Promise.resolve();
    const key = `${h.id}:${turnId}`;
    const going = loadingTurn.get(key);
    if (going) return going;
    const run = rpc.call("session.turn", { id: h.id, turnId }).then((r) => {
        if (!r) return;
        // Ops sent before this answer are in it: those still queued go first.
        flush(h);
        batch(() => h.set(produce((v) => {
            // Filled in where it is (the same turn: its view isn't made again).
            const t = v.turns.find((x) => x.id === turnId);
            if (t?.folded) {
                Object.assign(t, r.turn);
                delete t.folded;
            }
            for (const a of r.agents) {
                const j = v.agents.findIndex((x) => x.id === a.id);
                if (j < 0) v.agents.push(a);
                else if (v.agents[j]!.partial) v.agents[j] = a;
            }
        })));
    }, () => undefined).finally(() => loadingTurn.delete(key));
    loadingTurn.set(key, run);
    return run;
}

/** Each block's fetch under way (loadBlock). */
const loadingBlock = new Map<string, Promise<void>>();

/**
 * A block of a turn the window has whole, for one sent without all of itself (a finished turn's thought, without its
 * text: ThinkingBlock.omitted), put in its place.
 */
export function loadBlock(sessionId: string, blockId: string): Promise<void> {
    const h = handles.get(sessionId);
    // Only one still without its text: a whole one has nothing more to bring.
    const turn = h?.view.turns.findLast((t) => t.blocks.some((b) => b.id === blockId && b.t === "thinking" && b.omitted));
    if (!h || !turn) return Promise.resolve();
    const key = `${sessionId}:${blockId}`;
    const going = loadingBlock.get(key);
    if (going) return going;
    const turnId = turn.id;
    const run = rpc.call("session.block", { id: sessionId, turnId, blockId }).then((b) => {
        if (!b) return;
        h.set(produce((v) => {
            const t = v.turns.findLast((x) => x.id === turnId);
            const i = t ? t.blocks.findIndex((x) => x.id === blockId) : -1;
            // Still without it (not sent again whole since).
            const was = t?.blocks[i];
            if (was?.t === "thinking" && was.omitted) t!.blocks[i] = b;
        }));
    }, () => undefined).finally(() => loadingBlock.delete(key));
    loadingBlock.set(key, run);
    return run;
}

/** Each sub-agent's fetch under way (loadAgent): one at a time. */
const loadingAgent = new Map<string, Promise<void>>();

/**
 * A sub-agent whole, for one the window has only what its list shows of (AgentRun.partial: its turn wasn't sent): its
 * steps, instructions and report, put in its place. Nothing when it's whole already or the server no longer has it.
 */
export function loadAgent(h: SessionHandle, agentId: string): Promise<void> {
    const key = `${h.id}:${agentId}`;
    const going = loadingAgent.get(key);
    if (going) return going;
    const run = rpc.call("session.agent", { id: h.id, agentId }).then((a) => {
        if (!a) return;
        h.set(produce((v) => {
            const i = v.agents.findIndex((x) => x.id === agentId);
            // Whole by now (its turn came, or it ran again): that's the latest.
            if (i >= 0 && v.agents[i]!.partial) v.agents[i] = a;
        }));
    }, () => undefined).finally(() => loadingAgent.delete(key));
    loadingAgent.set(key, run);
    return run;
}

/** The fetch of earlier turns under way for this session, if one is (one fetched ahead, say): done when it is. */
export function earlierArriving(h: SessionHandle): Promise<boolean> {
    return loadingEarlier.get(h.id) ?? Promise.resolve(true);
}

/**
 * The turns back to `key`'s, in one request: where the session was being read, opened again with fewer turns than that
 * (new ones pushed it out). Undefined, with nothing asked, when it's here already or would be here if it still were.
 */
export function loadEarlierTo(h: SessionHandle, key: TurnKey): Promise<boolean> | undefined {
    const near = key.near;
    if (!near || !h.view.earlier || keyedTurn(h.view.turns, key)) return undefined;
    const first = h.view.turns.find((t) => t.pos)?.pos;
    if (first && !placeBefore(near, first)) return undefined;
    return loadEarlier(h, { through: near, count: 1, upTo: 40 });
}

/** A Claude Code or Codex session of this folder, as a Cavvy session (a new one, or the one that already holds it). */
export async function importCliSession(cwd: string, source: string, id: string): Promise<SessionHandle> {
    const snap = await rpc.call("cliSessions.import", { cwd, source, id });
    return adopt(snap);
}

/** Forks shown before they're made (forkSession), by the session each is a fork of: a message sent to one that fails goes back there. */
export const forksMaking = new Map<string, string>();

/** The session `id` is a fork of, while that fork is being made. */
export function forkMakingOf(id: string): string | undefined {
    return forksMaking.get(id);
}

/** Deleted sessions (until they're brought back): an input box going away doesn't keep their draft. */
export const deleted = new Map<string, symbol>();
/** Invalidate search answers when a deletion or its restoration is observed. */
export const [sessionPresenceVersion, setSessionPresenceVersion] = createSignal(0);
export const wasDeleted = (id: string) => { sessionPresenceVersion(); return deleted.has(id); };
export function sessionPresent(id: string) {
    if (deleted.delete(id)) setSessionPresenceVersion((v) => v + 1);
}

/** The folder Home goes to from a session: the project it was started from, for one in a worktree Cavvy made it there. */
export function homeFolderOf(id: string, cwd: string): string {
    return rowOf(id)?.from ?? handleFor(id)?.view.state.from ?? cwd;
}
