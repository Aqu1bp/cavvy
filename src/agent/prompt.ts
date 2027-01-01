// Assemble one user message. Attachments from the conversation, a file,
// or a resource are data. They never introduce further mentions.
import { cliRunsSkills } from "../backends/native-skills";
import type { Settings } from "../config/settings";
import type { McpAsker } from "../mcp/elicitation";
import type { McpManager } from "../mcp/manager";
import { expandMcpMentions } from "../mcp/mentions";
import type { UserContent } from "../providers/types";
import type { ToolState } from "../tools/types";
import type { RunOptions } from "./agent";
import { expandMentions, type MentionGuard, type MentionOptions } from "./mentions";
import { skillMentions, withSkills, type Skill } from "./skills";

interface Project {
    /** Roots stay tied to the project, even if a tool changed its working directory. */
    cwd: string;
    settings: Pick<Settings, "permissions">;
    toolState: ToolState;
    checker: MentionGuard;
    mcp?: McpManager;
}

interface PromptOptions extends MentionOptions {
    signal: AbortSignal;
    kind?: RunOptions["kind"];
    /** Only the arguments the user typed, e.g. to a skill or an MCP prompt. */
    mentionsIn?: string;
    /** Omit for programmatic input where $name is ordinary text. */
    skills?: readonly Skill[];
    provider?: string;
    taggedTasks?(text: string): { text: string; title: string }[];
    asker?: McpAsker;
    say(text: string, level: "info" | "warn"): void;
}

/** What comes before explicit attachments. Hosts display the original draft. */
export async function promptParts(project: Project, text: string, o: PromptOptions): Promise<UserContent[]> {
    // A wake quotes outside text, not a request to load anything.
    if (o.kind === "wake") return [{ type: "text", text }];
    const skills = o.kind === "command" || !o.skills ? [] : skillMentions(text, o.skills);
    const scan = o.mentionsIn ?? text;
    const roots = [project.cwd, ...(project.settings.permissions?.additionalDirectories ?? [])];
    const { parts, attached, notices } = await expandMentions(scan, project.toolState, roots, project.checker, o);
    // Native skill loaders get the original words and apply their own rules.
    parts[0] = { type: "text", text: skills.length && !cliRunsSkills(o.provider) ? withSkills(text, skills) : text };
    if (skills.length) o.say(`Using ${skills.length === 1 ? "skill" : "skills"} ${skills.map((s) => s.name).join(", ")}`, "info");
    for (const t of o.taggedTasks?.(scan) ?? []) {
        parts.push({ type: "text", text: t.text });
        attached.push(`“${t.title}”`);
    }
    const resources = await expandMcpMentions(scan, project.mcp, o.asker ?? {}, o.signal);
    parts.push(...resources.parts);
    attached.push(...resources.attached);
    for (const n of notices) o.say(n, "warn");
    for (const n of resources.notices) o.say(n, "warn");
    if (attached.length) o.say(`Attached ${attached.join(", ")}`, "info");
    return parts;
}
