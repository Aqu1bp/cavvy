// The message box: what's typed and attached, by session (or Home), kept as the window keeps it, and sent by the
// window's own send. The text field itself is Swift's: it says what's typed, and is told when the core changes it.

import { batch, createEffect, createRoot, createSignal, on, untrack } from "solid-js";
import { cutOff } from "./hub";
import { fromBefore } from "./saved";
import { came, lastOf, marked, still, unsentOf, unwait, wait, waited, type Unsent } from "./unsent";
import type { CommandInfo, Interaction, InteractionResponse } from "@shared/protocol";
import { followUpFor, followUpLabels, otherFollowUp, restoreWaits, withDraft } from "../../../gui/src/lib/queue";
import { blockedBy, extensionOf, formatSize, fromBase64, fromWire, isLongPaste, pastedText, readAttachment, tintOf, toWire, type Attachment } from "../../../gui/src/lib/attachments";
import { plural } from "../../../gui/src/lib/format";
import { heldPicks, holdPicks } from "../../../gui/src/lib/question-pick";
import { matchSkills, skillToken } from "../../../gui/src/lib/commands";
import { findTasks } from "../../../gui/src/lib/tags";
import { tagText } from "../../../src/agent/suggestion-tags";
import { composerDrafts, createComposerDraft } from "../../../gui/src/lib/composer-draft";
import { comparison } from "../../../gui/src/state/comparison";
import { comparisonAttachmentProblem } from "../../../gui/src/lib/comparison";
import { defaultRef, listedModel } from "../../../gui/src/lib/model-catalog";
import { composerStorage, privateText } from "../../../gui/src/lib/drafts";
import { splitComments, takesComments, withComments } from "../../../gui/src/lib/review-comments";
import { respond, send } from "../../../gui/src/state/actions";
import { app, connFor, connOn, handleFor, homeDraftKey, homeOn, homeSettings, machineOf, machinesInside, modelsFor, openSession, reportError, rpc, rpcFor, setApp, showSending, toast, wasDeleted } from "../../../gui/src/state/app";
import { RpcError } from "../../../gui/src/lib/rpc";
import { aroundOf, reviewComments } from "../../../gui/src/state/review-comments";

const HOME = "home";
/** The machine a new session was asked for on, until that machine has answered: what's written is for it, and can't be sent yet. */
/** What was answered of the folder on the new session's screen (home.ts), on its way: what's sent goes after it. */
export const trusting: { on?: Promise<unknown> } = {};
export const [going, setGoing] = createSignal<string>();
/** What was sent and not yet answered for: a phone can end the app at any moment, and it would be nowhere. */
const SENT = "phone.sent.";
/** A card's answer is a draft of its own: an unfinished message waits under it. */
const CARD = "#card:";

type Box = ReturnType<typeof makeBox>;
const boxes = new Map<string, Box>();
let ids = 0;
const idOf = new WeakMap<Attachment, string>();
export const attachmentId = (a: Attachment) => {
    let id = idOf.get(a);
    if (!id) idOf.set(a, (id = `a${++ids}`));
    return id;
};

/** Who takes what's typed: the first card up, if it takes words. */
export interface Answering {
    id: string;
    placeholder: string;
    send: string;
    attach: boolean;
}
export function answeringOf(it: Interaction | undefined): Answering | undefined {
    if (it?.kind === "permission") return { id: it.id, placeholder: "Tell it what to do instead…", send: "Deny, with this", attach: false };
    if (it?.kind === "plan") return { id: it.id, placeholder: "What should change in the plan?", send: "Send feedback", attach: false };
    if (it?.kind === "question") return { id: it.id, placeholder: it.options.length ? "Type your own answer…" : "Type your answer…", send: "Answer", attach: Boolean(it.attach) };
    return undefined;
}

