export interface UserQuestion {
    question: string;
    header?: string;
    options: { label: string; description?: string }[];
    multiSelect?: boolean;
    /** A free text form value can include leading and trailing spaces. */
    formText?: boolean;
}

/** `withdrawn`: takes the question away unanswered. */
export type AskQuestion = (question: string, options: UserQuestion["options"], multi: boolean, formText?: boolean, withdrawn?: AbortSignal) => Promise<string[] | undefined>;

/** Keep the picks in order. A written answer comes last, including when it is the only one.
 * A skipped question has no answer list at all. An attachment alone has an empty one. */
export function questionAnswers(picks: readonly string[], written?: string): string[] {
    return written === undefined ? [...picks] : [...picks, written];
}
