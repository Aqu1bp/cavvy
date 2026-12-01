// A request card's words come from the message box under it (components/Composer.tsx): while a question, a
// permission or a plan waits, what's typed there is the card's answer (your own answer, what to do instead, what
// should change), not a message to the agent. The cards have no text field of their own, but for a secret's or a
// sign-in's value, which must never be in a draft.

import { createContext, useContext } from "solid-js";
import type { Attachment } from "./attachments";

/** What the card that's up does with the box's words. */
export interface CardTarget {
    /** The request's id: what's typed for it is kept apart from the box's message. */
    id: string;
    /** The box's placeholder while the card is up. */
    placeholder: string;
    /** What sending does now, on the send button's hint ("Answer"). */
    send: string;
    /** Files attached in the box can go with the answer. */
    attach: boolean;
    /** Answers with what's in the box: true once it went, and the box is cleared. */
    answer(text: string, attachments: Attachment[]): Promise<boolean>;
}

/** The message box, as the cards over it see it. */
export interface ComposerBox {
    text(): string;
    attachments(): readonly Attachment[];
    /** While the card is up, the box's words are its answer. Returns what ends that (the card going). */
    offer(target: CardTarget): () => void;
    /** Sends what's in the box to the card that's up (its Answer, Deny or Send feedback button). */
    send(): Promise<unknown>;
    /** The cursor to the box, to type the answer. */
    focus(): void;
}

export const ComposerBoxContext = createContext<ComposerBox>();

export const useComposerBox = () => useContext(ComposerBoxContext);
