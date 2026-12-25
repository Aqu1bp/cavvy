// The conversation as it's printed: a session's history, and a turn's text, thinking and tools as they come.
import { textOf, assistantText, type ToolCallPart, type ModelInfo } from "../providers/types";
import { historyRule, splitActionsNote, assistantLines, thinkingLines, displayTitle, renderTodos, shownDisplay } from "./transcript-lines";
import { DELEGATE_TOOL } from "../agent/delegation";
import type { ToolDisplay, Tool, ToolState } from "../tools/types";
import { formatTokens } from "../providers/pricing";
import { APP_TITLE } from "../config/paths";
import { retryWords } from "../agent/retry-words";
import type { AgentEvent, Agent } from "../agent/agent";
import { baseCli } from "../backends/defs";
import { getProvider } from "../providers/registry";
import { redact } from "../util/redact";
import { BULLET, toolLine, resultLines, formatDuration, renderDiff, renderFilePreview, renderDiagnostics } from "./components";
import { attachmentsNote } from "../providers/files";
import { theme, wrapLine, truncate, termCols, italic, dim } from "./ansi";
import type { Entry, Screen } from "./screen";
import { MarkdownStream, renderMarkdown } from "./markdown";
import type { Activity } from "./activity";
import type { AppInit } from "./app";
import type { TuiGoals } from "./goals";
import type { Keyboard } from "./keyboard";
import type { PromptQueue } from "./queue";
import type { Requests } from "./requests";
import type { Session } from "../agent/session";
import type { Settings } from "../config/settings";


/** What it needs of the app. */
interface TuiTranscriptHost {
    readonly activity: Activity;
    readonly agent?: Pick<Agent, "delegatedTasks">;
    cliCommandsAre(provider: string, names: string[]): void;
    compactPointMoved(): void;
    readonly goals: Pick<TuiGoals, "native">;
    readonly init: Pick<AppInit, "maxTurns" | "modelRef">;
    readonly keyboard: Pick<Keyboard, "keys">;
    said(reply: string): void;
    readonly model?: ModelInfo;
    readonly modelReady: boolean;
    notice(msg: string, level?: "info" | "warn" | "error"): void;
    persistBackground(): void;
    limitsReported(e: Extract<AgentEvent, { type: "limits" }>): void;
    readonly queue: Pick<PromptQueue, "returnQueued">;
    renderLive(): void;
    readonly requests: Pick<Requests, "printSkippedPlan">;
    reopenOn(model: string | undefined): void;
    readonly screen: Pick<Screen, "print" | "redraw" | "replace">;
    modelUsed(resolved: string | undefined): void;
    readonly session: Pick<Session, "messages" | "meta" | "model" | "notices">;
    setModel(ref: string, opts?: { quiet?: boolean; persist?: boolean }): Promise<boolean>;
    readonly settings: Pick<Settings, "showThinking">;
    readonly toolState: Pick<ToolState, "todos">;
    trackSwitch<T>(p: Promise<T>): Promise<T>;
    readonly verbose: boolean;
}

export class TuiTranscript {
    constructor(private readonly host: TuiTranscriptHost) {}

    md?: MarkdownStream;

    mdLines = 0;

    /** The streaming reply: what's been printed of it, and its text so far. */
    private mdEntries: Entry[] = [];

    mdSource = "";

    private mdCols = 0;

    /** Accepted text held open while an output-limited answer is continued. */
    private continuationSource?: string;

    thinking = "";

    receiving = new Map<string, { name: string; chars: number }>();

    active = new Map<string, ActiveTool>();

    /** Sub-agents still working after the call that started them returned (Codex's own): shown until their turn ends. */
    detached = new Map<string, ActiveTool>();

