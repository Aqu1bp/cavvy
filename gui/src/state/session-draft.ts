// Keep the composer and its server session in step on desktop and phone.
import { createEffect, createMemo, on, onCleanup, untrack } from "solid-js";
import { splitComments } from "../../../src/transcript/review-comments";
import { fromWire } from "../lib/attachments";
import type { createComposerDraft } from "../lib/composer-draft";
import { restoreWaits, withDraft } from "../lib/queue";
import type { rpc, SessionHandle } from "./app";
import { aroundOf, newCommentId, type reviewComments } from "./review-comments";

interface Composer {
    handle: () => SessionHandle | undefined;
    draft: ReturnType<typeof createComposerDraft>;
    answering: () => unknown;
    sending: () => boolean;
    restored: () => void;
    rpc: typeof rpc;
    reviewComments: typeof reviewComments;
}

export function useSessionDraft({ handle, draft, answering, sending, restored, rpc, reviewComments }: Composer) {
    // While the user writes, hold off idle compaction. A fresh connection
    // starts empty. Only tell it when the box gains or loses its contents.
    const ready = createMemo(() => {
        const h = handle();
        return h?.ready() ? h : undefined;
    });
    createEffect(on(ready, (h) => {
        if (!h) return;
        const tell = (present: boolean) => void rpc.call("session.draft", { id: h.id, present }).catch(() => undefined);
        let said = false;
        createEffect(() => {
            const writing = Boolean(draft.text().trim() || draft.attachments().length);
            if (said === writing) return;
            said = writing;
            tell(writing);
        });
        // Disconnect already releases this client's hold on the server.
        onCleanup(() => { if (said && h.ready()) tell(false); });
    }));

    // A rewound prompt, interrupted queue or unused steer belongs under a
    // card's answer. A steer must also wait for a pending send or command.
    createEffect(() => {
        const h = handle();
        const d = h?.draft();
        if (!h || !d || (d.after && !answering() && restoreWaits(draft.text(), sending()))) return;
        untrack(() => {
            const back = splitComments(d.text);
            const files = d.images?.length || d.files?.length ? fromWire(d.images, d.files) : [];
            h.setDraft(undefined);
            if (back.comments.length) {
                reviewComments.restore(h.id, back.comments.map((c) => ({ ...c, ...aroundOf(h.id, c), id: newCommentId(), created: Date.now() })));
            }
            if (back.text || files.length) {
                draft.edit(h.id, (now) => ({
                    text: back.text ? withDraft(now.text, back.text, d.after) : now.text,
                    attachments: [...now.attachments, ...files],
                }));
            }
            restored();
        });
    });
}
