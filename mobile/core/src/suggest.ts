// A task the agent suggested, as a row: the same choices, checks and words as the window's card
// (gui/src/components/blocks/SuggestCard.tsx), started by the same code (gui/src/state/suggestions.ts).

import { beginStart, forgetStart, startingTask } from "../../../gui/src/state/suggestion-starts";
import { suggestionChoices, suggestionSource } from "../../../src/agent/suggest-start";
import { startBlocked, startOffline } from "../../../gui/src/lib/suggestion-form";
import { createSignal } from "solid-js";
import { createStore } from "solid-js/store";
import type { EffortLevel, SuggestionCard, SuggestionRow, SuggestionStarted, SuggestionState } from "@shared/protocol";
import { connOn, handleFor, machineOf, toast } from "../../../gui/src/state/app";
import { awayKey, defaultsOf, linkOn, listsOn, loadMachine, modelsKnownOn, modelsOf, openStarted, setSuggestion, START_LIMITS, startedOn, startSuggestion, visible, whyLine, windowCalls } from "../../../gui/src/state/suggestions";
import { cardOf, combinedTask, keyOf as rowKey, startedFrom, togetherCalls } from "../../../gui/src/state/suggested";
import { setFolderPickerOpen } from "../../../gui/src/state/ui";
import { basename, plural } from "../../../gui/src/lib/format";
import { NO_PROJECT } from "../../../gui/src/lib/home-project";
import { modelName } from "../../../gui/src/lib/model-catalog";
import { effortLevels, effortOf, takesEffort } from "../../../gui/src/lib/effort";
import { machineOfKey } from "./hub";
import { peerName } from "./whose";
import type { Row } from "./rows";
import { view } from "./view";

interface Draft {
    title?: string;
    prompt?: string;
    on?: string;
    cwd?: string;
    /** `cwd` is that machine's folder for sessions without a project. */
    none?: boolean;
    model?: string;
    effort?: EffortLevel;
    worktree?: boolean;
    resume?: string;
}
interface Card {
    draft: Draft;
    /** Something it starts with was changed since the last Start. */
    changed?: boolean;
    problem?: { message: string; retry?: boolean };
    /** Started from here, whether or not the suggesting session could be told. */
    started?: SuggestionStarted;
    /** The target's models couldn't be listed. */
    unlisted?: string;
}

const [cards, setCards] = createStore<Record<string, Card>>({});
/** Cards read from their machine for the Suggested page, where the session needn't be open; several as one among them. */
const [read, setRead] = createStore<Record<string, { card: SuggestionCard; rows: SuggestionRow[] }>>({});
/** Suggested since the page was last looked at: how many, for the way to it. */
export const [fresh, setFresh] = createSignal(0);
const keyOf = (session: string, id: string) => `${session}#${id}`;
const boxOf = (on: string | undefined) => machineOfKey(on)?.name ?? on ?? "this phone";
const later = (fn: () => void) => queueMicrotask(fn);

/** What it would start with now, from what was picked and what the agent and its session say. */
function picks(session: string, s: SuggestionState, key: string) {
    const d = cards[key]?.draft ?? {};
    const from = suggestionSource(handleFor(session)?.view.state, read[key]?.card.from);
    const home = machineOf(session);
    const on = d.on ?? home;
    return {
        ...suggestionChoices({ home, on, from, hint: s.hint, models: modelsOf(on), defaults: defaultsOf(on), picked: d }),
        title: d.title ?? visible(s.title),
        prompt: d.prompt ?? visible(s.prompt ?? "", true),
        resume: d.resume,
        from: from?.title ?? "",
    };
}

function blockedBy(p: ReturnType<typeof picks>, card: Card | undefined): string | undefined {
    const k = awayKey(p.on);
    return startBlocked(p, p.title, p.prompt, { known: modelsKnownOn(k), failed: card?.unlisted === (k ?? "") }, (on) => startOffline(connOn(awayKey(on))), boxOf);
}

const card = (key: string) => {
    if (!cards[key]) setCards(key, { draft: {} });
    return cards[key]!;
};

export function suggestionRow(session: string, s: SuggestionState, id = s.id): Row {
    const key = keyOf(session, id);
    const c = cards[key];
    const done = (s.state === "started" ? s.started : undefined) ?? (s.state === "dismissed" ? undefined : c?.started);
    if (done) {
        const on = startedOn(session, done);
        return { k: "suggest", id, state: "started", bad: done.problem ? true : undefined, text: done.problem ? `Started, but the prompt wasn't sent: ${done.problem}` : `Started “${visible(done.title)}”${on !== machineOf(session) ? ` on ${boxOf(on)}` : ""}` };
    }
    if (s.state === "dismissed") return { k: "suggest", id, state: "dismissed", text: `Dismissed “${visible(s.title)}”` };
    const p = picks(session, s, key);
    const k = awayKey(p.on);
    if (k !== undefined && !modelsKnownOn(k) && c?.unlisted !== k) later(() => void loadMachine(k).then(() => c?.unlisted && setCards(key, "unlisted", undefined), () => (card(key), setCards(key, "unlisted", k))));
    const starting = startingTask(key, s);
    const blocked = blockedBy(p, c);
    const why = whyLine(s);
    return {
        k: "suggest", id, state: "pending", title: p.title, prompt: p.prompt, why: why && visible(why), starting: starting || undefined, blocked, retry: c?.problem?.retry || undefined,
        message: c?.problem?.message || (c?.changed ? undefined : s.failed) || undefined,
        model: p.model ? modelName(p.model) : p.ref?.split(":").slice(1).join(":"), ref: p.ref, provider: p.ref?.split(":")[0], effort: p.effort, effortName: effortOf(p.effort)?.label, on: p.on, box: boxOf(p.on), cwd: p.cwd, folder: p.none ? NO_PROJECT : p.cwd ? basename(p.cwd) : undefined, none: p.none || undefined, worktree: p.worktree,
        titleMax: START_LIMITS.title,
    };
}