function makeBox(session: string | undefined) {
    return createRoot(() => {
        const state = () => handleFor(session)?.view.state;
        const card = () => (session !== undefined && fromBefore(session) ? undefined : answeringOf(state()?.interactions[0]));
        const base = () => session ?? (going() !== undefined ? `${HOME}@${going()}` : homeDraftKey());
        /** Which draft what's typed is for. */
        const due = () => (card() ? `${base()}${CARD}${card()!.id}` : base());
        /** The one shown: `due`, once what's in the one before it has been seen to. */
        const [key, setKey] = createSignal(untrack(due));
        const gone = (k: string) => {
            const at = k.indexOf(CARD);
            if (at < 0) return wasDeleted(k);
            const s = k.slice(0, at);
            return wasDeleted(s) || !handleFor(s)?.view.state.interactions.some((i) => i.id === k.slice(at + CARD.length));
        };
        /** The card's draft that's been sent as its answer. */
        let answered: string | undefined;
        const draft = createComposerDraft(key, gone, (k) => k.includes(CARD));
        /** What a draft held before what was written with no machine yet was added to it. */
        let before: { key: string; text: string } | undefined;
        const joined = (had: string, t: string) => (had.trim() ? withDraft(had, t, true) : t);
        /** The field's last words with no machine yet, said as they were moved to the one there is: they go there too. */
        const late = (t: string) => {
            if (before?.key !== key() || restoreWaits(before.text, false)) return;
            draft.setText(joined(before.text, t));
            setRev((n) => n + 1);
        };
        /** What was written for something that's gone is the message now. Never put into a command, which would run it: stashed then. */
        const hand = (d: { text: string; attachments: Attachment[] }) => {
            if (!d.text.trim() && !d.attachments.length) return;
            let waits = false;
            draft.edit(base(), (now) => ((waits = restoreWaits(now.text, false)) ? now : { text: joined(now.text, d.text), attachments: [...now.attachments, ...d.attachments] }));
            if (waits) draft.putBack({ key: base(), draft: d }), toast("What you wrote is in the stash", "info");
        };
        /** Counts the changes the core made to the text: the field takes it then. */
        const [rev, setRev] = createSignal(0);
        const [sending, setSending] = createSignal(false);
        const [picked, setPicked] = createSignal<string[]>([]);
        // An answer being written as its card went (answered elsewhere, or by a button here), and what was written before a
        // new session had a machine: moved while its draft is still the one shown, and only then is the next one.
        createEffect(on(due, (k) => {
            const was = untrack(key), card = session !== undefined && was.includes(CARD);
            // Its session let go of for now says nothing of its card.
            if (k === was || (card && !untrack(() => handleFor(session)))) return;
            if (card ? was !== answered && gone(was) : was === HOME && k.startsWith(`${HOME}@`)) {
                if (was === HOME) before = { key: k, text: composerStorage.draft(k) };
                hand(untrack(() => ({ text: draft.text(), attachments: draft.attachments() })));
                if (was === HOME) draft.edit(HOME, () => ({ text: "", attachments: [] }));
            }
            setKey(k);
        }));
        const cardIn = (k: string | undefined) => (k?.includes(CARD) ? k.slice(k.indexOf(CARD) + CARD.length) : undefined);
        createEffect(on(key, (k, was) => {
            setRev((n) => n + 1);
            // What the agent waits for takes the place of a question it works beside: what was picked for that is there after.
            const left = cardIn(was), now = cardIn(k);
            if (session && left && !gone(was!)) holdPicks(session, left, untrack(picked));
            setPicked(session && now ? heldPicks(session, now) : []);
        }));
        /** An answer that didn't get there, its card gone meanwhile: nothing else has it now. */
        const unanswered = (at: ReturnType<typeof draft.capture>) => void (at.key !== due() && gone(at.key) && (hand(at.draft), setRev((n) => n + 1)));
        const writing = () => Boolean(draft.text().trim() || draft.attachments().length);
        // Something being written means the user is back: the server holds off compacting while idle.
        let said = false;
        createEffect(() => {
            const ready = handleFor(session)?.ready();
            const now = writing();
            // A connection made again knows nothing of it.
            if (!ready) said = false;
            if (!session || !ready || now === said) return;
            said = now;
            void rpc.call("session.draft", { id: session, present: now }).catch(() => undefined);
        });
        // What the server hands back (a queue interrupted, a prompt rewound, a steer the turn never took).
        createEffect(() => {
            const h = handleFor(session);
            const d = h?.draft();
            if (!h || !d || (d.after && !card() && restoreWaits(draft.text(), sending()))) return;
            h.setDraft(undefined);
            const back = splitComments(d.text);
            if (back.comments.length) reviewComments.restore(h.id, back.comments.map((c, i) => ({ ...c, ...aroundOf(h.id, c), id: `back-${Date.now()}-${i}`, created: Date.now() })));
            const files = fromWire(d.images, d.files);
            if (back.text || files.length) draft.edit(base(), (now) => ({ text: back.text ? withDraft(now.text, back.text, d.after) : now.text, attachments: [...now.attachments, ...files] }));
            setRev((n) => n + 1);
        });
        // One that waited, or was on its way, as the app was ended: it waits on.
        if (session && !unsentOf(session)) {
            const u = kept(session);
            if (u) wait(session, u);
        }
        // It goes once there's a connection, or is back in the box.
        let opened = false;
        if (session) createEffect(() => {
            const u = unsentOf(session), h = handleFor(session), on = connected(session);
            if (!on || h) opened = false;
            // Closed to make room for others meanwhile: opened again, once for each time there's a connection.
            if (u && on && !h && !opened && machineOf(session) !== undefined) return (opened = true), void openSession(session).catch(() => undefined);
            if (!u || !h?.ready() || sending() || !on) return;
            untrack(() => void settle(boxFor(session), session, u));
        });
        const setText = (t: string) => (draft.setText(t), setRev((n) => n + 1));
        return { session, state, card, base, key, draft, rev, setRev, sending, setSending, picked, setPicked, setText, late, unanswered, answering: (k?: string) => void (answered = k) };
    });
}

