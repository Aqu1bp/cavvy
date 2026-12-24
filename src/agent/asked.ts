/**
 * What an agent CLI asked the user, and what they said: its question, the plan it presented, a call they declined. The
 * CLI has it in its own session; Cavvy keeps it as a message of its own (UserMessage.meta.asked), so the next model has
 * it too, and /export shows it.
 *
 * A message, not text on the reply: the app, search and the terminal don't show a reminder, a Stop hook gets the reply
 * alone, and a hand-off gives it whole, as it does the user's own words (handoffTranscript).
 */
import type { FilePart, Message, UserMessage } from "../providers/types";
import { truncateMiddle } from "../util/files";
import { redact } from "../util/redact";

type Asked = NonNullable<NonNullable<UserMessage["meta"]>["asked"]>;
/** Who asked: the CLI's provider and name, and its own session's id once it has said it. */
export interface Asker {
    provider: string;
    name: string;
    thread?: string;
}

export interface AskedQuestion {
    question: string;
    options: readonly { label: string; description?: string }[];
    /** Their picks and what they typed; undefined when they didn't answer. */
    answers?: readonly string[];
    /** Files sent with the answer. */
    files?: readonly FilePart[];
}

/** The most of a plan that's kept in the conversation: a model without its own copy is sent it with every request. */
const PLAN_CHARS = 20_000;
/** The most of a declined call that's kept, and of what was shown with it: enough to tell which it was. */
const CALL_CHARS = 1_000;

/** Cut to `max`, redacted first: a secret cut short isn't one the redactor knows. */
const cut = (text: string, max: number) => truncateMiddle(redact(text), max);

const OPEN = "<system-reminder>\n";
const CLOSE = "\n</system-reminder>";

function message(what: Asked["what"], by: Asker, text: string, files: readonly FilePart[] = []): UserMessage {
    // A question or a plan is the model's text: it can't end the note early and pass for the user's own message.
    const body = text.replace(/<(\/?)system-reminder/gi, "<$1system_reminder");
    return {
        role: "user",
        content: [{ type: "text", text: `${OPEN}${body}${CLOSE}` }, ...files],
        // `ended`: it never changes how its turn stands (still running, answered, stopped), whenever it's written.
        meta: { kind: "reminder", asked: { what, provider: by.provider, ...(by.thread ? { thread: by.thread } : {}) }, ended: true },
    };
}

/** What they said, on the line of its label, or under it when it has lines of its own. */
const said = (label: string, words: string) => `${label}:${words.includes("\n") ? "\n" : " "}${words}`;

export function askedQuestions(by: Asker, questions: readonly AskedQuestion[]): UserMessage {
    const text = questions.map((q) => {
        const options = q.options.map((o) => (o.description ? `${o.label} (${o.description})` : o.label)).join("; ");
        const lines = (q.answers ?? []).some((a) => a.includes("\n"));
        const answer = q.answers?.length ? said("The user answered", q.answers.join(lines ? "\n" : ", ")) : q.files?.length ? "The user answered with the attached files." : "The user didn't answer.";
        return [said(`${by.name} asked the user`, q.question.trim()), ...(options ? [`Options: ${options}`] : []), answer].join("\n");
    });
    return message("question", by, text.join("\n\n"), questions.flatMap((q) => q.files ?? []));
}

const presented = (plan: string) => `presented this plan:\n${cut(plan.trim(), PLAN_CHARS)}\n\n`;

export function askedPlan(by: Asker, plan: string, r: { approved: boolean; feedback?: string; handoff?: boolean; unanswered?: boolean }): UserMessage {
    const feedback = r.feedback?.trim();
    const verdict = r.approved
        ? "The user approved this plan."
        : r.handoff
          ? "The user is carrying out this plan in another session instead."
          : feedback
            ? said("The user didn't approve this plan, and said", feedback)
            : r.unanswered
              ? "The user didn't answer."
              : "The user didn't approve this plan.";
    return message("plan", by, `${by.name} ${presented(plan)}${verdict}`);
}

/** Whether `m` has `plan` and what the user said of it. */
export const answersPlan = (m: Message, plan: string): boolean => askedText(m)?.includes(`${presented(plan)}The user `) ?? false;

/** `reason`: what the user was shown with it. */
export function askedCall(by: Asker, call: string, words?: string, reason?: string): UserMessage {
    const text = words?.trim();
    const why = reason?.trim();
    return message("permission", by, [said(`${by.name} asked to use`, cut(call, CALL_CHARS)), ...(why ? [said("The request said", cut(why, CALL_CHARS))] : []), text ? said("The user declined, and said", text) : "The user declined."].join("\n"));
}

/** What such a message says, without the marks around it; undefined for any other. */
export function askedText(m: Message): string | undefined {
    if (m.role !== "user" || !m.meta?.asked) return undefined;
    const first = m.content[0];
    const text = first?.type === "text" ? first.text : "";
    return text.startsWith(OPEN) && text.endsWith(CLOSE) ? text.slice(OPEN.length, -CLOSE.length) : text;
}

/** Its heading in an export. */
export function askedHeading(m: Message): string {
    const what = m.role === "user" ? m.meta?.asked?.what : undefined;
    return what === "plan" ? "Plan" : what === "permission" ? "Permission" : "Question";
}
