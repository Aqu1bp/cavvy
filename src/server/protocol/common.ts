// What a message can carry, and the names the others share.

/**
 * What a message can carry besides images. The composer refuses a file over
 * these before sending; the server checks every one again. The total keeps a
 * message's base64 (4/3 of the bytes, about 27 MB) well inside the
 * WebSocket's 48 MB, and a PDF stays under the request size Anthropic takes
 * (32 MB) even resent with the rest of the conversation.
 */
export const ATTACH_LIMITS = {
    textBytes: 512 * 1024,
    pdfBytes: 10 * 1024 * 1024,
    files: 10,
    totalBytes: 20 * 1024 * 1024,
    nameChars: 120,
};

// Lives in src/util because provider serializers use it too and cannot import server code.
export { MEDIA_BUDGET, base64Size } from "../../util/media";

/** A paste longer than this (characters or lines) becomes a "Pasted text" attachment instead of filling the box. */
export const LONG_PASTE = { chars: 4000, lines: 80 };

/** A file as it travels: its bytes and the name it was given. The server decides what it is. */
export interface WireFile {
    name: string;
    data: string /* base64 */;
    /** Pasted into the box rather than a file. */
    pasted?: boolean;
    /** Text brought back from the session's side chat (its answer, or part of it), not a file. */
    from?: AttachedFrom;
}

/** Where attached text came from, when it isn't a file or the user's own paste. */
export type AttachedFrom = "side-chat";

/** What a prompt shows of an attached file: never its contents. */
export interface FileChip {
    name: string;
    kind: "text" | "pdf" | "saved";
    size: number;
    lines?: number;
    pasted?: boolean;
    from?: AttachedFrom;
}

export type PermissionModeId = "default" | "acceptEdits" | "plan" | "auto" | "bypassPermissions";

/** "persistent": only where a model's effortLevels has it. */
export type EffortLevel = "low" | "medium" | "high" | "xhigh" | "max" | "persistent";

export type ToolCategoryId = "read" | "edit" | "execute" | "network" | "meta" | "mcp";

export const MODE_LABELS: Record<PermissionModeId, { label: string; description: string }> = {
    default: { label: "Manual", description: "Ask before edits and commands" },
    acceptEdits: { label: "Accept edits", description: "Edit workspace files without asking" },
    plan: { label: "Plan", description: "Plan first; change nothing until approved" },
    auto: { label: "Auto", description: "A reviewer model approves routine actions" },
    bypassPermissions: { label: "Bypass", description: "Run everything without asking (sandboxes only)" },
};
