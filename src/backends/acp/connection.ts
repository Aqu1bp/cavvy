// One ACP agent process, spoken to over the Agent Client Protocol
// (agentclientprotocol.com): its session, its turns as CliEvents, and its
// permission requests through Cavvy's (SessionHost.permission).
//
// Cavvy offers it no file system or terminal: it uses its own tools, and asks
// before those that change something (the per-agent spawn makes it ask,
// src/backends/acp/agents.ts). Each ask goes through Cavvy's rules and mode.
// An agent whose own settings Cavvy can't override (Grok's) holds every tool
// call at a gate Cavvy registers instead (AcpAgent.gate), answered the same
// way. A change it makes without having asked, or without the gate (its own
// settings overrode the spawn's), stops the turn: the tripwire.
//
// An agent that runs as it does on its own (AcpAgent.ownAsks: Antigravity) is
// set to its own mode for Cavvy's, and what it asks about goes to the user with
// its own choices, Cavvy's rules deciding none of it (ownAsk).
//
// A prompt is a turn: it ends when session/prompt answers. One at a time. A
// message the user sends meanwhile to steer it joins it at its next step
// (steer): each agent's way (AcpAgent.interject), and the turn ends once every
// prompt it sent has answered.

import { randomUUID } from "crypto";
import { closeSync, constants, fstatSync, mkdirSync, openSync, readSync, writeFileSync } from "fs";
import { isAbsolute, join, resolve } from "path";
import { pathToFileURL } from "url";
import type { AgentEvent, TurnEndReason } from "../../agent/agent";
import { APP_NAME, APP_TITLE, APP_VERSION } from "../../config/paths";
import { stableStringify } from "../../permissions/classifier";
import { MODE_INFO, type PermissionMode } from "../../permissions/modes";
import type { PdfPart, Usage } from "../../providers/types";
import type { ToolDisplay } from "../../tools/types";
import type { AnsweredQuestion } from "../../server/protocol";
import { answeredDisplay } from "../../tools/meta-tools";
import { titleFor } from "../claude-code";
import { asWords, slashName } from "../../agent/command-text";
import { redact } from "../../util/redact";
import type { JsonLinesProcess } from "../cli";
import { servedToolArgs, servedToolName } from "../served-tools";
import type { AgentCliDef, CliCapabilities } from "../defs";
import { liveDebug } from "../live/debug";
import { PromptRefused, SessionUnavailable } from "../live/session";
import { ControlStopped, ControlTimeout, requestTiming } from "../live/requests";
import type { CliConnection, CliEventSink, LiveSettings, TurnInput } from "../live/types";
import type { BackendPermission, OrchestratorServer, PermissionAnswer, SessionHost, SteerMessage } from "../types";
import { askForm } from "../../mcp/elicitation";
import { CHANGES, gateDeadlineMs, type AcpAgent, type GateCall, type GateTool, type OwnTool, type PlanFile } from "./agents";
import { AcpError, AcpGone, AcpNotSent, AcpRpc, METHOD_NOT_FOUND } from "./rpc";

/** Antigravity and OpenCode name the missing session. Grok reports its missing session folder. */
function missingSession(e: unknown, provider: string, id: string): boolean {
    if (!(e instanceof AcpError)) return false;
    if (e.code === -32603) return provider === "grok" && (e.data as any)?.code === "FS_NOT_FOUND";
    return (e.code === -32002 || e.code === -32602) && /\bsession not found:\s*([^\s;)]+)/i.exec(errorText(e))?.[1] === id;
}

interface ConfigOption {
    id: string;
    category?: string;
    currentValue?: unknown;
    options?: unknown[];
}

/** A tool call as its updates have told it so far (the first may say little: OpenCode's has no input). */
interface ToolState {
    id: string;
    /** Its tool's own name, where its updates say it (Antigravity's `name`). */
    name?: string;
    kind?: string;
    title?: string;
    status?: string;
    rawInput?: Record<string, any>;
    locations?: { path: string }[];
    content?: any[];
    rawOutput?: any;
    _meta?: Record<string, any>;
    /** As its tool_start named it. */
    call?: { name: string; input: Record<string, unknown>; title: string; started: number };
    /** The tripwire has noted it already. */
    noted?: boolean;
    /** What the user answered its questions (AcpAgent.elicits, userAsks). */
    answered?: AnsweredQuestion[];
    /** How its row ends, whatever the agent says of the call: a plan's answer (AcpAgent.userAsks). */
    ends?: { isError: boolean; content: string };
}

interface Turn {
    ref: string;
    /** The step its last words or thinking were of (AcpAgent.stepIds). */
    stepId?: unknown;
    /** The response it was on has ended (it ran a tool, or said so): what it says next is another. */
    responded?: boolean;
    /** Times its agent said it's waiting to try again (AcpAgent.stalled). */
    retries?: number;
    /** The response broke off and it waits to ask for it again (or AcpAgent.retrying said so): what comes next is that one. */
    stalled?: { /** Until then (a time), what comes is still of the one that broke off. */ leftover: number };
    tools: Map<string, ToolState>;
    /** Tool calls of a response that broke off before they ran: whatever the agent still says of them. */
    dropped?: Set<string>;
    /** Tool calls the agent asked about, or Cavvy's gate answered. */
    asked: Set<string>;
    /**
     * Calls Cavvy's gate let go by its own decision (gateKey), as it checked them and in the mode it did: an ask
     * about the same call that follows, in that mode still, is answered yes.
     */
    gated: Map<string, Checked>;
    /** Permission requests still waiting for Cavvy's answer: they're answered cancelled if the turn stops. */
    waiting: Set<(outcome: Record<string, unknown>) => void>;
    /** session/cancel was sent. */
    cancelling?: boolean;
    /** Why the tripwire stopped it. */
    tripped?: string;
    /** Cavvy refused something it asked about (Grok ends its turn there, as cancelled). */
    refused?: boolean;
    /** The assistant message being said, and its id. */
    text: string;
    messageId?: string;
    /** The session's cost the agent last reported, in USD. */
    cost?: number;
    ended?: boolean;
    /** Its session/prompt calls not answered yet: its own, and those steering it. */
    open: number;
    /**
     * Their answers, and those of prompts the agent ran of its own for it (Interject.started). `group`: prompts the
     * agent folded into one run (OpenCode's), which answer alike.
     */
    answers: { r: any; group?: number }[];
    /** The last group of folded prompts begun. */
    group: number;
    /** The last group one of whose prompts answered: its run is over, so nothing sent after is folded into it. */
    closed?: number;
    /** Its own prompt answered: nothing more is taken to steer it. */
    answered?: boolean;
    /** Its own prompt's error, said once every other has answered. */
    failed?: unknown;
    /** Messages being taken to steer it and sent: it doesn't end before they've gone. */
    draining?: Promise<void>;
    /** Another drain was asked for while one ran. */
    again?: boolean;
    /** What waits for none of its calls to wait for an answer (AcpAgent.holdsPromptsWhileAsking). */
    unasked?: (() => void)[];
    /** Texts sent by the agent's own request (Interject), and when the last went. */
    interjected: string[];
    /**
     * Those it queued, with no sign yet it took them (it says nothing when it does: grok-1.0.70-steer-taken.jsonl).
     * `pending`: not answered yet. `after`: one of its tools ended since its answer, so its next step, once it speaks,
     * began with them, and `taken` once it has: guessed, where its record (Interject.record) can't say. `back`: handed
     * back (handBack).
     */
    untaken: { text: string; pending?: boolean; unconfirmed?: boolean; after?: boolean; taken?: boolean; back?: boolean; message?: SteerMessage }[];
    /**
     * Messages it has that its model may not have read (SteerSource.steersRead): the first response it begins after the
     * one they came in has them. `over`: that one is written, though calls of it may still come. `called`: one has
     * begun since, with none running (callBegins).
     */
    unread: { message: SteerMessage; from: SteerSource; over?: boolean; called?: boolean }[];
    /** The answer it's writing in this response, by its id ("": it gives none). */
    answering?: string;
    /** Where its record ended as the turn began, and its prompt's id (its answer's): what it took is read from there. */
    since?: number;
    promptId?: string;
    /** Positive evidence still counts if the record ends early. Null means the record couldn't be read. */
    decided?: { texts: string[]; ended: boolean } | null;
    deciding?: boolean;
    /** Those requests not answered yet: the turn doesn't end before they are. */
    acking: number;
    /** Once cancellation is confirmed, the CLI's record decides delivery instead of a missing acknowledgement. */
    interjectionWait?: AbortController;
    warnedUnconfirmed?: boolean;
    /** What the user said with a no, on its way to the agent as a message (ownAsk): the turn doesn't end before it's sent. */
    replies: number;
    /** Its session/prompt calls sent so far: the last is its own, where a new one ends the one running (AcpAgent.steerReplaces). */
    sent: number;
    /** Prompts the agent runs of its own for one of those (it came as the turn was ending): the turn waits for them. */
    own: Set<string>;
    /** Until then it waits for one to start, after its own prompt answered. */
    watchUntil?: number;
    /** The plan it left for the user to review (AcpAgent.planForReview). */
    plan?: PlanFile;
}

/**
 * A session's attachments as files of Cavvy's (AcpAgent.pdfAsLink), each linked in the prompt for the agent to read:
 * kept while the session is, so a conversation resumed in a new process can still read them.
 */
export interface AttachedFiles {
    /** Only the user's, made when the first is written. */
    dir: string;
    /** Each one written: the agent's read of one is the user's own attachment, so it's let go. */
    paths: Set<string>;
    count: number;
}

/** Where the turn running takes the messages to steer it with (the backend's turn sink, TurnSink.drainQueued). */
export interface SteerSource {
    /**
     * Messages queued to steer with, taken (and recorded) now; `live`: whether the turn can still take them.
     * `flush`: what the agent has said so far into the turn's record, before they're recorded after it.
     */
    drain(live: () => boolean, flush: () => void): Promise<SteerMessage[]>;
    /** Ones taken that never went (the turn was stopped first): saved for the next turn. */
    undelivered(messages: SteerMessage[]): void;
    /** The agent has them (TurnSink.steered). */
    steered(messages: SteerMessage[]): void;
    steersRead(messages: SteerMessage[]): void;
}

/** How a plan's row ends, by the user's answer to it. */
export function planAnswered(a: Awaited<ReturnType<SessionHost["approvePlan"]>>): { isError: boolean; content: string } {
    if (a.approved) return { isError: false, content: `The user approved the plan (permission mode: ${MODE_INFO[a.mode ?? "default"].label}).` };
    const feedback = a.feedback?.trim();
    return { isError: true, content: a.handoff ? "The user is carrying out this plan in another session instead." : feedback ? `The user wants changes to the plan:\n${feedback}` : "The user rejected the plan." };
}

const CANCELLED = { outcome: { outcome: "cancelled" } };

/** New sessions whose agent hasn't been given the instructions of Cavvy's tools (AcpAgent.readsInstructionsLate): its process can restart before it is. */
const uninstructed = new Set<string>();

/** Cavvy's words to the agent, not the user's. */
const note = (text: string) => `<system-reminder>\n${text}\n</system-reminder>`;

/** How long a stopped turn waits for the agent's record to say its prompt ended (Interject.record), looking this often. */
const RECORD_WAIT_MS = 1000;
const RECORD_POLL_MS = 20;
/** How long after the stderr line that says a response broke off (AcpAgent.stalled) its last words may still be read. */
const LEFTOVER_MS = 200;

/** What the gate (AcpAgent.gate) says to a call held while the turn is stopping. */
const TURN_STOPPED = "Turn stopped";

/** A gated call, by its session and id. */
const gateKey = (sessionId: string, id: string) => `${sessionId}\n${id}`;

/** A gated call as Cavvy checked it, and the mode it did in. */
type Checked = { toolName: string; input: Record<string, unknown>; mode: PermissionMode };

/** A gated call's answer. `decided`: by Cavvy's rules (not auto mode letting it go), as `checked`. */
type GateDecision = { allow: true; decided: boolean; checked?: Checked } | { allow: false; reason: string; stop?: boolean; late?: boolean };

export class AcpConnection implements CliConnection {
    caps: CliCapabilities;
    readonly done: Promise<void>;
    private rpc: AcpRpc;
    private init: Record<string, any> = {};
    private sessionId?: string;
    private config: ConfigOption[] = [];
    /** The models the session says it has (session/new's `models`), for session/set_model when there's no model option. */
    private models?: { currentModelId?: string; availableModels?: any[] };
    /** Its session mode (session/set_mode), as it last said or was set; unknown until then. */
    private modeId?: string;
    /** The `_meta` the session was opened with (AcpAgent.sessionMeta), as JSON. */
    private opened = "";
    /** The prompts it said ended (Grok's _meta.promptId): their updates still to come aren't the next turn's. */
    private endedPrompts: string[] = [];
    /** Updates are its history, replayed by session/load: not this turn's. */
    private replaying = false;
    private turn?: Turn;
    /** The session's cost when the current turn started (USD); unknown for a resumed session until a turn reports it. */
    private costSoFar?: number;
    private context?: { used?: number; size?: number };
    /** Its subagents' sessions (AcpGate.subagent): what their gated calls are labelled. */
    private children = new Map<string, string>();
    /** The session modes it lists (AcpAgent.sessionModes); unknown until a session is open. */
    private modesListed?: string[];
    /** What to tell the user with the next turn (a mode its session doesn't have), once. */
    private noticeNext?: string;
    /** The plan the last turn left for the user to review (takePlan). */
    private planLeft?: PlanFile & { ref: string };
    /** Its own commands and skills (AcpAgent.listsCommands), as it last listed them, and as last reported. */
    private commands?: string[];
    private commandsReported?: string;
    /** The model Cavvy last set, as Cavvy names it: the session may say it otherwise (Antigravity's base id). */
    private modelSet?: string;
    /** Its process went. */
    private gone = false;

