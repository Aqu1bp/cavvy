// The words and counts on folded and expanded tool calls in both transcripts.
import type { AgentRun, Block, ThinkingBlock, ToolBlock } from "@shared/protocol";
import { agentStep } from "./agent-marks";
import { cardOf, EDIT_TOOLS, type Card } from "../../../src/transcript/cards";
import { firstChangedLine, stripAnsi } from "./format";
import { short, summarize } from "./run-summary";
import { commandDescription, toolKind, toolLabel } from "../../../src/transcript/tool-words";

export type Item =
    | { kind: "block"; block: Block }
    | { kind: "activity"; id: string; tools: ToolBlock[]; steps: (ToolBlock | ThinkingBlock)[]; card?: Card };

/**
 * Fold runs of tool calls (and the thinking between them) into activity groups.
 * Edits, commands and plans stand on their own, as cards, between the groups.
 */
export function groupBlocks(blocks: Block[]): Item[] {
    const out: Item[] = [];
    let group: Extract<Item, { kind: "activity" }> | undefined;
    // One reverse pass avoids slicing/scanning the remaining turn for every thought.
    const nextKind: (Block["t"] | undefined)[] = new Array(blocks.length);
    let next: Block["t"] | undefined;
    for (let i = blocks.length - 1; i >= 0; i--) {
        nextKind[i] = next;
        if (blocks[i]!.t !== "thinking") next = blocks[i]!.t;
    }
    blocks.forEach((b, i) => {
        if (b.t === "tool") {
            const card = cardOf(b);
            if (card) {
                out.push({ kind: "activity", id: `g-${b.id}`, tools: [b], steps: [b], card });
                group = undefined;
                return;
            }
            if (!group) out.push((group = { kind: "activity", id: `g-${b.id}`, tools: [], steps: [] }));
            group.tools.push(b);
            group.steps.push(b);
            return;
        }
        if (b.t === "thinking") {
            // Thinking between two tool calls belongs to the work, not the reply.
            if (group && nextKind[i] === "tool") {
                group.steps.push(b);
                return;
            }
        }
        group = undefined;
        out.push({ kind: "block", block: b });
    });
    return out;
}

export const toolsInRun = (items: Item[]) => items.flatMap((it) => (it.kind === "activity" && it.card !== "plan" ? it.tools : []));
export const agentsOnly = (items: Item[], tools: ToolBlock[]) => tools.length > 0 && tools.every((t) => t.agent) && items.every((it) => it.kind === "activity");

export function runStats(done: ToolBlock[]) {
    let added = 0, removed = 0, failed = 0, denied = 0;
    for (const t of done) {
        if (t.status === "error") failed++;
        else if (t.status === "denied") denied++;
        else if (t.status === "ok" && t.diff) {
            added += t.diff.added;
            removed += t.diff.removed;
        }
    }
    return { added, removed, failed, denied };
}

/** Only the first three thumbnails fit beside a summary. */
export function runImages(done: ToolBlock[]) {
    const images: { tool: ToolBlock; index: number }[] = [];
    for (const tool of done) {
        const n = tool.imageKeys?.length ?? 0;
        for (let index = 0; index < n; index++) {
            images.push({ tool, index });
            if (images.length === 3) return images;
        }
    }
    return images;
}

/** One finished call, said as itself: what a command is for, the file an edit changed, else its verb and what it acted on. */
export function oneCall(t: ToolBlock): string {
    if (t.status === "denied" || t.status === "error" || t.agent) return summarize([t]);
    if (t.name === "Bash") return commandDescription(t) ?? summarize([t]);
    const path = String(t.input?.file_path ?? t.input?.notebook_path ?? "");
    if (path && EDIT_TOOLS.has(t.name)) return `${t.name === "Write" && t.diff?.status === "added" ? "Created" : "Edited"} ${short(path)}`;
    const { verb, arg } = toolLabel(t);
    // A search for tools is that and no more here: which ones is a list of other steps' names.
    return arg && t.name !== "ToolSearch" ? `${verb} ${arg}` : verb;
}

export const AGENT_STATUS: Record<AgentRun["status"], string> = {
    running: "Working",
    waiting: "Needs your approval",
    done: "Done",
    failed: "Failed",
    stopped: "Stopped",
};

