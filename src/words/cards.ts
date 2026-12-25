// Which tool calls get a card of their own in a turn's work. Here, not in the component that draws them, so what
// doesn't draw (finding text in a conversation, on the server too) can ask.
import type { AnsweredQuestion, ToolBlock } from "../server/protocol";

export type Card = "edit" | "command" | "plan" | "suggest" | "answer";

export const EDIT_TOOLS = new Set(["Edit", "MultiEdit", "Write", "NotebookEdit"]);
/** A task the agent suggested: Cavvy's own tool, and as Claude Code and Codex name it when it isn't mapped back. */
export const SUGGEST_TOOLS = new Set(["SuggestTask", "mcp__cavvy__suggest_task"]);

/** What the user answered, when the call asked them. One saved before each answer was kept has them in its summary. */
export function answersOf(t: ToolBlock): AnsweredQuestion[] | undefined {
    if (t.name !== "AskUserQuestion" || t.status !== "ok") return undefined;
    const question = t.input?.question;
    return t.answers ?? (typeof question === "string" && t.summary && t.summary !== "Dismissed" ? [{ question, answer: t.summary }] : undefined);
}

/** An answered question's row: its words before the bold, and the bold. */
export const answerWords = (a: AnsweredQuestion): [string, string] => (a.answer ? ["You chose", a.attached ? `${a.answer} · ${a.attached}` : a.answer] : ["You attached", a.attached ?? ""]);

/** An answered question as it reads opened (find counts this). */
export const answerReads = (a: AnsweredQuestion): string => `${answerWords(a).join(" ")}\n${a.question}`;

/** Whether a call gets a card of its own (sub-agents keep their own row). */
export function cardOf(t: ToolBlock): Card | undefined {
    if (t.agent) return undefined;
    if (EDIT_TOOLS.has(t.name)) return "edit";
    if (t.name === "Bash") return "command";
    // Stopped before it was written, there's no plan to show: a step like any other.
    if (t.name === "ExitPlanMode") return t.status === "error" && !t.input?.plan ? undefined : "plan";
    // A call that was refused (an input too long, one too many this turn) made no card: it's a step like any other.
    if (SUGGEST_TOOLS.has(t.name)) return t.status === "error" ? undefined : "suggest";
    if (answersOf(t)) return "answer";
    return undefined;
}

/** A card that stays in its turn when the turn's work folds away: a plan, a suggested task (they wait on the user), what the user answered. */
export const staysInTurn = (card: string | undefined): boolean => card === "plan" || card === "suggest" || card === "answer";