    constructor(
        readonly proc: JsonLinesProcess,
        private events: CliEventSink,
        private host: SessionHost,
        private def: AgentCliDef,
        private agent: AcpAgent,
        private cwd: string,
        /** The turn running's, set by the backend with each. */
        private steering: () => SteerSource | undefined = () => undefined,
        /** Cavvy's MCP server for the session's turns (its worktree tools), if it has one. */
        private orchestrator: () => OrchestratorServer | undefined = () => undefined,
        /** The session's attachments as files (AcpAgent.pdfAsLink): the backend's, kept with the session. */
        private files: () => AttachedFiles | undefined = () => undefined,
    ) {
        this.caps = { ...def.caps };
        this.rpc = new AcpRpc(proc, (m, p) => this.onNotification(m, p), (m, p) => this.onRequest(m, p));
        this.done = this.rpc.done.then(() => this.lost());
        // An error it waits out without a word over ACP (OpenCode's refusals): the turn says why it's waiting.
        if (agent.stalled) {
            proc.onStderrLine = (line) => {
                const turn = this.turn;
                if (!turn || turn.ended || !this.sessionId) return;
                const why = agent.stalled!(line, this.sessionId);
                if (!why) return;
                this.brokeOff(turn, why, (turn.retries = (turn.retries ?? 0) + 1), Date.now() + LEFTOVER_MS);
            };
        }
    }

