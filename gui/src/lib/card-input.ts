import type { InteractionResponse, ModelSummary, PermissionInteraction, PermissionOption, PlanInteraction } from "@shared/protocol";
import { blockedBy, type Attachment } from "./attachments";

/** The message box while it holds a request's answer. A secret or sign-in value must never enter a draft. */
export interface AnswerField {
    id: string;
    placeholder: string;
    send: string;
    attach: boolean;
    formText?: boolean;
}

/** Use the same text to enable Answer, decide if a click sends, and submit. */
export function answerText(text: string, field?: { formText?: boolean }): string {
    return field?.formText ? text : text.trim();
}

export function feedbackField(it: PermissionInteraction | PlanInteraction): AnswerField {
    return it.kind === "permission"
        ? { id: it.id, placeholder: "Tell it what to do instead…", send: "Deny, with this", attach: false }
        : { id: it.id, placeholder: "What should change in the plan?", send: "Send feedback", attach: false };
}

type Media = Pick<ModelSummary, "supportsImages" | "supportsPdf">;

/** A question's PDF goes as a file the agent can open with a tool. */
export function takesPdf(model: Media | undefined, answer?: AnswerField): boolean {
    return answer?.attach || model?.supportsPdf !== false;
}

export function composerFileProblem(files: readonly Attachment[], model: Media | undefined, answer?: AnswerField): string | undefined {
    if (!files.length) return;
    if (answer && !answer.attach) return "This answer can't take files";
    return blockedBy(files, takesPdf(model, answer), model?.supportsImages !== false);
}

export function permissionAnswer(choice: PermissionOption["id"], feedback?: string): InteractionResponse {
    return { kind: "permission", choice, feedback: choice === "no" ? feedback?.trim() || undefined : undefined };
}

export function planFeedback(feedback?: string): InteractionResponse {
    return { kind: "plan", approved: false, feedback: feedback?.trim() || undefined };
}
