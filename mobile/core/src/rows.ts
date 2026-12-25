// A turn (or a sub-agent's work) as rows for Swift to draw, each by its `id`: what the window's transcript shows and
// says, by its own functions. A row that's closed carries nothing of what it opens to; a step opens in a panel of its
// own (views/step.ts), so what's read around it never moves.

import type { AgentRun, AnsweredQuestion, Block, CompactBlock, FileDiff, ImportedBlock, NoticeBlock, PeerBlock, SessionState, ShellBlock, TextBlock, ThinkingBlock, TodoEntry, ToolBlock, Turn } from "@shared/protocol";
import { switchMeaning, switchWord } from "../../../src/providers/account-notice";
import { AGENT_STATUS, agentLine, agentLive, groupBlocks, type Item, diagnosticCounts, groupDiagnostics, imageName, lastLine, oneCall, resultOf, targetKind, toolFile } from "../../../gui/src/components/blocks/Activity";
import { cliName, GOAL_MARK } from "../../../gui/src/components/blocks/Notices";
import { sessionAccount } from "../../../gui/src/lib/account-pick";
import { agentProvider } from "../../../gui/src/lib/agent-marks";
import { backgroundOf } from "../../../gui/src/lib/background";
import { answerWords, answersOf, cardOf, SUGGEST_TOOLS } from "@words/cards";
import { commandLabel, commandMeta, exitCode, outputLines, passTally, taskOf } from "@words/command-row";
import { duration, plural, promptTime, stripAnsi } from "@words/format";
import { linePath, lineTone, type LiveLineState } from "../../../gui/src/lib/live-line";
import { COMPACTED_LABEL, errorParts, hasCompactSummary, isLatestLimitCard, noticeKind, plainOf, quietBlocks, quietWake, shownBlocks, untilLabel, waitingResume, warnParts } from "@words/notices";
import { planBody, planCalls, planState, planTitle, linkOwner } from "@words/plan-chat";
import { summarize } from "../../../gui/src/lib/run-summary";
import { askedOf, commandDescription, isLive, resultEchoes, runningVerb, sameInARow, shortModelRef, toolKind, toolLabel } from "@words/tool-words";
import { now } from "../../../gui/src/lib/clock";
import { app } from "../../../gui/src/state/app";
import { handleFor, loadBlock } from "../../../gui/src/state/handles";
import { prefs } from "../../../gui/src/state/prefs";
import { paths, linksVersion } from "../../../gui/src/state/filelinks";
import { fetched, isOpen, touched } from "./folds";
import { homeIn } from "./paths";
import { markdown, type Md } from "./md";
import type { Paced } from "./pace";
import { suggestionRow } from "./suggest";

export type Row = { k: string; id: string; d?: number; [key: string]: unknown };

export interface Where {
    /** The session its files, images and folds are of. */
    session: string;
    state?: SessionState;
    agents?: AgentRun[];
    /** The turn is on, and its live line says what's under way: calls still running aren't rows. */
    hideLive?: boolean;
    /** The text block being written now. */
    writing?: string;
    /** How far a text has come out, of a reply under way (pace.ts). */
    paced?: (id: string) => Paced | undefined;
    /** The thought the live line shows. */
    thought?: string;
    lastTurn?: Block[];
    /** The thought being had now. */
    thinking?: string;
    /** In a panel of its own: nothing to unfold. */
    flat?: boolean;
}

const open = (w: Where, key: string, otherwise = prefs.expandActivity) => isOpen(w.session, key, otherwise);
const asking = new Set<string>();

/** Markdown of this session: its paths that are files are links, once the server has said so. */
export function words(w: Where, text: string, o: { id?: string; streaming?: boolean; flow?: boolean } = {}): Md[] {
    linksVersion();
    const pending = new Set<string>();
    const md = markdown(text, { ...o, lookup: paths.lookup(w.session), pending });
    if (pending.size && !o.streaming) {
        const key = `${w.session}\0${[...pending].join("\0")}`;
        if (!asking.has(key)) {
            asking.add(key);
            queueMicrotask(() => void Promise.resolve(paths.resolve(w.session, pending)).finally(() => asking.delete(key)));
        }
    }
    return md;
}