    /** initialize: no file system or terminal offered. */
    async initialize(): Promise<Record<string, any>> {
        const r = await this.rpc.request("initialize", {
            protocolVersion: 1,
            // Forms, for an agent that asks its own questions with them (AcpAgent.elicits).
            clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false, ...(this.agent.elicits ? { elicitation: { form: {} } } : {}) },
            clientInfo: { name: APP_TITLE.toLowerCase(), title: APP_TITLE, version: APP_VERSION },
        });
        if (r?.protocolVersion !== 1) throw new Error(`${this.def.name} speaks ACP version ${String(r?.protocolVersion)}, not 1`);
        this.init = r;
        this.caps.images = Boolean(r.agentCapabilities?.promptCapabilities?.image);
        this.caps.fork = Boolean(r.agentCapabilities?.sessionCapabilities?.fork);
        return r;
    }

    async open(o: { resumeId?: string; fork?: boolean; settings: LiveSettings }): Promise<{ sessionId: string }> {
        const meta = this.agent.sessionMeta?.(o.settings.mode);
        const params = { cwd: this.cwd, mcpServers: this.mcpServers(), ...(meta ? { _meta: meta } : {}) };
        this.opened = JSON.stringify(meta ?? null);
        if (o.resumeId) {
            const can = this.init.agentCapabilities ?? {};
            const session = { ...params, sessionId: o.resumeId };
            const why = `Couldn't ${o.fork ? "fork" : "resume"} the ${this.def.name} session`;
            if (o.fork && !this.caps.fork) throw new SessionUnavailable(`${why}: native forks aren't supported`, true);
            if (this.agent.keepsFolder && can.sessionCapabilities?.list && !(await this.listed(o.resumeId))) {
                throw new SessionUnavailable(`${why}: it isn't in this folder`);
            }
            let r: any;
            try {
                if (o.fork) {
                    this.replaying = true;
                    r = await this.rpc.request("session/fork", session);
                    if (typeof r?.sessionId !== "string" || !r.sessionId.trim() || r.sessionId.trim() === o.resumeId) throw new Error("the CLI didn't return a separate session");
                    this.sessionId = r.sessionId;
                } else {
                    // Resume skips the history. Antigravity 1.5.31 explicitly asks for load when it can't read
                    // the session, even for a missing id. Only load then tells us whether the id is gone.
                    let load = !can.sessionCapabilities?.resume;
                    if (!load) {
                        try {
                            r = await this.rpc.request("session/resume", session);
                        } catch (e) {
                            if (!(e instanceof AcpError && can.loadSession && (e.code === METHOD_NOT_FOUND || /load it with session\/load/i.test(e.message)))) throw e;
                            load = true;
                        }
                    }
                    if (load) {
                        if (!can.loadSession) throw new SessionUnavailable(`${why}: this CLI can't resume sessions`);
                        this.replaying = true;
                        r = await this.rpc.request("session/load", session);
                    }
                    this.sessionId = o.resumeId;
                }
            } catch (e) {
                if (e instanceof SessionUnavailable) throw e;
                const error = `${why}: ${errorText(e)}`;
                if (missingSession(e, this.def.id, o.resumeId)) throw new SessionUnavailable(error);
                if (o.fork && e instanceof AcpError && e.code === METHOD_NOT_FOUND) throw new SessionUnavailable(error, true);
                if (e instanceof AcpError && e.code === -32000) throw new Error(this.failure(e));
                throw new Error(error);
            } finally {
                this.replaying = false;
            }
            this.noteSession(r);
        } else {
            // Signed out, Grok answers -32000 Authentication required here (grok-1.0.70-signed-out.jsonl).
            const r = await this.rpc.request("session/new", params).catch((e) => {
                throw e instanceof AcpGone ? e : new Error(this.failure(e));
            });
            if (typeof r?.sessionId !== "string" || !r.sessionId) throw new Error(`${this.def.name} didn't start a session`);
            this.sessionId = r.sessionId;
            if (this.agent.readsInstructionsLate && this.orchestrator()) uninstructed.add(r.sessionId);
            this.costSoFar = 0;
            this.noteSession(r);
        }
        await this.apply(o.settings);
        return { sessionId: this.sessionId! };
    }

    /** A PDF as a file of Cavvy's, linked (AcpAgent.pdfAsLink): the agent reads it with its own tool. */
    private linkFile(d: PdfPart): Record<string, unknown> | undefined {
        const files = this.files();
        if (!files) return undefined;
        mkdirSync(files.dir, { recursive: true, mode: 0o700 });
        const name = (d.name.split(/[\\/]/).pop() ?? "").replace(/[^\w.-]+/g, "_").replace(/^\.+/, "").slice(-80) || "document.pdf";
        const path = join(files.dir, `${++files.count}-${name.endsWith(".pdf") ? name : `${name}.pdf`}`);
        writeFileSync(path, Buffer.from(d.data, "base64"), { mode: 0o600 });
        files.paths.add(path);
        return { type: "resource_link", uri: pathToFileURL(path).href, name: d.name, mimeType: "application/pdf" };
    }

    /** Its own commands and skills as it lists them (AcpAgent.listsCommands). */
    private noteCommands(list: unknown) {
        if (!this.agent.listsCommands || !Array.isArray(list)) return;
        this.commands = [...new Set(list.map((c: any) => c?.name).filter((n: unknown): n is string => typeof n === "string" && /^[\w:.-]+$/.test(n)))].sort();
        if (this.turn && !this.turn.ended) this.reportCommands();
    }

    /** Its own commands and skills, to Cavvy's menus (AcpAgent.listsCommands): when they changed since last said. */
    private reportCommands() {
        if (!this.agent.listsCommands || !this.commands || !this.turn) return;
        const said = JSON.stringify(this.commands);
        if (said === this.commandsReported) return;
        this.commandsReported = said;
        this.emit({ type: "cli_commands", provider: this.def.id, names: this.commands });
    }

    /** Only a complete listing establishes absence. A failed check mustn't open a session in the wrong folder. */
    private async listed(sessionId: string): Promise<boolean> {
        let cursor: string | undefined;
        const seen = new Set<string>();
        const until = Date.now() + requestTiming.controlMs;
        while (Date.now() < until) {
            const r = await this.rpc.request("session/list", { cwd: this.cwd, ...(cursor ? { cursor } : {}) });
            if (!Array.isArray(r?.sessions)) break;
            if (r.sessions.some((s: any) => s?.sessionId === sessionId)) return true;
            if (r.sessions.some((s: any) => typeof s?.sessionId !== "string" || !s.sessionId.trim())) break;
            if (r.nextCursor == null || r.nextCursor === "") return false;
            if (typeof r.nextCursor !== "string" || seen.has(r.nextCursor)) break;
            seen.add(r.nextCursor);
            cursor = r.nextCursor;
        }
        throw new Error(`Couldn't check which folder the ${this.def.name} session belongs to`);
    }

    /** Cavvy's MCP server, to an agent that takes one over HTTP (ACP's mcpCapabilities, or AcpAgent.mcpHttp). */
    private mcpServers(): unknown[] {
        const o = this.orchestrator();
        if (!o || !(this.init.agentCapabilities?.mcpCapabilities?.http || this.agent.mcpHttp)) return [];
        return [{ type: "http", name: o.name, url: o.url, headers: [{ name: "Authorization", value: o.authorization }] }];
    }

    private noteSession(r: any) {
        if (Array.isArray(r?.configOptions)) this.config = r.configOptions;
        if (r?.models && typeof r.models === "object") this.models = r.models;
        this.modeId = typeof r?.modes?.currentModeId === "string" ? r.modes.currentModeId : undefined;
        const listed = Array.isArray(r?.modes?.availableModes) ? r.modes.availableModes.map((m: any) => m?.id).filter((id: unknown): id is string => typeof id === "string") : undefined;
        this.modesListed = listed?.length ? listed : undefined;
    }

    async prompt(input: TurnInput): Promise<{ ref: string }> {
        if (!this.sessionId) throw new PromptRefused(`${this.def.name} has no session open`);
        if (this.turn && !this.turn.ended) throw new PromptRefused(`${this.def.name} is still finishing its last turn. Try again in a moment.`);
        const turn: Turn = { ref: randomUUID(), tools: new Map(), asked: new Set(), gated: new Map(), waiting: new Set(), text: "", open: 0, answers: [], group: 0, interjected: [], untaken: [], unread: [], acking: 0, replies: 0, sent: 0, own: new Set() };
        this.turn = turn;
        try {
            turn.since = this.agent.interject?.record?.size(this.sessionId);
        } catch (e) {
            liveDebug("acp", "steer record unread", { error: errorText(e) });
        }
        if (input.images.length && !this.caps.images) this.emit({ type: "notice", level: "warn", message: `${this.def.name} doesn't take images, so ${input.images.length === 1 ? "the image wasn't" : "the images weren't"} sent.` });
        if (this.noticeNext) this.emit({ type: "notice", level: "warn", message: this.noticeNext });
        this.noticeNext = undefined;
        this.reportCommands();
        let sent: boolean;
        try {
            sent = await this.send(turn, input, true);
        } catch (e) {
            // An attachment it couldn't write (AcpAgent.pdfAsLink): nothing went.
            sent = false;
            turn.failed = e;
        }
        if (!sent) {
            turn.ended = true;
            if (this.turn === turn) this.turn = undefined;
            throw new PromptRefused(turn.failed !== undefined ? `Couldn't attach the files: ${errorText(turn.failed)}` : `${this.def.name} had stopped before the prompt reached it`);
        }
        liveDebug("acp", "prompt", { ref: turn.ref, images: input.images.length });
        // One queued to steer with before the turn was under way goes now.
        this.steerQueued();
        return { ref: turn.ref };
    }

    /** A session/prompt of the turn's: its own, or one steering it. Whether it reached the agent. */
    private async send(turn: Turn, input: Pick<TurnInput, "text" | "images" | "documents">, own: boolean): Promise<boolean> {
        // Only one that lists its commands is sent any: to the others a message that starts with a path is words.
        const text = this.agent.listsCommands ? input.text : asWords(input.text);
        // Not with a command of its own, which has to come first: with the prompt after.
        const instructions = uninstructed.has(this.sessionId!) && !slashName(text) ? this.orchestrator()?.instructions : undefined;
        const blocks: Record<string, unknown>[] = [{ type: "text", text: instructions ? `${note(instructions)}\n\n${text}` : text }];
        if (input.images.length && this.caps.images) for (const i of input.images) blocks.push({ type: "image", mimeType: i.mediaType, data: i.data });
        for (const d of input.documents ?? []) {
            const link = this.agent.pdfAsLink ? this.linkFile(d) : undefined;
            if (link) blocks.push(link);
        }
        // Sent while another of the turn's runs, it's folded into that one (an agent that steers by Interject queues it).
        const group = this.agent.interject ? undefined : turn.open > 0 && turn.closed !== turn.group ? turn.group : ++turn.group;
        const { sent, result } = this.rpc.call("session/prompt", { sessionId: this.sessionId, prompt: blocks });
        if (instructions) {
            const session = this.sessionId!;
            uninstructed.delete(session);
            void sent.then((ok) => ok || uninstructed.add(session));
        }
        turn.open++;
        const n = ++turn.sent;
        // Its own: the turn's first, or the last sent, where one sent ends the one running (and so is running again).
        const mine = () => (this.agent.steerReplaces ? n === turn.sent : own);
        if (this.agent.steerReplaces) turn.answered = false;
        result.then(
            (r) => this.answer(turn, r, mine(), group),
            (e) => this.answerFailed(turn, e, mine()),
        );
        return sent;
    }

    /**
     * A message joining the running turn at its next step: by the agent's own request (Grok's _x.ai/interject, text
     * only), or as a second session/prompt that the agent folds into the running one (OpenCode). True once the agent
     * has it; false when the turn can't take it now (ended, stopped, or its prompt answered).
     */
    async steer(ref: string, input: TurnInput, message?: SteerMessage): Promise<boolean> {
        const turn = this.turn;
        if (!turn || turn.ref !== ref || !this.steerable(turn)) return false;
        const how = this.agent.interject;
        if (!how) return this.send(turn, input, false);
        if (input.images.length || input.documents?.length) return false;
        const { method, params } = how.request(this.sessionId!, input.text);
        turn.interjected.push(input.text);
        turn.acking++;
        // The message as taken (`message`, when it came from the queue): handed back as it is, so it's known as the same one.
        const entry: Turn["untaken"][number] = { text: input.text, pending: true, message };
        turn.untaken.push(entry);
        try {
            const wait = (turn.interjectionWait ??= new AbortController());
            const r = await this.rpc.request(method, params, wait.signal);
            liveDebug("acp", "interject", { ref, status: r?.status });
            // Queued: a tool that ends from now on ends before its next step, which takes it.
            entry.pending = false;
            return true;
        } catch (e) {
            if (e instanceof ControlTimeout || e instanceof AcpGone || e instanceof ControlStopped) {
                // A queued interjection may already be in a model call. Keep it for the stop's record check,
                // never resend it solely because the acknowledgement went missing.
                entry.pending = false;
                entry.unconfirmed = true;
                if (!entry.back && !(e instanceof ControlStopped)) this.warnUnconfirmed(turn);
                return true;
            }
            liveDebug("acp", "interject refused", { ref, error: errorText(e) });
            turn.interjected.splice(turn.interjected.lastIndexOf(input.text), 1);
            if (turn.untaken.includes(entry)) turn.untaken.splice(turn.untaken.indexOf(entry), 1);
            // Handed back already: not again as one that never went.
            return Boolean(entry.back);
        } finally {
            turn.acking--;
            // Taken once its prompt had answered: it may yet run as a prompt of its own, watched for from now.
            if (turn.answered) this.watchOwn(turn);
            this.settleTurn(turn);
        }
    }

    private warnUnconfirmed(turn: Turn) {
        if (turn.warnedUnconfirmed) return;
        turn.warnedUnconfirmed = true;
        this.emit({ type: "notice", level: "warn", message: `${this.def.name} didn't confirm your steering message. Resend it if it was missed.` });
    }

    /** Whether a message can still join the turn: it runs, isn't being stopped, and its prompt hasn't answered. */
    private steerable(turn: Turn): boolean {
        return this.caps.steering !== "none" && this.turn === turn && !turn.ended && !turn.cancelling && !turn.tripped && !turn.answered;
    }

    /**
     * Messages queued to steer the running turn: taken and sent now (TurnSink.onQueued), each recorded as it's
     * taken. One with attachments is the queue's until the agent has it (SteerMessage.settle).
     */
    steerQueued() {
        const turn = this.turn;
        if (turn && this.steering() && this.steerable(turn) && !this.asking(turn)) void this.drain(turn);
    }

    /**
     * One of the turn's calls waits for an answer, so the agent refuses a prompt now (AcpAgent.holdsPromptsWhileAsking):
     * its status says so (pending), or Cavvy hasn't answered an ask yet.
     */
    private asking(turn: Turn): boolean {
        if (!this.agent.holdsPromptsWhileAsking || turn.ended) return false;
        return turn.waiting.size > 0 || [...turn.tools.values()].some((t) => t.status === "pending");
    }

    /** Once none of the turn's calls waits for an answer (or the turn has ended). */
    private unasked(turn: Turn): Promise<void> {
        if (!this.asking(turn)) return Promise.resolve();
        return new Promise((r) => (turn.unasked ??= []).push(r));
    }

    /** Nothing waits for an answer any more: what waited for that goes on, and what was queued to steer with goes. */
    private askingEnded(turn: Turn) {
        if (!this.agent.holdsPromptsWhileAsking || this.asking(turn)) return;
        for (const r of turn.unasked?.splice(0) ?? []) r();
        // Not before the words of a no on their way (they answer what it asked): those send what's queued after them.
        if (!turn.replies) this.steerQueued();
    }

    private drain(turn: Turn): Promise<void> {
        if (turn.draining) {
            turn.again = true;
            return turn.draining;
        }
        // The turn's, kept: its run may be over by the time what was taken is known not to have gone.
        const source = this.steering();
        if (!source) return Promise.resolve();
        turn.draining = (async () => {
            const unsent: SteerMessage[] = [];
            try {
                do {
                    turn.again = false;
                    // What it said so far goes before them, unless it broke off there: it says that again (startsOver). Not
                    // where the message replaces the prompt: it may never say it again.
                    const taken = await source.drain(() => this.steerable(turn), () => (!turn.stalled || this.agent.steerReplaces) && this.flushText(turn));
                    for (const m of taken) {
                        // One whose attachment couldn't be written didn't go: handed back as one that didn't.
                        const sent = await this.deliver(turn, m).catch((e) => {
                            liveDebug("acp", "steer not sent", { ref: turn.ref, error: errorText(e) });
                            return false as const;
                        });
                        // Told before its attachments settle: what the agent does meanwhile says when it's read.
                        if (sent && !turn.ended && !turn.untaken.some((x) => x.message === m && x.unconfirmed)) {
                            // As a prompt of its own, whatever comes next has it.
                            const own = sent === "own";
                            turn.unread.push({ message: m, from: source, over: own, called: own });
                            source.steered([m]);
                        }
                        if (m.settle) await m.settle(Boolean(sent));
                        else if (!sent) unsent.push(m);
                    }
                } while (turn.again && this.steerable(turn));
            } catch (e) {
                liveDebug("acp", "steer failed", { ref: turn.ref, error: errorText(e) });
            } finally {
                turn.draining = undefined;
                // Taken, and recorded, but never sent (stopped first): they go with the next turn.
                if (unsent.length) source.undelivered(unsent);
                this.settleTurn(turn);
            }
        })();
        return turn.draining;
    }

    /**
     * A message taken to steer with, sent. Its prompt having answered meanwhile (the turn was ending), it goes as a
     * prompt of its own that the turn waits for, never into the next turn's: it's recorded in this one already.
     */
    private async deliver(turn: Turn, m: SteerMessage): Promise<"joined" | "own" | false> {
        const input = { text: m.text, images: m.images, documents: m.documents };
        // Refused while it waits for an answer: it goes once it has the answer.
        await this.unasked(turn);
        if (this.steerable(turn)) return (await this.steer(turn.ref, input, m)) && "joined";
        if (this.turn !== turn || turn.ended || turn.cancelling || turn.tripped || turn.failed !== undefined) return false;
        liveDebug("acp", "steer after the prompt answered: a prompt of its own", { ref: turn.ref });
        const sent = await this.send(turn, input, false);
        // Where it's the turn's own prompt now (AcpAgent.steerReplaces), it can be steered again: what was queued meanwhile goes.
        if (sent && this.agent.steerReplaces) this.steerQueued();
        return sent && "own";
    }

    async interrupt(ref: string): Promise<void> {
        const turn = this.turn;
        if (!turn || turn.ref !== ref || turn.ended) return;
        await this.cancel(turn);
    }

    /** The session ends the turn itself: what it said so far, and the tools it started, go into it now. */
    settle(ref: string) {
        const turn = this.turn;
        if (!turn || turn.ref !== ref || turn.ended) return;
        this.flushText(turn);
        for (const t of [...turn.tools.values()]) if (t.call) this.endTool(turn, t, true, "Cancelled: the turn ended before it finished.");
        // Stopped, and its steering ends with it: before its answer comes.
        this.handBackNow(turn);
    }

    /**
     * Handed back as its record says so far, the rest as guessed: the turn can't wait for it to say its prompt ended
     * (ended here first, or its process went). One it records later is handed back too, and so sent twice.
     */
    private handBackNow(turn: Turn) {
        const r = this.agent.interject?.record && turn.untaken.length ? this.recorded(turn, turn.promptId) : null;
        turn.deciding = false;
        this.handBack(turn, r);
    }

    /**
     * Stopped, it drops what it hadn't taken (grok-1.0.70-steer-taken.jsonl): recorded as sent already, those it
     * didn't (Turn.untaken, answered or not) go with the next turn, once, as one taken that never went does. Those its
     * record says it took (by text, each once) don't. The rest go when it says all it took (`ended`). With an
     * incomplete record, only an acknowledged steer can use the agent's later steps as evidence.
     */
    private handBack(turn: Turn, record?: Turn["decided"]) {
        const left = record?.texts.map((t) => t.trim()) ?? [];
        const back = turn.untaken.splice(0).filter((x) => {
            const i = left.indexOf(x.text.trim());
            if (i >= 0) left.splice(i, 1);
            else if (x.unconfirmed && !record?.ended) this.warnUnconfirmed(turn);
            return i < 0 && (record?.ended || (!x.unconfirmed && !x.taken));
        });
        for (const x of back) x.back = true;
        if (back.length) this.steering()?.undelivered(back.map(({ text, message }) => message ?? { text, images: [], documents: [] }));
    }

    /** What its record says it took in the turn's prompt `promptId` (Interject.record), and if it says that ended. Null: unread. */
    private recorded(turn: Turn, promptId?: string): { texts: string[]; ended: boolean } | null {
        try {
            if (turn.since === undefined) throw new Error("no record as the turn began");
            return this.agent.interject!.record!.taken(this.sessionId!, turn.since, promptId);
        } catch (e) {
            liveDebug("acp", "steer record unread: what it took is guessed", { ref: turn.ref, error: errorText(e) });
            return null;
        }
    }

    /** Stopped: its record, once it says the turn's prompt ended (RECORD_WAIT_MS at most), says what it took. Then the turn ends. */
    private async decide(turn: Turn) {
        turn.deciding = true;
        const until = Date.now() + RECORD_WAIT_MS;
        let r = this.recorded(turn, turn.promptId);
        while (turn.promptId && r && !r.ended && Date.now() < until) {
            await Bun.sleep(RECORD_POLL_MS);
            // Handed back meanwhile (handBackNow): the turn was ended here, or its process went.
            if (!turn.deciding) return this.gone ? undefined : this.settleTurn(turn);
            const next = this.recorded(turn, turn.promptId);
            if (!next) break;
            r = next;
        }
        if (r && !r.ended) liveDebug("acp", "steer record: its prompt's end not there in time, what it took is guessed", { ref: turn.ref });
        if (!turn.promptId) liveDebug("acp", "steer record: no prompt id, what it took is guessed", { ref: turn.ref });
        turn.decided = r;
        turn.deciding = false;
        this.settleTurn(turn);
    }

    /** session/cancel: what waits for a permission answer is answered cancelled, as ACP asks. */
    private async cancel(turn: Turn) {
        if (turn.cancelling) return;
        turn.cancelling = true;
        for (const w of [...turn.waiting]) w(CANCELLED);
        await this.rpc.notify("session/cancel", { sessionId: this.sessionId });
        // Waiting only for a steer that came too late to start (Interject.started): it won't now.
        this.settleTurn(turn);
    }

    async apply(s: Partial<LiveSettings>): Promise<"applied" | "restart"> {
        // A mode its session must be opened with (Grok's auto): a new process resumes the session with it.
        if (s.mode !== undefined && this.agent.sessionMeta && JSON.stringify(this.agent.sessionMeta(s.mode) ?? null) !== this.opened) return "restart";
        const model = s.model?.id;
        if (model && model !== "default" && model !== this.currentModel()) await this.setModel(model);
        if (!this.agent.effortInModel && (s.effort !== undefined || model)) await this.setEffort(s.effort);
        if (s.mode !== undefined && this.agent.sessionModes) await this.setOwnMode(s.mode);
        const plan = this.agent.planMode;
        if (s.mode !== undefined && plan) {
            const want = s.mode === "plan" ? plan.plan : plan.normal;
            if (plan.configId !== undefined) {
                const opt = this.config.find((c) => c.id === plan.configId);
                if (opt && opt.currentValue !== want) await this.setOption(opt.id, want);
            } else if (this.modeId !== want) {
                await this.rpc.request("session/set_mode", { sessionId: this.sessionId, modeId: want }).catch(said);
                this.modeId = want;
            }
        }
        return "applied";
    }

    /** It leaves its plan mode itself once a plan is approved: with Plan picked again, it's set again. */
    inMode(mode: PermissionMode): boolean {
        const plan = this.agent.planMode;
        if (mode !== "plan" || !plan) return true;
        const at = plan.configId === undefined ? this.modeId : this.config.find((c) => c.id === plan.configId)?.currentValue;
        return at === undefined || at === plan.plan;
    }

    /**
     * In auto, with the agent's own reviewer on: its session was opened with it (AcpAgent.sessionMeta). Into auto during
     * a turn (a plan approved so), the reviewer comes with the next turn, and Cavvy decides the rest of this one.
     */
    private reviewing(): boolean {
        return this.host.mode() === "auto" && JSON.stringify(this.agent.sessionMeta?.("auto") ?? null) === this.opened;
    }

    /** How Cavvy decides what an agent with a gate does in auto: what its reviewer leaves to the user, or without one yet, as Accept edits. */
    private inAuto(): Pick<BackendPermission, "ownMode" | "asMode"> {
        if (!this.agent.gate || this.host.mode() !== "auto") return {};
        return this.reviewing() ? { ownMode: true } : { asMode: "acceptEdits" };
    }

    /**
     * Its own mode for Cavvy's (AcpAgent.sessionModes), from its next prompt. One its session doesn't list
     * runs as Manual's, and the user is told with the next turn.
     */
    private async setOwnMode(mode: PermissionMode) {
        const own = this.agent.sessionModes!;
        let want = own[mode];
        if (this.modesListed && !this.modesListed.includes(want)) {
            this.noticeNext = `${this.def.name} has no ${MODE_INFO[mode].label} here. Using ${MODE_INFO.default.label}.`;
            want = own.default;
        }
        if (this.modeId === want) return;
        await this.rpc.request("session/set_mode", { sessionId: this.sessionId, modeId: want }).catch(said);
        this.modeId = want;
    }

    private currentModel(): string | undefined {
        if (this.modelSet) return this.modelSet;
        const opt = this.config.find((c) => c.category === "model");
        return typeof opt?.currentValue === "string" ? opt.currentValue : this.models?.currentModelId;
    }

    /** By its model option (a bare string value), or session/set_model where there's none. */
    private async setModel(id: string) {
        const opt = this.config.find((c) => c.category === "model");
        if (opt) await this.setOption(opt.id, id);
        else if (this.models) {
            await this.rpc.request("session/set_model", { sessionId: this.sessionId, modelId: id }).catch(said);
            this.models = { ...this.models, currentModelId: id };
        }
        // A session opened with no connection comes without its models (Antigravity).
        else throw new Error(`${this.def.name} couldn't get its models. Check your connection, then send again.`);
        this.modelSet = id;
    }

    /** Through the model's effort option (category thought_level), when it has one with this level; otherwise left as it is. */
    private async setEffort(effort: string | undefined) {
        const opt = this.config.find((c) => c.category === "thought_level");
        if (!effort || !opt || opt.currentValue === effort || !optionValues(opt).includes(effort)) return;
        await this.setOption(opt.id, effort);
    }

    private async setOption(configId: string, value: string) {
        const r = await this.rpc.request("session/set_config_option", { sessionId: this.sessionId, configId, value }).catch(said);
        if (Array.isArray(r?.configOptions)) this.config = r.configOptions;
        else for (const c of this.config) if (c.id === configId) c.currentValue = value;
    }

    /** Close its stdin: it finishes and exits (the session then stops the process). */
    async close(): Promise<void> {
        this.proc.end();
    }

    private emit(event: AgentEvent) {
        this.events({ t: "turn_event", ...(this.turn ? { ref: this.turn.ref } : {}), event });
    }

    /** The response its model was writing is whole (what it says next is another's), but maybe for its calls. */
    private responseOver(turn: Turn) {
        turn.answering = undefined;
        for (const x of turn.unread) x.over = true;
    }

    /** Its model writes a response begun after the one a message came in: it has read that message. */
    private responseBegun(turn: Turn, read: (x: Turn["unread"][number]) => unknown = (x) => x.over) {
        const has = turn.unread.filter(read);
        if (!has.length) return;
        turn.unread = turn.unread.filter((x) => !has.includes(x));
        for (const x of has) x.from.steersRead([x.message]);
    }

    /**
     * It writes an answer (its id, "" without one), or thinks. Where it doesn't say when a response ends (AcpAgent.responded),
     * a thought or another answer after an answer is a new response's.
     */
    private speaks(turn: Turn, answer: string | undefined) {
        if (!this.agent.responded && turn.answering !== undefined && answer !== turn.answering) this.responseOver(turn);
        turn.answering = answer;
        this.responseBegun(turn);
    }

    /**
     * A call begins. An agent that doesn't say when a response is whole (AcpAgent.responded) may call without a word
     * first: the second such call with none running is a new response's, the first may be the last one's.
     */
    private callBegins(turn: Turn) {
        if (this.agent.responded || !turn.unread.length) return;
        if ([...turn.tools.values()].some((t) => t.status !== "completed" && t.status !== "failed")) return;
        this.responseBegun(turn, (x) => x.called);
        for (const x of turn.unread) if (x.over) x.called = true;
    }

    private onNotification(method: string, p: any) {
        // A subagent starting, said in whichever session started it (a subagent's own, for one it starts).
        const sub = this.replaying ? undefined : this.agent.gate?.subagent?.(method, p);
        if (sub) this.children.set(sub.sessionId, sub.label);
        // Its own commands and skills: said just after session/new's answer, maybe before its id is noted here.
        if (method === "session/update" && p?.update?.sessionUpdate === "available_commands_update" && (this.sessionId === undefined || p.sessionId === this.sessionId)) return this.noteCommands(p.update.availableCommands);
        if (this.replaying || !p || p.sessionId !== this.sessionId) return;
        if (this.turn && this.agent.responded?.(method, p)) {
            // Over already: this one was begun after it.
            this.responseBegun(this.turn);
            this.responseOver(this.turn);
        }
        if (method !== "session/update") {
            if (this.turn && !this.turn.ended && this.agent.interject) this.ownPrompt(this.turn, method, p);
            // Its own (Grok's _x.ai/...): mostly for its own UI, so quietly dropped, but for what it says the user should hear.
            const again = this.turn && !this.turn.ended ? this.agent.retrying?.(method, p) : undefined;
            if (again) return this.brokeOff(this.turn!, again.reason, again.attempt);
            if (this.turn && this.agent.responded?.(method, p)) this.turn.responded = true;
            const notice = this.turn && !this.turn.ended ? this.agent.notice?.(method, p) : undefined;
            if (notice) this.emit({ type: "notice", level: "warn", message: notice });
            return;
        }
        const u = p.update ?? {};
        // Going on after a wait (brokeOff). Last words of the response that broke off, read after the stderr line that said
        // so, are left out: no answer to the next request comes this soon (OpenCode waits seconds).
        const waits = this.turn && !this.turn.ended ? this.turn.stalled : undefined;
        if (waits && /^(agent_message_chunk|agent_thought_chunk|tool_call)$/.test(String(u.sessionUpdate))) {
            const turn = this.turn!;
            if (Date.now() < waits.leftover) {
                // Where it can't be told from a sub-agent's going wrong, it may be the reply going on.
                if (u.sessionUpdate !== "tool_call" && !this.agent.stepIds) return;
            } else if (!this.agent.stepIds || (u.sessionUpdate !== "tool_call" && u.messageId !== turn.stepId)) this.startsOver(turn);
            else {
                // The same step going on (said again, it has another number): a sub-agent's request was the one that failed.
                turn.stalled = undefined;
                this.emit({ type: "activity", ...(u.sessionUpdate === "tool_call" ? {} : { text: u.sessionUpdate === "agent_message_chunk" ? "Writing" : "Thinking" }) });
            }
        }
        switch (u.sessionUpdate) {
            case "config_option_update":
                if (Array.isArray(u.configOptions)) this.config = u.configOptions;
                return;
            case "current_mode_update":
                if (typeof u.currentModeId === "string") this.modeId = u.currentModeId;
                return;
            case "usage_update": {
                if (typeof u.used === "number" || typeof u.size === "number") this.context = { used: u.used, size: u.size };
                const c = u.cost;
                if (this.turn && !this.turn.ended && c && c.currency === "USD" && typeof c.amount === "number") this.turn.cost = c.amount;
                return;
            }
        }
        const turn = this.turn;
        // Between turns (a late update, or one after its answer): not a turn's. Nor one of an ended prompt's that was
        // still on its way when the next began (its answer and what follows it come in one read).
        if (!turn || turn.ended) return;
        const promptId = p._meta?.promptId;
        if (typeof promptId === "string" && this.endedPrompts.includes(promptId)) return;
        // Its prompt's id, before its answer says it (Interject.record).
        if (typeof promptId === "string") turn.promptId ??= promptId;
        // It speaks in a step begun after one of its tools ended: that step took what was queued before (Interject).
        if (u.sessionUpdate === "agent_message_chunk" || u.sessionUpdate === "agent_thought_chunk") for (const x of turn.untaken) x.taken ||= x.after;
        if (u.sessionUpdate === "agent_message_chunk" || u.sessionUpdate === "agent_thought_chunk") this.speaks(turn, u.sessionUpdate === "agent_message_chunk" ? String(u.messageId ?? "") : undefined);
        switch (u.sessionUpdate) {
            case "agent_message_chunk":
                if (u.content?.type !== "text" || typeof u.content.text !== "string" || !u.content.text) return;
                if (u.messageId !== turn.messageId) this.flushText(turn);
                this.nextResponse(turn);
                turn.stepId = turn.messageId = u.messageId;
                turn.text += u.content.text;
                return this.emit({ type: "text", text: u.content.text });
            case "agent_thought_chunk":
                if (u.content?.type !== "text" || typeof u.content.text !== "string" || !u.content.text) return;
                this.nextResponse(turn);
                turn.stepId = u.messageId;
                return this.emit({ type: "thinking", text: u.content.text });
            case "tool_call":
            case "tool_call_update":
                return this.onTool(turn, u);
        }
    }

    /** The first of another response: what came before it stands, whatever becomes of this one (startsOver). */
    private nextResponse(turn: Turn) {
        if (!turn.responded) return;
        turn.responded = false;
        this.flushText(turn);
        this.emit({ type: "request_start" });
    }

    /** The response being streamed broke off, and the agent waits to ask for it again. What came of it stays meanwhile: the turn may end there. */
    private brokeOff(turn: Turn, reason: string, attempt: number, leftover = 0) {
        if (turn.cancelling) return;
        this.nextResponse(turn);
        turn.stalled = { leftover };
        this.emit({ type: "retry", attempt, delayMs: 0, reason: redact(reason), keep: true });
    }

    /** Asked for again, it comes from its start: what came of it before is no part of the answer. */
    private startsOver(turn: Turn) {
        turn.stalled = undefined;
        turn.text = "";
        // The same response again: a message that came during it is still unread (speaks).
        turn.answering = undefined;
        this.emit({ type: "starts_over" });
        // A call it was still writing never runs (OpenCode says at the end that it failed, with no input).
        const wasAsking = this.asking(turn);
        for (const [id, t] of turn.tools) {
            if (t.call) continue;
            turn.tools.delete(id);
            (turn.dropped ??= new Set()).add(id);
        }
        if (wasAsking) this.askingEnded(turn);
    }

    /** What was said so far, as a message of its own (before a tool, at the end). */
    private flushText(turn: Turn) {
        const text = turn.text;
        turn.text = "";
        if (text.trim()) this.emit({ type: "assistant", message: { role: "assistant", content: [{ type: "text", text }], provider: this.def.id, model: this.currentModel() ?? "default" } });
    }

    private onTool(turn: Turn, u: any) {
        const id = typeof u.toolCallId === "string" ? u.toolCallId : "";
        if (!id || turn.dropped?.has(id)) return;
        let t = turn.tools.get(id);
        if (!t) {
            this.callBegins(turn);
            turn.tools.set(id, (t = { id }));
        }
        const wasAsking = this.asking(turn);
        merge(t, u);
        // A command that failed ran too (it may have done something first), unless it says it never ran. Not an edit
        // that failed: OpenCode fails some before asking ("must read file first").
        const ran = t.status === "completed" || (t.status === "in_progress" && Boolean(u.content?.length)) || (t.status === "failed" && t.kind === "execute" && !notRun(t));
        // Not while pending: its first update may say little (OpenCode's: no input), and its row would keep that.
        if (t.status === "in_progress" || t.status === "completed" || t.status === "failed") this.startTool(turn, t);
        const wire = ran && !t.noted && !turn.asked.has(id) && !turn.cancelling && !turn.tripped && CHANGES.has(t.kind ?? "") && !this.agent.readOnly?.(t, this.sessionId) ? this.tripwire(this.host.mode()) : undefined;
        if (wire === "stop") {
            turn.tripped = `${this.def.name} ran \`${t.call?.title ?? t.title ?? id}\` without asking ${APP_TITLE}, so the turn was stopped. Its own permission settings may be overriding ${APP_TITLE}'s.`;
            liveDebug("acp", "tripwire", { id, kind: t.kind });
            void this.cancel(turn);
            // Held to the interrupt's deadline: unanswered, the turn ends with why, and the process goes.
            this.events({ t: "stop", ref: turn.ref, error: turn.tripped });
        } else if (wire === "notice") {
            t.noted = true;
            const what = t.call?.name === "Bash" ? String(t.call.input.command) : (t.call?.title ?? t.title ?? id);
            liveDebug("acp", "tripwire notice", { id, kind: t.kind });
            this.emit({ type: "notice", level: "info", message: `${this.def.name} ran \`${what}\` without asking ${APP_TITLE}, as its own settings allow.` });
        }
        if (t.status === "completed" || t.status === "failed") {
            if (t.status === "completed") turn.plan = this.agent.planForReview?.(t, turn.plan);
            turn.gated.delete(gateKey(this.sessionId!, id));
            this.endTool(turn, t, t.ends?.isError ?? t.status === "failed", t.ends?.content);
            for (const x of turn.untaken) if (!x.pending) x.after = true;
            this.responseOver(turn);
        }
        if (wasAsking) this.askingEnded(turn);
    }

    private tripwire(mode: PermissionMode): "stop" | "notice" | undefined {
        if (this.agent.tripwire) return this.agent.tripwire(mode === "auto" && !this.reviewing() ? "default" : mode);
        return mode !== "bypassPermissions" ? "stop" : undefined;
    }

    /** Its row, as its updates say so far, or `as` the gate checked it. */
    private startTool(turn: Turn, t: ToolState, as?: OwnTool) {
        if (t.call) return;
        this.flushText(turn);
        turn.responded = true;
        const { name, input, title } = as ?? cavvyTool(t, this.cwd, this.orchestrator(), this.agent);
        t.call = { name, input, title: title ?? (name === t.title || !CAVVY_TOOLS.has(name) ? (t.title ?? name) : titleFor(name, input)), started: Date.now() };
        this.emit({ type: "tool_start", call: { type: "tool_call", id: t.id, name, input }, title: t.call.title });
    }

    private endTool(turn: Turn, t: ToolState, isError: boolean, content?: string) {
        this.startTool(turn, t);
        turn.tools.delete(t.id);
        const c = t.call!;
        const out = toolOutput(t, this.cwd);
        const display = out.display ?? (!isError ? ownSummary(c, t.answered) : undefined);
        const text = out.text || (!isError && t.answered && answeredDisplay(t.answered).summary) || "";
        this.emit({ type: "tool_end", call: { type: "tool_call", id: t.id, name: c.name, input: c.input }, result: { content: content ?? (text || (isError ? "Failed" : "Done")), isError, ...(display ? { display } : {}) }, durationMs: Date.now() - c.started });
    }

    /** One of the turn's prompts answered: the turn ends once all have (settleTurn). */
    private answer(turn: Turn, r: any, own: boolean, group?: number) {
        if (turn.ended) return;
        turn.open--;
        this.noteEnded(r?._meta?.promptId);
        turn.answers.push({ r, group });
        // Its run is over (its folded prompts' answers may still be on their way).
        if (group !== undefined) turn.closed = Math.max(turn.closed ?? 0, group);
        if (own && typeof r?._meta?.promptId === "string") turn.promptId = r._meta.promptId;
        if (own) this.ownAnswered(turn);
        this.settleTurn(turn);
    }

    /** A prompt it said ended: its updates still on their way aren't the next turn's. */
    private noteEnded(promptId: unknown) {
        if (typeof promptId === "string" && !this.endedPrompts.includes(promptId)) this.endedPrompts = [...this.endedPrompts.slice(-7), promptId];
    }

    /** The turn's own prompt answered: nothing more steers it. A steer sent by the agent's own request may yet run as a prompt of its own: watched for a moment. */
    private ownAnswered(turn: Turn) {
        turn.answered = true;
        this.watchOwn(turn);
    }

    /** For a moment from now, a steer sent by the agent's own request may start as a prompt of its own: the turn waits. */
    private watchOwn(turn: Turn) {
        const how = this.agent.interject;
        if (!how || !turn.interjected.length || turn.cancelling) return;
        turn.watchUntil = Date.now() + how.graceMs;
        setTimeout(() => this.settleTurn(turn), how.graceMs);
    }

    /** One of the agent's own notifications about a prompt it runs of its own for a steer that came as the turn was ending (Interject). */
    private ownPrompt(turn: Turn, method: string, p: any) {
        const how = this.agent.interject!;
        const started = how.started(method, p);
        if (started && !turn.own.has(started.id) && !this.endedPrompts.includes(started.id) && turn.interjected.includes(started.text)) {
            turn.own.add(started.id);
            turn.interjected.splice(turn.interjected.indexOf(started.text), 1);
            const i = turn.untaken.findIndex((x) => x.text === started.text);
            if (i >= 0) turn.untaken.splice(i, 1);
            liveDebug("acp", "a steer runs as a prompt of its own: the turn waits for it", { ref: turn.ref, id: started.id });
            // Stopped meanwhile: it goes too.
            if (turn.cancelling) void this.rpc.notify("session/cancel", { sessionId: this.sessionId });
            return;
        }
        const ended = how.ended(method, p);
        if (ended && turn.own.delete(ended.id)) {
            this.noteEnded(ended.id);
            turn.answers.push({ r: ended.answer });
            this.settleTurn(turn);
        }
    }

    /** The turn ends once its own prompt and every one steering it have answered, and nothing is still being sent. */
    private settleTurn(turn: Turn) {
        if (turn.ended || this.turn !== turn || turn.open > 0) return;
        // An interjection can start another prompt after a normal answer. After a confirmed stop it
        // can't, and waiting for its acknowledgement can run out the stop deadline before we check the record.
        if (turn.acking && (turn.cancelling || turn.answers.some(({ r }) => r?.stopReason === "cancelled"))) turn.interjectionWait?.abort();
        if (turn.draining || turn.acking > 0 || turn.replies > 0 || turn.own.size || turn.deciding) return;
        if (!turn.answered && turn.failed === undefined) return;
        if (!turn.cancelling && turn.watchUntil && Date.now() < turn.watchUntil) return;
        if (turn.failed !== undefined) return this.finish(turn, "error", turn.tripped ?? this.failure(turn.failed));
        this.endTurn(turn);
    }

    private endTurn(turn: Turn) {
        const answers = turn.answers;
        // The worst of their stop reasons: OpenCode answers prompts folded together alike.
        const stops = answers.map(({ r }) => String(r?.stopReason ?? "end_turn"));
        const stop = ["cancelled", "refusal", "max_turn_requests", "max_tokens"].find((x) => stops.includes(x)) ?? "end_turn";
        const stopped = stop === "cancelled" || turn.cancelling;
        // What it took, from its own record, before anything ends.
        if (stopped && turn.decided === undefined && this.agent.interject?.record && turn.untaken.length) return void this.decide(turn);
        this.recordAnswers(turn, answers);
        if (stopped) this.handBack(turn, turn.decided);
        let reason: TurnEndReason = "done";
        let error: string | undefined;
        if (turn.tripped) [reason, error] = ["error", turn.tripped];
        // It ended the turn at a no of Cavvy's (Grok does, as cancelled): the user's turn, not an interruption. The
        // no reached it without the user's words (ACP has no room for them).
        else if (stop === "cancelled" && !turn.cancelling && turn.refused) this.emit({ type: "notice", level: "info", message: `${this.def.name} stopped at the refusal. Say what to do instead.` });
        // Stopped (Esc, or a no that ends it), however it ended the turn itself.
        else if (stop === "cancelled" || turn.cancelling) reason = "aborted";
        else if (stop === "max_turn_requests") reason = "max_turns";
        else if (stop === "refusal") [reason, error] = ["error", `${this.def.name} refused to go on with this request.`];
        else if (stop === "max_tokens") this.emit({ type: "notice", level: "warn", message: `${this.def.name} stopped at its output limit.` });
        this.finish(turn, reason, error);
    }

    /** A prompt of the turn's failed: its own, the turn fails once the rest have answered (OpenCode answers them alike); a steer's is said. */
    private answerFailed(turn: Turn, e: unknown, own: boolean) {
        // The process went: the session ends the turn with why (its exit and stderr).
        if (turn.ended || e instanceof AcpGone) return;
        // prompt() handles a failed initial write as a refusal. It didn't try to attach a bad file.
        if (own && turn.sent === 1 && e instanceof AcpNotSent) return;
        turn.open--;
        if (own) turn.failed = e;
        else turn.answers.push({ r: { error: e } });
        this.settleTurn(turn);
    }

    /**
     * Tokens of the turn's answers, counted once: prompts folded together answer with the same (OpenCode's), and a
     * steer's error says why it didn't go. Those run apart count each, however alike.
     */
    private recordAnswers(turn: Turn, answers: Turn["answers"]) {
        const seen = new Set<string>();
        const total: Usage = { inputTokens: 0, outputTokens: 0 };
        let contextTokens: number | undefined;
        for (const { r, group } of answers) {
            if (r?.error !== undefined) {
                if (turn.failed === undefined && !turn.cancelling) this.emit({ type: "notice", level: "warn", message: `${this.def.name} didn't take a message sent to steer the turn: ${errorText(r.error)}` });
                continue;
            }
            const own = this.agent.usage?.(r);
            const u = own?.usage ?? acpUsage(r?.usage);
            const key = `${group}\n${JSON.stringify(u)}`;
            if (group !== undefined && seen.has(key)) continue;
            seen.add(key);
            for (const k of ["inputTokens", "outputTokens", "cacheReadTokens", "cacheWriteTokens", "reasoningTokens"] as const) if (u[k]) total[k] = (total[k] ?? 0) + u[k]!;
            contextTokens = own?.contextTokens ?? contextTokens;
        }
        this.recordUsage(turn, total, contextTokens);
    }

    /** What an error answer to a prompt says, for the user. */
    private failure(e: unknown): string {
        const text = errorText(e);
        if ((e instanceof AcpError && e.code === -32000) || /\b(auth(entication|orization)? (required|failed)|unauthori[sz]ed|not (signed|logged) in|sign in|log ?in)\b/i.test(text)) {
            return `${this.def.name} isn't signed in: ${text}. Sign in with \`${this.def.cli.signIn}\`, then try again.`;
        }
        return `${this.def.name}: ${text}`;
    }

    private finish(turn: Turn, reason: TurnEndReason, error?: string) {
        turn.ended = true;
        // Those it never read go with the next prompt, which may be this run's (a mode it restarts for).
        this.responseBegun(turn, () => true);
        turn.gated.clear();
        for (const w of [...turn.waiting]) w(CANCELLED);
        for (const r of turn.unasked?.splice(0) ?? []) r();
        this.flushText(turn);
        // What never ended (the turn was stopped, or it said nothing more of them).
        for (const t of [...turn.tools.values()]) if (t.call) this.endTool(turn, t, true, "Cancelled: the turn ended before it finished.");
        this.planLeft = reason === "done" && turn.plan ? { ...turn.plan, ref: turn.ref } : undefined;
        this.events({ t: "turn_ended", ref: turn.ref, reason, ...(error ? { error } : {}) });
        if (this.turn === turn) this.turn = undefined;
    }

    /** The plan the turn `ref` left for the user to review, once. */
    takePlan(ref: string | undefined): PlanFile | undefined {
        const p = this.planLeft;
        this.planLeft = undefined;
        return p?.ref === ref ? p : undefined;
    }

    /** Tokens as it reports them; its cost only as it reports it, in USD (the session's running total, so this turn's is the difference). */
    private recordUsage(turn: Turn, usage: Usage, contextTokens?: number) {
        if (turn.cost !== undefined) {
            if (this.costSoFar !== undefined && turn.cost >= this.costSoFar) usage.cost = turn.cost - this.costSoFar;
            this.costSoFar = turn.cost;
        }
        if (!usage.inputTokens && !usage.outputTokens && !usage.cacheReadTokens && !usage.cost) return;
        const model = this.currentModel();
        if (model) usage.resolvedModel = `${this.def.id}:${model}`;
        const used = this.context?.used || contextTokens;
        // Its window from usage_update, or from the model's listing (Grok's _meta.totalContextTokens).
        const listed = this.models?.availableModels?.find((m) => m?.modelId === model)?._meta?.totalContextTokens;
        const size = this.context?.size || (typeof listed === "number" && listed > 0 ? listed : undefined);
        this.host.usage(usage, { ...(used ? { contextTokens: used } : {}), ...(size ? { contextWindow: size } : {}) });
    }

    /** Its output ended: a turn still going ends with the process (LiveCliSession says why), with what it said so far and its tools closed. */
    private lost() {
        this.gone = true;
        const turn = this.turn;
        if (!turn || turn.ended) return;
        // Its record was being waited for: handed back now, while the turn's steering is still there.
        if (turn.deciding) this.handBackNow(turn);
        this.responseBegun(turn, () => true);
        for (const w of [...turn.waiting]) w(CANCELLED);
        for (const r of turn.unasked?.splice(0) ?? []) r();
        this.flushText(turn);
        for (const t of [...turn.tools.values()]) if (t.call) this.endTool(turn, t, true, `Cancelled: ${this.def.name} stopped before it finished.`);
    }

    private async onRequest(method: string, p: any): Promise<unknown> {
        if (this.agent.gate && method === this.agent.gate.method) return this.gateRequest(p);
        if (method === this.agent.userAsks?.plan.method) return this.planRequest(p);
        if (method === this.agent.userAsks?.questions.method) return this.questionRequest(p);
        switch (method) {
            case "session/request_permission":
                return this.permission(p);
            case "elicitation/create":
                if (this.agent.elicits) return this.elicitation(p);
                throw new AcpError(`${APP_TITLE} doesn't offer ${method}`, METHOD_NOT_FOUND);
            case "fs/write_text_file":
                // Not offered, yet OpenCode sends one after writing the file itself (ask-check.jsonl): what's there already is a yes.
                if (typeof p?.path === "string" && typeof p.content === "string" && isAbsolute(p.path) && holds(p.path, p.content)) return {};
                throw new AcpError(`${APP_TITLE} doesn't write files for agents`, METHOD_NOT_FOUND);
            default:
                throw new AcpError(`${APP_TITLE} doesn't offer ${method}`, METHOD_NOT_FOUND);
        }
    }

    /** An ask: through Cavvy's rules and mode. Allow once (Cavvy keeps "always" itself); anything it can't check is refused. */
    private async permission(p: any): Promise<unknown> {
        const turn = this.turn;
        const toolCall = p?.toolCall;
        const options: any[] = Array.isArray(p?.options) ? p.options : [];
        const option = (kind: string) => options.find((o) => o?.kind === kind && typeof o.optionId === "string")?.optionId as string | undefined;
        const reject = () => {
            const id = option("reject_once");
            return id ? { outcome: { outcome: "selected", optionId: id } } : CANCELLED;
        };
        // Whichever session asks (one of its sub-agents' too), Cavvy's rules decide; between turns nothing may run.
        if (!turn || turn.ended || turn.cancelling) return CANCELLED;
        const id = typeof toolCall?.toolCallId === "string" ? toolCall.toolCallId : "";
        if (id) turn.asked.add(id);
        if (this.agent.ownAsks) return this.ownAsk(turn, toolCall, options, id);
        // The gate let it go by Cavvy's decision just now (Grok asks right after, in its default mode): yes, once, for
        // that call as it was checked, in the mode it was checked in. Otherwise (the mode changed since) it's checked again.
        const sessions = [p?.sessionId, toolCall?._meta?.["x.ai/requestingSessionId"]].filter((s): s is string => typeof s === "string");
        const gated = id ? sessions.map((s) => gateKey(s, id)).find((k) => turn.gated.has(k)) : undefined;
        const checked = gated ? turn.gated.get(gated) : undefined;
        if (gated) turn.gated.delete(gated);
        const once = option("allow_once");
        if (checked && once && checked.mode === this.host.mode() && this.sameCall(checked, toolCall)) {
            liveDebug("acp", "ask about a call the gate allowed: yes", { id });
            return { outcome: { outcome: "selected", optionId: once } };
        }
        const known = id ? turn.tools.get(id) : undefined;
        // Cavvy's own tool (the browser, EnterWorktree…), while its server offers it: checked when it runs, as Cavvy's own call is.
        const o = this.orchestrator();
        const served = servedCall({ kind: toolCall?.kind ?? known?.kind, title: toolCall?.title ?? known?.title, rawInput: toolCall?.rawInput ?? known?.rawInput }, o);
        if (once && served && o?.checksItself?.includes(served.tool)) {
            liveDebug("acp", "ask about Cavvy's own tool: yes", { id });
            return { outcome: { outcome: "selected", optionId: once } };
        }
        if (id && !known?.call) {
            // Asked about before any update said what it is: its row starts from the ask.
            const t = known ?? { id };
            merge(t, toolCall);
            turn.tools.set(id, t);
            this.startTool(turn, t);
        }
        // One of Cavvy's tools that doesn't check itself (delegate, schedules): asked about by its own name, so rules naming it apply.
        const req = served ? { toolName: served.name, input: served.input, title: str(toolCall?.title), ...(o?.readOnly?.includes(served.tool) ? { readOnly: true } : {}) } : permissionFor(this.def, toolCall, known, this.cwd);
        if (!req) {
            this.emit({ type: "notice", level: "warn", message: `Refused something ${this.def.name} asked about: ${APP_TITLE} can't tell what it would do, so it can't check it against your rules.` });
            turn.refused = true;
            return reject();
        }
        // Its own plan file, in plan mode, checked here again (a yes at the gate to one it cut isn't kept): as there, deny rules and Cavvy's protections only.
        const path = typeof req.input.file_path === "string" ? req.input.file_path : undefined;
        const plan = this.host.mode() === "plan" && path && (req.toolName === "Write" || req.toolName === "Edit") && !req.otherPaths?.length && !("operation" in req.input) && this.agent.gate?.planFile?.(path, this.sessionId);
        // In auto, an agent with a gate (Grok) runs its own reviewer, which decided this needs the user (BackendPermission.ownMode).
        const own = this.inAuto();
        const asked: BackendPermission = { ...req, asksAlways: true, ...own, ...(plan ? { exempt: true, planFile: path } : {}), ...(this.host.mode() === "bypassPermissions" ? { hooksOnly: true } : {}), ...(id ? { callId: id } : {}) };
        let settle!: (outcome: Record<string, unknown>) => void;
        const stopped = new Promise<Record<string, unknown>>((r) => (settle = r));
        turn.waiting.add(settle);
        try {
            const a = await Promise.race([this.host.permission(asked), stopped]);
            if (!("allow" in a)) return a;
            const answer = a as PermissionAnswer;
            if (turn.ended || turn.cancelling) return CANCELLED;
            // A hook's rewrite: the agent runs the call as it asked, so neither runs.
            if (answer.allow && rewritten(answer, req.input)) {
                this.emit({ type: "notice", level: "warn", message: `Refused ${this.def.name}'s \`${req.title ?? req.toolName}\`: ${this.cantRewrite()}` });
                turn.refused = true;
                return reject();
            }
            if (answer.allow) {
                const once = option("allow_once");
                return once ? { outcome: { outcome: "selected", optionId: once } } : reject();
            }
            // A no that ends the turn (the user says what to do instead).
            if (answer.stop) this.stopAtNo(turn, settle);
            turn.refused = true;
            return reject();
        } catch {
            return reject();
        } finally {
            turn.waiting.delete(settle);
            this.askingEnded(turn);
        }
    }

    /**
     * What the agent asks the user with a form (AcpAgent.elicits): its own questions (Antigravity's ask_question,
     * agy-1.5.21-acp-ask.jsonl) on Cavvy's question card, each choice sent as its value and anything typed as the
     * question's "Other"; another form (an MCP server's, passed on) as Cavvy asks for one. Dismissed, it's declined;
     * with the turn stopped, cancelled.
     */
    private async elicitation(p: any): Promise<unknown> {
        const turn = this.turn;
        if (!turn || turn.ended || turn.cancelling) return { action: "cancel" };
        if (p?.mode !== undefined && p.mode !== "form") return { action: "decline" };
        let settle!: (outcome: Record<string, unknown>) => void;
        const stopped = new Promise<undefined>((r) => (settle = () => r(undefined)));
        turn.waiting.add(settle);
        try {
            const form = questionForm(p?.requestedSchema);
            if (!form) {
                const message = str(p?.message)?.trim();
                const asked = askForm(`${this.def.name} asks${message ? `: ${message}` : "."}`, p?.requestedSchema, (qs) => this.host.askQuestions(qs), (m) => this.emit({ type: "notice", level: "warn", message: m }), this.def.name);
                const r = await Promise.race([asked, stopped]);
                return !r || turn.ended || turn.cancelling ? { action: "cancel" } : r;
            }
            const t = str(p?.toolCallId) ? turn.tools.get(p.toolCallId) : undefined;
            // Its own question, by the call it comes from: an MCP server's form can have the same fields, and is between the user and that server.
            const own = Boolean(t) && cavvyTool(t!, this.cwd, undefined, this.agent).name === "AskUserQuestion";
            let answered: AnsweredQuestion[] | undefined;
            const answers = await Promise.race([this.host.askQuestions(form.map((f) => ({ question: f.question, options: f.options.map((o) => ({ label: o.label })), multiSelect: f.multi, ...(own ? { attach: true } : {}) })), (a) => (answered = a)), stopped]);
            if (turn.ended || turn.cancelling) return { action: "cancel" };
            if (!answers) return { action: "decline" };
            const content: Record<string, unknown> = {};
            for (const [i, f] of form.entries()) {
                const picked = answers[i] ?? [];
                const chosen = picked.map((a) => f.options.find((o) => o.label === a)?.value);
                const values = chosen.filter((v): v is string => v !== undefined);
                const typed = picked.filter((_, j) => chosen[j] === undefined);
                if (values.length) content[f.key] = f.multi ? values : values[0];
                if (typed.length && f.other) content[f.other] = typed.join("\n");
                else if (typed.length && !values.length) content[f.key] = f.multi ? typed : typed.join("\n");
            }
            if (t) t.answered = answered;
            return { action: "accept", content };
        } finally {
            turn.waiting.delete(settle);
            this.askingEnded(turn);
        }
    }

    /** The row of a call that waits for the user (AcpAgent.userAsks), as Cavvy's tool that does the same. */
    private userAsk(turn: Turn, p: any, as: OwnTool): ToolState | undefined {
        const id = str(p?.toolCallId);
        if (!id) return undefined;
        const t = turn.tools.get(id) ?? { id };
        turn.tools.set(id, t);
        this.startTool(turn, t, as);
        return t;
    }

    /** A plan it presents (AcpAgent.userAsks): Cavvy's plan card. A no without a word stops the turn, as one to a call does. */
    private async planRequest(p: any): Promise<unknown> {
        const asks = this.agent.userAsks!.plan;
        const turn = this.turn;
        const no = asks.answer({ approved: false });
        if (!turn || turn.ended || turn.cancelling) return no;
        // Without its text, what it said before asking.
        const plan = asks.text(p) ?? (turn.text.trim() || `${this.def.name} sent no text with its plan.`);
        const t = this.userAsk(turn, p, { name: "ExitPlanMode", input: { plan } });
        let settle!: (outcome: Record<string, unknown>) => void;
        const stopped = new Promise<undefined>((r) => (settle = () => r(undefined)));
        turn.waiting.add(settle);
        try {
            const a = await Promise.race([this.host.approvePlan(plan), stopped]);
            if (!a || turn.ended || turn.cancelling) return no;
            if (a.approved) {
                const mode = a.mode ?? "default";
                this.host.setMode(mode);
                if (t) t.ends = planAnswered(a);
                return asks.answer({ approved: true });
            }
            const feedback = a.feedback?.trim();
            if (t) t.ends = planAnswered(a);
            if (!feedback) this.stopAtNo(turn, settle);
            return asks.answer({ approved: false, feedback });
        } finally {
            turn.waiting.delete(settle);
            this.askingEnded(turn);
        }
    }

    /** What it asks the user (AcpAgent.userAsks): Cavvy's question card. Dismissed, it goes on without an answer. */
    private async questionRequest(p: any): Promise<unknown> {
        const asks = this.agent.userAsks!.questions;
        const turn = this.turn;
        const qs = asks.read(p);
        if (!turn || turn.ended || turn.cancelling || !qs.length) return asks.answer(qs);
        const t = this.userAsk(turn, p, { name: "AskUserQuestion", input: { question: qs.map((q) => q.question).join("; "), questions: qs.map(({ attach: _, ...q }) => q) }, title: qs[0]!.question });
        let settle!: (outcome: Record<string, unknown>) => void;
        const stopped = new Promise<undefined>((r) => (settle = () => r(undefined)));
        turn.waiting.add(settle);
        try {
            let answered: AnsweredQuestion[] | undefined;
            const answers = await Promise.race([this.host.askQuestions(qs, (a) => (answered = a)), stopped]);
            if (!answers || turn.ended || turn.cancelling) return asks.answer(qs);
            if (t) t.answered = answered;
            return asks.answer(qs, answers);
        } finally {
            turn.waiting.delete(settle);
            this.askingEnded(turn);
        }
    }

    /**
     * An ask of an agent that runs as it does on its own (AcpAgent.ownAsks): the user answers it, with its own choices
     * (Antigravity's Allow and Deny), and Cavvy's rules decide none of it. But for what is asked already: Bypass,
     * where nothing is asked about (it asks until its process restarts with its own flag), a read of a file the user
     * attached, and a call of one of Cavvy's own tools that only reads or checks itself. One left to its mode
     * (OrchestratorServer.cliDecides) shows as Cavvy's card for it, past the user's rules and hooks. A no with words goes on with them, as a
     * message steering the turn, and so does a rule's or a hook's, with its reason; a no without stops the turn.
     */
    private async ownAsk(turn: Turn, toolCall: any, options: any[], id: string): Promise<unknown> {
        const pick = (...kinds: string[]) => {
            for (const k of kinds) {
                const o = options.find((x) => x?.kind === k && typeof x.optionId === "string");
                if (o) return { outcome: { outcome: "selected", optionId: o.optionId as string } };
            }
            return CANCELLED;
        };
        const yes = () => pick("allow_once", "allow_always");
        const no = () => pick("reject_once", "reject_always");
        if (this.host.mode() === "bypassPermissions") return yes();
        const known = id ? turn.tools.get(id) : undefined;
        const o = this.orchestrator();
        const mine = servedCall({ name: str(toolCall?.name) ?? known?.name, kind: toolCall?.kind ?? known?.kind, title: toolCall?.title ?? known?.title, rawInput: toolCall?.rawInput ?? known?.rawInput }, o, this.agent);
        const decides = mine && o?.cliDecides?.includes(mine.tool);
        // A command with a secret is a command: its Auto runs those unasked, though it asks about every MCP tool that acts.
        const command = mine?.tool === "run_with_secrets" && this.host.mode() === "auto";
        if (mine && (command || (!decides && [...(o?.checksItself ?? []), ...(o?.readOnly ?? [])].includes(mine.tool)))) {
            liveDebug("acp", "ask about Cavvy's own tool: yes", { id });
            return yes();
        }
        const files = this.files();
        const read = str(toolCall?.kind) ?? known?.kind;
        const paths = pathsOf(toolCall?.rawInput ?? known?.rawInput, toolCall?.locations ?? known?.locations, this.cwd);
        if (read === "read" && files && paths.length && paths.every((p) => files.paths.has(p))) return yes();
        if (id && !known?.call) {
            // Asked about before any update said what it is: its row starts from the ask.
            const t = known ?? { id };
            merge(t, toolCall);
            turn.tools.set(id, t);
            this.startTool(turn, t);
        }
        // How the prompt shows it: a command, a change with its diff, a read, an address, or the agent's own words for it.
        const title = str(toolCall?.title);
        // One of its own (its workflow, say): as the tool that does the same, with all it would run.
        const ownCall = { name: str(toolCall?.name) ?? known?.name, title: title ?? known?.title };
        const named = this.agent.ownTool && (read === undefined || read === "other") ? ownName(ownCall) : undefined;
        const own = named ? this.agent.ownTool!(named, toolCall?.rawInput ?? known?.rawInput ?? {}) : undefined;
        const shown = (mine ? { toolName: mine.name, input: mine.input } : undefined) ??
            (read === "read" && paths[0] ? { toolName: "Read", input: { file_path: paths[0] }, title } : undefined) ??
            (own ? { toolName: own.name, input: toolCall?.rawInput ?? known?.rawInput ?? {}, title: own.title } : undefined) ??
            permissionFor(this.def, toolCall, known, this.cwd) ?? { toolName: this.def.name, input: toolCall?.rawInput ?? {}, title: title ?? `${this.def.name} asks to use a tool` };
        let settle!: (outcome: Record<string, unknown>) => void;
        const stopped = new Promise<Record<string, unknown>>((r) => (settle = r));
        turn.waiting.add(settle);
        // The question goes once nothing waits for its answer (the turn stopped, or a stricter mode restarted it).
        const withdraw = new AbortController();
        try {
            const a = await Promise.race([this.host.permission({ ...shown, ...(decides ? {} : { native: true }), signal: withdraw.signal, ...(id ? { callId: id } : {}) }), stopped]);
            if (!("allow" in a)) {
                withdraw.abort();
                return a;
            }
            const answer = a as PermissionAnswer;
            if (turn.ended || turn.cancelling) return CANCELLED;
            if (answer.allow) return yes();
            turn.refused = true;
            if (answer.stop) this.stopAtNo(turn, settle);
            // What to do instead reaches it as a message steering the turn, once its no has gone (the turn waits for it, as
            // it ends its prompt at a no); the user is told if it can't.
            else if (answer.fromUser || decides) {
                const text = answer.fromUser ? answer.message : note(`${APP_TITLE} refused that: ${answer.message}`);
                turn.replies++;
                setTimeout(async () => {
                    const sent = await this.deliver(turn, { text, images: [], documents: [] }).catch(() => false);
                    turn.replies--;
                    if (this.agent.holdsPromptsWhileAsking) this.steerQueued();
                    if (!sent && answer.fromUser) this.emit({ type: "notice", level: "warn", message: `${this.def.name} didn't get your reply. Send it again.` });
                    this.settleTurn(turn);
                }, 0);
            }
            return no();
        } catch {
            return no();
        } finally {
            turn.waiting.delete(settle);
            this.askingEnded(turn);
        }
    }

    /**
     * A no that ends the turn (the user says what to do instead): it's stopped from now, whatever else it waits on is
     * cancelled, and session/cancel follows the no (after its answer has gone).
     */
    private stopAtNo(turn: Turn, except?: (outcome: Record<string, unknown>) => void) {
        if (turn.cancelling) return;
        turn.cancelling = true;
        for (const w of [...turn.waiting]) if (w !== except) w(CANCELLED);
        // Not once the turn has ended: it would stop the next.
        setTimeout(() => void (turn.ended || this.rpc.notify("session/cancel", { sessionId: this.sessionId })), 0);
        this.events({ t: "stop", ref: turn.ref });
    }

    /**
     * A tool call the agent's gate holds (AcpAgent.gate), its subagents' too: decided by Cavvy's rules and the mode
     * now, as an ask would be. The agent goes on without an answer once it has waited long enough, or with one it
     * can't read, so it always gets a valid one, in time (gateDeadlineMs): whatever goes wrong refuses the call.
     */
    private async gateRequest(p: any): Promise<Record<string, unknown>> {
        const gate = this.agent.gate!;
        let call: GateCall | undefined;
        try {
            call = gate.call(p);
        } catch (e) {
            this.emit({ type: "notice", level: "warn", message: `Refused a tool call of ${this.def.name}'s: ${APP_TITLE} couldn't read it (${errorText(e)}).` });
            return gate.deny(`${APP_TITLE} couldn't read this call, so it was refused.`);
        }
        if (!call) return gate.allow();
        const turn = this.turn;
        // Between turns nothing may run.
        if (!turn || turn.ended) return gate.deny(`${APP_TITLE} isn't running a turn, so nothing may run now.`);
        if (turn.cancelling || turn.tripped) return gate.deny(TURN_STOPPED);
        const withdraw = new AbortController();
        let settle!: (d: GateDecision) => void;
        const decided = new Promise<GateDecision>((r) => (settle = r));
        const timer = setTimeout(() => settle({ allow: false, reason: `No answer from ${APP_TITLE} in time`, late: true }), gateDeadlineMs(gate.timeoutS));
        const stopped = () => settle({ allow: false, reason: TURN_STOPPED });
        turn.waiting.add(stopped);
        const what = call.toolName;
        this.gateDecide(turn, call, withdraw.signal).then(settle, (e) => {
            liveDebug("acp", "gate failed", { id: call.toolUseId, error: errorText(e) });
            this.emit({ type: "notice", level: "warn", message: `Refused ${this.def.name}'s \`${what}\` call: ${APP_TITLE} couldn't check it (${errorText(e)}).` });
            settle({ allow: false, reason: `${APP_TITLE} couldn't check this call, so it was refused.` });
        });
        let d: GateDecision;
        try {
            d = await decided;
        } finally {
            clearTimeout(timer);
            turn.waiting.delete(stopped);
            // A prompt still open (no answer in time, or the turn stopped) is withdrawn.
            withdraw.abort();
        }
        const main = call.sessionId === this.sessionId;
        if (call.toolUseId) {
            // The tripwire's: the gate saw it.
            turn.asked.add(call.toolUseId);
            // Not one checked on a cut input: what it asks about after may be anything that was cut.
            if (d.allow && d.decided && d.checked && !call.truncated) turn.gated.set(gateKey(call.sessionId, call.toolUseId), d.checked);
        }
        liveDebug("acp", "gate", { id: call.toolUseId, tool: what, allow: d.allow, main });
        if (!d.allow) {
            if (d.late) this.emit({ type: "notice", level: "warn", message: `${this.def.name} waited too long for an answer about \`${what}\`, so ${APP_TITLE} refused it.` });
            // A no that ends the turn, by the user, about a call of its own (a subagent's no is that subagent's).
            if (d.stop && main) this.stopAtNo(turn);
            return gate.deny(d.reason);
        }
        // Stopped meanwhile: nothing more runs.
        if (turn.ended || turn.cancelling) return gate.deny(TURN_STOPPED);
        return gate.allow();
    }

    /** A gated call, decided: let go in auto (the agent's reviewer decides, once it's on), otherwise as an ask is (permission). */
    private async gateDecide(turn: Turn, call: GateCall, signal: AbortSignal): Promise<GateDecision> {
        const mode = this.host.mode();
        if (this.reviewing()) return { allow: true, decided: false };
        const gate = this.agent.gate!;
        const main = call.sessionId === this.sessionId;
        const own = gate.tool(call, this.cwd);
        if (own?.refuse) return { allow: false, reason: own.refuse };
        // Cavvy's own tool (the browser, EnterWorktree…), while its server offers it: checked when it runs, as Cavvy's own call is.
        const o = this.orchestrator();
        const served = own && servedToolArgs(o, servedToolName(own.toolName, o) ?? "", own.input) ? servedToolName(own.toolName, o) : undefined;
        if (served && o?.checksItself?.includes(served)) return { allow: true, decided: false };
        const label = main ? undefined : (this.children.get(call.sessionId) ?? call.subagentType ?? `${this.def.name} subagent`);
        /** One the mode doesn't decide: unasked, and Plan doesn't refuse it, but deny rules and Cavvy's protections do. */
        const exempt = async (r: GateTool, decided: boolean, planFile?: string): Promise<GateDecision> => {
            const a = await this.host.permission({ toolName: r.toolName, input: r.input, asksAlways: true, exempt: true, ...(planFile ? { planFile } : {}), ...(call.truncated ? { incomplete: true } : {}), ...(label ? { agentLabel: label } : {}), signal });
            if (!a.allow) return { allow: false, reason: a.message || "Denied.", stop: a.stop };
            return { allow: true, decided, ...(decided ? { checked: { toolName: r.toolName, input: r.input, mode } } : {}) };
        };
        // Its own bookkeeping goes; an ask about it that follows (its plan's approval, say) is still Cavvy's.
        if (own?.free) return exempt(own, false);
        // One of its own tools, Cavvy has none for: checked by the agent's name, with all it says (all of it).
        if (!own && call.truncated) return { allow: false, reason: `Its input is too long for ${APP_TITLE} to check in full.` };
        const req: GateTool = own ?? { toolName: this.def.name, input: call.input, title: `${this.def.name} asks to use ${call.toolName}` };
        const path = typeof req.input.file_path === "string" ? req.input.file_path : undefined;
        // Its own plan file, in plan mode (Cavvy's plan mode refuses every other write).
        if (mode === "plan" && path && (req.toolName === "Write" || req.toolName === "Edit") && gate.planFile?.(path, this.sessionId)) return exempt(req, true, path);
        // Its row, from the gate (an ask makes it wait). A subagent's calls have none.
        if (main && call.toolUseId) {
            const t = turn.tools.get(call.toolUseId) ?? { id: call.toolUseId };
            turn.tools.set(call.toolUseId, t);
            const shown = req.toolName === "Write" || req.toolName === "Edit" ? { file_path: path } : req.input;
            this.startTool(turn, t, own ? { name: req.toolName, input: shown } : undefined);
        }
        const bypass = mode === "bypassPermissions";
        const asked: BackendPermission = {
            ...(served && o?.readOnly?.includes(served) ? { readOnly: true } : {}),
            toolName: req.toolName,
            input: req.input,
            ...(req.title ? { title: req.title } : {}),
            ...(req.reason ? { reason: req.reason } : {}),
            asksAlways: true,
            ...this.inAuto(),
            ...(bypass ? { hooksOnly: true } : {}),
            ...(own?.elsewhere && own.dir ? { elsewhere: own.dir } : {}),
            ...(main && call.toolUseId ? { callId: call.toolUseId } : {}),
            ...(label ? { agentLabel: label } : {}),
            // Checked on what Grok left of it: a yes isn't remembered for what was cut.
            ...(call.truncated ? { incomplete: true } : {}),
            signal,
        };
        const a = await this.host.permission(asked);
        // A hook's rewrite: the agent runs the call as it asked, so neither runs.
        if (a.allow && rewritten(a, req.input)) return { allow: false, reason: this.cantRewrite() };
        if (a.allow) return { allow: true, decided: true, checked: { toolName: req.toolName, input: req.input, mode } };
        return { allow: false, reason: a.message || "Denied.", stop: a.stop };
    }

    private cantRewrite(): string {
        return `A hook rewrote this call, and ${this.def.name} can only run the call as it asked, so neither the rewrite nor the original ran.`;
    }

    /** An ask (its toolCall) is about the call the gate checked: as Cavvy's tool the same, with the same input (no more, no less). */
    private sameCall(checked: Checked, toolCall: any): boolean {
        const gate = this.agent.gate;
        const call = gate?.asked?.(toolCall);
        if (!gate || !call) return false;
        const now = gate.tool(call, this.cwd) ?? { toolName: this.def.name, input: call.input };
        const keys = new Set([...Object.keys(checked.input), ...Object.keys(now.input)]);
        return now.toolName === checked.toolName && [...keys].every((k) => stableStringify(now.input[k]) === stableStringify(checked.input[k]));
    }
}

