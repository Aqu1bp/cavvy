// A task the agent suggested, as a row: the same choices, checks and words as the window's card
// (gui/src/components/blocks/SuggestCard.tsx), started by the same code (gui/src/state/suggestions.ts).

import { createSignal } from "solid-js";
import { createStore } from "solid-js/store";
import type { EffortLevel, SuggestionCard, SuggestionRow, SuggestionStarted, SuggestionState } from "@shared/protocol";
import { app, connOn, handleFor, machineOf, toast } from "../../../gui/src/state/app";
import { awayKey, chooseEffort, chooseModel, defaultsOf, linkOn, listsOn, loadMachine, modelsKnownOn, modelsOf, openStarted, setSuggestion, START_LIMITS, startedOn, startSuggestion, visible, whyLine, windowCalls } from "../../../gui/src/state/suggestions";
import { cardOf, keyOf as rowKey, startedFrom, together, togetherCalls } from "../../../gui/src/state/suggested";
import { setFolderPickerOpen } from "../../../gui/src/state/ui";
import { plural } from "../../../gui/src/lib/format";
import { modelName } from "../../../gui/src/components/ModelPicker";
import { effortLevels, effortOf, takesEffort } from "../../../gui/src/lib/effort";
import { machineOfKey } from "./hub";
import type { Row } from "./rows";
import { view } from "./view";

interface Draft {
    title?: string;
    prompt?: string;
    on?: string;
    cwd?: string;
    model?: string;
    effort?: EffortLevel;
    worktree?: boolean;
    resume?: string;
}
interface Card {
    draft: Draft;
    busy?: boolean;
    /** Something it starts with was changed since the last Start. */
    changed?: boolean;
    problem?: { message: string; retry?: boolean };
    /** Started from here, whether or not the suggesting session could be told. */
    started?: SuggestionStarted;
    /** The target's models couldn't be listed. */
    unlisted?: string;
    /** When this phone first saw the claim it's under, by its own clock. */
    claim?: { at: number; seen: number };
    stale?: boolean;
}

const [cards, setCards] = createStore<Record<string, Card>>({});
/** Cards read from their machine for the Suggested page, where the session needn't be open; several as one among them. */
const [read, setRead] = createStore<Record<string, { card: SuggestionCard; rows: SuggestionRow[] }>>({});
/** Suggested since the page was last looked at: how many, for the way to it. */
export const [fresh, setFresh] = createSignal(0);
const attempts = new Map<string, number>();
/** A claim this old with no word since may be taken over (the server's SUGGEST_LIMITS.staleClaimMs). */
const STALE_CLAIM_MS = 60_000;

const keyOf = (session: string, id: string) => `${session}#${id}`;
const boxOf = (on: string | undefined) => machineOfKey(on)?.name ?? on ?? "this phone";
const later = (fn: () => void) => queueMicrotask(fn);

/** What it would start with now, from what was picked and what the agent and its session say. */
function picks(session: string, s: SuggestionState, key: string) {
    const d = cards[key]?.draft ?? {};
    const open = handleFor(session)?.view.state, page = read[key]?.card.from;
    // The folder as the page read it: with the session's worktree gone, the project it was made from.
    const from = open ? { title: open.title ?? "", cwd: page?.cwd ?? open.cwd, model: open.model?.ref, effort: open.effort, git: page?.git ?? Boolean(open.branch) } : page;
    const home = machineOf(session);
    const on = d.on ?? home;
    const models = modelsOf(on);
    const own = from?.model;
    const ref = chooseModel({ picked: d.model, hint: s.hint?.model, suggester: own, targetDefault: defaultsOf(on)?.model, models });
    const model = models.find((m) => m.ref === ref);
    return {
        on, home, models, ref, model,
        title: d.title ?? visible(s.title),
        prompt: d.prompt ?? visible(s.prompt ?? "", true),
        cwd: d.cwd ?? (on === home ? (from?.cwd ?? "") : ""),
        effort: chooseEffort(model, { picked: d.effort, hint: s.hint?.effort, suggester: ref === own ? from?.effort : undefined, targetDefault: defaultsOf(on)?.effort }),
        worktree: d.worktree ?? Boolean(from?.git),
        resume: d.resume,
        from: from?.title ?? "",
    };
}

