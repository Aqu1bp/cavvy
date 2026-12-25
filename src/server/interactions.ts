// What the session is asking, and which requests still need an answer when a turn ends.
import { existsSync } from "fs";
import { basename, join } from "path";
import type { PermissionRequest, PermissionResponse } from "../agent/agent";
import { MCP_SERVER_NAME } from "../agent/delegation";
import { secretValueError } from "../agent/secrets";
import { SessionSignIns, signInAction, signInAsks, type SessionSignInsOptions, type SignInAnswer, type SignInRequest } from "../agent/sign-ins";
import { localFolderOf } from "../config/shared-local";
import { fileDiff } from "../git/diffs";
import { PERMISSION_MODES, type PermissionMode } from "../permissions/modes";
import { permissionAnswer, permissionChoices, type AlwaysAllow } from "../permissions/choices";
import { toolPath } from "../permissions/rules";
import type { AttachedPart } from "../providers/types";
import { BROWSER_TOOL_HEADINGS } from "../tools/browser-tools";
import { COMPUTER_TOOL_HEADINGS } from "../tools/computer-tools";
import { GIT_TOOL_HEADINGS } from "../tools/git-tools";
import { GITHUB_TOOL_HEADINGS } from "../tools/github-tools";
import { SERVER_TOOL_NAMES, servedServerName } from "../tools/server-tools";
import { SIMULATOR_TOOL_HEADINGS } from "../tools/simulator-tools";
import { isShellTool, type ConfirmRequest } from "../tools/types";
import { displayPath } from "../util/files";
import { HIDDEN_CHANGE, hidesChange } from "../util/hidden-change";
import { redact } from "../util/redact";
import { RpcError } from "../util/rpc-error";
import type { Wire } from "../util/wire";
import { answerAttachments, fileSaver, type AnswerAttach } from "./attachments";
import type { AgentRun, Interaction, InteractionResponse, PermissionInteraction, ToolBlock, ToolCategoryId } from "./protocol";

interface Pending {
    interaction: Interaction;
    resolve: (r: InteractionResponse | undefined, attached?: AttachedPart[]) => void;
    /** A question whose answer can carry attachments, and how they reach the agent. */
    attach?: AnswerAttach;
}

interface InteractionHost {
    newId(): string;
    cwd(): string;
    sessionId(): string;
    busy(): boolean;
    setState(patch: { interactions: Interaction[] }): void;
    setStatus(status: "waiting" | "running" | "idle"): void;
    notify(kind: "permission" | "question" | "plan", message: string): void;
    changed(): void;
    poke(): void;
    tools: {
        cwd(): string;
        running(name: string): string | undefined;
        has(id: string): boolean;
        patch(id: string, patch: Partial<ToolBlock>, agent?: string): void;
        agent(id: string): AgentRun | undefined;
        asking(req: PermissionRequest): AgentRun | undefined;
        patchAgent(id: string, patch: Pick<AgentRun, "status" | "activity">): void;
    };
    storePlan(id: string, text: string): string;
    abort(): void;
    clearSecrets(): void;
    signIns: Omit<SessionSignInsOptions, "newId" | "cards">;
}

