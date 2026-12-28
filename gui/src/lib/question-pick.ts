import type { InteractionResponse, QuestionInteraction } from "@shared/protocol";
import { questionAnswers } from "../../../src/agent/question";
import { toWire, type Attachment } from "./attachments";
import { answerText, type AnswerField } from "./card-input";

/** A question is loaded with its own card on desktop. */
export function questionField(it: QuestionInteraction): AnswerField {
    return { id: it.id, placeholder: it.options.length ? "Type your own answer…" : "Type your answer…", send: "Answer", attach: Boolean(it.attach), ...(it.formText ? { formText: true } : {}) };
}

export function questionHint(it: QuestionInteraction): string {
    return !it.options.length ? "Type your answer below" : it.multi ? "Pick any, or add your own below" : "Pick one, or type your own below";
}

export function questionAnswer(picks?: readonly string[], text?: string, files: readonly Attachment[] = [], field?: Pick<QuestionInteraction, "formText">): InteractionResponse {
    if (!picks) return { kind: "question" };
    return { kind: "question", answers: questionAnswers(picks, answerText(text ?? "", field) || undefined), ...(files.length ? toWire(files) : {}) };
}

// A click on a question's option (or its number), in the question card (QuestionCard.tsx).

/**
 * One question, nothing picked and nothing typed or attached: the option is the answer, sent at once. Otherwise picks
 * are made, shown and sent with Answer: a picked one is unpicked, and one question keeps a single pick. That holds
 * while one is picked after what was attached or typed is removed, so a click meant to unpick it doesn't send it.
 */
export function pickOption(label: string, o: { multi?: boolean; reviewing: boolean; picked: readonly string[] }): { send: string[] } | { picked: string[] } {
    if (!o.multi && !o.reviewing && !o.picked.length) return { send: [label] };
    if (o.picked.includes(label)) return { picked: o.picked.filter((x) => x !== label) };
    return { picked: o.multi ? [...o.picked, label] : [label] };
}

/** Picks not sent yet, of questions whose card another one took the place of: by session and question. */
const held = new Map<string, string[]>();

export function holdPicks(session: string, id: string, picked: string[]) {
    if (picked.length) held.set(`${session} ${id}`, picked);
}

/** The question's picks, for its card to hold again. */
export function heldPicks(session: string, id: string): string[] {
    const key = `${session} ${id}`;
    const picked = held.get(key) ?? [];
    held.delete(key);
    return picked;
}