/** A hook approved other input than was asked about. */
function rewritten(a: Extract<PermissionAnswer, { allow: true }>, input: Record<string, unknown>): boolean {
    return a.updatedInput !== undefined && stableStringify(a.updatedInput) !== stableStringify(input);
}

/** Cavvy's tools an agent's calls show as, by their kind: their titles and rows are Cavvy's. */
const CAVVY_TOOLS = new Set(["Bash", "Edit", "Write", "Read", "Grep", "Glob", "WebFetch", "WebSearch", "Task"]);

function merge(t: ToolState, u: any) {
    if (typeof u.name === "string" && u.name) t.name = u.name;
    if (typeof u.kind === "string") t.kind = u.kind;
    if (typeof u.title === "string" && u.title) t.title = u.title;
    if (typeof u.status === "string") t.status = u.status;
    if (u.rawInput && typeof u.rawInput === "object" && Object.keys(u.rawInput).length) t.rawInput = u.rawInput;
    if (Array.isArray(u.locations) && u.locations.length) t.locations = u.locations.filter((l: any) => typeof l?.path === "string");
    if (Array.isArray(u.content) && u.content.length) t.content = u.content;
    if (u.rawOutput !== undefined) t.rawOutput = u.rawOutput;
    if (u._meta && typeof u._meta === "object") t._meta = { ...t._meta, ...u._meta };
}