    replayTranscript() {
        const msgs = this.host.session.messages;
        const id = this.host.session.meta.id;
        const count = msgs.length;
        const tail = msgs.slice(-40);
        const from = count - tail.length;
        // How turns ended where the messages don't say (an error, a limit): each after the message before it.
        const notices = this.host.session.notices.filter((n) => n.index > from).sort((a, b) => a.index - b.index);
        this.host.screen.print((cols) => {
            const out: string[] = ["", historyRule(`Resumed session ${id} · ${count} messages`, cols)];
            let next = 0;
            const noticesUpTo = (index: number) => {
                for (; next < notices.length && notices[next]!.index <= index; next++) {
                    const n = notices[next]!;
                    const color = n.level === "error" ? theme.error : n.level === "warn" ? theme.warning : theme.muted;
                    out.push(...wrapLine(`${n.wake ? "↻ " : ""}${n.text}`, cols - 6).map((l, i) => (i === 0 ? `  ⎿  ` : "     ") + color(l)));
                    // Its details (the background tasks it stopped): a short line each, under it.
                    for (const d of n.details ?? []) out.push(`     ${theme.muted(truncate(`· ${d}`, cols - 6))}`);
                }
            };
            tail.forEach((m, i) => {
                noticesUpTo(from + i);
                if (m.role === "user") {
                    const kind = m.meta?.kind ?? "prompt";
                    // Messages from other sessions that joined the turn here: who sent each, and what it said.
                    for (const p of m.meta?.peers ?? []) out.push("", ...wrapLine(theme.muted("↻ ") + theme.subtle(truncate(`Message from “${p.from.title}”: ${p.text}`, cols * 2)), cols - 2));
                    // A message from another session: who sent it, then what it said.
                    if (kind === "wake") out.push("", ...wrapLine(theme.muted("↻ ") + theme.subtle(truncate(`${m.meta?.from ? `Message from “${m.meta.from.title}”: ` : ""}${m.meta?.display ?? ""}`, cols * 2)), cols - 2));
                    else if (kind === "prompt" || kind === "summary") {
                        const t = (m.meta?.display ?? textOf(m)).replace(/<system-reminder>[\s\S]*?<\/system-reminder>/g, "").trim();
                        if (t) out.push("", ...wrapLine(theme.muted("> ") + truncate(t, cols * 3), cols - 2));
                        const note = attachmentsNote(m.content);
                        if (note) out.push(...(t ? [] : [""]), ...wrapLine(theme.subtle(`  ${truncate(note, cols * 2)}`), cols - 2));
                    }
                } else {
                    // A Claude Code or Codex turn ends with what it did ("[Codex used: …]"): shown as its actions, one a line.
                    // Replay one Markdown document for the answer, even when the
                    // history tail begins halfway through its continuation chain.
                    const at = from + i;
                    const link = msgs[at + 1];
                    const continues = link?.role === "user" && link.meta?.kind === "continuation" && msgs[at + 2]?.role === "assistant";
                    const previous = msgs[at - 1];
                    const display = previous?.role === "user" && previous.meta?.kind === "continuation"
                        ? { ...m, content: [{ type: "text" as const, text: assistantText(msgs.slice(0, at - 1)) }, ...m.content] }
                        : m;
                    const { text: t, actions } = splitActionsNote(display);
                    if (t && !continues) {
                        const md = renderMarkdown(t, cols - 2);
                        out.push("", ...md.slice(0, 30).map((l, i) => (i === 0 ? `${BULLET} ` : "  ") + l));
                        if (md.length > 30) out.push(theme.subtle(`  … +${md.length - 30} lines`));
                    }
                    const tools = [...m.content.flatMap((p) => (p.type === "tool_call" ? [p.name] : [])), ...actions];
                    for (const name of tools.slice(0, 8)) out.push(theme.muted(truncate(`  ${BULLET} ${name}`, cols - 2)));
                    if (tools.length > 8) out.push(theme.subtle(`  … +${tools.length - 8} more`));
                }
            });
            noticesUpTo(Infinity);
            out.push("", historyRule("end of resumed history", cols), "");
            return out;
        });
        if (!this.host.session.model || this.host.init.modelRef) return;
        // At startup initModel() picks it up; switching it here too would race that.
        if (this.host.modelReady) void this.host.trackSwitch(this.host.setModel(this.host.session.model, { quiet: true }).catch(() => false));
        else this.host.reopenOn(this.host.session.model);
    }

