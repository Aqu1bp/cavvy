// What a permission prompt offers besides yes and no, and what each choice allows. Each app only words it.
import type { PermissionResponse } from "../agent/agent";
import { BROWSER_TOOL_HEADINGS } from "../tools/browser-tools";
import { COMPUTER_TOOL_HEADINGS } from "../tools/computer-tools";
import { GIT_TOOL_HEADINGS } from "../tools/git-tools";
import { GITHUB_TOOL_HEADINGS } from "../tools/github-tools";
import { SIMULATOR_TOOL_HEADINGS } from "../tools/simulator-tools";
import { isShellTool } from "../tools/types";
import { redact } from "../util/redact";
import { rulesToKeep, type Decision } from "./checker";

const SESSION_TOOLS = new Set(["SendToSession", "StartSession"]);

export type PermissionChoice = "yes" | "session" | "always" | "session-edits" | "no";

/** Rules kept for good (or, for files, the session), and what they cover, in words to name it by. */
export interface AlwaysAllow {
    rules: string[];
    scope: "session" | "local";
    covers: "commands" | "edits" | "reads" | "site" | "app" | "tool";
    name: string;
}

export interface PermissionChoices {
    /** What "for this session" covers. */
    session?: string;
    acceptEdits: boolean;
    always?: AlwaysAllow;
}

export function permissionChoices(tool: { name: string; category: string }, decision: Decision): PermissionChoices {
    const acceptEdits = tool.category === "edit" && !isShellTool(tool.name) && Boolean(decision.offerAcceptEdits);
    return { session: decision.grant && redact(decision.grant.label), acceptEdits, always: acceptEdits ? undefined : alwaysAllow(tool, decision) };
}

function alwaysAllow(tool: { name: string; category: string }, decision: Decision): AlwaysAllow | undefined {
    const rules = rulesToKeep(tool, decision);
    const first = rules[0];
    if (first === undefined) return undefined;
    const kept = (covers: AlwaysAllow["covers"], name: string, scope: AlwaysAllow["scope"] = "local"): AlwaysAllow => ({ rules, scope, covers, name: redact(name) });
    if (isShellTool(tool.name)) return kept("commands", rules.map((s) => s.replace(/^Bash\((.*?)(:\*)?\)$/, "$1")).join(", "));
    if (tool.category === "edit") return kept("edits", first.replace(/^Edit\(\/?(.*?)\/\*\*\)$/, "$1"), "session");
    if (tool.category === "read") return kept("reads", first.replace(/^Read\(\/?(.*?)\/\*\*\)$/, "$1"), "session");
    if (tool.name === "WebFetch" || tool.name === "BrowserNavigate") return kept("site", first.replace(/^WebFetch\(domain:(.*)\)$/, "$1"));
    if (SIMULATOR_TOOL_HEADINGS[tool.name] || tool.name === "Workflow") return undefined;
    if (COMPUTER_TOOL_HEADINGS[tool.name]) return decision.grant && kept("app", decision.grant.label);
    if (BROWSER_TOOL_HEADINGS[tool.name] || GIT_TOOL_HEADINGS[tool.name] || GITHUB_TOOL_HEADINGS[tool.name] || SESSION_TOOLS.has(tool.name) || tool.category === "mcp") return kept("tool", tool.name);
    return undefined;
}

/** One that wasn't offered allows nothing. */
export function permissionAnswer(choice: PermissionChoice | undefined, { session, acceptEdits, always }: PermissionChoices): PermissionResponse {
    if (choice === "yes") return { allow: true };
    if (choice === "session" && session !== undefined) return { allow: true, grant: true };
    if (choice === "always" && always) return { allow: true, rules: always.rules, scope: always.scope };
    if (choice === "session-edits" && acceptEdits) return { allow: true, setMode: "acceptEdits" };
    return { allow: false };
}

/** An agent CLI's workflow asked about (Antigravity's run_workflow): the script it would run, or where it is, and what it says of it. */
export function workflowAsked(input: Record<string, unknown>): { script?: string; what?: string } {
    const first = (...of: unknown[]) => of.find((v): v is string => typeof v === "string" && v.trim() !== "");
    return { script: first(input.Script, input.script, input.ScriptPath, input.scriptPath), what: first(input.Description, input.description) };
}
