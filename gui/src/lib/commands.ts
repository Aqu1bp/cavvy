import { skillReferences, slashCommand, slashName } from "../../../src/agent/command-text";
import { rankNames } from "../../../src/agent/completion";
export { skillToken } from "../../../src/agent/completion";
export { slashName };

/** The "/name" a sent command starts with, with any space before it; "" when it names none. */
export const commandLead = (text: string) => (slashName(text) ? text.match(/^\s*\/\S+/)![0] : "");

/** What the GUI does itself for a slash command; the rest go to the server. */
export type ClientAction = "model" | "mode" | "new" | "rewind" | "fork" | "mcp" | "settings" | "plugins" | "usage" | "context" | "rename" | "export" | "tasks" | "sidechat" | "theme";

const CLIENT: Record<string, ClientAction> = {
    model: "model",
    mode: "mode",
    new: "new",
    clear: "new",
    rewind: "rewind",
    fork: "fork",
    btw: "sidechat",
    mcp: "mcp",
    settings: "settings",
    config: "settings",
    plugin: "plugins",
    plugins: "plugins",
    // What the session and the plan have used: shown, not asked of the model.
    cost: "usage",
    usage: "usage",
    context: "context",
    rename: "rename",
    export: "export",
    tasks: "tasks",
    theme: "theme",
};

export function clientAction(text: string): { action: ClientAction; args: string } | undefined {
    const command = slashCommand(text);
    if (!command || !Object.hasOwn(CLIENT, command.name)) return;
    return { action: CLIENT[command.name]!, args: command.args };
}

/** The skills a $query offers, names that start with it first. */
export function matchSkills<T extends { name: string; skill?: boolean }>(commands: readonly T[], query: string, limit = 50): T[] {
    return rankNames(commands.filter((c) => c.skill), query, limit);
}

/** What the /command a message is takes ("[pr|focus]"), shown after it until something's typed there. */
export function argsHint(text: string, commands: readonly { name: string; args?: string }[]): string | undefined {
    const m = text.match(/^\s*\/\S+( *)$/);
    const name = m ? slashName(text) : undefined;
    const args = name ? commands.find((c) => c.name === name)?.args : undefined;
    return args ? `${m![1] ? "" : " "}${args}` : undefined;
}

/** A run of the composer's text: plain, a command or skill that will run, or something tagged (lib/tags.tsx). */
export type TextPiece = { text: string; kind?: "command" | "skill" | "tag" };

/**
 * The text cut where it names what will run: the /command it starts with and each $skill it mentions, when there's
 * one by that name. Read as the server reads them (slashName above; mentionNames in src/agent/skills.ts), so a path,
 * a price or $HOME stays plain.
 */
export function textPieces(text: string, commands: readonly { name: string; skill?: boolean }[]): TextPiece[] {
    if (!commands.length || !/[/$]/.test(text)) return [{ text }];
    const marks: { start: number; end: number; kind: "command" | "skill" }[] = [];
    const lead = text.match(/^\s*(\/\S+)/);
    const name = slashName(text);
    if (lead && name && commands.some((c) => c.name === name)) marks.push({ start: lead[0].length - lead[1]!.length, end: lead[0].length, kind: "command" });
    const skills = new Set(commands.filter((c) => c.skill).map((c) => c.name));
    for (const { name, start, end } of skillReferences(text)) {
        if (skills.has(name)) marks.push({ start, end, kind: "skill" });
    }
    if (!marks.length) return [{ text }];
    const out: TextPiece[] = [];
    let at = 0;
    for (const mk of marks.sort((a, b) => a.start - b.start)) {
        if (mk.start > at) out.push({ text: text.slice(at, mk.start) });
        out.push({ text: text.slice(mk.start, mk.end), kind: mk.kind });
        at = mk.end;
    }
    if (at < text.length) out.push({ text: text.slice(at) });
    return out;
}