    printUser(text: string) {
        this.host.screen.print((cols) => {
            const body = text.split("\n").flatMap((l) => wrapLine(l, cols - 4));
            const shown = body.length > 12 ? [...body.slice(0, 10), theme.subtle(`… +${body.length - 10} lines`)] : body;
            return ["", ...shown.map((l, i) => (i === 0 ? theme.muted("> ") : "  ") + theme.user(l))];
        });
    }

    /** A turn an event started (a watched PR): one dim line, not a prompt of the user's. */
    printWake(label: string) {
        this.host.screen.print((cols) => ["", ...wrapLine(theme.muted("↻ ") + theme.subtle(label), cols - 2)]);
    }

    private printAssistant(lines: string[]) {
        if (!lines.length) return;
        const out: string[] = [];
        for (const l of lines) {
            if (this.mdLines === 0) out.push("", `${BULLET} ${l}`);
            else out.push(`  ${l}`);
            this.mdLines++;
        }
        this.mdEntries.push(this.host.screen.print(out));
    }

    flushStream() {
        if (this.md) {
            this.printAssistant(this.md.finish());
            this.md = undefined;
            // Streamed at the width it started with; from the next resize on, lay out the whole reply again.
            const source = redact(this.mdSource);
            if (this.mdEntries.length && source.trim()) {
                this.host.screen.replace(this.mdEntries, (cols) => assistantLines(renderMarkdown(source, cols - 2)));
                // Resized while it streamed: show it at the width the window has now.
                if (termCols() !== this.mdCols) this.host.screen.redraw();
            }
        }
        this.mdLines = 0;
        this.mdEntries = [];
        this.mdSource = "";
        this.continuationSource = undefined;
        this.flushThinking();
    }

    shouldShowThinking(): boolean {
        if (this.host.settings.showThinking) return true;
        // Anthropic "updates" display: short progress notes, always shown (Claude Code's too).
        const provider = this.host.model?.provider ?? "";
        return getProvider(provider)?.kind === "anthropic" || baseCli(provider) === "claude-code";
    }

    flushThinking() {
        const t = this.thinking.trim();
        this.thinking = "";
        if (!t || !this.shouldShowThinking()) return;
        const max = this.host.verbose ? 400 : this.host.settings.showThinking ? 60 : 8;
        this.host.screen.print((cols) => {
            const lines = thinkingLines(t, cols);
            const shown = lines.slice(0, max);
            const out = ["", ...shown.map((l, i) => (i === 0 ? theme.muted("✻ ") : "  ") + italic(theme.muted(l)))];
            if (lines.length > max) out.push(theme.subtle(`  … +${lines.length - max} lines (${this.host.keyboard.keys.label("app:toggleTranscript") ?? "/config"} to show more next time)`));
            return out;
        });
    }