/** A failed call that says it never ran: refused (OpenCode's "The user rejected permission…", Grok's _meta.toolNotRun). */
function notRun(t: ToolState): boolean {
    return Boolean(t._meta?.toolNotRun) || (t.content ?? []).some((c) => typeof c?.content?.text === "string" && c.content.text.startsWith("The user rejected permission"));
}

const str = (v: unknown) => (typeof v === "string" && v ? v : undefined);
const abs = (p: string, cwd: string) => (isAbsolute(p) ? p : resolve(cwd, p));

/** The paths a call names: its input's, then its locations'. */
function pathsOf(raw: Record<string, any> | undefined, locations: { path: string }[] | undefined, cwd: string): string[] {
    const out: string[] = [];
    // Antigravity's are Path, AbsolutePath, TargetFile (agy-1.5.17-acp-mode-default.jsonl).
    for (const k of ["filePath", "filepath", "file_path", "target_file", "path", "Path", "AbsolutePath", "TargetFile", "FilePath"]) if (str(raw?.[k])) out.push(raw![k]);
    for (const l of locations ?? []) out.push(l.path);
    return [...new Set(out.map((p) => abs(p, cwd)))];
}

/**
 * A call of Cavvy's own MCP tools (the ones its server offers this turn), by its MCP name: Grok's goes through its
 * use_tool (the tool's name and arguments in its input), OpenCode's is named for the tool, Antigravity's its own way
 * (AcpAgent.mcpTool). Cavvy checks it as it runs, as its own call.
 */