/** A file's change as lines to draw: kind, old and new line number, text; "@" between hunks. */
export function diffRows(d: FileDiff, max = Infinity): { lines: [string, number, number, string][]; more: number } {
    const lines: [string, number, number, string][] = [];
    let total = 0;
    d.hunks.forEach((h, n) => {
        if (n > 0 && lines.length < max) lines.push(["@", h.oldStart, h.newStart, ""]);
        for (const l of h.lines) {
            total++;
            if (lines.length < max) lines.push([l.t === "add" ? "+" : l.t === "del" ? "-" : " ", l.a ?? 0, l.b ?? 0, l.text]);
        }
    });
    return { lines, more: Math.max(0, total - lines.filter((l) => l[0] !== "@").length) };
}
export const diffOf = (d: FileDiff, max?: number) => ({ path: d.path, status: d.status, add: d.added, del: d.removed, note: d.note, cut: d.truncated || undefined, ...diffRows(d, max) });

const ICONS: Record<string, string> = {
    Read: "file", Grep: "search", Glob: "search", LS: "folder", Edit: "edit", MultiEdit: "edit", NotebookEdit: "edit", Write: "create", Bash: "terminal", BashOutput: "terminal", KillShell: "terminal",
    Monitor: "watch", WebFetch: "web", WebSearch: "web", Task: "agent", Skill: "skill", TodoWrite: "todo", AskUserQuestion: "question", ExitPlanMode: "plan", GitCommit: "commit", GitPush: "push",
    CreatePullRequest: "pr", WatchPullRequest: "pr", UnwatchPullRequest: "pr",
};
function iconOf(t: ToolBlock): string {
    if (t.agent) return "agent";
    const kind = toolKind(t.name);
    if (kind.startsWith("Browser")) return "web";
    if (kind.startsWith("Simulator")) return "phone";
    if (kind.startsWith("Theme")) return "theme";
    return ICONS[t.name] ?? ICONS[kind] ?? (t.name.startsWith("mcp__") ? "plug" : "tool");
}

const diagnostics = (r: NonNullable<ToolBlock["diagnostics"]>) => {
    const c = diagnosticCounts(r);
    return { err: c.errors || undefined, warn: c.warnings || undefined, fixed: c.fixed || undefined };
};