/** Whether what's said to session `id` gets there now. */
const connected = (id: string) => connFor(id) === "open" && !cutOff(machineOf(id));
/** A message back in the box, before what's there. */
function putBack(b: Box, text: string) {
    b.draft.edit(b.base(), (now) => ({ ...now, text: now.text.trim() ? withDraft(now.text, text, false) : text }));
    b.setRev((n) => n + 1);
}
/** It waits no longer: not here, nor for the app's next start. (The latter first: what waits is looked for as this one goes.) */
const done = (session: string) => (localStorage.removeItem(SENT + session), unwait(session));
/** Taken back by who wrote it. */
export function takeBack(session: string) {
    const u = unsentOf(session);
    // Its machine may have it: that's found out first.
    if (!u || u.maybe) return;
    done(session);
    putBack(boxFor(session), u.text);
}
/** Kept in case the app is ended before it's known to be there. As with a draft: what looks like a key is never on disk. */
const remember = (session: string, u: Unsent) => { if (!privateText(u.text)) localStorage.setItem(SENT + session, JSON.stringify(u)); };
/** What was. As an app from before this kept it (`after`: a turn's id alone), it was on its way. */
function kept(session: string): Unsent | undefined {
    try {
        const u = JSON.parse(localStorage.getItem(SENT + session) ?? "null") as (Omit<Unsent, "after"> & { after?: Unsent["after"] | string }) | null;
        if (!u || typeof u.text !== "string") return undefined;
        return u.once ? (u as Unsent) : { text: u.text, once: crypto.randomUUID(), after: typeof u.after === "string" ? { id: u.after } : undefined, at: Date.now(), maybe: { times: 1 } };
    } catch {
        return undefined;
    }
}
/** One that waited, with its connection back: sent, or there already, or back in the box. */
async function settle(b: Box, session: string, u: Unsent) {
    const turns = () => handleFor(session)?.view.turns ?? [];
    const here = u.on === undefined || u.on === machineOf(session);
    // One that may have got to another machine can't be asked after here.
    let there: boolean | undefined = u.maybe && !here ? undefined : false;
    if (u.maybe && here) {
        b.setSending(true);
        try {
            there = await came(session, u, turns);
        } catch {
            // The connection went again: asked when it's back.
            await new Promise((r) => setTimeout(r, 300));
            return b.setSending(false);
        }
    }
    if (here && there === false && still(u, turns(), Boolean(b.state()?.interactions.length))) {
        waited.add(u);
        return void (await deliver(b, session, u));
    }
    done(session);
    b.setSending(false);
    if (there) return;
    putBack(b, u.text);
    toast(there === undefined ? "May not have been sent: back in the box" : "Not sent: back in the box", "warn");
}
/** A message of words alone, sent: shown as sent at once where nothing runs. Lost on the way, it waits for the connection. */
async function deliver(b: Box, session: string, u: Unsent): Promise<Sent> {
    const busy = Boolean(b.state()?.busy);
    const lost: Unsent = { ...u, maybe: { epoch: handleFor(session)?.epoch, times: (u.maybe?.times ?? 0) + 1 } };
    b.setSending(true);
    remember(session, lost);
    const shown = busy ? undefined : showSending(session, u.text);
    unwait(session);
    let ok = false;
    try {
        ok = Boolean(await marked(session, u, () => send(u.text, [], { to: { id: session }, literal: asides.has(session) || undefined, followUp: busy ? u.mode ?? followUp(b) : undefined, throwErrors: true, accepted: (id) => { if (!wasDeleted(id)) composerStorage.remember(id, u.text); } })));
    } catch (e) {
        if (e instanceof RpcError && e.code === "disconnected") {
            batch(() => (shown?.(false), wait(session, lost)));
            return "sent";
        }
        // The conversation went on just as it was sent.
        if (e instanceof RpcError && e.code === "moved") toast("Not sent: back in the box", "warn");
        else reportError(e);
    } finally {
        b.setSending(false);
    }
    shown?.(ok);
    localStorage.removeItem(SENT + session);
    if (!ok) putBack(b, u.text);
    return ok ? "sent" : "kept";
}

