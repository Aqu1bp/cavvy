// The side chat belongs to its parent session's machine. Both apps open
// it from the parent's state, including after a reconnect or an Undo.
import { createEffect, createMemo, createSignal, on, onCleanup } from "solid-js";
import { sideChatText, type Attachment } from "../lib/attachments";
import { safeRenderText } from "../lib/render-error";
import { lastAnswer } from "../lib/side-chat";
import type { ToastAction } from "../lib/toasts";
import { send } from "./actions";
import { handleFor, machineOf, openSession, reportError, rpcFor, sameMachine, toast, withdrawToast, type SessionHandle } from "./app";

const chatOf = (parent: string) => handleFor(parent)?.view.state.sideChat?.id;
const asking = new Set<string>();
const closing = new Set<string>();
const undoFor = new WeakMap<ToastAction["run"], string>();

function retireUndo(parent: string) {
    withdrawToast("Side chat closed", (t) => !!t.action && undoFor.get(t.action.run) === parent);
}

export function createSideChat(parent: () => string) {
    const owner = createMemo(() => handleFor(parent()));
    const chat = createMemo(() => owner()?.view.state.sideChat?.id);
    const ready = createMemo(() => !!owner()?.ready());
    const [opened, setOpened] = createSignal<SessionHandle>();
    const [error, setError] = createSignal<string>();
    const [attempt, setAttempt] = createSignal(0);
    createEffect(on([parent, chat, ready, attempt], ([of, id, connected]) => {
        if (opened()?.id !== id) setOpened(undefined);
        setError(undefined);
        if (!id) return;
        retireUndo(of);
        // While away, leave a loaded conversation on screen.
        if (!connected) return;
        let current = true;
        onCleanup(() => { current = false; });
        sameMachine(of, id);
        void openSession(id).then(
            (h) => { if (current) setOpened(h); },
            (e) => { if (current) setError(safeRenderText(e instanceof Error ? e.message : String(e)) || "Couldn't open this side chat."); },
        );
    }));
    const handle = () => opened()?.id === chat() ? opened() : undefined;
    return {
        chat, handle, error,
        answer: () => lastAnswer(handle()?.view.turns ?? []),
        retry: (id: string) => { if (id === chat() && error()) setAttempt((n) => n + 1); },
    };
}

/** The first question, never a command. Later messages use the chat's own box. */
export async function askInSideChat(parent: string, text: string, attachments: Attachment[] = [], settled?: (chat: string, sent: boolean) => void) {
    if (asking.has(parent)) return false;
    asking.add(parent);
    const link = rpcFor(parent), machine = machineOf(parent);
    try {
        const { id } = await link.call("session.sideChat", { id: parent });
        const current = chatOf(parent);
        if (rpcFor(parent) !== link || machineOf(parent) !== machine || (current && current !== id)) {
            throw new Error("The side chat changed. Your question wasn't sent.");
        }
        sameMachine(parent, id);
        const sent = Boolean(await send(text, attachments, { to: { id }, literal: true }));
        settled?.(id, sent);
        return sent;
    } catch (e) {
        reportError(e);
        return false;
    } finally {
        asking.delete(parent);
    }
}

export async function closeSideChat(parent: string, chat: string) {
    if (!chat || chatOf(parent) !== chat || closing.has(chat)) return;
    closing.add(chat);
    const link = rpcFor(parent);
    const params = { id: parent, chat };
    try {
        await link.call("session.closeSideChat", params);
        const current = chatOf(parent);
        if (current && current !== chat) return;
        retireUndo(parent);
        const run = () => link.call("session.reopenSideChat", params).then(() => undefined, reportError);
        undoFor.set(run, parent);
        toast("Side chat closed", "info", { label: "Undo", run });
    } catch (e) {
        reportError(e);
    } finally {
        closing.delete(chat);
    }
}

/** Capture the answer now, even if the parent composer is mounted later. */
export function sideChatAttachment(parent: string, chat: string, selection?: string) {
    if (!chat || chatOf(parent) !== chat) return;
    const text = selection?.trim() || lastAnswer(handleFor(chat)?.view.turns ?? []);
    if (text?.trim()) return (list: readonly Attachment[]) => sideChatText(text, list);
}
