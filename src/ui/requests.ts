// What the agent asks the user: permissions, questions, plans, secrets, sign-ins and server setup, one dialog at a time.
import { join } from "path";
import type { PermissionMode } from "../permissions/modes";
import { renderMarkdown } from "./markdown";
import { HIDDEN_CHANGE, hidesChange } from "../util/hidden-change";
import { redact, redactValues } from "../util/redact";
import type { ToolCallPart } from "../providers/types";
import type { McpAsker } from "../mcp/elicitation";
import { openInBrowser } from "../commands/shared";
import { updateSettings, type Settings } from "../config/settings";
import { signInRecipes } from "../agent/sign-in-recipes";
import { onServer } from "../config/role";
import { SessionSignIns, type SignInRequest, type SignInAnswer } from "../agent/sign-ins";
import { SignInOffer } from "../agent/sign-in-offer";
import { SignInDialog } from "./sign-in-dialog";
import type { ServerSetup } from "../tools/server-tools";
import { secretValueError } from "../agent/secrets";
import { shownDisplay } from "./transcript-lines";
import { SelectDialog, InputDialog, type Dialog } from "./dialogs";
import { APP_TITLE } from "../config/paths";
import { GITHUB_TOOL_HEADINGS } from "../tools/github-tools";
import { GIT_TOOL_HEADINGS } from "../tools/git-tools";
import { BROWSER_TOOL_HEADINGS } from "../tools/browser-tools";
import { COMPUTER_TOOL_HEADINGS } from "../tools/computer-tools";
import { SIMULATOR_TOOL_HEADINGS } from "../tools/simulator-tools";
import { renderDiff, renderFilePreview, BULLET, type SelectItem } from "./components";
import { displayPath } from "../util/files";
import { permissionAnswer, permissionChoices, workflowAsked, type AlwaysAllow, type PermissionChoice } from "../permissions/choices";
import { toolPath } from "../permissions/rules";
import { isShellTool, type ConfirmRequest, type ToolState } from "../tools/types";
import { localFolderOf } from "../config/shared-local";
import { termCols, bold, theme, termRows } from "./ansi";
import type { PermissionRequest, PermissionResponse } from "../agent/agent";
import type { Notifier } from "./notify";
import type { OneShot } from "../agent/one-shot";
import type { ProviderListing } from "../providers/models";
import type { SessionSchedules } from "../agent/schedule-host";
import type { Screen } from "./screen";

/** The choice that keeps a rule, as this app words it. */
function alwaysWords({ covers, name }: AlwaysAllow, project: string): string {
    if (covers === "edits") return `Yes, and allow edits in ${bold(name)} this session`;
    if (covers === "reads") return `Yes, and allow reading from ${bold(name)} this session`;
    if (covers === "site") return `Yes, and don't ask again for ${bold(name)}`;
    return `Yes, and don't ask again for ${bold(name)}${covers === "commands" ? " commands" : ""} in ${bold(project)}`;
}

/** What it needs of the app. */
interface RequestsHost {
    readonly abort?: Pick<AbortController, "signal">;
    readonly cwd: string;
    readonly exiting: boolean;
    notice(msg: string, level?: "info" | "warn" | "error"): void;
    readonly notifier: Pick<Notifier, "notify">;
    readonly oneShot: Pick<OneShot, "sample">;
    refreshListings(force?: boolean): Promise<ProviderListing[]>;
    reloadSettings(): void;
    renderLive(): void;
    readonly schedules: Pick<SessionSchedules, "poke">;
    readonly screen: Pick<Screen, "print">;
    readonly settings: Settings;
    readonly toolState: Pick<ToolState, "cwd" | "wakes" | "watchers">;
}

export class Requests {
    constructor(private readonly host: RequestsHost) {}

    dialogs: Dialog[] = [];

    dialogQueue: Dialog[] = [];

    async showDialog<T>(d: Dialog & { done: Promise<T> }): Promise<T> {
        this.pushDialog(d);
        try {
            return await d.done;
        } finally {
            // A cancelled dialog is removed even if it hasn't been shown yet.
            this.popDialog(d);
        }
    }

