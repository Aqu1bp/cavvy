import type { PermissionInteraction, PermissionOption } from "@shared/protocol";

/**
 * An approval card's answers. Three at most: Allow once, one broader choice, the one that lasts (always,
 * in this project) before one for the session, and Deny; the server offers no lasting one beside a narrower grant.
 * `keys`: what 1 and 2 answer (Esc denies). `row`: on screen, Allow once first, where the card's question ends and
 * the eye lands, the broader choice after it, and Deny last (the card puts it at the far end); `key` is 0 for Deny.
 */
export function approvalChoices(options: readonly PermissionOption[]): { keys: PermissionOption[]; row: { o: PermissionOption; key: number }[] } {
    const broader = options.find((o) => o.id === "always") ?? options.find((o) => o.id !== "yes" && o.id !== "no");
    const keys = [options.find((o) => o.id === "yes"), broader].filter((o) => o !== undefined);
    return { keys, row: [...keys, ...options.filter((o) => o.id === "no")].map((o) => ({ o, key: keys.indexOf(o) + 1 })) };
}

/** A command short enough to be asked about in the card's question itself: one line, about a line's worth. */
const INLINE_COMMAND = 64;

/**
 * An approval card's question: what's asked, as a question, with what it's about in it where that's short
 * (`code`, in mono). "Run `bun test auth`?", "Create `src/auth/sso.ts`?"; anything else is the server's heading,
 * asked ("Fetch a web page?"). `inline`: the command or path is in the question, so the card doesn't show it again.
 */
export function approvalQuestion(it: Pick<PermissionInteraction, "heading" | "toolName" | "category" | "command" | "path" | "secrets">): { before: string; code?: string; inline: boolean } {
    const command = it.command?.trim();
    if (it.toolName === "Bash" && command && !command.includes("\n") && command.length <= INLINE_COMMAND && !it.secrets?.length) return { before: "Run ", code: command, inline: true };
    if (it.category === "edit" && it.path) {
        // "Create a file", "Overwrite a file", "Edit a file", "Edit a notebook": its verb, then the file.
        const verb = /^(\w+) /.exec(it.heading)?.[1] ?? "Edit";
        return { before: `${verb} `, code: it.path, inline: true };
    }
    return { before: it.heading.replace(/[?.]$/, ""), inline: false };
}

type Detail =
    | { kind: "command" | "code" | "line"; text: string; code?: string; after?: string }
    | { kind: "diff"; diff: NonNullable<PermissionInteraction["diff"]> };

/** The information needed to answer one request. Keep warnings independent of
 * the preview, so they remain visible even on the phone's compact card. */
export function approvalContent(it: PermissionInteraction) {
    const { before, code, inline } = approvalQuestion(it);
    const shell = it.toolName === "Bash" || it.toolName === "Monitor";
    const details: Detail[] = [];
    const line = (text: string) => details.push({ kind: "line", text });
    if (it.command !== undefined) {
        if (!inline) details.push({ kind: "command", text: it.command });
        // A shell description is the agent's interpretation. Show the actual command.
        if (it.description && !shell) line(it.description);
        if (it.hosts?.length) line(`Sandboxed, with network access to ${it.hosts.join(", ")}`);
        if (it.secrets?.length) details.push({ kind: "line", text: "It gets ", code: it.secrets.map((n) => `$${n}`).join(", "), after: " in its environment." });
    }
    if (it.diff) details.push({ kind: "diff", diff: it.diff });
    else if (it.path && !inline) details.push({ kind: "code", text: it.path });
    if (it.url) {
        details.push({ kind: "code", text: it.url });
        if (it.description) line(it.description);
    }
    if (it.json) {
        line(it.title);
        details.push({ kind: "code", text: it.json });
    }
    if (!it.command && !it.diff && !it.path && !it.url && !it.json && (it.description || it.heading === "Use a tool")) line(it.description ?? it.title);
    if (!it.dangerous && it.reason && !shell) line(it.reason);
    return {
        before, code, details, choices: approvalChoices(it.options),
        danger: it.dangerous ? (it.reason ?? "This action looks potentially destructive.") : undefined,
        sub: it.agentLabel ? undefined : it.where,
        asker: it.agentLabel?.replace(/ \([^()\s]+:[^()\s]+\)$/, ""),
        note: it.classifierReason ? `Auto mode asked because: ${it.classifierReason}` : undefined,
        plain: it.plain, plainLabel: it.plain ? (it.plainLabel ?? "AI summary") : undefined,
    };
}