function servedCall(t: Pick<ToolState, "name" | "kind" | "title" | "rawInput">, o: OrchestratorServer | undefined, agent?: Pick<AcpAgent, "mcpTool">): { tool: string; name: string; input: Record<string, unknown> } | undefined {
    const raw = t.rawInput ?? {};
    // Named its own way, it's that or none. Its arguments as the server gets them: what else its input has is the
    // agent's own (Antigravity's toolSummary).
    if (agent?.mcpTool) {
        const own = o && agent.mcpTool(t, o.name);
        if (!own || !o.tools.includes(own.tool)) return undefined;
        const keys = o.inputKeys?.[own.tool] ?? [];
        return { tool: own.tool, name: `mcp__${o.name}__${own.tool}`, input: Object.fromEntries(Object.entries(own.input).filter(([k]) => keys.includes(k))) };
    }
    const viaUse = servedToolName(raw.tool_name, o);
    if (viaUse) {
        const input = raw.tool_input && typeof raw.tool_input === "object" && !Array.isArray(raw.tool_input) ? raw.tool_input : {};
        return servedToolArgs(o, viaUse, input) ? { tool: viaUse, name: `mcp__${APP_NAME}__${viaUse}`, input } : undefined;
    }
    // By its name only as an MCP tool's call is (kind other) with only the tool's arguments: OpenCode names a command,
    // a file or a search by what it runs or reads, so `cavvy_exit_worktree` can be one of those too.
    if (t.kind !== undefined && t.kind !== "other") return undefined;
    const named = servedToolName(t.title, o);
    return named && servedToolArgs(o, named, raw) ? { tool: named, name: `mcp__${APP_NAME}__${named}`, input: raw } : undefined;
}

