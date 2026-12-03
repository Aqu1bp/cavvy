// What you can do to a session as a whole, as the desktop does it (gui/src/state/actions.ts): fork it, compact it,
// share it as Markdown, restart its agent CLI, switch the account its CLI uses, archive it (asking about its
// worktree), settle it. Each says what went wrong in the machine's own words.

import { Alert, Share } from "react-native";
import { router } from "expo-router";
import type { AccountInfo, SessionState, Turn } from "@shared/protocol";
import { archivedLine, archivesIfUnused, keptLine } from "./archive-words";
import { forkAnchor } from "../../../gui/src/lib/fork";
import { plural, wakeTime } from "../../../gui/src/lib/format";
import { keyOf, letGo, openSession, say, seedSession, toast, type OpenSession } from "../state/app";
import type { Machine } from "../state/machine";
import { Store, useStore } from "../state/store";

/** As many turns as a session opens with (state/app.ts), folded. */
const OPEN = { last: 12, fold: true } as const;
/** Compacting, making a fork, reading a long session whole: longer than a call's usual wait. */
export const LONG_MS = 10 * 60_000;

const sessionHref = (key: string) => `/session/${encodeURIComponent(key)}` as const;

export const errText = (e: unknown, fallback: string) => (e as Error)?.message || fallback;

/** Closes the sheet in front and opens `pathname` for the session (as the menu's own openFromMenu). */
export function swapSheet(pathname: string, sessionKey: string, params: Record<string, string> = {}) {
    router.back();
    router.push({ pathname: pathname as never, params: { key: sessionKey, ...params } });
}

/** Where Fork with no turn given forks: the end of the latest finished turn that has a prompt. */
export function latestForkAnchor(turns: Turn[]): ReturnType<typeof forkAnchor> {
    for (let i = turns.length - 1; i >= 0; i--) {
        const t = turns[i]!;
        if (t.status === "running" || !t.prompt) continue;
        const at = forkAnchor(turns, i);
        if (at) return at;
    }
    return undefined;
}

/** Whether the session is doing something of its own (an idle compaction gives way to the user). */
export const isBusy = (st: SessionState | undefined) => Boolean(st?.busy && !st.activity?.idle);

/**
 * A new session with the conversation up to the end of `at`'s turn, shown at once: as it will look while the machine
 * makes it, then as made. Making it failing goes back to the original.
 */
export async function fork(s: OpenSession, at: { index: number; text: string; turn: string }) {
    const m = s.machine;
    let key: string;
    let making: boolean;
    // A fork the machine can't show before it's made (a long one) takes a moment: said, if it does, until it's there.
    let slow: number | undefined;
    const late = setTimeout(() => {
        say("Forking…");
        slow = toast.get()?.at;
    }, 500);
    const done = () => {
        clearTimeout(late);
        if (slow !== undefined && toast.get()?.at === slow) toast.set(undefined);
    };
    try {
        const snap = await m.call("session.fork", { id: s.id, ...at, ...OPEN, soon: true }, LONG_MS);
        done();
        key = seedSession(m, snap);
        making = !!snap.making;
        router.push(sessionHref(key));
    } catch (e) {
        done();
        say(errText(e, "Couldn't fork"), "error");
        return;
    }
    if (!making) return;
    const id = key.slice(key.indexOf("|") + 1);
    try {
        const made = await m.call("session.open", { id, ...OPEN }, LONG_MS);
        if (!("resumed" in made)) seedSession(m, made);
    } catch (e) {
        say(errText(e, "Couldn't fork"), "error");
        // Its screen is the one in front: back to the original.
        if ((openSession(key)?.refs ?? 0) > 0) router.back();
    }
}

export function compact(s: OpenSession) {
    say("Compacting…");
    void s.machine.call("session.compact", { id: s.id }, LONG_MS).catch((e) => say(errText(e, "Couldn't compact"), "error"));
}

/** How long a sheet takes to go: iOS won't show the share sheet over one still leaving. */
const SHEET_GONE_MS = 450;

/** The conversation as Markdown, to the share sheet (Copy is one of its choices). Called as the sheet it's from closes. */
export async function shareMarkdown(s: OpenSession, title: string) {
    try {
        const [{ markdown }] = await Promise.all([s.machine.call("session.export", { id: s.id }, 120_000), new Promise((r) => setTimeout(r, SHEET_GONE_MS))]);
        await Share.share({ message: markdown, title }, { subject: title, dialogTitle: title });
    } catch (e) {
        say(errText(e, "Couldn't share"), "error");
    }
}