/** What an opened call shows, in parts. */
function details(w: Where, t: ToolBlock): Row[] {
    const out: Row[] = [];
    const part = (k: string, rest: Record<string, unknown>) => out.push({ k: "part", id: `${t.id}:${k}${out.length}`, p: k, ...rest });
    const whole = fetched(`${w.session}:${t.id}`)[0]();
    const output = (label?: string) => {
        const text = t.status === "running" && t.progress ? stripAnsi(t.progress).trimEnd() : stripAnsi(whole ?? t.output ?? "").trimEnd();
        if (text.trim()) part("out", { label: label ?? (t.status === "error" ? "Error" : "Output"), text, err: t.status === "error" || undefined, more: (t.outputTruncated && !whole) || undefined, tool: t.id });
    };
    const input = t.input ?? {};
    if (t.approval && t.approval !== "sandboxed" && t.approval !== "hook") part("note", { text: `Approved by the auto-mode reviewer: ${t.approval}` });
    if (t.diff) {
        part("diff", { diff: diffOf(t.diff, 400), file: toolFile(t) });
        if (t.status === "error") output();
    } else if (t.name === "Bash" || t.name === "Monitor") {
        part("code", { label: "Command", lang: "bash", text: String(input.command ?? "").trim() });
        // Put in the background: what came back is the CLI telling the model so, not what the command printed.
        if (input.run_in_background === true && t.status === "ok") return out;
        const failed = t.status === "error";
        const live = t.status === "running";
        const lines = live ? stripAnsi(t.progress ?? "").trimEnd().split("\n").slice(-40) : outputLines(whole ?? t.output, failed);
        const some = lines.some((l) => l.trim());
        part("out", { label: "Output", text: some ? lines.join("\n") : "", none: some ? undefined : live ? "Nothing yet" : t.status === "denied" ? "It didn't run" : "No output", err: failed || undefined, tones: some ? lines.map((l) => (lineTone(l) === "er" ? 1 : lineTone(l) === "ok" ? 2 : 0)) : undefined, more: (!live && t.outputTruncated && !whole) || undefined, tool: t.id });
    } else if (t.agent) {
        if (t.output && t.status !== "running") part("md", { label: "Report", md: words(w, t.output) });
    } else if (t.name === "TodoWrite") part("todos", { todos: todos((input.todos as TodoEntry[]) ?? []) });
    else if (t.name === "AskUserQuestion") {
        part("say", { label: "Question", text: askedOf(input) ?? "" });
        // Claude Code's (its input has questions, no one question), from before its answers were kept: its own words for them.
        const said = t.summary ?? (t.status === "ok" && input.questions && !input.question ? t.output : undefined);
        if (said) part("say", { label: "Answer", text: said });
    } else if (["Read", "Grep", "Glob", "LS"].includes(t.name)) output();
    else {
        if (Object.keys(input).length) part("code", { label: "Input", lang: "json", text: JSON.stringify(input, null, 2) });
        output();
    }
    if (t.diagnostics) part("diag", { items: t.diagnostics.files.flatMap((f) => f.items).map((i) => ({ sev: i.severity, at: `${i.path.split("/").pop()}:${i.line}:${i.col}`, path: i.path, line: i.line, text: i.message, code: i.code ? (i.source ? `${i.source}(${i.code})` : String(i.code)) : undefined })), more: t.diagnostics.omitted || undefined });
    if (t.imageKeys?.length) part("images", { keys: t.imageKeys, name: imageName(t) });
    return out;
}

export const todos = (list: readonly TodoEntry[]) => list.map((t) => ({ text: t.status === "in_progress" ? (t.activeForm ?? t.content) : t.content, s: t.status }));

/** What a call's row says at its end: its result in a few words, and whether that's bad news. */
function result(t: ToolBlock, arg: string | undefined): string | undefined {
    if (t.status === "denied") return "Declined";
    if (t.diff && t.status === "ok") return undefined;
    if (t.status === "error") return t.summary?.trim() || "Failed";
    if (resultEchoes(t)) return undefined;
    if (t.name === "GitCommit" && arg && t.summary?.endsWith(` ${arg}`)) return t.summary.slice(0, -arg.length - 1);
    return resultOf(t.summary);
}

