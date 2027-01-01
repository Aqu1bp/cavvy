export interface TodoItem {
    content: string;
    status: "pending" | "in_progress" | "completed";
    activeForm?: string;
}

/** A stopped turn can leave an unfinished step. Only describe it as happening
 * now during the turn, or in the historical list as the agent wrote it. */
export function stepText(step: TodoItem, working = true): string {
    return working && step.status === "in_progress" && typeof step.activeForm === "string" ? step.activeForm : step.content;
}

export interface StepsLine {
    done: number;
    total: number;
    now: string;
    all: boolean;
}

export function stepsLine(todos: readonly TodoItem[], working = true): StepsLine {
    const done = todos.filter((t) => t.status === "completed").length;
    const all = todos.length > 0 && done === todos.length;
    const under = todos.find((t) => t.status === "in_progress");
    const now = all ? "All steps done" : under ? stepText(under, working) : (todos.find((t) => t.status === "pending")?.content ?? "");
    return { done, total: todos.length, now, all };
}