/** The choice that keeps a rule, as this app words it: with its project where there's room, without on the button (`short`). */
function alwaysWords({ covers, name }: AlwaysAllow, project: string): { label: string; short?: string } {
    if (covers === "edits") return { label: `Allow edits in ${name} this session` };
    if (covers === "reads") return { label: `Allow reading ${name} this session` };
    if (covers === "site") return { label: `Always allow ${name}` };
    if (covers === "tool") return { label: `Always allow in ${project}`, short: "Always allow" };
    if (covers === "app") return { label: `Always allow ${name} in ${project}`, short: `Always allow ${name}` };
    // On its button the commands are code: a backtick in one's name would end that early.
    return { label: `Always allow \`${name}\` in ${project}`, short: `Always allow \`${name.replaceAll("`", "'")}\`` };
}

export class Interactions {
    private pending = new Map<string, Pending>();
    /** Plan requests answered by taking the plan to another session. */
    private handoffs = new Set<string>();
    private readonly signIns: SessionSignIns;

    constructor(private readonly host: InteractionHost) {
        this.signIns = new SessionSignIns({
            ...host.signIns,
            newId: () => host.newId(),
            cards: {
                show: (id, view) => {
                    const had = this.pending.get(id);
                    const interaction: Interaction = { ...view, kind: "signin", id, since: had?.interaction.since ?? Date.now() };
                    if (had) {
                        had.interaction = interaction;
                        this.host.setState({ interactions: this.pendingList() });
                    } else void this.interact(interaction);
                },
                hide: (id) => this.settle(id, undefined),
            },
        });
    }

    get size(): number {
        return this.pending.size;
    }

    get asking(): boolean {
        return [...this.pending.keys()].some((id) => !this.signIns.kept(id));
    }

    pendingPlan(ref?: string) {
        const plans = [...this.pending.values()].map((p) => p.interaction).filter((i) => i.kind === "plan");
        return ref ? plans.find((it) => it.toolId === ref || it.id === ref) : plans.at(-1);
    }

    dispose() {
        this.cancelInteractions();
        this.host.clearSecrets();
        this.signIns.dispose();
    }

    private interact(interaction: Interaction, attach?: AnswerAttach, attached?: (parts: AttachedPart[]) => void): Promise<InteractionResponse | undefined> {
        interaction.since ??= Date.now();
        return new Promise((resolve) => {
            this.pending.set(interaction.id, {
                interaction,
                resolve: (r, parts) => {
                    if (parts?.length) attached?.(parts);
                    resolve(r);
                },
                ...(attach ? { attach } : {}),
            });
            this.host.setState({ interactions: [...this.pendingList()] });
            if (!(interaction.kind === "question" && interaction.nonblocking)) this.host.setStatus("waiting");
            if (interaction.kind === "secret") return this.host.notify("question", `Asks you for ${interaction.name}`);
            if (interaction.kind === "signin") return this.host.notify("question", signInAsks(interaction));
            if (interaction.kind === "confirm") return this.host.notify("question", `${interaction.title}?`);
            const kind = interaction.kind;
            // A sub-agent's request says whose it is: the session's own agent didn't ask.
            const asker = kind === "permission" && interaction.agentLabel ? `Sub-agent "${interaction.agentLabel}" wants` : "Wants";
            // The heading's first letter only, and not a word in capitals (an MCP tool's "SQL query"): a name, a
            // key or what's typed in it stays as it's written.
            const h = interaction.kind === "permission" ? interaction.heading : "";
            const wants = /^\p{Lu}(?!\p{Lu})/u.test(h) ? h.charAt(0).toLowerCase() + h.slice(1) : h;
            this.host.notify(kind, kind === "permission" ? `${asker} to ${wants}` : kind === "question" ? interaction.question : "Plan ready for your review");
        });
    }

    private pendingList(): Interaction[] {
        // A request that blocks the agent (especially an approval) comes first.
        const later = (i: Interaction) => (i.kind === "question" && i.nonblocking ? 1 : 0);
        return [...this.pending.values()].map((p) => p.interaction).sort((a, b) => later(a) - later(b));
    }

    /** `far`: from a window on another machine than this one. */
    respond(interactionId: string, r: Wire<InteractionResponse> | undefined, far = false) {
        if (!r) throw new RpcError("response must be an object");
        const p = this.pending.get(interactionId);
        if (!p) throw new RpcError("That request was already answered or has expired.", "expired");
        const asked = p.interaction;
        if (asked.kind !== r.kind) throw new RpcError("The answer doesn't match the request.");
        const feedback = typeof r.feedback === "string" ? r.feedback : undefined;
        switch (asked.kind) {
            case "confirm":
                return this.settle(interactionId, { kind: "confirm", choice: r.choice === "yes" || (r.choice === "other" && asked.other) ? r.choice : "no" });
            // A step in a sign-in's card: the card stays until the sign-in itself is over.
            case "signin":
                try {
                    return this.signIns.act(interactionId, signInAction(r), far);
                } catch (e) {
                    throw new RpcError(e instanceof Error ? e.message : String(e), "invalid");
                }
            // A bad value stays in the card for the user to fix; the message never quotes it.
            case "secret": {
                if (r.value === undefined) return this.settle(interactionId, { kind: "secret" });
                const bad = secretValueError(r.value, asked.name);
                if (bad || typeof r.value !== "string") throw new RpcError(bad ?? "The value must be text.", "bad_secret");
                return this.settle(interactionId, { kind: "secret", value: r.value });
            }
            case "question": {
                const answers = Array.isArray(r.answers) ? r.answers.filter((a): a is string => typeof a === "string") : undefined;
                if (r.images === undefined && r.files === undefined) return this.settle(interactionId, { kind: "question", answers });
                // What's attached to an answer is checked (and what's saved, saved) before the card goes: a refusal stays in it.
                if (!p.attach) throw new RpcError("Nothing can be attached to this answer.");
                return this.settle(interactionId, { kind: "question", answers }, answerAttachments(r, fileSaver(this.host.cwd(), this.host.sessionId()), p.attach));
            }
            case "permission": {
                // Only what was offered: "always" isn't, for a dangerous command.
                const choice = asked.options.find((o) => o.id === r.choice)?.id;
                if (!choice) throw new RpcError("That isn't one of the choices offered.");
                return this.settle(interactionId, { kind: "permission", choice, feedback });
            }
            case "plan": {
                if (typeof r.approved !== "boolean") throw new RpcError("approved must be a boolean", "invalid");
                const mode = PERMISSION_MODES.find((m) => m === r.mode);
                // Null: a client that has none to choose.
                if (r.approved && r.mode !== undefined && r.mode !== null && !mode) throw new RpcError("Unknown mode", "invalid");
                return this.settle(interactionId, { kind: "plan", approved: r.approved, mode, feedback });
            }
        }
    }

    private settle(id: string, r: InteractionResponse | undefined, attached?: AttachedPart[]) {
        const p = this.pending.get(id);
        if (!p) return;
        this.pending.delete(id);
        const interactions = this.pendingList();
        this.host.setState({ interactions });
        const first = interactions[0];
        if (!first || (first.kind === "question" && first.nonblocking)) this.host.setStatus(this.host.busy() ? "running" : "idle");
        else this.host.changed();
        p.resolve(r, attached);
        // A question answered between turns (a plan handed off, say) may leave it idle.
        if (!this.pending.size) queueMicrotask(() => this.host.poke());
    }

    /** The sub-agent itself, or for a sub-agent's own, the one at the top it runs under (a delegated task, say). */
    private outermost(agentId: string): AgentRun | undefined {
        let a = this.host.tools.agent(agentId);
        for (let depth = 0; a?.parentId && depth < 8; depth++) a = this.host.tools.agent(a.parentId);
        return a;
    }

    /** Permission prompts of an agent CLI's background sub-agents (PermissionRequest.background), by interaction id. */
    private backgroundAsks = new Set<string>();

    /**
     * Answer what's pending with nothing. At a turn's end, a delegated task still running keeps asking: it outlives
     * the turn. `keepBackground` (a turn's end, Esc): so does an agent CLI's background sub-agent.
     */
    cancelInteractions(opts: { keepDelegated?: boolean; keepBackground?: boolean } = {}) {
        for (const [id, p] of [...this.pending]) {
            if (opts.keepBackground && this.backgroundAsks.has(id)) continue;
            // A sign-in's card goes when its sign-in does: one the turn waits on ends with the turn's own signal, and one left for the user stays.
            if (p.interaction.kind === "signin" && this.signIns.has(id)) continue;
            const agentId = p.interaction.kind === "permission" ? p.interaction.agentId : undefined;
            // A delegated task's own sub-agent asks for the task.
            const agent = agentId ? this.outermost(agentId) : undefined;
            if (opts.keepDelegated && agent?.taskId && (agent.status === "running" || agent.status === "waiting")) continue;
            this.settle(id, undefined);
        }
    }

    async askPermission(req: PermissionRequest): Promise<PermissionResponse> {
        const { tool, input, decision } = req;
        const choices = permissionChoices(tool, decision);
        // Where the rule is saved: a worktree made for a session shares its main checkout's (localFolderOf).
        const projectName = basename(localFolderOf(this.host.cwd()));
        const it: PermissionInteraction = {
            kind: "permission",
            id: this.host.newId(),
            toolId: req.callId,
            toolName: tool.name,
            category: tool.category as ToolCategoryId,
            title: req.title,
            heading: "Use a tool",
            options: [{ id: "yes", label: "Allow once" }],
            dangerous: decision.dangerous,
            reason: decision.reason ? redact(decision.reason) : undefined,
            classifierReason: req.classifierReason ? redact(req.classifierReason) : undefined,
            plain: req.summary ? redact(req.summary) : undefined,
            plainLabel: req.summary ? "AI summary" : undefined,
            agentLabel: req.agentLabel,
        };
        // A shell grant is commands or paths (shown as code); any other is in words ("browser actions").
        if (choices.session) it.options.push({ id: "session", label: isShellTool(tool.name) ? `Allow \`${choices.session}\` for the session` : `Allow ${choices.session} this session` });
        if (choices.acceptEdits) it.options.push({ id: "session-edits", label: "Allow all edits this session" });
        if (choices.always) it.options.push({ id: "always", ...alwaysWords(choices.always, projectName) });
        if (req.preview?.summary) it.summary = redact(req.preview.summary);
        if (isShellTool(tool.name)) {
            it.heading = tool.name === "Monitor" ? "Watch a command's output" : req.secrets?.length ? "Run a shell command with secrets" : "Run a shell command";
            it.command = redact(String(input.command ?? ""));
            if (input.description) it.description = redact(String(input.description));
            if (req.secrets?.length) it.secrets = [...req.secrets];
            if (decision.sandbox && Array.isArray(input.allowedHosts)) it.hosts = input.allowedHosts.map(String);
        } else if (tool.category === "edit") {
            const p = toolPath(tool.name, input) ?? "";
            const abs = p.startsWith("/") ? p : join(this.host.tools.cwd(), p);
            const exists = existsSync(abs);
            it.heading = tool.name === "Write" ? (exists ? "Overwrite a file" : "Create a file") : tool.name === "NotebookEdit" ? "Edit a notebook" : "Edit a file";
            it.path = displayPath(abs, this.host.cwd());
            const diff = req.preview?.diff;
            const shown = diff && fileDiff(it.path, diff.before === "" && !exists ? null : redact(diff.before), redact(diff.after));
            // Nothing that changes (a file written with what it already holds) leaves no empty diff in the card.
            if (shown && (shown.hunks.length || shown.note)) it.diff = shown;
            if (diff && !shown?.note && hidesChange(diff.before, diff.after)) it.reason = it.reason ? `${it.reason.replace(/\.$/, "")}. ${HIDDEN_CHANGE}` : HIDDEN_CHANGE;
        } else if (tool.category === "read") {
            it.heading = "Read outside the workspace";
            it.path = toolPath(tool.name, input) ?? "";
        } else if (tool.name === "WebFetch") {
            it.heading = "Fetch a web page";
            it.url = String(input.url ?? "");
            if (input.prompt) it.description = redact(String(input.prompt).slice(0, 300));
        } else if (SIMULATOR_TOOL_HEADINGS[tool.name]) {
            // What it does ("Start iPhone 17", "Tap e4 on the simulator") heads the prompt where the preview says.
            it.heading = req.preview?.summary ? redact(req.preview.summary) : SIMULATOR_TOOL_HEADINGS[tool.name]!;
        } else if (COMPUTER_TOOL_HEADINGS[tool.name]) {
            // What it does in which app ("Click button "Save" in Notes"), and a long text it types in full.
            it.heading = req.preview?.summary ? redact(req.preview.summary) : COMPUTER_TOOL_HEADINGS[tool.name]!;
            if (req.preview?.body) it.command = redact(req.preview.body);
        } else if (BROWSER_TOOL_HEADINGS[tool.name]) {
            it.heading = BROWSER_TOOL_HEADINGS[tool.name]!;
            if (tool.name === "BrowserNavigate") it.url = String(input.url ?? "");
            else if (tool.name === "BrowserAct") {
                // What it does to which element ("Click button "Save""), on the page it's on.
                if (req.preview?.summary) it.heading = redact(req.preview.summary);
                const page = req.preview?.body ? redact(req.preview.body).replace(/^https?:\/\//, "").replace(/\/$/, "") : "";
                it.where = page ? `In the browser · ${page}` : "In the browser";
            } else {
                if (req.preview?.body) it.command = redact(req.preview.body);
                if (req.preview?.summary && req.preview.summary !== it.heading) it.description = redact(req.preview.summary);
            }
        } else if (GIT_TOOL_HEADINGS[tool.name] ?? GITHUB_TOOL_HEADINGS[tool.name]) {
            it.heading = (GIT_TOOL_HEADINGS[tool.name] ?? GITHUB_TOOL_HEADINGS[tool.name])!;
            if (req.preview?.body) it.command = redact(req.preview.body);
            if (req.preview?.summary) it.description = redact(req.preview.summary);
        } else if (tool.name === "SendToSession" || tool.name === "StartSession") {
            // To which session ("Send a message to “Fix login”"), and all it's told, scrolling as a command does.
            it.heading = req.preview?.summary ? redact(req.preview.summary) : tool.name === "StartSession" ? "Start a session" : "Send a message to another session";
            if (req.preview?.body) it.command = redact(req.preview.body);
        } else if (tool.name === "Workflow") {
            // An agent CLI's workflow (Antigravity's run_workflow): the script it would run, as a command's card shows it.
            it.heading = "Run a workflow";
            const script = [input.Script, input.script, input.ScriptPath, input.scriptPath].find((v) => typeof v === "string" && v.trim());
            if (script) it.command = redact(String(script));
            const what = [input.Description, input.description].find((v) => typeof v === "string" && v.trim());
            if (what) it.description = redact(String(what));
        } else if (tool.category === "mcp") {
            // Its own name in words ("Create issue"), and the server it's from.
            const m = /^mcp__(.+?)__(.+)$/.exec(tool.name);
            const words = m ? m[2]!.replace(/[_-]+/g, " ").trim() : tool.name;
            it.heading = words.charAt(0).toUpperCase() + words.slice(1);
            if (m) it.where = `From ${m[1]}`;
            // Its arguments, when it has any (a CLI may not say them: Antigravity's asks don't).
            if (Object.keys(input).length) it.json = redact(JSON.stringify(input, null, 2)).slice(0, 6000);
        }
        it.options.push({ id: "no", label: "Deny" });
        // A sub-agent stopped while this was put together asks nothing.
        if (req.signal?.aborted) return { allow: false };
        if (req.callId && this.host.tools.has(req.callId)) this.host.tools.patch(req.callId, { status: "awaiting" });
        const asking = this.host.tools.asking(req);
        // A sub-agent's call: its row in that agent's view, which waits too.
        const subCall = asking && req.callId ? this.host.tools.agent(asking.id)?.blocks.find((b) => b.t === "tool" && b.id === req.callId) : undefined;
        const patchSubCall = (patch: Partial<ToolBlock>) => subCall && asking && this.host.tools.patch(subCall.id, patch, asking.id);
        if (asking) {
            it.agentId = asking.id;
            this.host.tools.patchAgent(asking.id, { status: "waiting", activity: "Waiting for approval" });
            patchSubCall({ status: "awaiting" });
        }
        // Withdrawn when its sub-agent is stopped.
        const withdraw = () => this.settle(it.id, undefined);
        req.signal?.addEventListener("abort", withdraw, { once: true });
        if (req.background) this.backgroundAsks.add(it.id);
        const answer = await this.interact(it).finally(() => {
            req.signal?.removeEventListener("abort", withdraw);
            this.backgroundAsks.delete(it.id);
        });
        if (asking && this.host.tools.agent(asking.id)?.status === "waiting") this.host.tools.patchAgent(asking.id, { status: "running", activity: req.title });
        const choice = answer?.kind === "permission" && !req.signal?.aborted ? answer.choice : "no";
        // Approved, it starts now: the time it shows running (a wait's countdown) doesn't count the time it waited for the answer.
        const after: Partial<ToolBlock> = req.signal?.aborted ? { status: "error", summary: "Interrupted" } : choice === "no" ? { status: "denied" } : { status: "running", startedAt: Date.now() };
        patchSubCall(after);
        if (req.signal?.aborted) return { allow: false };
        if (req.callId && this.host.tools.has(req.callId)) this.host.tools.patch(req.callId, after);
        if (choice !== "no") return permissionAnswer(choice, choices);
        const feedback = answer?.kind === "permission" ? answer.feedback?.trim() : undefined;
        return { allow: false, feedback: feedback || undefined, ...(answer ? {} : { unanswered: true }) };
    }

    async askQuestion(question: string, options: { label: string; description?: string }[], multi: boolean, work?: AbortSignal): Promise<string[] | undefined> {
        const r = await this.askQuestionAttaching(question, options, multi, undefined, work);
        return r?.answers.length ? r.answers : undefined;
    }

    /** `as`: what's attached to the answer comes with it, so; without it, nothing can be. */
    async askQuestionAttaching(question: string, options: { label: string; description?: string }[], multi: boolean, as?: AnswerAttach, work?: AbortSignal): Promise<{ answers: string[]; attached: AttachedPart[] } | undefined> {
        const id = this.host.newId();
        const waiting = () => {
            const p = this.pending.get(id);
            if (p?.interaction.kind !== "question") return;
            p.interaction = { ...p.interaction, nonblocking: false };
            this.host.setState({ interactions: this.pendingList() });
            this.host.setStatus("waiting");
        };
        work?.addEventListener("abort", waiting, { once: true });
        const toolId = work ? undefined : this.host.tools.running("AskUserQuestion");
        if (toolId) this.host.tools.patch(toolId, { status: "awaiting" });
        let attached: AttachedPart[] = [];
        const r = await this.interact(
            { kind: "question", id, ...(work && !work.aborted ? { nonblocking: true } : {}), toolId, question: redact(question), options: options.map((o) => ({ label: redact(o.label), description: o.description && redact(o.description) })), multi, ...(as ? { attach: true } : {}) },
            as,
            (parts) => (attached = parts),
        );
        work?.removeEventListener("abort", waiting);
        if (toolId) this.host.tools.patch(toolId, { status: "running" });
        const answers = r?.kind === "question" && Array.isArray(r.answers) ? r.answers.filter((a): a is string => typeof a === "string") : [];
        return answers.length || attached.length ? { answers, attached } : undefined;
    }

    /** The value goes straight back to the tool, which keeps it in the session's store: nothing here holds on to it. */
    async requestSecret(name: string, purpose: string, signal: AbortSignal): Promise<string | undefined> {
        const toolId = this.host.tools.running("RequestSecret") ?? this.host.tools.running(`mcp__${MCP_SERVER_NAME}__request_secret`);
        if (toolId) this.host.tools.patch(toolId, { status: "awaiting" });
        const id = this.host.newId();
        const withdraw = () => this.settle(id, undefined);
        signal.addEventListener("abort", withdraw, { once: true });
        try {
            const r = await this.interact({ kind: "secret", id, toolId, name, purpose: redact(purpose) });
            return r?.kind === "secret" ? r.value : undefined;
        } finally {
            signal.removeEventListener("abort", withdraw);
            if (toolId) this.host.tools.patch(toolId, { status: "running" });
        }
    }

    /** Before something that spends money or can't be taken back: the card, whatever the mode. Withdrawn with the turn, it's a no. */
    async confirm(req: ConfirmRequest, signal: AbortSignal): Promise<"yes" | "other" | "no"> {
        if (signal.aborted) return "no";
        const toolId = [...SERVER_TOOL_NAMES, ...SERVER_TOOL_NAMES.map((n) => `mcp__${MCP_SERVER_NAME}__${servedServerName(n)}`)].map((n) => this.host.tools.running(n)).find(Boolean);
        if (toolId) this.host.tools.patch(toolId, { status: "awaiting" });
        const id = this.host.newId();
        const withdraw = () => this.settle(id, undefined);
        signal.addEventListener("abort", withdraw, { once: true });
        try {
            const r = await this.interact({ kind: "confirm", id, toolId, title: redact(req.title), facts: req.facts?.map(([k, v]) => [redact(k), redact(v)]), commands: req.commands?.map(redact), yes: req.yes, other: req.other, no: req.no, danger: req.danger });
            return r?.kind === "confirm" ? r.choice : "no";
        } finally {
            signal.removeEventListener("abort", withdraw);
            if (toolId) this.host.tools.patch(toolId, { status: "running" });
        }
    }

    /** RequestSignIn: the card is the flow's, changed in place as the sign-in goes; this waits for what the model is told. */
    async requestSignIn(req: SignInRequest, signal: AbortSignal): Promise<SignInAnswer> {
        // The call itself where it's known (two in one reply are two rows); an agent CLI's call comes without its id.
        const own = req.callId && this.host.tools.has(req.callId) ? req.callId : undefined;
        const toolId = own ?? this.host.tools.running("RequestSignIn") ?? this.host.tools.running(`mcp__${MCP_SERVER_NAME}__request_sign_in`);
        // Its call waits on the user from when its own card is up (one it joins counts), not while Cavvy is still checking
        // whether it's signed in already: until then there's nothing for them to do.
        let over = false;
        try {
            return await this.signIns.request(req, signal, () => toolId && !over && this.host.tools.patch(toolId, { status: "awaiting" }));
        } finally {
            over = true;
            if (toolId) this.host.tools.patch(toolId, { status: "running" });
        }
    }

    /** A sign-in one of Cavvy's own features needs for this session: the same card, with no tool call behind it. */
    askSignIn(req: SignInRequest, then?: (signedIn: boolean) => void, how?: { unlessListed?: boolean }): Promise<"signed-in" | "later" | "cannot"> {
        return this.signIns.ask(req, then, how);
    }

    /** What a sign-in card's "Open in terminal" types into the new terminal: the command it shows, for the user to run. */
    signInTyped(interactionId: string): string | undefined {
        return this.signIns.typed(interactionId);
    }

    /** The user came back to a sign-in they'd put off. */
    reopenSignIn(watchId: string, far = false) {
        if (!this.signIns.reopen(watchId, far)) throw new RpcError("That sign-in is no longer waiting.", "not_found");
    }

    async approvePlan(plan: string): Promise<{ approved: boolean; mode?: PermissionMode; feedback?: string; handoff?: boolean; unanswered?: boolean }> {
        const toolId = this.host.tools.running("ExitPlanMode");
        if (toolId) this.host.tools.patch(toolId, { status: "awaiting" });
        const id = this.host.newId();
        // Kept in the session file, so it can still be saved or taken to a worktree once the card is gone.
        const text = this.host.storePlan(toolId ?? id, plan);
        const r = await this.interact({ kind: "plan", id, toolId, plan: text });
        if (toolId) this.host.tools.patch(toolId, { status: "running" });
        if (this.handoffs.delete(id)) {
            // Stop the source turn for every backend, and return queued input to the
            // composer instead of dispatching it in the original working directory.
            this.host.abort();
            return { approved: false, feedback: r?.kind === "plan" ? r.feedback : undefined, handoff: true };
        }
        if (r?.kind !== "plan") return { approved: false, unanswered: true };
        return { approved: r.approved, mode: r.mode, feedback: r.feedback };
    }

    /** Answer a waiting plan card without approving it: the plan is carried out elsewhere, so this turn stops, still in plan mode. */
    handOffPlan(interactionId: string, note: string): boolean {
        const p = this.pending.get(interactionId);
        if (p?.interaction.kind !== "plan") return false;
        this.handoffs.add(interactionId);
        this.settle(interactionId, { kind: "plan", approved: false, feedback: redact(note) });
        return true;
    }
}