export function boxFor(session: string | undefined): Box {
    const k = session ?? HOME;
    let b = boxes.get(k);
    if (!b) boxes.set(k, (b = untrack(() => makeBox(session))));
    return b;
}

function modelOfBox(b: Box) {
    const current = b.state()?.model;
    if (current) return current;
    const list = modelsFor(b.session);
    return listedModel(defaultRef(settingsOf(b.session), list), list);
}
function attachmentProblem(b: Box, files: Attachment[]) {
    if (!files.length) return;
    const picks = b.session === undefined && comparison.picks();
    if (picks) return comparisonAttachmentProblem(files, picks, modelsFor(undefined));
    const m = modelOfBox(b);
    return blockedBy(files, m?.supportsPdf !== false, m?.supportsImages !== false);
}
/** A machine's own settings: the phone has none for a session. */
const settingsOf = (session: string | undefined) => (session ? machinesInside.machineSettings[machineOf(session) ?? ""] : homeSettings()) ?? app.settings;
/** A message sent now, while a turn runs: joins it, or waits its turn. */
export const followUp = (b: Box, opposite = false) => followUpFor(settingsOf(b.session).followUpBehavior, opposite, b.state()?.model?.steers !== false);

/** What Swift draws of the box. */
export function boxView(session: string | undefined) {
    const b = boxFor(session);
    const card = b.card();
    const list = b.draft.attachments();
    const comments = session && !card ? reviewComments.list(session) : [];
    const busy = Boolean(b.state()?.busy);
    const way = followUp(b);
    return {
        // Which draft this is: what's still being read for it goes there, wherever the box is by then.
        draft: b.key(),
        rev: b.rev(), text: untrack(() => b.draft.text()), sending: b.sending() || undefined,
        attachments: list.map((a) => ({ id: attachmentId(a), name: a.name, kind: a.kind, ext: extensionOf(a.name), tint: tintOf(a.name), size: formatSize(a.size), meta: a.kind === "text" ? plural(a.lines, "line") : undefined, why: a.kind === "refused" ? a.reason : undefined, pasted: (a.kind === "text" && a.pasted) || undefined, thumb: thumbs.get(a) })),
        blocked: card ? undefined : attachmentProblem(b, list),
        comments: comments.map((c) => ({ id: c.id, path: c.path, start: c.start.line, text: c.text })),
        answering: card, picked: b.picked(),
        stashes: b.draft.stashes().map((d, i) => ({ i, text: d.text, files: d.attachments.length || undefined })),
        placeholder: card?.placeholder ?? (busy && b.state()?.activity?.idle ? "Send to stop compacting…" : busy ? followUpLabels({ mode: way, steers: b.state()?.model?.steers !== false, send: "", click: "" }).placeholder : undefined),
        way: busy ? way : undefined, other: busy && b.state()?.model?.steers !== false ? otherFollowUp(way) : undefined,
    };
}