    /** What the agent said, shown as it comes. */
    onAgentEvent(e: AgentEvent) {
        this.host.activity.heard();
        switch (e.type) {
            case "activity":
                this.host.activity.say(e.text);
                break;
            case "request_start":
                if (!e.continuation && this.continuationSource !== undefined) this.flushStream();
                this.host.activity.say();
                this.host.activity.doneThinking();
                break;
            case "text":
                this.streamText(e.text);
                break;
            case "thinking":
                this.thinking += e.text;
                this.host.activity.thinking(e.text.length);
                break;
            case "tool_call_start":
                this.host.activity.doneThinking();
                if (this.continuationSource === undefined) this.flushStream();
                this.receiving.set(e.id, { name: e.name, chars: 0 });
                break;
            case "tool_call_delta": {
                const r = this.receiving.get(e.id);
                if (r) r.chars += e.partial.length;
                this.host.activity.came(e.partial.length);
                break;
            }
            case "server_tool":
                this.host.activity.doneThinking();
                if (this.continuationSource === undefined) this.flushStream();
                if (e.name === "web_search") this.host.screen.print(["", toolLine("Web Search", "ok")]);
                else if (e.name === "web_search_result") {
                    const detail = e.detail;
                    this.host.screen.print((cols) => resultLines(detail, cols, 1));
                }
                break;
            case "assistant":
                this.replyEnded(e);
                break;
            case "tool_start":
                this.receiving.delete(e.call.id);
                this.active.set(e.call.id, { call: e.call, title: redact(e.title), tool: e.tool, startedAt: Date.now(), progress: "" });
                break;
            case "tool_progress": {
                const a = this.active.get(e.id);
                if (a) a.progress = (a.progress + e.text).slice(-8000);
                break;
            }
            case "tool_approved": {
                const a = this.active.get(e.id);
                if (a) {
                    a.autoReason = e.reason && redact(e.reason);
                    a.sandboxed = e.sandboxed;
                }
                break;
            }
            case "tool_end":
                this.toolEnded(e);
                break;
            case "notice":
                // An in-flight continuation can still fail after a tool header or
                // notice; keep the accepted prefix and renderer available to retry.
                if (this.continuationSource === undefined) this.flushStream();
                this.host.notice(e.message, e.level);
                break;
            case "starts_over":
            case "retry":
                this.startOver(e);
                break;
            case "goal":
                // Not from a CLI the session has switched away from (its goal paused there as the switch went through).
                if (e.goal && e.goal.provider !== this.host.model?.provider) break;
                this.host.goals.native.reported(e.goal);
                break;
            case "cli_commands":
                this.host.cliCommandsAre(e.provider, e.names);
                break;
            case "limits":
                this.host.limitsReported(e);
                break;
            case "usage":
                this.host.modelUsed(e.usage.resolvedModel);
                this.host.activity.counted(e.usage.outputTokens);
                break;
            case "compacts_at":
                this.host.compactPointMoved();
                break;
            case "compact_start":
                this.host.activity.compacting(e.idle);
                break;
            case "compact_end":
                this.compacted(e);
                break;
            case "subagent":
                this.onSubagentEvent(e.parentId, e.label, e.event);
                break;
            case "turn_end":
                this.flushStream();
                this.receiving.clear();
                if (e.reason === "aborted") {
                    this.host.screen.print(theme.error(`  ⎿  Interrupted · What should ${APP_TITLE} do instead?`));
                    // Messages queued for the interrupted turn go back to the prompt instead of running.
                    this.host.queue.returnQueued();
                } else if (e.reason === "max_turns") this.host.notice(`--max-turns ${this.host.init.maxTurns} limits each prompt; send a message to let it continue.`);
                break;
        }
        this.host.renderLive();
    }

    private streamText(text: string) {
        this.host.activity.doneThinking();
        // Reasoning between continuation fragments must not split their Markdown
        // (the previous fragment can end inside a line or a code fence).
        if (this.thinking && this.continuationSource === undefined) this.flushThinking();
        if (!this.md) {
            this.mdCols = termCols();
            this.md = new MarkdownStream(this.mdCols - 2);
            this.mdLines = 0;
        }
        this.host.activity.came(text.length);
        this.mdSource += text;
        this.printAssistant(this.md.push(text));
    }

    private replyEnded(e: Extract<AgentEvent, { type: "assistant" }>) {
        if (e.message.stopReason === "max_tokens" && !e.message.content.some((p) => p.type === "tool_call")) {
            this.continuationSource = this.mdSource;
        } else this.flushStream();
        this.receiving.clear();
        const t = (e.answer ?? textOf(e.message)).trim();
        if (t) this.host.said(t);
    }

    private toolEnded(e: Extract<AgentEvent, { type: "tool_end" }>) {
        const a = this.active.get(e.call.id);
        // Retitled at its end (a backend's web search, whose query comes then).
        if (a && e.title) a.title = redact(e.title);
        this.host.requests.printSkippedPlan(e.call);
        this.printToolResult(e.call, e.result, e.durationMs);
        this.active.delete(e.call.id);
        // A shell it started (or stopped) is in the list now, and looked at from here on, not from the turn's end.
        this.host.persistBackground();
    }