/** One call. `also`: the same made again right after it, counted in its row. */
function callRow(w: Where, t: ToolBlock, also: ToolBlock[] = [], d = 1): Row[] {
    const card = cardOf(t);
    const label = toolLabel(t);
    const live = isLive(t);
    const row: Row = { k: "step", id: t.id, d, icon: iconOf(t), live: live || undefined, tone: t.status === "error" ? "err" : t.status === "denied" ? "warn" : undefined, also: also.length ? also.map((x) => x.id) : undefined };
    const ms = also.length ? [t, ...also].reduce((n, x) => n + (x.durationMs ?? 0), 0) : t.durationMs;
    if (ms !== undefined && ms >= 1000) row.time = duration(ms);
    if (live && t.startedAt) row.since = t.startedAt;
    if (card === "command") {
        const task = taskOf(t, backgroundOf(w.state));
        const words = commandLabel(t);
        if (t.status === "streaming" && !words) return [];
        const code = t.status === "error" ? exitCode(t) : undefined;
        row.verb = live && !words ? runningVerb(t) : words;
        row.code = commandDescription(t) ? undefined : true;
        row.meta = task ? (task.status === "running" ? "In the background" : task.status === "done" ? "Finished" : task.status === "failed" ? "Failed" : "Stopped") : t.status === "error" ? (code !== undefined ? `Exit ${code}` : "Failed") : t.status === "awaiting" ? runningVerb(t) : t.input?.run_in_background === true && t.status === "ok" ? "Started in the background" : (commandMeta(t) ?? (t.status === "ok" ? passTally(t) : undefined));
        if (task) {
            row.time = task.endedAt !== undefined ? duration(task.endedAt - task.startedAt) : undefined;
            if (task.status === "running") (row.since = task.startedAt), (row.task = task.stoppable ? task.id : undefined);
        }
        row.tail = t.status === "running" ? lastLine(t.progress) : t.status === "error" ? lastLine(t.output, true) : undefined;
        row.opens = Boolean(String(t.input?.command ?? "").trim()) && t.status !== "streaming";
    } else {
        row.verb = live ? runningVerb(t) : label.verb;
        // The file as the live line names it: from the session's folder, where there's room for its name.
        const path = [t.input?.file_path, t.input?.notebook_path, t.input?.path].find((v): v is string => typeof v === "string" && v.startsWith("/") && Boolean(label.arg?.startsWith(v)));
        row.arg = path ? placed(w, path) + label.arg!.slice(path.length) : label.arg;
        row.file = toolFile(t);
        row.kind = targetKind(t);
        row.meta = also.length ? undefined : result(t, label.arg);
        row.times = also.length ? also.length + 1 : undefined;
        if (t.diff && t.status === "ok") (row.add = t.diff.added), (row.del = t.diff.removed), (row.isNew = t.diff.status === "added" || undefined);
        if (card === "edit" && t.status === "error" && !t.diff) {
            row.meta = "Failed";
            row.tail = (t.output ?? "").trim().split(/(?<=\.)\s/)[0]?.replace(/^old_string( and new_string are)?/, (_, both) => (both ? "The old and new text are" : "The text to replace")) || undefined;
        }
        row.opens = !(t.status === "streaming") && (Boolean(t.diff || t.output?.trim() || t.outputTruncated || t.imageKeys?.length || t.diagnostics || t.name === "AskUserQuestion" || t.name === "TodoWrite") || Object.keys(t.input ?? {}).length > 0);
        if (t.status === "running" && t.progress) row.tail = stripAnsi(t.progress).trimEnd().split("\n").pop();
    }
    if (t.diagnostics) row.diag = diagnostics(t.diagnostics);
    if (t.imageKeys?.length) row.images = { keys: t.imageKeys.slice(0, 3), name: imageName(t) };
    return [row];
}

/** A file as the live line names it: from the session's folder. */
const placed = (w: Where, path: string) => linePath(path, { cwd: w.state?.cwd, home: homeIn(w.state?.cwd) });
const thoughtFor = (b: ThinkingBlock) => (b.durationMs && b.durationMs >= 1500 ? `Thought for ${duration(b.durationMs)}` : "Thought briefly");
function thoughtRow(w: Where, b: ThinkingBlock, d = 1): Row[] {
    if (!prefs.showThinking || w.thought === b.id) return [];
    const live = w.thinking === b.id;
    return [{ k: "step", id: b.id, d, icon: "thought", verb: live ? "Thinking" : thoughtFor(b), live: live || undefined, opens: true }];
}

/** Whether what's folded opens where it is rather than in a panel: steps are shown unfolded, or it was folded here. */
export const here = (session: string, key: string) => prefs.expandActivity || touched(session, key) || undefined;

/** The step a live line is on, when there's something of it to see. */
export function liveStep(l: LiveLineState, blocks: readonly Block[], thought: string | undefined): string | undefined {
    if (l.kind === "think") return thought && blocks.at(-1)?.t === "thinking" && prefs.showThinking ? thought : undefined;
    const b = l.kind === "tool" ? blocks.find((x) => x.id === l.toolId) : undefined;
    return b?.t === "tool" && b.status === "running" && !b.agent && !b.name.startsWith("Task") ? b.id : undefined;
}