/** Why a new session's draft (`draft`: the one on screen) can't be sent: it's on no machine yet, or on another one by now. */
export const misplaced = (b: Box, draft: string | undefined) => (b.session !== undefined ? undefined : homeOn() === undefined || going() !== undefined ? "Not sent: not connected" : draft && draft !== b.key() ? "Not sent: the machine changed" : undefined);
/** `ask`: the card it was typed for ("" for none), where another has come up since: it stays that one's. `draft`: which it was. */
export function typed(session: string | undefined, text: string, ask?: string, draft?: string) {
    const b = boxFor(session);
    if (session === undefined && draft && draft !== b.key()) return draft === HOME ? b.late(text) : b.draft.edit(draft, (d) => ({ ...d, text }));
    if (ask === undefined || ask === (b.card()?.id ?? "")) return b.draft.setText(text);
    b.draft.edit(ask ? `${b.base()}${CARD}${ask}` : b.base(), (d) => ({ ...d, text }));
}

/** What a picture's chip shows, as base64: made where it was picked. */
const thumbs = new WeakMap<Attachment, string>();

/** `size` alone, with no data: one too large to read, for what's said of it. */
export async function attach(session: string | undefined, f: { name: string; type: string; data?: string; size?: number; thumb?: string; draft?: string }) {
    const b = boxFor(session);
    const to = f.draft ?? b.key();
    const file = new File(f.data ? [fromBase64(f.data) as BlobPart] : [], f.name, { type: f.type });
    if (f.data === undefined) Object.defineProperty(file, "size", { value: f.size });
    const a = await readAttachment(file, to === b.key() ? b.draft.attachments() : (composerDrafts.get(to)?.attachments ?? []));
    if (f.thumb && a.kind === "image") thumbs.set(a, f.thumb);
    b.draft.edit(to, (d) => ({ ...d, attachments: [...d.attachments, a] }));
    return { id: attachmentId(a) };
}
export function detach(session: string | undefined, id: string) {
    boxFor(session).draft.setAttachments((l) => l.filter((a) => attachmentId(a) !== id));
}
/** Pasted text long enough to be a file rather than fill the box: taken as one. */
export function pasted(session: string | undefined, text: string): boolean {
    const b = boxFor(session);
    if (!isLongPaste(text) || (b.card() && !b.card()!.attach)) return false;
    const a = pastedText(text, b.draft.attachments());
    // No room for it as a file: it's text, as it was pasted.
    if (a.kind === "refused") return false;
    b.draft.setAttachments((l) => [...l, a]);
    return true;
}
/** A text file on the box, to read. */
export function attachedText(session: string | undefined, id: string): { name: string; text: string } | undefined {
    const a = boxFor(session).draft.attachments().find((x) => attachmentId(x) === id);
    if (a?.kind !== "text") return undefined;
    return { name: a.name, text: a.text.length > 100_000 ? `${a.text.slice(0, 100_000)}\n… (${plural(a.lines, "line")} in all)` : a.text };
}
/** A "Pasted text" file back into the box as text. */
export function pastedBack(session: string | undefined, id: string) {
    const b = boxFor(session);
    const a = b.draft.attachments().find((x) => attachmentId(x) === id);
    if (a?.kind !== "text") return;
    detach(session, id);
    b.setText([b.draft.text(), a.text].filter(Boolean).join("\n"));
}
export function stash(session: string | undefined) {
    const b = boxFor(session);
    if (b.sending()) return;
    if (b.draft.pushStash() === "full") toast("Stash is full", "warn");
    b.setRev((n) => n + 1);
}
export function unstash(session: string | undefined, i: number, drop = false) {
    const b = boxFor(session);
    const d = b.draft.stashes()[i];
    // What's on its way is still in the box: nothing takes its place.
    if (!d || (!drop && b.sending())) return;
    if (drop) {
        const undo = b.draft.dropStash(d);
        if (undo) toast("Stash discarded", "info", { label: "Undo", run: undo });
    } else if (b.draft.takeStash(d)) b.setRev((n) => n + 1);
}
export const history = (session: string | undefined) => composerStorage.history(boxFor(session).base()).slice(-50).reverse();