    /** The response is asked for again: what was shown of it goes, once the new one starts. */
    private startOver(e: Extract<AgentEvent, { type: "starts_over" | "retry" }>) {
        // It waits to ask for the response again (`keep`): what's shown stays until then.
        if (e.type === "retry" && e.keep) {
            this.host.activity.say(`${retryWords(e.reason).slice(0, 80)} · retrying (attempt ${e.attempt})`);
            return;
        }
        if (this.md?.hasContent || this.mdLines) this.host.notice("(connection problem; the partial response above was discarded and is being retried)", "warn");
        // A retry discards only this request's partial output. Rebuild the
        // renderer with the accepted prefix, including its open Markdown state.
        if (this.continuationSource !== undefined) this.host.screen.replace(this.mdEntries, []);
        this.md = undefined;
        this.mdLines = 0;
        this.mdEntries = [];
        this.mdSource = "";
        this.thinking = "";
        this.host.activity.doneThinking();
        this.receiving.clear();
        if (this.continuationSource !== undefined) {
            this.mdCols = termCols();
            this.md = new MarkdownStream(this.mdCols - 2);
            this.mdSource = this.continuationSource;
            this.printAssistant(this.md.push(this.mdSource));
            this.host.screen.redraw();
        }
        this.host.activity.say(e.type === "starts_over" ? undefined : `${retryWords(e.reason).slice(0, 80)} · retrying in ${Math.ceil(e.delayMs / 1000)}s (attempt ${e.attempt})`);
    }

    private compacted(e: Extract<AgentEvent, { type: "compact_end" }>) {
        const hasSummary = Boolean(e.summary.trim());
        this.host.screen.print([
            "",
            theme.muted(
                e.idle
                    ? `✻ Compacted while idle, before the prompt cache expired${hasSummary ? ` · ${this.host.verbose ? "summary below" : "/summary to view"}` : ""} · /config to turn off`
                    : `✻ Conversation compacted${hasSummary ? ` · ${this.host.verbose ? "summary below" : "/summary to view the summary"}` : ""}`,
            ),
        ]);
        if (this.host.verbose && hasSummary) {
            const summary = e.summary;
            this.host.screen.print((cols) => renderMarkdown(summary, cols - 4).map((l) => "  " + dim(l)));
        }
        this.host.activity.compacted();
    }

    private onSubagentEvent(parentId: string, label: string, e: AgentEvent) {
        let a = this.active.get(parentId) ?? this.detached.get(parentId);
        // One working after its call returned (Codex's spawn does at once): shown on its own while it works.
        if (!a && (e.type === "request_start" || e.type === "tool_start")) {
            // A background task's time counts from its start, not from when its call returned.
            const startedAt = this.host.agent?.delegatedTasks.find((t) => t.callId === parentId)?.startedAt ?? Date.now();
            a = { call: { type: "tool_call", id: parentId, name: "Task", input: { description: label } }, title: redact(`Task(${label})`), startedAt, progress: "" };
            this.detached.set(parentId, a);
        }
        if (!a) return;
        a.sub ??= { label, tools: [], count: 0, tokens: 0, startedAt: a.startedAt };
        if (e.type === "tool_start") {
            a.sub.count++;
            a.sub.tools.push(redact(e.title));
            if (a.sub.tools.length > 3) a.sub.tools.shift();
        } else if (e.type === "usage") a.sub.tokens += e.usage.outputTokens + e.usage.inputTokens + (e.usage.cacheReadTokens ?? 0);
        else if (e.type === "activity") a.progress = e.text ?? "";
        else if (e.type === "notice" && e.level === "error") a.progress = e.message;
        else if (e.type === "turn_end" && this.detached.get(parentId) === a) {
            this.detached.delete(parentId);
            const { count, tokens, startedAt } = a.sub;
            const ok = e.reason === "done" || e.reason === "max_turns";
            this.host.screen.print(["", toolLine(a.title, ok ? "ok" : "error"), theme.muted(`  ⎿  ${ok ? "Done" : e.reason === "aborted" ? "Stopped" : "Failed"} (${count} tool use${count === 1 ? "" : "s"} · ${formatTokens(tokens)} tokens · ${formatDuration(Date.now() - startedAt)})`)]);
        }
    }