const suggestion = (session: string, id: string) => handleFor(session)?.view.state.suggestions?.find((x) => x.id === id) ?? read[keyOf(session, id)]?.card.suggestion;

/** What can be picked for it, on the machine it would start on. */
function choices(session: string, s: SuggestionState, id: string) {
    const p = picks(session, s, keyOf(session, id));
    return {
        groups: listsOn(awayKey(p.on)).models().map((g) => ({ provider: g.provider, name: g.providerName, models: g.models.filter((m) => !m.deprecated).map((m) => ({ ref: m.ref, name: modelName(m), on: m.ref === p.ref || undefined })) })).filter((g) => g.models.length),
        efforts: p.model && takesEffort(p.model) ? effortLevels(p.model).map((e) => ({ id: e.id, name: e.label, on: e.id === p.effort || undefined })) : [],
    };
}

/** A task's card, read from its machine for the Suggested page. */
export async function readCard(r: SuggestionRow): Promise<SuggestionCard> {
    const card = await cardOf(r);
    const key = rowKey(r);
    // No title to type there: one emptied in the chat's card is the task's own.
    if (cards[key] && !cards[key]!.draft.title?.trim()) setCards(key, "draft", "title", undefined);
    setRead(key, { card, rows: [r] });
    return card;
}
/** Several as one: a card of their own, its id not any task's. */
export async function readTogether(rows: SuggestionRow[]): Promise<{ session: string; task: string }> {
    const card = await combinedTask(rows);
    const session = rows[0]!.session, task = `several:${rows.map(rowKey).join(" ")}`;
    setCards(keyOf(session, task), { draft: {} });
    setRead(keyOf(session, task), { card, rows });
    return { session, task };
}

export function editSuggestion(session: string, id: string, patch: Draft) {
    const key = keyOf(session, id);
    card(key);
    if (patch.on !== undefined || patch.cwd !== undefined || patch.worktree !== undefined) {
        forgetStart(key);
        setCards(key, "draft", "resume", undefined);
        if (patch.on !== undefined) setCards(key, "draft", "cwd", undefined);
    }
    setCards(key, "draft", (d) => ({ ...d, ...patch }));
    setCards(key, { problem: undefined, changed: true });
}

/** `page`: from the Suggested page, whose list it leaves. */
export async function startIt(session: string, id: string, page = false): Promise<void> {
    const key = keyOf(session, id);
    const s = suggestion(session, id);
    const c = card(key);
    if (!s || c.started) return;
    const p = picks(session, s, key);
    const blocked = blockedBy(p, c);
    if (blocked) return void setCards(key, "problem", { message: blocked });
    const attempt = beginStart(key, s);
    if (!attempt) return;
    setCards(key, "problem", undefined);
    const rows = page ? (read[key]?.rows ?? []) : [];
    try {
        const out = await startSuggestion(
            { sessionId: session, from: { title: p.from, on: p.home, peer: peerName(machineOfKey(p.home)) }, suggestion: s, on: p.on, cwd: p.cwd, title: p.title.trim(), prompt: p.prompt.trim(), model: p.ref!, effort: p.effort, worktree: p.worktree, resume: p.resume },
            { ...windowCalls(() => attempt.alive() && void startIt(session, id, page)), ...(rows.length > 1 ? togetherCalls(rows) : {}), alive: attempt.alive, claimed: attempt.claimed },
        );
        if (!attempt.alive()) return;
        if ((out.kind === "failed" || out.kind === "trust") && out.resume) setCards(key, "draft", "resume", out.resume);
        if (out.kind === "failed") setCards(key, "problem", out.message ? { message: out.message, retry: out.retry } : undefined);
        else if (out.kind === "started") {
            setCards(key, { draft: {}, started: out.started });
            if (!rows.length) return;
            startedFrom(rows);
            toast(rows.length > 1 ? `${plural(rows.length, "task")} started` : "Task started", "success", { label: "Open", run: () => openStarted(session, out.started) });
        }
    } finally {
        attempt.finish();
    }
}

export const dismiss = (session: string, id: string) => setSuggestion(session, id, "dismissed");
export const restore = (session: string, id: string) => setSuggestion(session, id, "pending");
export function openIt(session: string, id: string) {
    const started = suggestion(session, id)?.started ?? cards[keyOf(session, id)]?.started;
    if (started) openStarted(session, started);
    return started?.sessionId;
}

/** A folder on the machine it would start on. */
export async function pickFolder(session: string, id: string): Promise<void> {
    const s = suggestion(session, id), key = keyOf(session, id);
    if (!s) return;
    const { on, cwd } = picks(session, s, key);
    const link = await linkOn(on);
    const dir = await new Promise<string | undefined>((then) => setFolderPickerOpen({ then, link, start: cwd || "~", title: "Choose a folder" }));
    if (!dir) return;
    // What the folder is, by its own machine's word.
    const none = await link.call("projects.inspect", { path: dir }).then((i) => i.none, () => undefined);
    // Another machine picked meanwhile: this path is the other one's.
    if (picks(session, s, key).on === on) editSuggestion(session, id, { cwd: dir, none });
}

view<{ id: string; task: string }>("suggestion", (p) => () => {
    const s = suggestion(p.id, p.task);
    return s ? { ...suggestionRow(p.id, s, p.task), ...choices(p.id, s, p.task) } : null;
});