    pushDialog(d: Dialog) {
        // A sub-agent must never redirect keystrokes meant for a masked input
        // into a permission or question. All interactive dialogs share the queue.
        // A progress box waits on work that may itself need an answer: that question
        // goes on top of it, or the two would wait on each other.
        const top = this.dialogs[this.dialogs.length - 1];
        if (top?.yields) this.dialogs.push(d);
        else if (this.dialogs.length || this.dialogQueue.length) this.dialogQueue.push(d);
        else this.dialogs.push(d);
        this.host.renderLive();
    }

    popDialog(d: Dialog) {
        this.dialogs = this.dialogs.filter((x) => x !== d);
        this.dialogQueue = this.dialogQueue.filter((x) => x !== d);
        if (!this.dialogs.length && !this.host.exiting) {
            // One abort can settle several dialogs together. Let their cleanup
            // remove queued prompts before deciding which one to display next.
            queueMicrotask(() => {
                if (this.dialogs.length || this.host.exiting) return;
                const next = this.dialogQueue.shift();
                if (next) this.dialogs.push(next);
                this.host.renderLive();
                if (!next) this.host.schedules.poke();
            });
        }
        this.host.renderLive();
    }

    askPermission(req: PermissionRequest): Promise<PermissionResponse> {
        return req.signal?.aborted ? Promise.resolve({ allow: false }) : this.permissionDialog(req);
    }