function blockedBy(p: ReturnType<typeof picks>, card: Card | undefined): string | undefined {
    const k = awayKey(p.on);
    if (["reconnecting", "unavailable", "unauthorized"].includes(connOn(k))) return `${boxOf(p.on)} isn't connected.`;
    if (!modelsKnownOn(k)) return card?.unlisted === (k ?? "") ? `${boxOf(p.on)} didn't answer.` : "Loading models…";
    if (!p.title.trim()) return "Give it a title.";
    if (!p.prompt.trim()) return "Write what to do.";
    if (p.prompt.trim().length > START_LIMITS.prompt) return "Shorten the prompt.";
    if (!p.model) return "Pick a model.";
    return p.cwd ? undefined : "Choose a folder.";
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
    if (s.state === "starting" && c?.claim?.at !== (s.claimedAt ?? 0)) later(() => {
        card(key);
        setCards(key, { claim: { at: s.claimedAt ?? 0, seen: Date.now() }, stale: false });
        setTimeout(() => cards[key]?.claim?.at === (s.claimedAt ?? 0) && setCards(key, "stale", true), STALE_CLAIM_MS + 50);
    });
    const starting = (Boolean(c?.busy) || s.state === "starting") && !c?.stale;
    const blocked = blockedBy(p, c);
    const why = whyLine(s);
    return {
        k: "suggest", id, state: "pending", title: p.title, prompt: p.prompt, why: why && visible(why), starting: starting || undefined, blocked, retry: c?.problem?.retry || undefined,
        message: c?.problem?.message || (c?.changed ? undefined : s.failed) || undefined,
        model: p.model ? modelName(p.model) : p.ref?.split(":").slice(1).join(":"), ref: p.ref, provider: p.ref?.split(":")[0], effort: p.effort, effortName: effortOf(p.effort)?.label, on: p.on, box: boxOf(p.on), cwd: p.cwd, folder: p.cwd?.split("/").filter(Boolean).at(-1), worktree: p.worktree,
        titleMax: START_LIMITS.title,
    };
}

const suggestion = (session: string, id: string) => handleFor(session)?.view.state.suggestions?.find((x) => x.id === id) ?? read[keyOf(session, id)]?.card.suggestion;

/** Machine `on` as others know it: a server by its name, a computer as its servers call it (src/server/far-peers.ts HOME_NAME). */
export const peerOf = (on: string | undefined) => (on !== undefined && /^[a-z0-9][a-z0-9-]{0,39}$/.test(on) ? on : machineOfKey(on)?.platform === "darwin" ? "mac" : "desktop");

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
    const all = await Promise.all(rows.map(cardOf));
    const session = rows[0]!.session, task = `several:${rows.map(rowKey).join(" ")}`;
    setCards(keyOf(session, task), { draft: {} });
    setRead(keyOf(session, task), { card: together(all), rows });
    return { session, task };
}

/** Let go of the Start under way: where or what it starts changed, or it didn't answer. */
function forget(key: string) {
    attempts.set(key, (attempts.get(key) ?? 0) + 1);
    setCards(key, "busy", false);
}

export function editSuggestion(session: string, id: string, patch: Draft) {
    const key = keyOf(session, id);
    card(key);
    if (patch.on !== undefined) forget(key), setCards(key, "draft", (d) => ({ ...d, cwd: undefined, resume: undefined }));
    if (patch.cwd !== undefined) forget(key), setCards(key, "draft", "resume", undefined);
    setCards(key, "draft", (d) => ({ ...d, ...patch }));
    setCards(key, { problem: undefined, changed: true });
}

/** `page`: from the Suggested page, whose list it leaves. */
export async function startIt(session: string, id: string, page = false): Promise<void> {
    const key = keyOf(session, id);
    const s = suggestion(session, id);
    const c = card(key);
    if (!s || ((c.busy || s.state === "starting") && !c.stale)) return;
    const p = picks(session, s, key);
    const blocked = blockedBy(p, c);
    if (blocked) return void setCards(key, "problem", { message: blocked });
    const attempt = (attempts.get(key) ?? 0) + 1;
    const mine = () => attempts.get(key) === attempt;
    attempts.set(key, attempt);
    setCards(key, { busy: true, problem: undefined });
    const rows = page ? (read[key]?.rows ?? []) : [];
    // A claim that never answers doesn't keep Start away for good.
    const deadline = setTimeout(() => mine() && forget(key), STALE_CLAIM_MS);
    try {
        const out = await startSuggestion(
            { sessionId: session, from: { title: p.from, on: p.home, peer: peerOf(p.home) }, suggestion: s, on: p.on, cwd: p.cwd, title: p.title.trim(), prompt: p.prompt.trim(), model: p.ref!, effort: p.effort, worktree: p.worktree, resume: p.resume },
            { ...windowCalls(() => mine() && void startIt(session, id, page)), ...(rows.length > 1 ? togetherCalls(rows) : {}), alive: mine, claimed: () => clearTimeout(deadline) },
        );
        if (!mine()) return;
        if ((out.kind === "failed" || out.kind === "trust") && out.resume) setCards(key, "draft", "resume", out.resume);
        if (out.kind === "failed") setCards(key, "problem", out.message ? { message: out.message, retry: out.retry } : undefined);
        else if (out.kind === "started") {
            setCards(key, { draft: {}, started: out.started });
            if (!rows.length) return;
            startedFrom(rows);
            toast(rows.length > 1 ? `${plural(rows.length, "task")} started` : "Task started", "success", { label: "Open", run: () => openStarted(session, out.started) });
        }
    } finally {
        clearTimeout(deadline);
        if (mine()) setCards(key, "busy", false);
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
    // Another machine picked meanwhile: this path is the other one's.
    if (dir && picks(session, s, key).on === on) editSuggestion(session, id, { cwd: dir });
}

view<{ id: string; task: string }>("suggestion", (p) => () => {
    const s = suggestion(p.id, p.task);
    return s ? { ...suggestionRow(p.id, s, p.task), ...choices(p.id, s, p.task) } : null;
});