/**
 * Restarts the session's agent CLI. What it runs in the background stops, so with some running that's asked first,
 * over the sheet it's from; `leave` closes that sheet once it's going.
 */
export function restartAgent(s: OpenSession, state: SessionState, name: string, leave: () => void) {
    const go = () => {
        leave();
        void s.machine.call("session.restartCli", { id: s.id }, 120_000).catch((e) => say(errText(e, "Couldn't restart"), "error"));
    };
    const provider = state.model?.provider;
    const running = (state.backgroundTasks ?? []).filter((t) => t.status === "running" && (!provider || t.provider === provider)).length;
    if (!running) return go();
    Alert.alert(`Restart ${name}?`, running === 1 ? "Its background task stops." : `Its ${running} background tasks stop.`, [
        { text: "Cancel", style: "cancel" },
        { text: "Restart", style: "destructive", onPress: go },
    ]);
}

// ---------------------------------------------------------------------------
// Accounts

/**
 * The accounts of each machine's agent CLIs, by machine and provider, as last heard. Null: the provider has none
 * (it isn't an agent CLI), so there's no account to switch and no CLI to restart.
 */
const accounts = new Store<Record<string, AccountInfo[] | null>>({});
const accountsKey = (m: Machine, provider: string) => `${m.id}|${provider}`;

/** Asks the machine (`refresh`: and each CLI whether it's signed in, which takes a while). */
export function loadAccounts(m: Machine, provider: string, refresh = false): Promise<AccountInfo[] | null> {
    const k = accountsKey(m, provider);
    return m.call("accounts.list", { provider, ...(refresh ? { refresh } : {}) }, refresh ? 60_000 : undefined).then(
        (list) => {
            accounts.set((all) => ({ ...all, [k]: list }));
            return list;
        },
        (e: { code?: string }) => {
            if (e.code !== "invalid") throw e;
            accounts.set((all) => ({ ...all, [k]: null }));
            return null;
        },
    );
}

/** Asked once per machine and provider, so the menu knows at once what applies; the menu asks again each time it opens. */
export function warmAccounts(m: Machine, provider: string | undefined) {
    if (!provider || accountsKey(m, provider) in accounts.get() || !m.open) return;
    void loadAccounts(m, provider).catch(() => undefined);
}

/** A provider's accounts on a machine: undefined until known, null when it has none. */
export function useAccounts(m: Machine, provider: string | undefined): AccountInfo[] | null | undefined {
    return useStore(accounts, (all) => (provider ? all[accountsKey(m, provider)] : null));
}

/** The account the session's CLI uses. */
export const accountOf = (state: SessionState | undefined, provider: string | undefined) => (provider ? (state?.accounts?.[provider] ?? "default") : undefined);

/** Whether switching account applies: more than one to choose from, or the session's own is gone, or messages wait for one. */
export function switchable(list: AccountInfo[] | null | undefined, state: SessionState | undefined, provider: string | undefined): list is AccountInfo[] {
    if (!list || !provider) return false;
    const current = accountOf(state, provider);
    return list.length > 1 || !list.some((a) => a.id === current) || state?.accountNeeded === provider;
}

/** How the model picker describes an account: its email, plan, and whether it can be used. */
export function accountDetail(a: AccountInfo): string {
    const plan = a.plan ? a.plan.charAt(0).toUpperCase() + a.plan.slice(1) : undefined;
    return [a.email, plan, a.invalid ? "Unavailable" : a.signedIn === false ? "Not signed in" : undefined].filter(Boolean).join(" · ");
}

// ---------------------------------------------------------------------------
// Keeping it

/**
 * Archive, with Undo. A machine that takes `removeWorktree: "ifUnused"` (hello feature "session.archive.ifUnused")
 * removes the session's worktree with it when nothing in it would be lost, keeps it otherwise and says why: asked
 * nothing, as the desktop removes an unused one without asking. Undo brings the session back, and its worktree as it
 * opens (the machine makes it again). On an older machine, as before: a session working in a managed worktree asks
 * whether the worktree goes too (removing it can't be undone; the branch stays).
 */
