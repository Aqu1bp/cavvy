import type { ToolResult } from "../tools/types";

/** The answer a model receives, also kept in the saved transcript. */
export function toolRefusal(feedback?: string): string {
    return feedback
        ? `The user declined this tool call and said:\n${feedback}`
        : "The user declined this tool call. Stop and wait for the user to tell you how to proceed; don't retry it.";
}

/** What to show for a completed call. Cavvy's own refusals are also saved
 * as tool errors in transcripts. A file or command can print the same words. */
export function toolStatus(result: ToolResult) {
    if (!result.isError) return "ok";
    if (result.declined || /^The user declined (?:this (?:tool call|command)|the sampling request|one of its actions)\b/.test(result.content)) return "denied";
    return "error";
}