/** What a card is answered with from the box: the way each card of the window's takes it. */
function answer(b: Box, it: Interaction, text: string, files: Attachment[]): Promise<boolean> {
    const id = b.session!;
    if (it.kind === "permission") return respond(id, it.id, { kind: "permission", choice: "no", feedback: text || undefined });
    if (it.kind === "plan") return respond(id, it.id, { kind: "plan", approved: false, feedback: text || undefined });
    if (it.kind !== "question") return Promise.resolve(false);
    const blocked = blockedBy(files, true, modelOfBox(b)?.supportsImages !== false);
    if (blocked) return toast(blocked, "warn"), Promise.resolve(false);
    return respond(id, it.id, { kind: "question", answers: [...b.picked(), ...(text ? [text] : [])], ...(files.length ? toWire(files) : {}) } as InteractionResponse);
}

/** Side chats: their boxes take no commands (gui/src/components/SideChatPane.tsx). */
export const asides = new Set<string>();

/** What was typed on after `at` was sent, into the box of the chat it went to: one already open shows it after what's in it. */
export function moveOn(b: Box, at: ReturnType<Box["draft"]["capture"]>, to: string) {
    const there = to === at.key ? undefined : boxes.get(to);
    const had = composerDrafts.get(to);
    b.draft.moveTyped(at, to);
    b.setRev((n) => n + 1);
    const came = composerDrafts.get(to);
    if (!there || !came || came === had) return;
    there.draft.edit(to, () => ({ text: [had?.text, came.text].filter(Boolean).join("\n"), attachments: [...(had?.attachments ?? []), ...came.attachments] }));
    there.setRev((n) => n + 1);
}

export type Sent = "sent" | "kept" | "command";
/** Home can have switched machines and back while the run was starting. The
 * same text was then restored into a new draft. Leave any later edits alone. */
export function clearSubmitted(b: Box, at: ReturnType<Box["draft"]["capture"]>, keep = false) {
    b.draft.clearSent(at, keep);
    const { text, attachments } = at.draft;
    if (!b.session) b.draft.edit(at.key, (d) => d.text === text ? { text: "", attachments: keep ? d.attachments : d.attachments.filter((a) => !attachments.includes(a)) } : d);
    b.setRev((n) => n + 1);
}

