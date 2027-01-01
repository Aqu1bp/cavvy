import { createEffect, createMemo, createSignal, on, onCleanup } from "solid-js";
import { takeStashed } from "../../../src/agent/prompt-stash";
import { composerStorage, STASH_LIMIT } from "./drafts";
import type { Attachment } from "./attachments";

interface Draft {
    text: string;
    attachments: Attachment[];
}

export const composerDrafts = new Map<string, Draft>();
/**
 * Each composer's stashed prompts, newest first, with what's attached. Their texts are in composerStorage too, so they
 * outlive a reload; attachments don't, like a draft's (and a stash that was only attachments goes with them).
 */
export const composerStashes = new Map<string, Draft[]>();
const empty = (): Draft => ({ text: "", attachments: [] });
const filled = (d: Draft) => Boolean(d.text.trim() || d.attachments.length);
/** Counts every change to a stash, so each composer showing it (Home's comes and goes) reads it again. */
const [stashChanges, setStashChanges] = createSignal(0);
function stashesOf(key: string): Draft[] {
    const saved = composerStorage.stashes(key);
    const held = composerStashes.get(key) ?? [];
    const texts = held.filter((d) => d.text.trim()).map((d) => d.text);
    if (texts.length === saved.length && texts.every((text, i) => text === saved[i])) return held;
    // Saved ones this page hasn't seen (a reload, another window): as saved, each keeping what was attached to it here.
    const pool = [...held];
    const next = saved.map((text) => {
        const i = pool.findIndex((d) => d.text === text);
        return i < 0 ? { text, attachments: [] } : pool.splice(i, 1)[0]!;
    });
    if (next.length) composerStashes.set(key, next);
    else composerStashes.delete(key);
    return next;
}
function putStashes(key: string, list: Draft[]) {
    if (list.length) composerStashes.set(key, list);
    else composerStashes.delete(key);
    composerStorage.setStashes(key, list.filter((d) => d.text.trim()).map((d) => d.text));
    setStashChanges((n) => n + 1);
}