/** A turn's blocks as they're laid out, with what woke it. */
export function turnItems(t: Turn, last: boolean): Item[] {
    const quiet = quietWake(t.prompt);
    const rows = groupBlocks(quietBlocks(shownBlocks(t.blocks), quiet, last));
    const woken: NoticeBlock | undefined = quiet ? { t: "notice", id: "prompt", level: "info", text: t.prompt!.text, wake: true } : undefined;
    return woken && rows.length ? [{ kind: "block", block: woken }, ...rows] : rows;
}

/** What a step opens to: its row, as it stands now, and its parts. `also`: the same made again right after it, and what was thought around it. */
export function opened(w: Where, b: Block, also: Block[]): Row | undefined {
    if (b.t === "thinking") {
        if (b.omitted) queueMicrotask(() => void loadBlock(w.session, b.id));
        const live = w.thinking === b.id;
        return { k: "step", id: b.id, kind: "thought", what: live ? "Thinking" : thoughtFor(b), live: live || undefined, parts: [{ k: "part", id: `${b.id}:text`, p: "say", text: b.text.trim() }] };
    }
    if (b.t === "compact") return { k: "step", id: b.id, what: b.idle ? "Compacted while idle" : "Conversation compacted", parts: [{ k: "part", id: `${b.id}:sum`, p: "md", md: words(w, b.summary) }] };
    if (b.t !== "tool") return undefined;
    const more = also.filter((x): x is ToolBlock => x.t === "tool");
    const row = callRow(w, b, more)[0];
    const seen = new Set<string>();
    const distinct = [b, ...more].filter((x) => { const k = JSON.stringify([x.input ?? null, x.output ?? x.summary ?? null]); return !seen.has(k) && Boolean(seen.add(k)); });
    const command = cardOf(b) === "command";
    const thoughts = also.flatMap((x) => (x.t === "thinking" ? opened(w, x, [])!.parts as Row[] : [])).map((p, i) => ({ ...p, label: i ? undefined : "Thinking" }));
    // The command itself, where nothing was said of what it's for: it's right under.
    return row && { ...row, what: command ? "Command" : row.verb, name: command ? (row.code ? undefined : row.verb) : undefined, tail: undefined, images: undefined, diag: undefined, parts: [...distinct.flatMap((x) => details(w, x)), ...thoughts] };
}

/** Sub-agents: one, its row; several, how they're doing over a row each. */
function agentRows(w: Where, runs: AgentRun[], d = 1): Row[] {
    const row = (a: AgentRun, depth: number): Row => ({
        k: "agent", id: a.id, d: depth, name: a.description?.trim() || "Sub-agent", sub: agentLine(a), model: a.model ? shortModelRef(a.model) : undefined, effort: a.effort,
        provider: agentProvider(a, w.state?.model?.provider, w.agents), state: a.status, ...(agentLive(a) ? { since: a.startedAt } : { time: duration(Math.max(0, (a.endedAt ?? a.startedAt) - a.startedAt)).replace(/^(\d+)ms$/, "0s") }),
    });
    if (runs.length < 2 || w.flat) return runs.map((a) => row(a, d));
    const live = runs.some(agentLive);
    const key = `agents:${runs[0]!.id}`;
    const on = open(w, key, live);
    const count = (s: AgentRun["status"]) => runs.filter((a) => a.status === s).length;
    const meta = (["waiting", "done", "failed", "stopped"] as const).map((s) => (count(s) && (s !== "done" || live) ? `${count(s)} ${s === "waiting" ? "needs you" : AGENT_STATUS[s].toLowerCase()}` : "")).filter(Boolean).join(" · ");
    return [{ k: "step", id: key, d, icon: "agent", verb: `${live ? "Running" : "Ran"} ${plural(runs.length, "sub-agent")}`, meta: meta || undefined, live: live || undefined, of: runs.map((a) => a.id), opens: true, folds: true, open: on || undefined }, ...(on ? runs.map((a) => row(a, d + 1)) : [])];
}

/** Whether call `id` is a sub-agent under way that `rows` already say: by its own row, or the one over it and those beside it. */
export const saidLive = (rows: Row[], id: string | undefined) => id !== undefined && rows.some((r) => (r.k === "agent" ? r.since !== undefined && r.id === id : r.live && (r.of as string[] | undefined)?.includes(id)));