export const agentLive = (a: AgentRun) => a.status === "running" || a.status === "waiting";

/** One line of what a sub-agent is up to (its step in a few words: agentStep), or what it found. */
export function agentLine(a: AgentRun): string {
    if (a.status === "waiting") return AGENT_STATUS.waiting;
    if (agentLive(a)) return agentStep(a)?.text ?? "Working";
    const report = a.report
        ?.replace(/```[\s\S]*?```/g, " ")
        .replace(/[*_`>#]/g, "")
        .split("\n")
        .map((l) => l.trim())
        .find(Boolean);
    return report ?? AGENT_STATUS[a.status];
}

/** A result without the verb its row already says: "8 lines", not "Read 8 lines". */
export function resultOf(summary: string | undefined): string | undefined {
    return summary?.replace(/^(?:Read|Found|Listed|Fetched|Wrote|Matched) (?=\d)/, "");
}

const FILE_TOOLS = new Set(["Read", "Edit", "MultiEdit", "Write", "NotebookEdit"]);

/** The file a call read or changed, and the line to open it at, while there's a file to open. */
export function toolFile(t: ToolBlock): { path: string; line?: number } | undefined {
    if (!FILE_TOOLS.has(t.name) || t.agent || t.status === "error" || t.status === "denied") return undefined;
    const i = t.input ?? {};
    const path = i.file_path ?? i.notebook_path;
    if (typeof path !== "string" || !path) return undefined;
    const offset = t.name === "Read" && typeof i.offset === "number" && i.offset >= 1 ? Math.floor(i.offset) : undefined;
    return { path, line: offset ?? firstChangedLine(t.diff) };
}

const CODE_TOOLS = new Set(["Bash", "Grep", "Glob", "Skill", "ToolSearch"]);
/** What follows a row's verb: a file's path (its folder quiet, its name plain), code (a command, a pattern), or words. */
export function targetKind(t: ToolBlock): "path" | "code" | "plain" {
    const k = toolKind(t.name);
    if (FILE_TOOLS.has(k)) return "path";
    return CODE_TOOLS.has(k) || /^mcp__(?!cavvy__)/.test(t.name) ? "code" : "plain";
}

/** The name an image a call brought goes by: its file's, else "Image". */
export const imageName = (t: ToolBlock) => toolLabel(t).arg?.split("/").pop() || "Image";

/** Words a line that says why a command failed has; a failure's last line without them (a file's closing "}") says nothing. */
const SAYS_WHY = /\berror\b|\bfailed\b|\bfatal\b|not found|no such|denied|\bcannot\b|can't|\bunable\b|exception|traceback|refused|\binvalid\b|^usage:/i;

/** Its last line; with `why`, the last that says why it failed, if one does. */
export function lastLine(text: string | undefined, why = false): string | undefined {
    if (!text) return undefined;
    // Only the end is wanted: don't clean a long output to read one line of it.
    const lines = stripAnsi(text.slice(-4096)).split(/\r\n|\r|\n/);
    for (let i = lines.length - 1; i >= 0; i--) {
        const line = lines[i]!.trim();
        if (line && !/^Exit code:? -?\d+\b/.test(line) && (!why || SAYS_WHY.test(line))) return line;
    }
    return undefined;
}

export type DiagnosticReport = NonNullable<ToolBlock["diagnostics"]>;

export function diagnosticCounts(r: DiagnosticReport) {
    return {
        errors: r.files.reduce((a, f) => a + f.newErrors, 0),
        warnings: r.files.reduce((a, f) => a + f.newWarnings, 0),
        fixed: r.files.reduce((a, f) => a + f.fixed, 0),
    };
}

/** A group's word from the language server: each file as its latest report in the group left it. */
export function groupDiagnostics(tools: ToolBlock[]): DiagnosticReport | undefined {
    const last = new Map<string, DiagnosticReport["files"][number]>();
    for (const t of tools) for (const f of t.diagnostics?.files ?? []) last.set(f.path, f);
    const files = [...last.values()];
    return files.length ? { files, omitted: files.reduce((a, f) => a + f.total - f.items.length, 0) } : undefined;
}
