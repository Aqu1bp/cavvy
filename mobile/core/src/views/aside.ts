// The side chat: questions about a session, answered without adding to it (gui/src/components/SideChatPane.tsx). Its
// conversation and its box are a session's (views `session`, `turn` and `box` with its id).

import { createEffect, createSignal, on } from "solid-js";
import { lastAnswer } from "../../../../gui/src/lib/side-chat";
import { sideChatText } from "../../../../gui/src/lib/attachments";
import { send } from "../../../../gui/src/state/actions";
import { handleFor } from "../../../../gui/src/state/handles";
import { openSession } from "../../../../gui/src/state/navigation";
import { reportError, toast } from "../../../../gui/src/state/toasts";
import { rpcFor, sameMachine } from "../../../../gui/src/state/app";
import { act } from "../act";
import { asides, boxFor } from "../composer";
import { view } from "../view";
import { awayLine } from "./sessions";

view<{ id: string }>("aside", ({ id: parent }) => {
    const chat = () => handleFor(parent)?.view.state.sideChat?.id;
    const [open, setOpen] = createSignal<string>();
    createEffect(on([chat, () => Boolean(handleFor(parent)?.ready())], ([id, ready]) => {
        if (!id) return void setOpen(undefined);
        // Away: what was said stays up, as a session's does.
        if (!ready) return;
        asides.add(id);
        sameMachine(parent, id);
        void openSession(id).then(() => setOpen(id), reportError);
    }));
    return () => ({ id: open() === chat() ? chat() : undefined, opening: (chat() && open() !== chat()) || undefined, away: awayLine(parent), answer: Boolean(open() && lastAnswer(handleFor(open())?.view.turns ?? [])) || undefined });
});

act({
    /** With none open: the question opens one. */
    async "aside.ask"(p) {
        try {
            const { id } = await rpcFor(p.id).call("session.sideChat", { id: p.id });
            asides.add(id);
            sameMachine(p.id, id);
            return Boolean(await send(p.text, [], { to: { id }, literal: true }));
        } catch (e) {
            reportError(e);
            return false;
        }
    },
    async "aside.close"(p) {
        const rpc = rpcFor(p.id);
        await rpc.call("session.closeSideChat", { id: p.id });
        toast("Side chat closed", "info", { label: "Undo", run: () => rpc.call("session.reopenSideChat", { id: p.id }).then(() => undefined, reportError) });
    },
    /** What's selected, else its last answer, attached to the session's message. */
    "aside.bring"(p) {
        const chat = handleFor(p.id)?.view.state.sideChat?.id;
        const text = p.text?.trim() || lastAnswer(handleFor(chat)?.view.turns ?? []);
        if (text?.trim()) boxFor(p.id).draft.setAttachments((l) => [...l, sideChatText(text, l)]);
    },
});