/** Sends what's in the box: to the card up (`ask`, the one on screen), else the session (or a new one from Home). */
export async function submit(session: string | undefined, o: { text?: string; opposite?: boolean; ask?: string; draft?: string } = {}): Promise<{ how: Sent; id?: string; home?: true }> {
    const b = boxFor(session);
    // Answered elsewhere as it was written, or one came up: what was written was for what was on screen.
    if (o.ask !== undefined && o.ask !== (b.card()?.id ?? "")) return typed(session, o.text ?? "", o.ask), toast(o.ask ? "Already answered" : "Not sent: it has a question first"), { how: "kept" };
    const why = misplaced(b, o.draft);
    if (why) return typed(session, o.text ?? "", undefined, o.draft), toast(why), { how: "kept" };
    if (o.text !== undefined && o.text !== b.draft.text()) b.draft.setText(o.text);
    // Not open here yet, it isn't known to be another machine's (connFor).
    const there = session && !handleFor(session) ? connOn(machineOf(session)) : connFor(session);
    const words = b.draft.text(), alone = session !== undefined && handleFor(session) && !b.card() && words.trim() && !b.draft.attachments().length && !(takesComments(words) && reviewComments.list(session).length) && !/^\s*[/!]/.test(words);
    // One waits already: the next is written after it's gone, in the order they're meant.
    if (session && unsentOf(session)) return toast("Not sent: one is waiting already"), { how: "kept" };
    if (alone && !b.sending()) {
        const at = b.draft.capture(), u: Unsent = { text: words, once: crypto.randomUUID(), after: lastOf(handleFor(session)!.view.turns), at: Date.now(), mode: b.state()?.busy ? followUp(b, o.opposite) : undefined, on: machineOf(session!) };
        b.draft.clearSent(at, false);
        b.setRev((n) => n + 1);
        if (handleFor(session)!.ready() && connected(session!)) return { how: await deliver(b, session!, u) };
        remember(session!, u);
        wait(session!, u);
        return { how: "sent" };
    }
    if (there !== "open") return toast("Not sent: not connected"), { how: "kept" };
    if (session && !handleFor(session)) return toast("Not sent: still opening"), { how: "kept" };
    const it = b.state()?.interactions[0];
    const card = b.card();
    const at = b.draft.capture(), home = app.homeCwd;
    const { text, attachments } = at.draft;
    // They wait: a command doesn't take them.
    const comments = session && !card && takesComments(text) ? [...reviewComments.list(session)] : [];
    if (b.sending() || !(text.trim() || attachments.length || comments.length || (card && b.picked().length))) return { how: "kept" };
    if (card && attachments.length && !card.attach) return toast("This answer can't take files", "warn"), { how: "kept" };
    const blocked = card ? undefined : attachmentProblem(b, attachments);
    if (blocked) return toast(blocked, "warn"), { how: "kept" };
    const busy = Boolean(b.state()?.busy);
    const message = withComments(text, comments);
    b.setSending(true);
    if (card) b.answering(at.key);
    const clear = (keep = false) => clearSubmitted(b, at, keep);
    let made: string | undefined;
    try {
        if (!session && trusting.on) {
            const where = () => `${app.activeId ?? ""}\n${homeOn()}\n${app.homeCwd}`, was = where();
            await trusting.on;
            // It goes where the window is, and that's somewhere else by now.
            if (where() !== was) return toast("Not sent: you had left"), { how: "kept" };
        }
        const ok = card
            ? await answer(b, it!, text.trim(), [...attachments]).catch(() => false)
            : await send(message, attachments, {
                  followUp: busy ? followUp(b, o.opposite) : undefined,
                  sent: () => clear(),
                  // This one, wherever the window has gone: it's the one on screen.
                  ...(session ? { to: { id: session }, literal: asides.has(session) || undefined } : {}),
                  accepted: (id) => {
                      made = id;
                      if (!wasDeleted(id) && text.trim()) composerStorage.remember(id, text);
                      // Typed on while it was on its way: that stays, in the box of the chat it went to.
                      // Not on another project's new session, gone to meanwhile.
                      if (b.sending() && (session || app.homeCwd === home)) moveOn(b, at, session ? at.key : id);
                      if (comments.length) reviewComments.removeSent(id, comments);
                  },
              });
        if (ok) clear(ok === "command");
        // The window goes to what it made. Here the screen it was sent from does, if it's still the one up.
        if (!session && made !== undefined && app.activeId === made) setApp("activeId", undefined);
        if (card) ok ? b.setPicked([]) : (b.answering(), b.unanswered(at));
        // /new, /clear: the window went to a new session's screen.
        return { how: ok === "command" ? "command" : ok ? "sent" : "kept", id: made, home: (ok === "command" && session !== undefined && app.activeId === undefined) || undefined };
    } finally {
        b.setSending(false);
    }
}

// ---- the / @ $ menus

const known = new Map<string, { at: number; list: CommandInfo[] }>();
export const forgetCommands = (machine: string) => { for (const k of known.keys()) if (k.startsWith(`${machine}\0`)) known.delete(k); };
async function commandsOf(session: string | undefined, cwd: string): Promise<CommandInfo[]> {
    const provider = handleFor(session)?.view.state.model?.provider;
    const key = `${session ?? homeOn() ?? ""}\0${cwd}\0${provider}`;
    const had = known.get(key);
    if (had && Date.now() - had.at < 60_000) return had.list;
    const list = await rpcFor(session).call("commands.list", { cwd, provider });
    known.set(key, { at: Date.now(), list });
    return list;
}

