// A prompt as it's sent: $names bring their skills, @mentions attach files and MCP resources. The same for the app, the
// terminal, `cavvy run` and the SDK.
import { cliRunsSkills } from "../backends/native-skills";
import { expandMentions, type MentionGuard, type MentionOptions } from "../input/mentions";
import type { McpManager } from "../mcp/manager";
import type { McpAsker } from "../mcp/elicitation";
import { expandMcpMentions } from "../mcp/mentions";
import type { UserContent } from "../providers/types";
import type { ToolState } from "../tools/types";
import { skillMentions, withSkills, type Skill } from "./skills";

export interface MentionHost {
    state: ToolState;
    /** The folder, and those the user added. */
    roots: string[];
    checker: MentionGuard;
    mcp?: McpManager;
    /** Who answers a server's form; without one it's declined. */
    asker?: McpAsker;
    signal: AbortSignal;
    prepare?: MentionOptions["prepare"];
}

export interface Attachments {
    parts: UserContent[];
    attached: string[];
}

/** What `scan` mentions, after a first part for the prompt itself; `own`, asked once its files could be read, goes between them and its MCP resources. */
export async function attachMentions(scan: string, host: MentionHost, own?: (scan: string) => Attachments): Promise<Attachments & { notices: string[] }> {
    const files = await expandMentions(scan, host.state, host.roots, host.checker, { prepare: host.prepare });
    const mine = own?.(scan);
    const mcp = await expandMcpMentions(scan, host.mcp, host.asker ?? {}, host.signal);
    return {
        parts: [...files.parts, ...(mine?.parts ?? []), ...mcp.parts],
        attached: [...files.attached, ...(mine?.attached ?? []), ...mcp.attached],
        notices: [...files.notices, ...mcp.notices],
    };
}

export interface PromptOptions {
    kind?: "prompt" | "command" | "wake";
    /** Where its mentions are, when not in all of it (a command's arguments). */
    mentionsIn?: string;
    skills: readonly Skill[];
    provider?: string;
    /** The app's own mentions (a suggested task). */
    own?: (scan: string) => Attachments;
}

/** The user is told what was used and attached (`say`). */
export async function promptParts(text: string, o: PromptOptions, host: MentionHost, say: (text: string, level: "info" | "warn") => void): Promise<UserContent[]> {
    // A wake quotes outside text (PR comments): its @words are not files or MCP resources to attach.
    if (o.kind === "wake") return [{ type: "text", text }];
    // $name brings that skill's instructions along; the transcript keeps what was typed.
    const skills = o.kind === "command" ? [] : skillMentions(text, o.skills);
    if (skills.length) say(`Using ${skills.length === 1 ? "skill" : "skills"} ${skills.map((s) => s.name).join(", ")}`, "info");
    // Read now, as they're named. Claude Code and Codex are sent the $name, and load the skill themselves.
    const sent = skills.length && !cliRunsSkills(o.provider) ? withSkills(text, skills) : text;
    const { parts, attached, notices } = await attachMentions(o.mentionsIn ?? text, host, o.own);
    parts[0] = { type: "text", text: sent };
    for (const n of notices) say(n, "warn");
    if (attached.length) say(`Attached ${attached.join(", ")}`, "info");
    return parts;
}
