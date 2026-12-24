// The card for a question the agent asks: its options. Your own answer is typed in the message box under it
// (lib/card-answer.ts), with images and files attached there where the answer can carry them; they go with the
// answer, and with the options picked. Loaded with the first question.

import { createEffect, createSignal, For, on, onCleanup, onMount, Show } from "solid-js";
import { Check, ChevronRight, MessageCircleCheck } from "lucide-solid";
import type { NoticeBlock, QuestionInteraction } from "@shared/protocol";
import { respond } from "../state/actions";
import { handleFor, toast } from "../state/app";
import { findReveal } from "../state/ui";
import { usePane } from "../state/split";
import { heldPicks, holdPicks, pickOption } from "../lib/question-pick";
import { blockedBy, toWire, type Attachment } from "../lib/attachments";
import { useComposerBox } from "../lib/card-answer";
import { Head, Key, mayFocus, useKeys } from "./InteractionDock";

export default function QuestionCard(p: { sessionId: string; it: QuestionInteraction }) {
    const box = useComposerBox();
    const id = p.it.id;
    const [picked, setPicked] = createSignal(heldPicks(p.sessionId, id));
    // What the agent waits for comes before a question it works beside, and takes this card's place until it's answered.
    // Not once sent: the card goes for that.
    onCleanup(() => busy() || holdPicks(p.sessionId, id, picked()));
    const [busy, setBusy] = createSignal(false);
    const readsImages = () => handleFor(p.sessionId)?.view.state.model?.supportsImages !== false;
    /** Written or attached in the box: it goes with the answer. */
    const reviewing = () => Boolean(box?.text().trim() || box?.attachments().length);
    const hasAnswer = () => Boolean(picked().length || reviewing());
    /** Picks are made and sent with Answer (lib/question-pick.ts): the options show whether they're picked, and Answer shows. */
    const choosing = () => Boolean(p.it.multi || reviewing() || picked().length);

    /** Skipped (undefined), or answered with what's attached; if it doesn't go through, the card and the box keep it all. */
    const submit = async (answers: string[] | undefined, attachments: Attachment[] = []): Promise<boolean> => {
        if (busy()) return false;
        // A PDF goes as a file the agent opens, whichever model it is.
        const blocked = answers && blockedBy(attachments, true, readsImages());
        if (blocked) return (toast(blocked, "warn"), false);
        setBusy(true);
        const wire = answers && attachments.length ? toWire(attachments) : {};
        const ok = await respond(p.sessionId, p.it.id, { kind: "question", answers, ...wire });
        if (!ok) setBusy(false);
        return ok;
    };
    onMount(() => {
        if (!box) return;
        const end = box.offer({
            id: p.it.id,
            placeholder: p.it.options.length ? "Type your own answer…" : "Type your answer…",
            send: "Answer",
            attach: Boolean(p.it.attach),
            answer: (text, attachments) => submit([...picked(), ...(text ? [text] : [])], attachments),
        });
        onCleanup(end);
        // Nothing to pick: the answer is typed, so the cursor goes to the box (unless it's in another field).
        if (!p.it.options.length && mayFocus() && usePane().focused()) box.focus();
    });
    /** Answer: what's in the box goes with the picks, and the box is cleared; with nothing there, the picks alone. */
    const answer = () => (box && reviewing() ? box.send() : submit(picked()));
    const toggle = (label: string) => {
        const next = pickOption(label, { multi: p.it.multi, reviewing: reviewing(), picked: picked() });
        if ("send" in next) void submit(next.send);
        else setPicked(next.picked);
    };
    useKeys((k) => {
        const o = p.it.options[Number(k) - 1];
        if (o) {
            toggle(o.label);
            return true;
        }
        if (k === "Escape") {
            void submit(undefined);
            return true;
        }
        return false;
    });
    return (
        <div class="dock-q">
            {/* Your own answer is typed in the message box below, which says so only until you type: the card says it too. */}
            <Head title={p.it.question} sub={!p.it.options.length ? "Type your answer below" : p.it.multi ? "Pick any, or add your own below" : "Pick one, or type your own below"} />
            <Show when={p.it.options.length}>
                <div class="dock-options" role={p.it.multi ? "group" : "radiogroup"} aria-label={p.it.question}>
                    <For each={p.it.options}>
                        {(o, i) => (
                            <button class="dock-option" role={p.it.multi ? "checkbox" : "radio"} aria-checked={picked().includes(o.label)} disabled={busy()} onClick={() => toggle(o.label)}>
                                <Key k={String(i() + 1)} />
                                <span class="dock-option-text">
                                    <span class="dock-option-label">{o.label}</span>
                                    <Show when={o.description}>
                                        <span class="dock-option-desc">{o.description}</span>
                                    </Show>
                                </span>
                                <Show when={choosing() && picked().includes(o.label)}>
                                    <Check size={14} class="dock-option-check" />
                                </Show>
                            </button>
                        )}
                    </For>
                </div>
            </Show>
            <div class="dock-actions">
                <button class="btn btn-primary" disabled={!hasAnswer() || busy()} onClick={() => void answer()}>
                    <span class="dock-btn-label">Answer</span>
                </button>
                <button class="btn" disabled={busy()} onClick={() => void submit(undefined)}>
                    <span class="dock-btn-label">Skip</span>
                    <Key k="Esc" />
                </button>
            </div>
        </div>
    );
}

export function AnsweredQuestion(p: { block: NoticeBlock }) {
    let row!: HTMLDetailsElement;
    createEffect(on(findReveal, (r) => {
        if (r?.part === p.block.id) row.open = true;
    }));
    return (
        <details ref={row} class="answered-question" data-find={p.block.id}>
            <summary>
                <MessageCircleCheck size={16} />
                You chose <strong>{p.block.text}</strong>
                <ChevronRight size={13} />
            </summary>
            <div>{p.block.answeredQuestion}</div>
        </details>
    );
}