/** `leave`: closes the sheet (or screen) it's from once it's going; the question, if any, is asked over it first. */
export async function archiveSession(m: Machine, id: string, title?: string, leave?: () => void) {
    if (archivesIfUnused(m.hello)) {
        leave?.();
        return archivedIfUnused(m, id);
    }
    const offer = await m.call("session.archiveOffer", { id }).catch(() => undefined);
    const w = offer?.worktree;
    if (!w || !offer.removable) {
        leave?.();
        // Why it stays, in the machine's own words, as the desktop's dialog says it: open in a window elsewhere, say.
        return archived(m, id, !w ? "Archived" : keptLine(offer.reason));
    }
    const name = w.branch ?? w.path.slice(w.path.lastIndexOf("/") + 1);
    Alert.alert("Remove its worktree too?", `${title ? `“${title}” works in ${name}. ` : ""}The branch stays.`, [
        { text: "Cancel", style: "cancel" },
        { text: "Remove worktree", style: "destructive", onPress: () => (leave?.(), void removing(m, id)) },
        { text: "Archive only", onPress: () => (leave?.(), void archived(m, id, "Archived")) },
    ]);
}


async function archived(m: Machine, id: string, said: string, removeWorktree = false, deleteIgnored?: string) {
    try {
        const r = await m.call("session.archive", { id, archived: true, ...(removeWorktree ? { removeWorktree } : {}), ...(deleteIgnored ? { deleteIgnored } : {}) }, 120_000);
        if (r && !r.archived) return askIgnored(m, id, r.ignored, r.total, r.confirm);
        if (r?.closed) letGo(keyOf(m.id, id));
        // Removal asked for and not done: why it stayed, in the machine's words.
        const text = r?.archived && removeWorktree ? (r.removed ? "Archived; worktree removed" : `Worktree kept: ${r.kept ?? "it couldn't be removed."}`) : said;
        say(text, "info", { label: "Undo", run: async () => void (await m.call("session.archive", { id, archived: false })) });
    } catch (e) {
        say(errText(e, "Couldn't archive"), "error");
    }
}

const removing = (m: Machine, id: string) => archived(m, id, "Archived", true);

async function archivedIfUnused(m: Machine, id: string) {
    try {
        const r = await m.call("session.archive", { id, archived: true, removeWorktree: "ifUnused" }, 120_000);
        // Closed by the machine to remove its worktree: the phone lets go of it too, so opening it again (after Undo) starts over.
        if (r?.archived && r.closed) letGo(keyOf(m.id, id));
        say(archivedLine(r), "info", { label: "Undo", run: async () => void (await m.call("session.archive", { id, archived: false })) });
    } catch (e) {
        say(errText(e, "Couldn't archive"), "error");
    }
}

/** Files git ignores would go with the worktree: they're named, and go only when the user says. */
function askIgnored(m: Machine, id: string, names: string[], total: number, confirm: string) {
    const shown = names.slice(0, 4).join(", ") + (total > 4 ? ` and ${total - 4} more` : "");
    Alert.alert(`Delete ${plural(total, "ignored file")} too?`, shown, [
        { text: "Cancel", style: "cancel" },
        { text: "Delete and remove", style: "destructive", onPress: () => void archived(m, id, "Archived", true, confirm) },
    ]);
}

/** Set aside, or back in play; settling offers Undo. */
export async function settleSession(m: Machine, id: string, settled: boolean) {
    try {
        await m.call("session.settle", { id, settled });
    } catch (e) {
        say(errText(e, "Couldn't settle"), "error");
        return;
    }
    if (settled) say("Settled", "info", { label: "Undo", run: async () => void (await m.call("session.settle", { id, settled: false })) });
}

/**
 * Out of the list until `at`, as the desktop's Snooze: the machine wakes it then, or sooner if it needs you. Undo puts
 * back what it was before (awake, or snoozed until another time that's still to come).
 */
export async function snoozeSession(m: Machine, id: string, at: number, before?: number) {
    try {
        await m.call("session.snooze", { id, until: at });
    } catch (e) {
        say(errText(e, "Couldn't snooze"), "error");
        return;
    }
    say(`Snoozed until ${wakeTime(at, Date.now(), true)}`, "info", {
        label: "Undo",
        run: async () => void (await m.call("session.snooze", { id, until: before !== undefined && before > Date.now() ? before : null })),
    });
}

/** Back in the list now. */
export async function wakeSession(m: Machine, id: string) {
    await m.call("session.snooze", { id, until: null }).catch((e) => say(errText(e, "Couldn't wake it"), "error"));
}