/** The sub-agents a run of calls started. */
function agentsOf(w: Where, it: Extract<Item, { kind: "activity" }>): AgentRun[] {
    const ids = new Set(it.tools.filter((t) => t.agent).map((t) => t.id));
    return (w.agents ?? []).filter((a) => ids.has(a.id));
}

/** A run of calls and the thoughts between them, each its row. */
function stepRows(w: Where, it: Extract<Item, { kind: "activity" }>, d = 1): Row[] {
    const runs = agentsOf(w, it);
    const own = new Set(runs.map((a) => a.id));
    const shown = it.steps.filter((b) => b.t === "thinking" || (!own.has(b.id) && !(w.hideLive && isLive(b))));
    const repeats = sameInARow(shown);
    return [
        ...shown.filter((b) => !repeats.joined.has(b.id)).flatMap((b) => (b.t === "tool" ? callRow(w, b, repeats.more.get(b.id), d) : thoughtRow(w, b, d))),
        ...(runs.length ? agentRows(w, runs, d) : []),
    ];
}

/** One step's words, its file named from the session's folder. */
function named(w: Where, t: ToolBlock): string {
    const path = [t.input?.file_path, t.input?.notebook_path, t.input?.path].find((v): v is string => typeof v === "string" && v.startsWith("/"));
    return path ? oneCall(t).replace(path, placed(w, path)) : oneCall(t);
}

/** A run's steps, each its row. */
export const workRows = (w: Where, items: Item[], d = 0): Row[] => items.flatMap((it) => itemRows(w, it, d));

/** Everything between two things the model said: one line of what it came to, opening into its steps. */
export function runRows(w: Where, items: Item[], d = 0): Row[] {
    const tools = items.flatMap((it) => (it.kind === "activity" && it.card !== "plan" ? it.tools : []));
    // Sub-agents under way keep their rows, with those started beside them, until the last is done.
    const going = items.map((it) => (it.kind === "activity" ? agentsOf(w, it) : [])).filter((runs) => runs.some(agentLive));
    const beside = new Set(going.flat().map((a) => a.id));
    const done = tools.filter((t) => !isLive(t) && !beside.has(t.id));
    const unshown = w.hideLive ? 0 : tools.filter(isLive).length;
    const onlyAgents = tools.length > 0 && tools.every((t) => t.agent) && items.every((it) => it.kind === "activity");
    const inner = (depth: number) => workRows(w, items, depth);
    if (!done.length || onlyAgents) return inner(d);
    const key = `run:${tools[0]!.id}`;
    const one = done.length === 1 ? done[0]! : undefined;
    const on = open(w, key, unshown > 0 || prefs.expandActivity);
    // One step alone is its own row: a line over it would say the same twice.
    if (on && one && !one.agent && !unshown) return inner(d);
    const stats = done.reduce((a, t) => (t.diff && t.status === "ok" ? { add: a.add + t.diff.added, del: a.del + t.diff.removed } : a), { add: 0, del: 0 });
    const diag = groupDiagnostics(done);
    const looked = done.flatMap((t) => (t.imageKeys ?? []).map((k) => ({ k, name: imageName(t) }))).slice(0, 3);
    // Opened alone, it brings what was thought around it.
    const thoughts = one && prefs.showThinking ? items.flatMap((it) => (it.kind === "activity" ? it.steps : [it.block])).filter((b) => b.t === "thinking" && b.id !== w.thought) : [];
    const row: Row = {
        k: "run", id: key, d, title: one ? named(w, one) : summarize(done), step: one && !one.agent && !unshown ? [one.id, ...thoughts.map((b) => b.id)] : undefined, here: here(w.session, key), add: stats.add || undefined, del: stats.del || undefined,
        failed: done.filter((t) => t.status === "error").length || undefined, denied: done.filter((t) => t.status === "denied").length || undefined,
        diag: diag && diagnostics(diag), images: looked.length ? { keys: looked.map((x) => x.k), name: looked[0]!.name } : undefined, live: (unshown > 0 && !on) || undefined, open: on || undefined,
    };
    return on ? [row, ...inner(d + 1)] : [row, ...going.flatMap((runs) => agentRows(w, runs, d))];
}