    private async permissionDialog(req: PermissionRequest): Promise<PermissionResponse> {
        const { tool, decision } = req;
        // What's shown never holds a secret; what the answer is about (the file, the rules) stays as asked.
        const input = redactValues(req.input ?? {}) as Record<string, any>;
        const preview = req.preview && shownDisplay(req.preview);
        const [askedTitle, reason, classifierReason, summary] = [req.title, decision.reason, req.classifierReason, req.summary].map((t) => t && redact(t));
        const cols = termCols();
        const header: string[] = [];
        let title = "Tool use";
        // Where the rule is saved: a worktree made for a session shares its main checkout's (localFolderOf).
        const projectName = localFolderOf(this.host.cwd).split("/").pop() || this.host.cwd;
        const choices = permissionChoices(tool, decision);
        const items: SelectItem<PermissionChoice>[] = [{ label: "Yes", value: "yes" }];
        if (choices.session) items.push({ label: `Yes, and allow ${bold(choices.session)} for the session`, value: "session" });
        if (choices.acceptEdits) items.push({ label: `Yes, allow all edits during this session ${theme.muted("(shift+tab)")}`, value: "session-edits" });
        if (choices.always) items.push({ label: alwaysWords(choices.always, projectName), value: "always" });
        // Where a generated summary can't be checked against the command, more of the command shows.
        let hiddenNote = "";

        if (req.agentLabel) header.push(theme.muted(`Requested by sub-agent: ${redact(req.agentLabel)}`), "");
        if (isShellTool(tool.name)) {
            title = tool.name === "Monitor" ? "Monitor command" : req.secrets?.length ? "Bash command with secrets" : "Bash command";
            const cmd = String(input.command ?? "");
            const { highlightCode } = await import("./highlight");
            const lines = highlightCode(cmd, "sh");
            const shown = summary ? 40 : 12;
            header.push(...lines.slice(0, shown).map((l) => "  " + l));
            if (lines.length > shown) {
                header.push(theme.subtle(`  … +${lines.length - shown} lines`));
                hiddenNote = ` (command is ${lines.length} lines; showing first ${shown})`;
            }
            if (input.description) header.push(theme.muted(`  ${input.description}`));
            if (req.secrets?.length) header.push(theme.warning(`  It gets ${req.secrets.map((n) => `$${n}`).join(", ")} in its environment.`));
            const hosts = Array.isArray(input.allowedHosts) ? input.allowedHosts.map(String) : [];
            if (decision.sandbox && hosts.length) header.push(theme.muted(`  Sandboxed, with network access to ${hosts.join(", ")}`));
        } else if (tool.category === "edit") {
            const path = toolPath(tool.name, input) ?? "";
            const asked = toolPath(tool.name, req.input) ?? "";
            const exists = (await import("fs")).existsSync(asked.startsWith("/") ? asked : join(this.host.toolState.cwd, asked));
            title = tool.name === "Write" ? (exists ? "Overwrite file" : "Create file") : tool.name === "NotebookEdit" ? "Edit notebook" : "Edit file";
            header.push(bold(displayPath(path.startsWith("/") ? path : join(this.host.toolState.cwd, path), this.host.cwd)));
            if (preview?.summary) header.push(theme.muted(preview.summary));
            const diff = preview?.diff;
            if (diff) {
                const room = Math.max(6, termRows() - 16);
                const body = diff.before ? renderDiff(diff.path, diff.before, diff.after, cols - 8, { maxLines: room }) : renderFilePreview(diff.path, diff.after, cols - 8, room);
                const hidden = hidesChange(req.preview!.diff!.before, req.preview!.diff!.after);
                // Not "(no changes)" where all that changes is hidden.
                if (!hidden || diff.before !== diff.after) header.push("", ...body);
                if (hidden) header.push("", theme.warning(HIDDEN_CHANGE));
            }
        } else if (tool.category === "read") {
            title = "Read outside the workspace";
            header.push(bold(toolPath(tool.name, input) ?? ""));
        } else if (tool.name === "WebFetch") {
            title = "Fetch web page";
            header.push(bold(String(input.url ?? "")));
            if (input.prompt) header.push(theme.muted(String(input.prompt).slice(0, 200)));
        } else if (SIMULATOR_TOOL_HEADINGS[tool.name]) {
            title = SIMULATOR_TOOL_HEADINGS[tool.name]!;
            header.push(bold(preview?.summary ?? askedTitle!));
        } else if (COMPUTER_TOOL_HEADINGS[tool.name]) {
            title = COMPUTER_TOOL_HEADINGS[tool.name]!;
            header.push(bold(preview?.summary ?? askedTitle!));
            if (preview?.body) header.push("", ...preview.body.split("\n").slice(0, 12).map((l) => "  " + l));
        } else if (BROWSER_TOOL_HEADINGS[tool.name]) {
            title = BROWSER_TOOL_HEADINGS[tool.name]!;
            header.push(bold(tool.name === "BrowserNavigate" ? String(input.url ?? "") : askedTitle!));
            if (preview?.summary && tool.name !== "BrowserNavigate") header.push(theme.muted(preview.summary));
            if (preview?.body) header.push("", ...preview.body.split("\n").slice(0, 12).map((l) => "  " + l));
        } else if (GIT_TOOL_HEADINGS[tool.name] ?? GITHUB_TOOL_HEADINGS[tool.name]) {
            title = (GIT_TOOL_HEADINGS[tool.name] ?? GITHUB_TOOL_HEADINGS[tool.name])!;
            if (preview?.summary) header.push(theme.muted(preview.summary));
            const body = (preview?.body ?? "").split("\n");
            if (preview?.body) header.push("", ...body.slice(0, 16).map((l) => "  " + l));
            if (body.length > 16) header.push(theme.subtle(`  … +${body.length - 16} lines`));
        } else if (tool.name === "Workflow") {
            title = "Run workflow";
            const { script, what } = workflowAsked(input);
            const lines = (script ?? askedTitle!).split("\n");
            header.push(...lines.slice(0, 16).map((l) => "  " + l));
            if (lines.length > 16) header.push(theme.subtle(`  … +${lines.length - 16} lines`));
            if (what) header.push(theme.muted(`  ${what}`));
        } else if (tool.category === "mcp") {
            title = "MCP tool";
            header.push(bold(askedTitle!));
            const args = JSON.stringify(input, null, 2).split("\n");
            header.push(...args.slice(0, 12).map((l) => theme.muted("  " + l)));
            if (args.length > 12) header.push(theme.subtle(`  … +${args.length - 12} lines`));
        } else {
            header.push(bold(askedTitle!));
        }
        if (decision.dangerous) header.unshift(theme.error(`⚠ ${reason ?? "This action is potentially destructive."}`), "");
        else if (reason && !isShellTool(tool.name)) header.push("", theme.muted(reason));
        if (classifierReason) header.push("", theme.autoMode(`Auto mode asked you because: ${classifierReason}`));
        // What it does in a line, above the command, marked as the model's.
        if (summary) header.unshift(theme.muted("AI summary: ") + bold(summary) + (hiddenNote ? theme.warning(hiddenNote) : ""), "");
        header.push("", "Do you want to proceed?");
        items.push({ label: `No, and tell ${APP_TITLE} what to do differently ${theme.muted("(esc)")}`, value: "no" });
        // Its sub-agent was stopped while this was put together.
        if (req.signal?.aborted) return { allow: false };

        const d = new SelectDialog<PermissionChoice>({
            title,
            header,
            items,
            numbers: true,
            color: decision.dangerous ? theme.error : theme.permission,
            hint: "↑↓ enter to choose · esc to decline",
            onExtraKey: (k, dlg) => {
                if (k.name === "tab" && k.shift && items.some((i) => i.value === "session-edits")) {
                    dlg.choose("session-edits");
                    return true;
                }
                return false;
            },
        });
        void this.host.notifier.notify("permission");
        // Withdrawn when its sub-agent is stopped.
        const withdraw = () => d.cancel();
        req.signal?.addEventListener("abort", withdraw, { once: true });
        const choice = (await this.showDialog(d).finally(() => req.signal?.removeEventListener("abort", withdraw))) as PermissionChoice | undefined;
        if (req.signal?.aborted) return { allow: false };
        // Ctrl+C on the turn closes every prompt, a background sub-agent's too: that's no answer to it.
        if (choice === undefined && this.host.abort?.signal.aborted) return { allow: false, unanswered: true };
        return permissionAnswer(choice, choices);
    }