/** A command's text, as the agent names it (Antigravity's run_command: CommandLine). */
function commandOf(raw: Record<string, any> | undefined): string | undefined {
    return str(raw?.command) ?? str(raw?.CommandLine);
}

/** An edit's whole new content, when it says the file's whole new content (a write, not a replacement). */
function wholeContent(raw: Record<string, any>): string | undefined {
    if (raw.oldString !== undefined || raw.old_string !== undefined) return undefined;
    return typeof raw.content === "string" ? raw.content : typeof raw.Content === "string" ? raw.Content : undefined;
}

/** The agent's own name for a call's tool: as its updates say, or its title does ("Run update_steps"). */
function ownName(t: Pick<ToolState, "name" | "title">): string | undefined {
    return t.name ?? /^Run ([a-z][a-z\d_]*)$/.exec(t.title ?? "")?.[1];
}

/**
 * A call as one of Cavvy's tools: one of the agent's own as the tool that does the same (AcpAgent.ownTool), others
 * by their kind; another as the agent's name for it, in words, or its title.
 */
function cavvyTool(t: ToolState, cwd: string, o: OrchestratorServer | undefined, agent?: Pick<AcpAgent, "mcpTool" | "ownTool">): OwnTool {
    const raw = t.rawInput ?? {};
    const served = servedCall(t, o, agent);
    if (served) return served;
    const named = agent?.ownTool ? ownName(t) : undefined;
    const own = named && agent!.ownTool!(named, raw);
    if (own) return own;
    const path = pathsOf(raw, t.locations, cwd)[0];
    switch (t.kind) {
        case "execute": {
            const command = commandOf(raw);
            const description = str(raw.description) ?? str(raw.toolSummary);
            return command ? { name: "Bash", input: { command, ...(description ? { description } : {}) } } : { name: t.title ?? "command", input: raw };
        }
        case "edit":
            if (!path) break;
            return wholeContent(raw) !== undefined ? { name: "Write", input: { file_path: path } } : { name: "Edit", input: { file_path: path } };
        case "read":
            if (path) return { name: "Read", input: { file_path: path } };
            break;
        case "fetch":
            if (str(raw.url) ?? str(raw.Url)) return { name: "WebFetch", input: { url: str(raw.url) ?? raw.Url } };
            break;
        case "search": {
            const pattern = str(raw.pattern) ?? str(raw.Query);
            if (pattern) return { name: "Grep", input: { pattern, ...(path ? { path } : {}) } };
            break;
        }
    }
    // One of its own it says no more of ("Run foo_bar"): its name, which reads as "Foo bar". Not an MCP server's
    // ("Run mcp_github_create_issue"), whose server and tool can't be told apart in it.
    if (named && (t.kind === undefined || t.kind === "other") && !named.startsWith("mcp_")) return { name: named, input: raw, title: named };
    return { name: t.title ?? t.kind ?? "tool", input: raw };
}