/** An item of a turn: a run's steps, a card, or something said. */
export function itemRows(w: Where, it: Item, d = 0): Row[] {
    if (it.kind === "activity") {
        const t = it.tools[0]!;
        if (it.card === "plan") return planRow(w, t);
        if (it.card === "suggest" || SUGGEST_TOOLS.has(t.name)) {
            const s = w.state?.suggestions?.find((x) => x.id === t.id);
            if (s) return [suggestionRow(w.session, s)];
        }
        if (it.card === "answer") return answerRows(w, t.id, answersOf(t) ?? [], d, t);
        if (it.card && it.card !== "suggest") return w.hideLive && isLive(t) ? [] : callRow(w, t, [], d);
        return stepRows(w, it, d);
    }
    return blockRows(w, it.block, d);
}

/** What the user answered, a row for each question, opening to it. `t`: its call, for what was attached to it. */
function answerRows(w: Where, id: string, answers: readonly AnsweredQuestion[], d: number, t?: ToolBlock): Row[] {
    return answers.map((a, i) => {
        const key = i ? `${id}:${i}` : id;
        const on = open(w, key, false), [before, said] = answerWords(a);
        return { k: "answer", id: key, d, before, said, q: on ? a.question : undefined, open: on || undefined, images: t?.imageKeys?.length && i === answers.length - 1 ? { keys: on ? t.imageKeys : t.imageKeys.slice(0, 3), name: "Attached" } : undefined };
    });
}

function planRow(w: Where, t: ToolBlock): Row[] {
    if (t.status === "streaming" || t.status === "queued") return [];
    const text = String(t.input?.plan ?? "");
    const waiting = Boolean(w.state?.interactions.some((i) => i.kind === "plan" && (i.toolId ?? i.id) === t.id));
    // On the card while it's to be decided: here once it is.
    if (waiting) return [];
    const state = planState(t, false);
    const to = (w.state?.planLinks ?? []).filter((l) => l.role === "to");
    const turns = handleFor(w.session)?.view.turns ?? [];
    const links = to.every((l) => l.plan !== undefined) ? to.filter((l) => l.plan === t.id) : to.filter((l) => linkOwner(planCalls(turns), l) === t.id);
    return [{ k: "plan", id: t.id, title: planTitle(text) || "Plan", md: words(w, planBody(text)).slice(0, 4), state: state?.label, tone: state?.tone, links: links.map((l) => ({ branch: l.branch, session: l.session })) }];
}

/** Something said or that happened: text, a thought, a notice, a compaction, a message from another session, a command you ran. */
export function blockRows(w: Where, b: Block, d = 0): Row[] {
    switch (b.t) {
        case "text": return textRow(w, b);
        case "thinking": return thoughtRow(w, b, d);
        case "notice": return noticeRow(w, b, d);
        case "compact": return compactRow(w, b);
        case "imported": return [importedRow(b)];
        case "peer": return [peerRow(w, b)];
        case "shell": return [shellRow(b)];
        case "tool": return callRow(w, b, [], d);
    }
}

function textRow(w: Where, b: TextBlock): Row[] {
    const out = w.paced?.(b.id);
    const text = out?.text ?? b.text;
    const streaming = w.writing === b.id || Boolean(out?.behind);
    if (!text.trim()) return [];
    return [{ k: "text", id: b.id, md: words(w, text, { id: b.id, streaming }), writing: streaming || undefined }];
}

function compactRow(w: Where, b: CompactBlock): Row[] {
    const has = hasCompactSummary(b.summary);
    return [{ k: "rule", id: b.id, label: b.idle ? "Compacted while idle" : "Conversation compacted", opens: has || undefined }];
}