    /** A masked prompt; the value goes back to the tool and is never printed. */
    async requestSecret(name: string, purpose: string, signal: AbortSignal): Promise<string | undefined> {
        if (signal.aborted) return undefined;
        const d = new InputDialog({
            title: `The agent asks for a secret: ${name}`,
            header: [redact(purpose), theme.muted(`Only this session's shell commands see the value, as $${name}; the agent gets its name.`)],
            secret: true,
            exact: true,
            placeholder: "Type or paste the value (input is hidden)",
            color: theme.info,
            hint: "enter to provide · esc to decline",
            validate: (v) => secretValueError(v, name),
        });
        void this.host.notifier.notify("question");
        const withdraw = () => d.cancel();
        signal.addEventListener("abort", withdraw, { once: true });
        const value = await this.showDialog(d).finally(() => signal.removeEventListener("abort", withdraw));
        return signal.aborted ? undefined : value;
    }

    /** The servers' manager behind the server tools, as `cavvy servers` uses it; loaded with the first call. */
    serverSetup(): ServerSetup {
        let made: Promise<ServerSetup> | undefined;
        const real = () =>
            (made ??= Promise.all([import("../servers/agent-setup"), import("../servers/manager")]).then(([setup, { ServerLinks }]) => {
                const links = new ServerLinks();
                return setup.serverSetup({ links: async () => links, settings: () => this.host.settings });
            }));
        return {
            get: async (name) => (await real()).get(name),
            names: async () => (await real()).names(),
            hasKey: async (name) => (await real()).hasKey(name),
            makeKey: async (name) => (await real()).makeKey(name),
            copy: async (name) => (await real()).copy(name),
            add: async (spec, o) => (await real()).add(spec, o),
            remove: async (name, o) => (await real()).remove(name, o),
        };
    }

    /** Before something that spends money or can't be taken back: asked whatever the mode. Esc, or the turn stopping, is a no. */
    async confirm(req: ConfirmRequest, signal: AbortSignal): Promise<"yes" | "other" | "no"> {
        if (signal.aborted) return "no";
        const header = [...(req.facts ?? []).map(([k, v]) => `${theme.muted(k.padEnd(8))} ${redact(v)}`), ...(req.commands ?? []).map((c) => theme.muted(`$ ${redact(c)}`))];
        const items: SelectItem<"yes" | "other" | "no">[] = [{ label: req.yes, value: "yes" }, ...(req.other ? [{ label: req.other, value: "other" as const }] : []), { label: req.no, value: "no" }];
        const d = new SelectDialog<"yes" | "other" | "no">({ title: `${redact(req.title)}?`, header, items, numbers: true, initial: req.danger ? items.length - 1 : 0, color: req.danger ? theme.error : theme.info });
        void this.host.notifier.notify("question");
        const withdraw = () => d.cancel();
        signal.addEventListener("abort", withdraw, { once: true });
        const r = await this.showDialog(d).finally(() => signal.removeEventListener("abort", withdraw));
        return signal.aborted || r === undefined || Array.isArray(r) ? "no" : r;
    }