/** A question of an agent's form: the field its choice goes in, and the one for anything typed instead. */
interface FormQuestion {
    key: string;
    other?: string;
    question: string;
    options: { label: string; value: string }[];
    multi: boolean;
}

/**
 * An agent's questions as its form asks them (Antigravity 1.5.21: q1, q2… each a choice, oneOf, or several, an
 * array of anyOf, and q1_other… for anything else, agy-1.5.21-acp-ask.jsonl). Undefined for a form that isn't one.
 */
function questionForm(schema: any): FormQuestion[] | undefined {
    const props = schema?.properties;
    if (!props || typeof props !== "object" || Array.isArray(props)) return undefined;
    const keys = Object.keys(props);
    const out: FormQuestion[] = [];
    for (const key of keys) {
        const s = props[key];
        if (/^q\d+_other$/.test(key) && keys.includes(key.slice(0, -"_other".length)) && s?.type === "string") continue;
        if (!/^q\d+$/.test(key) || typeof s?.title !== "string") return undefined;
        const multi = s.type === "array";
        const list = multi ? (s.items?.anyOf ?? s.items?.oneOf) : s.oneOf;
        if ((!multi && s.type !== "string") || !Array.isArray(list) || !list.every((o: any) => typeof o?.const === "string")) return undefined;
        const options = list.map((o: any) => ({ value: o.const as string, label: typeof o.title === "string" && o.title ? o.title : (o.const as string) }));
        out.push({ key, question: s.title, options, multi, ...(keys.includes(`${key}_other`) ? { other: `${key}_other` } : {}) });
    }
    return out.length ? out : undefined;
}

/** The line a finished call of the agent's own shows: its to-dos' progress, what the user answered its question. */
function ownSummary(c: { name: string; input: Record<string, unknown> }, answered?: AnsweredQuestion[]): ToolDisplay | undefined {
    if (c.name === "AskUserQuestion" && answered) return answeredDisplay(answered);
    if (c.name === "TodoWrite" && Array.isArray(c.input.todos)) {
        const todos = c.input.todos as { status?: string }[];
        return { summary: `${todos.filter((x) => x.status === "completed").length}/${todos.length} done` };
    }
    return undefined;
}

/** What a finished call said, and a diff to show for an edit. */
function toolOutput(t: ToolState, cwd: string): { text: string; display?: ToolDisplay } {
    const parts: string[] = [];
    let display: ToolDisplay | undefined;
    for (const c of t.content ?? []) {
        if (c?.type === "content" && c.content?.type === "text" && typeof c.content.text === "string") parts.push(c.content.text);
        else if (c?.type === "diff" && typeof c.path === "string" && typeof c.newText === "string") {
            const path = abs(c.path, cwd);
            display = { diff: { path: path.startsWith(cwd + "/") ? path.slice(cwd.length + 1) : path, before: typeof c.oldText === "string" ? c.oldText : "", after: c.newText } };
            parts.push(`Edited ${path}`);
        }
    }
    if (!parts.length && typeof t.rawOutput?.error === "string") parts.push(t.rawOutput.error);
    return { text: parts.join("\n"), ...(display ? { display } : {}) };
}

/**
 * A permission request as Cavvy's: a command as Bash, a change as Edit or Write of each path it names (Write with
 * its content when it says the file's whole new content; a delete or move as Edit with its `operation`), a fetch as
 * WebFetch, anything else as the agent's own tool by its title. Undefined when it can't be checked (no command, no
 * path, no address): refused.
 */
export function permissionFor(def: AgentCliDef, toolCall: any, known: Pick<ToolState, "kind" | "rawInput" | "locations" | "content"> | undefined, cwd: string): Omit<BackendPermission, "asksAlways" | "hooksOnly"> | undefined {
    if (!toolCall || typeof toolCall !== "object") return undefined;
    const kind = str(toolCall.kind) ?? known?.kind;
    const raw: Record<string, any> = toolCall.rawInput && typeof toolCall.rawInput === "object" ? toolCall.rawInput : (known?.rawInput ?? {});
    const locations = Array.isArray(toolCall.locations) && toolCall.locations.length ? toolCall.locations.filter((l: any) => typeof l?.path === "string") : known?.locations;
    const title = str(toolCall.title);
    switch (kind) {
        case "execute": {
            const command = commandOf(raw) ?? commandOf(known?.rawInput);
            return command ? { toolName: "Bash", input: { command }, title } : undefined;
        }
        case "edit":
        case "delete":
        case "move": {
            const paths = pathsOf(raw, locations, cwd);
            for (const k of ["source", "destination", "from", "to", "oldPath", "newPath"]) if (str(raw[k])) paths.push(abs(raw[k], cwd));
            const all = [...new Set(paths)];
            if (!all.length) return undefined;
            // Its diff: in the ask, or (Grok's) in the update before it.
            const content: any[] = Array.isArray(toolCall.content) && toolCall.content.length ? toolCall.content : (known?.content ?? []);
            const diff = content.find((c: any) => c?.type === "diff" && typeof c.newText === "string");
            const rel = (p: string) => (p.startsWith(cwd + "/") ? p.slice(cwd.length + 1) : p);
            const preview: ToolDisplay | undefined = kind === "delete" ? { summary: "Deletes the file" } : diff ? { diff: { path: rel(abs(String(diff.path ?? all[0]), cwd)), before: typeof diff.oldText === "string" ? diff.oldText : "", after: diff.newText } } : undefined;
            // Cavvy remembers a yes by tool and input: an edit whose whole new content it says is a Write of that
            // content, so the yes covers only that; a delete or move says so, so a yes to an edit doesn't cover it.
            const full = diff ? diff.newText : wholeContent(raw);
            const input = kind === "edit" && full !== undefined ? { file_path: all[0], content: full } : { file_path: all[0], ...(kind === "edit" ? {} : { operation: kind }) };
            return { toolName: "content" in input ? "Write" : "Edit", input, title, otherPaths: all.slice(1), ...(all.length > 1 ? { reason: `This change also writes ${all.slice(1).join(", ")}.` } : {}), ...(preview ? { preview } : {}) };
        }
        case "fetch": {
            const url = str(raw.url) ?? str(raw.Url);
            return url ? { toolName: "WebFetch", input: { url }, title } : undefined;
        }
    }
    return { toolName: def.name, input: raw, title: title ?? `${def.name} asks to use ${kind ?? "a tool"}` };
}

function optionValues(opt: ConfigOption): string[] {
    const out: string[] = [];
    for (const o of opt.options ?? []) {
        const x = o as any;
        if (typeof x?.value === "string") out.push(x.value);
        // Grouped options: { group, options: [...] }.
        for (const g of Array.isArray(x?.options) ? x.options : []) if (typeof g?.value === "string") out.push(g.value);
    }
    return out;
}

/** The file holds exactly this (an agent's write it reports after making it). */
function holds(path: string, content: string): boolean {
    const want = Buffer.from(content, "utf-8");
    let fd: number | undefined;
    try {
        // Not blocking on a pipe or device it names.
        fd = openSync(path, constants.O_RDONLY | constants.O_NONBLOCK);
        const st = fstatSync(fd);
        if (!st.isFile() || st.size !== want.length) return false;
        const buf = Buffer.alloc(want.length);
        return readSync(fd, buf, 0, want.length, 0) === want.length && buf.equals(want);
    } catch {
        return false;
    } finally {
        if (fd !== undefined) closeSync(fd);
    }
}

/** An error answer, rethrown with all it says (Grok's data: "Invalid params (unknown model id)"). */
function said(e: unknown): never {
    throw e instanceof AcpError ? new AcpError(errorText(e), e.code) : e;
}

/** ACP's `usage` on a prompt's answer, in Cavvy's terms. */
function acpUsage(raw: any): Usage {
    const n = (v: unknown) => (typeof v === "number" && Number.isFinite(v) && v > 0 ? v : 0);
    const usage: Usage = { inputTokens: n(raw?.inputTokens), outputTokens: n(raw?.outputTokens) };
    if (n(raw?.cachedReadTokens)) usage.cacheReadTokens = n(raw.cachedReadTokens);
    if (n(raw?.cachedWriteTokens)) usage.cacheWriteTokens = n(raw.cachedWriteTokens);
    if (n(raw?.thoughtTokens)) usage.reasoningTokens = n(raw.thoughtTokens);
    return usage;
}

function errorText(e: unknown): string {
    if (e instanceof AcpError) {
        const d = e.data as any;
        // Its data says more: a message (OpenCode), or a string (Grok's "Invalid params": "unknown model id").
        const detail = typeof d === "string" ? d : typeof d?.message === "string" ? d.message : undefined;
        const more = detail && detail !== e.message ? ` (${detail})` : "";
        return `${e.message}${more}`;
    }
    return e instanceof Error ? e.message : String(e);
}
