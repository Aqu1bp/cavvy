// The side chat: questions about a session, answered without adding to it (gui/src/components/SideChatPane.tsx). Its
// conversation and its box are a session's (views `session`, `turn` and `box` with its id).

import { askInSideChat, closeSideChat, createSideChat, sideChatAttachment } from "../../../../gui/src/state/side-chat";
import { act, formActions } from "../act";
import { boxFor, putBack } from "../composer";
import { view } from "../view";
import { awayLine } from "./sessions";

view<{ id: string }>("aside", ({ id }) => {
    const side = createSideChat(() => id);
    const retry = formActions()("aside.retry");
    act({ [retry]: (p) => side.retry(p.chat) });
    return () => ({
        id: side.handle()?.id, opening: (side.chat() && !side.handle() && !side.error()) || undefined,
        away: awayLine(id), answer: Boolean(side.answer()) || undefined,
        error: side.error(), retry: side.error() ? [retry, { chat: side.chat() }] : undefined,
    });
});

act({
    async "aside.ask"(p) {
        // Swift can clear its first field once the question has either gone
        // through or moved into the box of the chat it was sent to.
        let restored = false;
        const sent = await askInSideChat(p.id, p.text, [], (chat, ok) => {
            if (!ok) {
                putBack(boxFor(chat), p.text);
                restored = true;
            }
        });
        return sent || restored;
    },
    "aside.close": (p) => closeSideChat(p.id, p.chat),
    "aside.bring"(p) {
        const attach = sideChatAttachment(p.id, p.chat, p.text);
        if (attach) boxFor(p.id).draft.setAttachments((list) => [...list, attach(list)]);
    },
});