    /** A sign-in Cavvy runs (RequestSignIn): its prompt changes in place as the sign-in goes, and closes when it's over. */
    requestSignIn(req: SignInRequest, signal: AbortSignal): Promise<SignInAnswer> {
        return this.signIns.request(req, signal);
    }

    private signInDialogs = new Map<string, SignInDialog>();

    signIns = this.newSignIns();

    private newSignIns(): SessionSignIns {
        const away = onServer();
        let ids = 0;
        return new SessionSignIns({
            recipes: () => signInRecipes(this.host.settings.signIns),
            // An agent CLI signed in here has models to offer.
            machine: async (name, account) => (await import("../servers/sign-in-host")).signInMachine(name, { away, account, signedIn: async (recipe) => { if (recipe.provider) await this.host.refreshListings(true).catch(() => undefined); } }),
            newId: () => `signin-${++ids}`,
            wakes: () => this.host.toolState.wakes,
            watchers: () => this.host.toolState.watchers,
            save: (recipe) => {
                updateSettings("user", this.host.cwd, (s) => { s.signIns = [...(Array.isArray(s.signIns) ? s.signIns : []).filter((r) => (r as { id?: unknown })?.id !== recipe.id), recipe]; });
                this.host.reloadSettings();
            },
            cards: {
                show: (id, view) => {
                    let d = this.signInDialogs.get(id);
                    if (!d) {
                        const dialog = (d = new SignInDialog({ act: (a) => this.signIns.act(id, a), open: away ? undefined : (url) => openInBrowser(url), where: away ? "on this server" : undefined }));
                        this.signInDialogs.set(id, dialog);
                        void this.host.notifier.notify("question");
                        void this.showDialog(dialog);
                    }
                    d.update(view);
                    this.host.renderLive();
                },
                hide: (id) => {
                    this.signInDialogs.get(id)?.close();
                    this.signInDialogs.delete(id);
                },
            },
        });
    }

    /** What follows a turn that ended with something not signed in. */
    readonly signInOffer = new SignInOffer({
        ask: (req, then, how) => this.signIns.ask(req, then, how),
        own: () => this.host.settings.signIns,
        wakes: () => this.host.toolState.wakes,
        notice: (message, level) => this.host.notice(message, level),
        closed: () => false,
    });

    /** /sign-in: back to a sign-in that was put off (the one named, or the only one). */
    resumeSignIn(which?: string): string | undefined {
        const waiting = [...(this.host.toolState.watchers?.values() ?? [])].filter((w) => w.kind === "sign-in");
        if (!waiting.length) return "No sign-in is waiting.";
        const w = which ? waiting.find((x) => x.label.toLowerCase().includes(which.toLowerCase())) : waiting.length === 1 ? waiting[0] : undefined;
        if (!w) return `Which one? ${waiting.map((x) => x.label.replace(/^Sign in to /, "")).join(", ")}`;
        return this.signIns.reopen(w.id) ? undefined : "That sign-in is no longer waiting.";
    }

    /** What's asked now, and what waits to be, is answered with nothing. */
    cancelAll() {
        for (const d of [...this.dialogs, ...this.dialogQueue]) d.cancel();
    }

    /** The terminal is closing (host.exiting): sign-ins stop, and what's asked is answered with nothing. */
    dispose() {
        this.signIns.dispose();
        this.cancelAll();
    }

    /** The session changed under the terminal (/new, /resume): its sign-ins go with it. */
    dropSignIns() {
        this.signIns.dispose();
        this.signIns = this.newSignIns();
    }

