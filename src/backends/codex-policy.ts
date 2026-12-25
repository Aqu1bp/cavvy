// Cavvy's permission modes as Codex's approval policy and sandbox, and what Codex's model is told of them.

import type { PermissionMode } from "../permissions/modes";

export interface Policy {
    approvalPolicy: "untrusted" | "on-request" | "never";
    sandbox: "read-only" | "workspace-write" | "danger-full-access";
    sandboxPolicy: Record<string, unknown>;
    /** Who answers its approval requests: Cavvy (its rules, then the user), or Codex's own reviewer. It stays with the thread, so every mode says. */
    approvalsReviewer: "user" | "auto_review";
}

/** Cavvy's permission mode as Codex's approval policy and sandbox. */
export function codexPolicy(mode: PermissionMode, additionalDirectories: string[], readOnly = false, preToolUse = false): Policy {
    // A read-only agent in auto: the read-only sandbox with network access, and it never asks. Nothing it runs can
    // change files, as the sandbox holds every program it starts (a pager's shell, a Git config's helper), and nothing
    // runs outside it, so there's nothing to approve; gh and the like reach the network from inside. With PreToolUse
    // hooks Codex can't run itself (an older Codex), they'd see nothing then: no network, and what's more asks Cavvy.
    if (mode === "auto" && readOnly)
        return preToolUse
            ? { approvalPolicy: "on-request", sandbox: "read-only", sandboxPolicy: { type: "readOnly", networkAccess: false }, approvalsReviewer: "user" }
            : { approvalPolicy: "never", sandbox: "read-only", sandboxPolicy: { type: "readOnly", networkAccess: true }, approvalsReviewer: "user" };
    const workspaceWrite = { type: "workspaceWrite", writableRoots: additionalDirectories, networkAccess: false, excludeTmpdirEnvVar: false, excludeSlashTmp: false };
    const asksAll: Policy = { approvalPolicy: "untrusted", sandbox: "danger-full-access", sandboxPolicy: { type: "dangerFullAccess" }, approvalsReviewer: "user" };
    // Manual and accept edits: every command and every edit asks Cavvy (which approves the read-only ones, and in accept
    // edits the edits inside the workspace), so what's approved has to work. In a sandbox it may not: Codex runs an
    // approved command inside it first, and again outside only if it failed at once (0.177), so a build or an install
    // the user allowed failed on its first write or connection.
    if ((mode === "default" || mode === "acceptEdits") && !readOnly) return asksAll;
    switch (mode) {
        case "auto":
            // Edits and commands inside the workspace run in Codex's sandbox; going beyond it, Codex's own reviewer decides.
            return { approvalPolicy: "on-request", sandbox: "workspace-write", sandboxPolicy: workspaceWrite, approvalsReviewer: "auto_review" };
        case "bypassPermissions":
            // With PreToolUse hooks Codex can't run itself (an older Codex), it asks about every command so they can see it (and the mode approves what it allows).
            if (preToolUse) return asksAll;
            return { approvalPolicy: "never", sandbox: "danger-full-access", sandboxPolicy: { type: "dangerFullAccess" }, approvalsReviewer: "user" };
        default:
            // Plan, and a read-only agent: every command and edit asks, and none may change anything.
            return { approvalPolicy: "untrusted", sandbox: "read-only", sandboxPolicy: { type: "readOnly", networkAccess: false }, approvalsReviewer: "user" };
    }
}

/** Modes with the same Codex policy (plan adds instructions on top). */
export function codexPolicyKey(m: PermissionMode, readOnly: boolean): string {
    const p = codexPolicy(m, [], readOnly);
    return `${p.approvalPolicy}|${p.sandbox}|${p.approvalsReviewer}`;
}

/** Plan mode where Codex's own isn't used (CodexTurn.planning). */
export const PLAN_NOTE =
    "<system-reminder>\nPlan mode is active: the user wants a plan before anything changes. Research with read-only commands, don't modify files, and reply with your plan. Changes will be refused until the user approves it.\n</system-reminder>";

// Said once for the thread, whatever the mode: the mode (and with it the sandbox) can change while the thread lives.
export const LISTENER_NOTE =
    "When your sandbox has no network access, that blocks local listeners too, including loopback servers that tests start. If a command needs one, ask to run that command outside the sandbox through the approval flow.";

// The same for a read-only agent, whose sandbox in auto mode has the network and nothing outside it.
export const READ_ONLY_LISTENER_NOTE =
    "Nothing you run can change files. In auto mode the sandbox has network access, and nothing runs outside it, so don't ask to. In the other modes it has no network access, which blocks local listeners too; if a read-only command needs one, ask to run it outside the sandbox through the approval flow.";

/** What a turn starts with for the mode: plan mode's rules. */
export function modeNote(mode: PermissionMode): string | undefined {
    return mode === "plan" ? PLAN_NOTE : undefined;
}

/** Said to Codex in the turn that goes on under a mode the user switched to. */
export function modeSwitched(m: PermissionMode): string {
    return `<system-reminder>\nThe user switched the permission mode to ${m === "plan" ? "plan mode" : `"${m}"`} while you were working, so your turn was stopped and resumes under it. Continue from where you were, within the new mode.\n</system-reminder>`;
}

/** What Codex is told of its sub-agents stopped for the mode. What to do about them is its call: it knows what they were for. */
export function subsStoppedNote(labels: readonly string[]): string {
    const one = labels.length === 1;
    return `The user switched to a stricter permission mode, so your sub-agent${one ? "" : "s"} ${labels.map((l) => `"${l}"`).join(", ")} ${one ? "was" : "were"} stopped. If the work is still needed, message ${one ? "it" : "them"} to go on from there: what was done so far is kept, and the new mode applies. If ${one ? "it's" : "one is"} stopped again, start a new sub-agent instead.`;
}