function importedRow(b: ImportedBlock): Row {
    const date = b.startedAt ? new Date(b.startedAt).toLocaleDateString(undefined, { year: "numeric", month: "short", day: "numeric" }) : undefined;
    return { k: "rule", id: b.id, label: [`Imported from ${b.source}`, date, b.omitted ? `${plural(b.omitted, "earlier message")} not imported` : undefined].filter(Boolean).join(" · ") };
}

export function peerRow(w: Where, b: Pick<PeerBlock, "id" | "from" | "text">): Row {
    const at = /^([^/]+)\/(.+)$/.exec(b.from.id);
    return { k: "peer", id: b.id, title: b.from.title, on: at?.[1], from: b.from.id, md: words(w, b.text), long: b.text.split("\n").filter((l) => l.trim()).length > 10 || b.text.length > 900 || undefined };
}

function shellRow(b: ShellBlock): Row {
    return { k: "shell", id: b.id, command: b.command, text: stripAnsi(b.output ?? "").trimEnd(), running: b.running || undefined, exit: b.running ? undefined : String(b.exitCode ?? "?"), bad: Boolean(b.exitCode) || undefined };
}

function noticeRow(w: Where, b: NoticeBlock, d: number): Row[] {
    if (b.answered) return answerRows(w, b.id, [b.answered], d);
    const on = open(w, b.id, false);
    switch (noticeKind(b)) {
        case "switch": {
            const a = b.account!;
            const stopped = a.stopped ?? [];
            return [{ k: "switch", id: b.id, provider: a.provider, text: `${a.cli} · ${a.name}`, word: switchWord(a.how), meaning: switchMeaning(a), sub: stopped.length ? (stopped.length === 1 ? `Stopped: ${stopped[0]!.label}` : `${stopped.length} tasks stopped`) : undefined }];
        }
        case "stopped": {
            const s = b.stopped!.tasks;
            return [{ k: "rule", id: b.id, label: s.length === 1 ? `Stopped: ${s[0]!.label}` : `${s.length} tasks stopped` }];
        }
        case "compacted": return [{ k: "rule", id: b.id, label: COMPACTED_LABEL }];
        case "warn": {
            const p = warnParts(b, now());
            const opens = Boolean(p.body || b.link || b.details?.length);
            return [{ k: "warn", id: b.id, title: plainOf(p.title), provider: b.source, opens: opens || undefined, open: on || undefined, ...(on ? { text: p.body && plainOf(p.body), details: b.details, link: b.link } : {}) }];
        }
        case "error": {
            const latest = isLatestLimitCard(b, w.lastTurn);
            const resume = latest && w.state?.schedules?.length ? waitingResume(b, w.lastTurn, w.state.schedules) : undefined;
            const p = errorParts(b, now(), Boolean(resume));
            const l = b.limit;
            const account = l && (sessionAccount(w.state?.accounts, l.provider) ?? "default") === l.accountId && w.state?.model?.provider === l.provider;
            const live = Boolean(latest && account && (l!.resetsAt === undefined || l!.resetsAt > now()));
            return [{
                k: "error", id: b.id, title: plainOf(p.title), text: p.body && plainOf(p.body), mono: (p.body && !b.title) || undefined, copy: l ? undefined : b.text, limit: l ? true : undefined,
                note: resume ? `Continues at ${untilLabel(resume.nextAt, now())}` : undefined, resume: resume?.id, canResume: (!resume && live && l!.resetsAt !== undefined) || undefined,
                accounts: live ? l!.provider : undefined, account: live ? l!.accountId : undefined,
            }];
        }
        default: {
            const mark = GOAL_MARK.exec(b.text)?.[1];
            const text = plainOf((mark ? b.text.slice(2) : b.text).replace(/ \(\/tasks [^)]*\)\.$/, "."));
            return [{ k: "info", id: b.id, d, text, mark, provider: b.source, who: b.source && cliName(b.source), wake: b.wake || undefined, opens: Boolean(b.details?.length) || undefined, open: on || undefined, details: on ? b.details : undefined }];
        }
    }
}

export { promptTime };
export const machineSessions = () => app.sessions;