    private printToolResult(call: ToolCallPart, result: { content: string; isError?: boolean; display?: ToolDisplay }, durationMs: number) {
        const a = this.active.get(call.id);
        const title = a?.title ?? call.name;
        const tool = a?.tool;
        const autoReason = a?.autoReason;
        const sandboxed = a?.sandboxed;
        const sub = a?.sub ? { ...a.sub } : undefined;
        const verbose = this.host.verbose;
        const todos = this.host.toolState.todos.map((t) => ({ ...t }));
        const denied = /^The user declined/.test(result.content);
        const content = redact(result.content);
        const state = denied ? "denied" : result.isError ? "error" : "ok";
        const d = result.display && shownDisplay(result.display);
        const max = verbose ? 200 : 4;
        // Laid out again for the new width after a resize, from what was known when it finished.
        this.host.screen.print((cols) => {
            const out: string[] = ["", toolLine(displayTitle(title, tool), state)];
            if (sandboxed && autoReason === "sandboxed") out.push(theme.subtle("  ⎿  ran in the sandbox"));
            else if (autoReason && autoReason !== "hook") out.push(theme.subtle(`  ⎿  auto-approved${sandboxed ? " (sandboxed)" : ""}: ${truncate(autoReason, cols - 34)}`));
            if (call.name === "Task" && d?.summary === "Started in the background") {
                const id = /background task (task-\d+)/.exec(content)?.[1];
                out.push(theme.muted(`  ⎿  Running in the background${id ? ` as ${id}` : ""} · /tasks shows it`));
            } else if ((call.name === "Task" || call.name === DELEGATE_TOOL) && sub) {
                out.push(theme.muted(`  ⎿  ${result.isError ? "Failed" : "Done"} (${sub.count} tool use${sub.count === 1 ? "" : "s"} · ${formatTokens(sub.tokens)} tokens · ${formatDuration(durationMs)})`));
                if (verbose) out.push(...resultLines(content, cols, 40));
            } else if (denied) {
                const fb = content.match(/said:\n([\s\S]*)$/)?.[1];
                out.push(theme.warning(`  ⎿  ${fb ? `Declined: ${truncate(fb.split("\n")[0]!, cols - 18)}` : "Declined by user"}`));
            } else if (result.isError) {
                out.push(...resultLines(content, cols, verbose ? 40 : 3, theme.error));
            } else if (call.name === "TodoWrite") {
                out.push(...renderTodos(todos, cols));
            } else if (d?.diff) {
                const { path, before, after } = d.diff;
                out.push(theme.muted(`  ⎿  ${d.summary ?? "Updated"}`));
                const body = before ? renderDiff(path, before, after, cols - 6, { maxLines: verbose ? 400 : 24 }) : renderFilePreview(path, after, cols - 6, verbose ? 400 : 10);
                out.push(...body.map((l) => "     " + l));
                if (d.diagnostics) out.push(...renderDiagnostics(d.diagnostics, cols, verbose ? 40 : 3));
            } else if (d?.body !== undefined || call.name === "Bash" || call.name === "BashOutput") {
                // With a display, its body is what to show (none: the summary says it all).
                const body = d ? (d.body ?? "") : content;
                if (d?.summary) out.push(theme.muted(`  ⎿  ${d.summary}`));
                if (body.trim()) out.push(...resultLines(body, cols, max, (s) => s));
                else if (!d?.summary) out.push(theme.muted("  ⎿  (no output)"));
            } else if (d?.summary) {
                out.push(theme.muted(`  ⎿  ${d.summary}`));
                if (verbose) out.push(...resultLines(content, cols, 40).map((l) => l.replace("  ⎿  ", "     ")));
            } else {
                out.push(...resultLines(content, cols, max));
            }
            return out;
        });
    }
}

interface ActiveTool {
    call: ToolCallPart;
    title: string;
    tool?: Tool<any>;
    startedAt: number;
    progress: string;
    autoReason?: string;
    sandboxed?: boolean;
    sub?: { label: string; tools: string[]; count: number; tokens: number; startedAt: number };
}