export interface Pick {
    kind: "command" | "skill" | "file" | "resource" | "task";
    name: string;
    detail?: string;
    args?: string;
    /** What the box holds once it's picked, and where the cursor goes. */
    text: string;
    at: number;
}
/** What can be put where the cursor is: commands for "/", skills for "$", files for "@". */
export async function complete(session: string | undefined, text: string, cursor: number): Promise<Pick[]> {
    const cwd = handleFor(session)?.view.state.cwd ?? app.homeCwd;
    // A machine that hasn't answered has nothing to offer, and the one before it isn't asked.
    if (!cwd || boxFor(session).card() || (!session && going() !== undefined)) return [];
    const upto = text.slice(0, cursor);
    const put = (start: number, word: string) => ({ text: text.slice(0, start) + word + text.slice(cursor), at: start + word.length });
    if (/^\/\S*$/.test(text)) {
        const q = text.slice(1).toLowerCase();
        return (await commandsOf(session, cwd)).filter((c) => c.name.startsWith(q) || (q.length > 1 && c.name.includes(q))).slice(0, 100)
            .map((c) => ({ kind: c.skill ? "skill" : "command", name: `/${c.name}`, detail: c.description, args: c.args, ...put(0, `/${c.name} `) }));
    }
    const skill = skillToken(upto);
    if (skill) return matchSkills(await commandsOf(session, cwd), skill.query).map((c) => ({ kind: "skill", name: `$${c.name}`, detail: c.description, ...put(skill.start, `$${c.name} `) }));
    // A name; or words after a space, which only a suggested task's title goes on with: not after a path, nor once no title has them.
    const name = upto.match(/(?:^|\s)@("?[^\s"]*)$/)?.[1];
    const words = name === undefined ? upto.match(/(?:^|\s)@("?[^\s"@./]+ [^"@\n]{0,60})$/)?.[1] : undefined;
    const said = name ?? words;
    if (said === undefined) return [];
    const query = said.replace(/^"/, "");
    const start = upto.length - said.length - 1;
    const place = { key: () => "", call: (method: "fs.mentions" | "suggestions.find", q: { query: string; limit?: number }) => rpcFor(session).call(method, { ...q, cwd }) };
    const on = session ?? homeOn();
    if (words && noTask && noTask.on === on && noTask.cwd === cwd && noTask.start === start && words.startsWith(noTask.words) && Date.now() - noTask.at < 10_000) return [];
    const mcp = (handleFor(session)?.view.state.mcp ?? []).some((s) => s.status === "connected" && s.resources);
    const [files, tasks, resources] = await Promise.all([
        words ? [] : rpcFor(session).call("fs.mentions", { cwd, query }),
        query.trim() ? findTasks(place, query) : [],
        session && mcp && query && !words ? rpc.call("session.mcpResources", { id: session, query }).catch(() => []) : [],
    ]);
    if (words && !tasks.length) noTask = { on, cwd, start, words, at: Date.now() };
    const quoted = (p: string) => (/\s/.test(p) ? `@"${p}" ` : `@${p}${p.endsWith("/") ? "" : " "}`);
    // Tasks before files whose names don't have what's typed, after a few that do.
    const lead = files[0]?.split("/").at(-1)?.toLowerCase().includes(query.toLowerCase()) ? 4 : 0;
    const found = files.map((path): Pick => ({ kind: "file", name: path, ...put(start, quoted(path)) }));
    return [
        ...found.slice(0, lead),
        ...tasks.slice(0, 4).map((t): Pick => ({ kind: "task", name: t.title, detail: t.done, ...put(start, `${tagText(t.title)} `) })),
        ...found.slice(lead),
        ...resources.map((r): Pick => ({ kind: "resource", name: r.title ?? r.name, detail: r.server, ...put(start, `@${r.mention} `) })),
    ].slice(0, 12);
}
/** Words after an @ that no suggested task's title has: nor has what's typed on from them, for a while. */
let noTask: { on: string | undefined; cwd: string; start: number; words: string; at: number } | undefined;
