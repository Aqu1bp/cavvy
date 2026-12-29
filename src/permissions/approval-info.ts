// The approval a person sees. It can cross the wire. The rules themselves never do.
export type ToolCategory = "read" | "edit" | "execute" | "network" | "meta" | "mcp";

export interface PermissionOption {
    id: "yes" | "session" | "always" | "session-edits" | "no";
    label: string;
    /** Its button's words, when the label says more than a button needs (the project it's saved for): what it allows stays in them. */
    short?: string;
}

export interface PermissionInfo {
    toolName: string;
    category?: ToolCategory;
    title: string;
    /** What it is, in a few words: "Run a shell command", "Edit file". */
    heading: string;
    /** Where it acts, under the heading: the page a browser call is on, the MCP server a tool is from. */
    where?: string;
    command?: string;
    description?: string;
    path?: string;
    url?: string;
    hosts?: string[];
    json?: string;
    summary?: string;
    dangerous?: boolean;
    reason?: string;
    classifierReason?: string;
    /** One plain-English line on what the action does and what makes it risky, written by a model; shown above the command. */
    plain?: string;
    /** How to label `plain` so it isn't taken for the command itself ("AI summary"). */
    plainLabel?: string;
    agentLabel?: string;
    /** The secrets a command gets in its environment (run_with_secrets), by name. */
    secrets?: string[];
    options: PermissionOption[];
}
