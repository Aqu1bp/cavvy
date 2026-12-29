import { createEffect, Index, on, type JSX } from "solid-js";
import { ChevronRight, MessageCircleCheck } from "lucide-solid";
import type { AnsweredQuestion } from "@shared/protocol";
import { answerWords } from "../../../../src/transcript/cards";
import { findReveal } from "../../state/ui";

/** What the user answered, a row for each question: "You chose Pear", opening to the question. `part`: the block they're in, for find. */
export function Answers(p: { answers: AnsweredQuestion[]; part: string; children?: JSX.Element }) {
    let box!: HTMLDivElement;
    createEffect(on(findReveal, (r) => {
        if (r?.part === p.part) for (const row of box.querySelectorAll("details")) row.open = true;
    }));
    return (
        <div ref={box} class="answers" data-find={p.part}>
            <Index each={p.answers}>
                {(a) => (
                    <details>
                        <summary>
                            <MessageCircleCheck size={16} />
                            {answerWords(a())[0]} <strong>{answerWords(a())[1]}</strong>
                            <ChevronRight size={13} />
                        </summary>
                        <div>{a().question}</div>
                    </details>
                )}
            </Index>
            {p.children}
        </div>
    );
}