    /** How what MCP servers ask for (forms, sampling) reaches the user outside a tool call: @-mentions, prompts. */
    mcpAsker(): McpAsker {
        return {
            askQuestion: (q, opts, multi) => this.askQuestion(q, opts, multi),
            sample: this.host.oneShot.sample,
            warn: (m) => this.host.notice(m, "warn"),
        };
    }

    async askQuestion(question: string, options: { label: string; description?: string }[], multi: boolean): Promise<string[] | undefined> {
        const OTHER = "\u0000other";
        // A title is one line: the rest (an MCP server's form puts its message and the field on separate lines) goes under it.
        const [title = "", ...more] = redact(question).split("\n");
        const header = more.length ? more.map((l) => theme.muted(l)) : undefined;
        void this.host.notifier.notify("question");
        if (!options.length) {
            // Nothing to pick from: straight to typing the answer.
            const text = await this.showDialog(new InputDialog({ title, header, placeholder: "Your answer", color: theme.info }));
            return text === undefined ? undefined : [text];
        }
        const items: SelectItem<string>[] = options.map((o) => ({ label: redact(o.label), value: o.label, description: o.description && redact(o.description) }));
        items.push({ label: theme.muted("Type something else…"), value: OTHER });
        const d = new SelectDialog<string>({ title, header, items, multi, numbers: true, color: theme.info });
        const r = await this.showDialog(d);
        if (r === undefined) return undefined;
        const arr = Array.isArray(r) ? r : [r];
        if (arr.includes(OTHER)) {
            const text = await this.showDialog(new InputDialog({ title, header, placeholder: "Your answer", color: theme.info }));
            if (text === undefined) return undefined;
            return [...arr.filter((x) => x !== OTHER), text];
        }
        return arr;
    }

    /** A plan that ended without being asked about (the user went on, or had left plan mode): shown here, above how it ended. */
    printSkippedPlan(call: ToolCallPart) {
        if (call.name !== "ExitPlanMode") return;
        const plan = call.input?.plan;
        const asked = this.planAsked;
        this.planAsked = false;
        if (asked || typeof plan !== "string" || !plan.trim()) return;
        const text = redact(plan);
        this.host.screen.print((cols) => ["", `${theme.planMode(BULLET)} ${bold("Plan")}`, ...renderMarkdown(text, cols - 4).map((l) => "  " + l)]);
    }

    /** The plan was asked about (and so shown), until its call ends. */
    private planAsked = false;

    async approvePlan(plan: string): Promise<{ approved: boolean; mode?: PermissionMode; feedback?: string; unanswered?: boolean }> {
        this.planAsked = true;
        const text = redact(plan);
        this.host.screen.print((cols) => ["", `${theme.planMode(BULLET)} ${bold("Plan ready for review")}`, ...renderMarkdown(text, cols - 4).map((l) => "  " + l)]);
        type C = "accept" | "manual" | "auto" | "no";
        const d = new SelectDialog<C>({
            title: "Ready to code?",
            header: [theme.muted(`${APP_TITLE} has finished planning. Would you like to proceed?`)],
            items: [
                { label: "Yes, and auto-accept edits", value: "accept" },
                { label: "Yes, and manually approve edits", value: "manual" },
                { label: "Yes, in auto mode", value: "auto" },
                { label: "No, keep planning", value: "no", description: "tell it what to change" },
            ],
            numbers: true,
            color: theme.planMode,
        });
        void this.host.notifier.notify("plan");
        const c = (await this.showDialog(d)) as C | undefined;
        // Esc keeps planning; Ctrl+C on the turn, or quitting, only closes it.
        if (!c) return { approved: false, ...(this.host.exiting || this.host.abort?.signal.aborted ? { unanswered: true } : {}) };
        if (c === "no") {
            const fb = await this.showDialog(new InputDialog({ title: "What should change in the plan?", placeholder: "Feedback for the next revision", color: theme.planMode, multiline: true }));
            return { approved: false, feedback: fb };
        }
        return { approved: true, mode: c === "accept" ? "acceptEdits" : c === "auto" ? "auto" : "default" };
    }
}