/** `quiet`: keys whose deletion clears what's kept under them only (lib/drafts.ts delete's `ifKept`). */
export function createComposerDraft(key: () => string, wasDeleted: (key: string) => boolean = () => false, quiet: (key: string) => boolean = () => false) {
    const [draft, setDraft] = createSignal<Draft>(empty());
    let disposed = false;
    const shows = (k: string) => !disposed && key() === k;
    /** The prompts put away with the stash key, newest first, for the draft shown. */
    const stashes = createMemo(() => {
        stashChanges();
        return wasDeleted(key()) ? [] : stashesOf(key());
    });
    const putDraft = (k: string, d: Draft) => {
        if (filled(d)) composerDrafts.set(k, d);
        else composerDrafts.delete(k);
        composerStorage.setDraft(k, d.text);
        if (shows(k)) setDraft(d);
    };
    const keep = (key: string) => {
        // Switching sessions keeps unsent work; deleting one must not bring its draft back.
        if (!wasDeleted(key) && (draft().text.trim() || draft().attachments.length)) composerDrafts.set(key, draft());
        else composerDrafts.delete(key);
        if (wasDeleted(key)) {
            composerStorage.delete(key, quiet(key));
            composerStashes.delete(key);
        }
    };
    createEffect(on(key, (key, prev) => {
        if (prev !== undefined) keep(prev);
        // A replacement composer gets its own copy, safe from an old send's callback.
        composerStorage.refresh();
        setDraft({ text: composerStorage.draft(key), attachments: composerDrafts.get(key)?.attachments ?? [] });
        keep(key);
    }));
    onCleanup(() => {
        keep(key());
        disposed = true;
    });

    /** The text last captured, while every edit since has kept it at the start: what follows it was typed on (moveTyped). */
    let whole: string | undefined;
    const capture = () => (whole = draft().text, { key: key(), draft: draft() });
    /** What was sent is still what's in the box: nothing typed or attached since, and no other draft shown. */
    const holds = (submitted: ReturnType<typeof capture>) => !disposed && key() === submitted.key && draft() === submitted.draft;
    /** Typed or attached after sending, while the message was still in the box: only that stays, under `to` (Home's: the chat it made). */
    const moveTyped = ({ key: k, draft: sent }: ReturnType<typeof capture>, to: string) => {
        const { text } = draft();
        const attachments = draft().attachments.filter((a) => !sent.attachments.includes(a));
        if (!shows(k) || whole !== sent.text || !text.startsWith(whole) || (text === sent.text && !attachments.length)) return;
        if (to !== k) putDraft(k, empty());
        putDraft(to, { text: text.slice(sent.text.length), attachments });
    };
    /** Transfer the first question to its new side chat. Keep a refused question
     * intact, or just the follow-up typed while the first send was pending. */
    const openedChat = (submitted: ReturnType<typeof capture>, to: string, sent: boolean) => {
        const { key: from, draft: question } = submitted;
        if (wasDeleted(from) || wasDeleted(to)) return;
        const now = shows(from) ? draft() : composerDrafts.get(from);
        if (!now || (now !== question && now !== draft())) return;
        const next = !sent ? now : {
            text: whole === question.text && now.text.startsWith(whole) ? now.text.slice(whole.length) : now.text,
            attachments: now.attachments.filter((a) => !question.attachments.includes(a)),
        };
        putDraft(from, empty());
        if (filled(next)) {
            if (composerDrafts.has(to) || composerStorage.draft(to)) putStashes(to, [next, ...stashesOf(to)]);
            else putDraft(to, next);
        }
        composerStorage.flush();
    };
    const clearSent = (submitted: ReturnType<typeof capture>, keepAttachments = false) => {
        // Local commands never send the files, so leave them ready for the next message.
        const cleared = keepAttachments ? { text: "", attachments: submitted.draft.attachments } : empty();
        // Opening a new session can unmount Home before its successful send returns.
        if (composerDrafts.get(submitted.key) === submitted.draft) {
            if (cleared.attachments.length) composerDrafts.set(submitted.key, cleared);
            else composerDrafts.delete(submitted.key);
            composerStorage.setDraft(submitted.key, "");
        }
        // Each edit replaces the draft, so a late retry cannot clear newer typing or attachments.
        if (holds(submitted)) {
            setDraft(cleared);
            composerStorage.setDraft(submitted.key, "");
        }
        // Successful sends must be removed even if the window closes before the debounce.
        composerStorage.flush();
    };
    /**
     * What was sent put back, its send having failed: in its box if that's still empty, else (typed in since) on top of
     * its stashed drafts, past their limit if need be. Its session's, shown or not.
     */
    const putBack = (submitted: ReturnType<typeof capture>) => {
        const k = submitted.key;
        if (wasDeleted(k)) return;
        const now = shows(k) ? draft() : composerDrafts.get(k);
        if (!now || !filled(now)) return putDraft(k, submitted.draft);
        putStashes(k, [submitted.draft, ...stashesOf(k)]);
    };
    const setText = (value: string | ((text: string) => string)) => {
        if (disposed) return;
        setDraft((d) => ({ ...d, text: typeof value === "function" ? value(d.text) : value }));
        if (whole && !draft().text.startsWith(whole)) whole = undefined;
        keep(key());
        composerStorage.setDraft(key(), wasDeleted(key()) ? "" : draft().text);
    };
    const setAttachments = (value: Attachment[] | ((attachments: Attachment[]) => Attachment[])) => {
        if (disposed) return;
        setDraft((d) => ({ ...d, attachments: typeof value === "function" ? value(d.attachments) : value }));
        keep(key());
    };
    /** Puts what's in the box away, on top of the others stashed. "full": there are as many as it keeps. */
    const pushStash = (): boolean | "full" => {
        const k = key();
        if (disposed || wasDeleted(k) || !filled(draft())) return false;
        const list = stashesOf(k);
        if (list.length >= STASH_LIMIT) return "full";
        putStashes(k, [draft(), ...list]);
        putDraft(k, empty());
        return true;
    };
    /** Brings a stashed prompt back into the box (the newest by default). What was in the box, if anything, is stashed in its place, as the newest. */
    const takeStash = (which?: Draft) => {
        const k = key();
        if (disposed || wasDeleted(k)) return false;
        const list = stashesOf(k);
        const back = takeStashed(list, which ? list.indexOf(which) : 0, filled(draft()) ? draft() : undefined);
        if (!back) return false;
        putStashes(k, back.rest);
        putDraft(k, back.item);
        return true;
    };
    /** Throws a stashed prompt away. Returns the way back (Undo): to where it was in the list. */
    const dropStash = (which: Draft) => {
        const k = key();
        if (disposed || wasDeleted(k)) return;
        const list = stashesOf(k);
        const at = list.indexOf(which);
        const taken = takeStashed(list, at);
        if (!taken) return;
        putStashes(k, taken.rest);
        return () => {
            if (wasDeleted(k)) return;
            const list = stashesOf(k);
            if (!list.includes(which)) putStashes(k, [...list.slice(0, at), which, ...list.slice(at)]);
        };
    };
    /** Changes the draft kept under `k`, shown or not (a session's message under a card's answer), and saves it. */
    const edit = (k: string, change: (d: Draft) => Draft) => {
        if (disposed || wasDeleted(k)) return;
        putDraft(k, change(shows(k) ? draft() : { text: composerStorage.draft(k), attachments: composerDrafts.get(k)?.attachments ?? [] }));
    };
    /** Home may have switched machines and restored a copy while a run was
     * starting. Remove only the files actually sent, even if the text changed. */
    const clearHome = (submitted: ReturnType<typeof capture>, keepAttachments = false) => {
        if (disposed || holds(submitted) || composerDrafts.get(submitted.key) === submitted.draft) return clearSent(submitted, keepAttachments);
        const { text, attachments } = submitted.draft;
        edit(submitted.key, (d) => ({
            text: d.text === text ? "" : d.text,
            attachments: keepAttachments ? d.attachments : d.attachments.filter((a) => !attachments.includes(a)),
        }));
        composerStorage.flush();
    };
    return { text: () => draft().text, setText, attachments: () => draft().attachments, setAttachments, capture, moveTyped, openedChat, clearSent, clearHome, putBack, holds, edit, stashes, pushStash, takeStash, dropStash };
}
