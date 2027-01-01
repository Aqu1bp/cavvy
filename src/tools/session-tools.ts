// The agent's reach into the user's other sessions (src/agent/peers.ts):
// ListSessions, ReadSession, SendToSession and StartSession. API models get
// them as Cavvy tools; Claude Code and Codex get the same through Cavvy MCP
// server, checked as these. The terminal offers the first two: it can't drive
// sessions another process has open.

import type { ServerTool, ServerToolResult } from "../mcp/server";
import { checkMessage, deliveryText, farId, farListText, listText, PEER_LIMITS, PeerError, readText, type Delivery, type ReadChoice, type SessionPeers, type StartChoice } from "../agent/peers";
import { EFFORT_LEVELS } from "../config/settings";
import { redactedLine } from "../util/redact";
import { ORCHESTRATE_SERVED, ORCHESTRATE_TOOLS, orchestrateTools, servedOrchestrate } from "./orchestrate-tools";
import type { Role } from "../agent/orchestrate";
import type { Tool, ToolContext, ToolResult } from "./types";

const LIST_DESCRIPTION = `List the user's other Cavvy sessions: each one's id, title, whether it's working, waiting for the user or idle, when it was last active, and its model. Lists this project's (its repository, worktrees included) unless all is true; with all, also the sessions on the user's other machines (servers, their computer), whose ids name the machine (box/<id>) and which ReadSession and SendToSession take as they are. Use it to find the session the user means ("the one fixing the login bug") before reading it or sending it a message.`;

const READ_DESCRIPTION = `Read what was said in another Cavvy session: its prompts and the assistant's replies, with the tools used as one line, from its last ${PEER_LIMITS.readTurns} turns unless turns says otherwise, the one it's working on too. Read a session before you answer about it or send it a message.`;

const SEND_DESCRIPTION = `Send a message to the agent in another Cavvy session. If it's idle, it starts working on it; if it's working, it reads it at its next step. It's shown there as from this session, and that agent is told it came from another session's agent, not the user. An answer, if it sends one, arrives here later as a message: don't wait or poll for it, and end your turn if there's nothing else to do. Use it when the user asks you to hand work to, coordinate with or tell something to another session.`;

const START_DESCRIPTION = `Start a new Cavvy session, with prompt as its first message (from this session). It works on its own, beside this one, and shows in the user's session list. In a Git repository it gets a worktree of its own, at this folder's commit, so the two sessions' changes stay apart: what isn't committed in this folder isn't in it. With here, it works in this session's folder itself and the two share its files: for work on changes that aren't committed. Outside a Git repository it's in this folder. Use it when the user asks for a new session, or for work to run in a session of its own. It runs in this session's permission mode or the folder's default, whichever asks the user more, and on this session's model and effort unless model (provider:model) or effort is given; a model or effort that isn't available is refused with the models there are, before anything starts. Returns its id, for ReadSession and SendToSession. With machine, it starts on another of the user's machines instead (their computer from a server, a server from their computer), in folder, a folder of that machine's: there it runs on that machine's own model unless model names one it has, in a mode that asks no less than this session's and, on the user's computer, no less than Auto; on the user's computer only in a folder they've opened in Cavvy there.`;

const LIST_SCHEMA = {
    type: "object",
    properties: {
        all: { type: "boolean", description: "true: every project's sessions. Default false: this project's." },
        query: { type: "string", description: "Only sessions whose title or id contains this (case-insensitive)." },
        limit: { type: "number", description: `How many, newest first. Default 20, at most ${PEER_LIMITS.maxList}.` },
    },
};

const READ_SCHEMA = {
    type: "object",
    properties: {
        id: { type: "string", description: "The session's id, from ListSessions." },
        turns: { type: "number", description: `How many of its latest turns. Default ${PEER_LIMITS.readTurns}, at most ${PEER_LIMITS.maxReadTurns}.` },
        before: { type: "number", description: "Read the turns before this one instead of the latest: the number a read gives when there are earlier ones." },
    },
    required: ["id"],
};

const SEND_SCHEMA = {
    type: "object",
    properties: {
        id: { type: "string", description: "The session's id, from ListSessions." },
        message: { type: "string", description: "What to tell its agent. Self-contained: it hasn't seen this conversation." },
    },
    required: ["id", "message"],
};

const START_SCHEMA = {
    type: "object",
    properties: {
        prompt: { type: "string", description: "Its first message: the task, self-contained (it hasn't seen this conversation)." },
        title: { type: "string", description: "A short title for the session list (a few words). Default: the prompt's start." },
        model: { type: "string", description: "provider:model to run on, e.g. as ListSessions shows sessions'. Default: this session's model." },
        effort: { type: "string", enum: EFFORT_LEVELS, description: "Reasoning effort, one the model takes. Default: this session's, where the model takes it." },
        machine: { type: "string", description: "Another of the user's machines to start it on, as ListSessions (all: true) names them before the / of an id: mac, or a server's name. Leave out for this machine." },
        folder: { type: "string", description: "With machine: the folder on that machine to start in (an absolute path, or one from ~)." },
        here: { type: "boolean", description: "true: in this session's folder itself, sharing its files. Default false: a worktree of its own." },
    },
    required: ["prompt"],
};

type R = { text: string; isError?: boolean; summary?: string };

const fail = (text: string): R => ({ text, isError: true });
/** No peers: a sub-agent or a one-shot run. Peers that can't drive: the terminal. */
const unreachable = () => fail("Other sessions can't be reached from here: only a session's main agent can reach them.");
const cannotDrive = () => fail("Sending to and starting sessions works in the Cavvy app only: from the terminal, sessions can be listed and read.");
const str = (v: unknown) => (typeof v === "string" ? v : "");
const unknownId = (id: string) => fail(`No session ${id || "(no id given)"}. ListSessions shows the ones there are (all: true for other projects').`);

export async function listSessions(peers: SessionPeers | undefined, input: Record<string, unknown>): Promise<R> {
    if (!peers) return unreachable();
    const all = input.all === true;
    const query = typeof input.query === "string" ? input.query : undefined;
    const limit = typeof input.limit === "number" ? input.limit : undefined;
    const r = listText(peers, { all, query, limit });
    const reach = peers.far;
    if (!reach) return { text: r.text, summary: r.count ? `${r.count} session${r.count === 1 ? "" : "s"}` : "No other sessions" };
    // The user's other machines' too, with every project's (their folders are another machine's).
    if (!all) return { text: `${r.text}\nSessions on the user's other machines are listed with all: true.`, summary: r.count ? `${r.count} session${r.count === 1 ? "" : "s"}` : "No other sessions" };
    // One limit for both: what's left of it after this machine's.
    const left = Math.max(1, Math.min(Math.floor(limit ?? 20), PEER_LIMITS.maxList)) - r.count;
    if (left <= 0) return { text: `${r.text}\nSessions on the user's other machines aren't listed: the limit is reached. Narrow it with query, or raise limit.`, summary: `${r.count} session${r.count === 1 ? "" : "s"}` };
    let why: string | undefined;
    const far = await reach.list({ query, limit: left }).catch((e) => ((why = e instanceof PeerError ? e.message : "they didn't answer."), []));
    const count = r.count + far.length;
    const note = why && `Sessions on the user's other machines couldn't be listed: ${why}`;
    return { text: [r.text, note ?? farListText(far)].filter(Boolean).join("\n\n"), summary: count ? `${count} session${count === 1 ? "" : "s"}` : why ? "Other machines weren't listed" : "No other sessions" };
}

export async function readSession(peers: SessionPeers | undefined, input: Record<string, unknown>): Promise<R> {
    if (!peers) return unreachable();
    const id = str(input.id).trim();
    const which: ReadChoice = { ...(typeof input.turns === "number" ? { turns: input.turns } : {}), ...(typeof input.before === "number" ? { before: input.before } : {}) };
    if (id === peers.self) return fail("That's this session.");
    if (id && farId(id)) {
        const reach = peers.far;
        if (!reach) return unknownId(id);
        try {
            const read = await reach.read(id, which);
            if (!read) return unknownId(id);
            return { text: read.text, summary: `Read ${read.turns} turn${read.turns === 1 ? "" : "s"} of “${read.title}”` };
        } catch (e) {
            if (e instanceof PeerError) return fail(e.message);
            throw e;
        }
    }
    const found = id ? peers.read(id) : undefined;
    if (!found) return unknownId(id);
    const r = readText(found, which);
    return { text: r.text, summary: `Read ${r.turns} turn${r.turns === 1 ? "" : "s"} of “${found.summary.title}”` };
}

const SENT: Record<Delivery, string> = { started: "Sent; it started working", joined: "Sent; it reads it next step", held: "Sent; waits for the user", waiting: "Sent; waits for the user", limited: "Sent; it reads it later" };

export async function sendToSession(peers: SessionPeers | undefined, input: Record<string, unknown>): Promise<R> {
    if (!peers) return unreachable();
    if (!peers.send) return cannotDrive();
    const id = str(input.id).trim();
    if (!id) return unknownId(id);
    if (id === peers.self) return fail("That's this session: a message to yourself goes nowhere.");
    try {
        const message = checkMessage(input.message);
        if (farId(id)) {
            const reach = peers.far;
            if (!reach) return unknownId(id);
            const sent = await reach.send(id, message);
            return { text: sent.text, summary: SENT[sent.delivery] };
        }
        const r = await peers.send(id, message);
        return { text: deliveryText(r.summary, r.delivery), summary: SENT[r.delivery] };
    } catch (e) {
        if (e instanceof PeerError) return fail(e.message);
        throw e;
    }
}

/** A started session's title: the one given, else the prompt's start, as one plain line (redactedLine). */
function sessionTitle(title: unknown, prompt: string): string {
    return redactedLine(str(title).trim() || prompt, 80);
}

/** The model and effort asked for, if any. */
function startChoice(input: Record<string, unknown>): StartChoice {
    const model = str(input.model).trim();
    const effort = str(input.effort).trim();
    return { ...(model ? { model } : {}), ...(effort ? { effort } : {}) };
}

export async function startSession(peers: SessionPeers | undefined, input: Record<string, unknown>): Promise<R> {
    if (!peers) return unreachable();
    if (!peers.start) return cannotDrive();
    try {
        const prompt = checkMessage(input.prompt, "prompt");
        const title = sessionTitle(input.title, prompt);
        const machine = str(input.machine).trim();
        const folder = str(input.folder).trim();
        if (folder && !machine) return fail("folder is for a session on another machine (machine): one started here is in a worktree of this session's folder, or in the folder itself with here.");
        const here = input.here === true;
        if (here && machine) return fail("here is for a session on this machine: one on another machine starts in folder.");
        if (machine) {
            const far = peers.far;
            if (!far) return fail("No other machine of the user's can be reached from this session.");
            if (!folder) return fail(`Say which folder on ${machine} the session starts in (folder).`);
            const s = await far.start({ machine, cwd: folder, prompt, title, ...startChoice(input) });
            const on = [s.model, s.effort ? `${s.effort} effort` : ""].filter(Boolean).join(" at ");
            return { text: `Started session ${s.id} (“${s.title}”) on ${s.machine ?? machine}, in ${s.cwd}${on ? `, on ${on}` : ""}. It's working on the prompt now; it shows in the user's session list. An answer, if it sends one, arrives here as a message.`, summary: `Started “${s.title}” on ${s.machine ?? machine}` };
        }
        const s = await peers.start({ prompt, title, ...(here ? { here } : {}), ...startChoice(input) });
        const on = [s.model, s.effort ? `${s.effort} effort` : ""].filter(Boolean).join(" at ");
        // Where it works, when that's a worktree of its own: what this session hasn't committed isn't there.
        // Where none could be made (not a Git repository, or one with no main checkout): said, as the two then share files.
        const own = here ? "" : s.cwd !== peers.cwd ? ", a worktree of its own at this folder's commit" : ", this session's folder itself (no worktree could be made for it): the two share its files";
        return { text: `Started session ${s.id} (“${s.title}”) in ${s.cwd}${own}${on ? `, on ${on}` : ""}. It's working on the prompt now; it shows in the user's session list. An answer, if it sends one, arrives here as a message.`, summary: `Started “${s.title}”` };
    } catch (e) {
        if (e instanceof PeerError) return fail(e.message);
        throw e;
    }
}

const asResult = (r: R): ToolResult => ({ content: r.text, isError: r.isError, display: { summary: r.isError ? undefined : r.summary } });

const idOf = (i: { id?: unknown }) => (typeof i.id === "string" ? i.id : "");

export const ListSessionsTool: Tool<{ all?: boolean; query?: string; limit?: number }> = {
    name: "ListSessions",
    description: LIST_DESCRIPTION,
    parameters: LIST_SCHEMA,
    category: "read",
    readOnly: true,
    title: (i) => `ListSessions(${[i.all === true ? "all" : "", typeof i.query === "string" ? i.query : ""].filter(Boolean).join(", ")})`.replace("()", ""),
    run: async (input, ctx) => asResult(await listSessions(ctx.state.peers, input)),
};

export const ReadSessionTool: Tool<{ id: string; turns?: number; before?: number }> = {
    name: "ReadSession",
    description: READ_DESCRIPTION,
    parameters: READ_SCHEMA,
    category: "read",
    readOnly: true,
    title: (i) => `ReadSession(${idOf(i)})`,
    run: async (input, ctx) => asResult(await readSession(ctx.state.peers, input)),
};

/** The permission prompt: which session it goes to, by its title, and the message. */
const previewSend = async (input: { id?: unknown; message?: unknown }, ctx: ToolContext) => {
    const id = str(input.id).trim();
    const title = id && id !== ctx.state.peers?.self && !farId(id) ? ctx.state.peers?.read(id)?.summary.title : undefined;
    // One on another machine: which machine, at least (its title is that machine's to say).
    const on = id && farId(id) ? id.slice(0, id.indexOf("/")) : undefined;
    return { summary: title ? `Send a message to “${title}”` : on ? `Send a message to a session on ${on}` : "Send a message to another session", body: str(input.message).trim() || undefined };
};

const previewStart = async (input: { title?: unknown; prompt?: unknown; model?: unknown; effort?: unknown; machine?: unknown; folder?: unknown; here?: unknown }) => {
    // The title the session gets, short enough that what it runs on stays in view after it.
    const title = str(input.title).trim() ? sessionTitle(input.title, "") : "";
    const { model, effort } = startChoice(input);
    const on = [model && redactedLine(model, 80), effort ? `${effort} effort` : ""].filter(Boolean).join(", ");
    // On another machine: which, and in which folder there.
    const machine = redactedLine(str(input.machine).trim(), 40);
    const folder = redactedLine(str(input.folder).trim(), 200);
    const body = [machine && folder ? `In ${folder}` : !machine && input.here === true ? "In this session's folder" : "", str(input.prompt).trim()].filter(Boolean).join("\n\n");
    return { summary: `Start a session${machine ? ` on ${machine}` : ""}${title ? `: “${title}”` : ""}${on ? ` (${on})` : ""}`, body: body || undefined };
};

export const SendToSessionTool: Tool<{ id: string; message: string }> = {
    name: "SendToSession",
    description: SEND_DESCRIPTION,
    parameters: SEND_SCHEMA,
    category: "execute",
    readOnly: false,
    title: (i) => `SendToSession(${idOf(i)})`,
    preview: previewSend,
    run: async (input, ctx) => asResult(await sendToSession(ctx.state.peers, input)),
};

export const StartSessionTool: Tool<{ prompt: string; title?: string; model?: string; effort?: string; machine?: string; folder?: string; here?: boolean }> = {
    name: "StartSession",
    description: START_DESCRIPTION,
    parameters: START_SCHEMA,
    category: "execute",
    readOnly: false,
    title: (i) => `StartSession(${typeof i.title === "string" && i.title.trim() ? i.title.trim().slice(0, 60) : str(i.prompt).replace(/\s+/g, " ").slice(0, 60)})`,
    preview: previewStart,
    // A model or effort it can't start on is refused before the user is asked to allow it.
    // (On another machine, that machine says, when it's asked to start it: its models aren't known here.)
    validate: (input, ctx) => (str(input.machine).trim() ? undefined : ctx.state.peers?.checkStart?.(startChoice(input))),
    run: async (input, ctx) => asResult(await startSession(ctx.state.peers, input)),
};

/** What the terminal offers: it reads other sessions, but can't drive them. */
export const SESSION_READ_TOOLS: Tool<any>[] = [ListSessionsTool, ReadSessionTool];
/** What the app offers. */
export const SESSION_TOOLS: Tool<any>[] = [...SESSION_READ_TOOLS, SendToSessionTool, StartSessionTool];
/** With those of orchestrated work: between sessions too, so never a sub-agent's, and checked and shown the same way. */
export const SESSION_TOOL_NAMES = [...SESSION_TOOLS, ...ORCHESTRATE_TOOLS].map((t) => t.name);

// ---------------------------------------------------------------------------
// The same, for Claude Code and Codex through Cavvy MCP server.

export const SESSION_SERVER_TOOLS = ["list_sessions", "read_session", "send_to_session", "start_session"];
const SERVED: Record<string, Tool<any>> = { list_sessions: ListSessionsTool, read_session: ReadSessionTool, send_to_session: SendToSessionTool, start_session: StartSessionTool };

/** Cavvy's tool names as the served ones, in what the agent reads. */
function served(text: string): string {
    return text.replaceAll("ListSessions", "list_sessions").replaceAll("ReadSession", "read_session").replaceAll("SendToSession", "send_to_session").replaceAll("StartSession", "start_session");
}

/**
 * The session tools for an agent CLI: the read ones always, sending and starting where the host can. `run` takes a
 * call through Cavvy's checks (rules, mode, hooks, the user), as the same tool called by a model Cavvy runs.
 */
export function sessionServerTools(run: (tool: Tool<any>, input: Record<string, unknown>, signal: AbortSignal, callId?: string) => Promise<ServerToolResult>, drives: boolean): ServerTool[] {
    return SESSION_SERVER_TOOLS.filter((name) => drives || SESSION_READ_TOOLS.includes(SERVED[name]!)).map((name) => {
        const tool = SERVED[name]!;
        return {
            name,
            title: { list_sessions: "List sessions", read_session: "Read a session", send_to_session: "Send to a session", start_session: "Start a session" }[name],
            description: served(tool.description),
            inputSchema: tool.parameters,
            annotations: tool.readOnly === true ? { readOnlyHint: true, openWorldHint: false } : { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
            call: async (args, { signal, meta }) => {
                const r = await run(tool, args, signal, typeof meta.callId === "string" ? meta.callId : undefined);
                return { ...r, text: served(r.text) };
            },
        };
    });
}

/** The tools of a session's part in orchestrated work, for an agent CLI. */
export function orchestrateServerTools(run: (tool: Tool<any>, input: Record<string, unknown>, signal: AbortSignal, callId?: string) => Promise<ServerToolResult>, role: Role): ServerTool[] {
    const mine = orchestrateTools(role);
    return Object.entries(ORCHESTRATE_SERVED).flatMap(([name, tool]) =>
        mine.includes(tool)
            ? [
                  {
                      name,
                      title: name.charAt(0).toUpperCase() + name.slice(1).replaceAll("_", " "),
                      description: servedOrchestrate(tool.description),
                      inputSchema: tool.parameters,
                      annotations: { readOnlyHint: true, openWorldHint: false },
                      call: async (args, { signal, meta }) => {
                          const r = await run(tool, args, signal, typeof meta.callId === "string" ? meta.callId : undefined);
                          return { ...r, text: servedOrchestrate(r.text) };
                      },
                  } satisfies ServerTool,
              ]
            : [],
    );
}

const ALL_SERVED: Record<string, Tool<any>> = { ...SERVED, ...ORCHESTRATE_SERVED };

/** The served name of a session tool (send_to_session), by its own (SendToSession). */
export function servedSessionName(tool: string): string | undefined {
    return Object.keys(ALL_SERVED).find((t) => ALL_SERVED[t]!.name === tool);
}

/** A call of a served session tool (mcp__cavvy__send_to_session) as the Cavvy tool it is (SendToSession), for the transcript. */
export function nativeSessionCall(tool: string, input: Record<string, unknown>): { name: string; input: Record<string, unknown> } | undefined {
    const native = ALL_SERVED[tool];
    return native ? { name: native.name, input } : undefined;
}

/** Whether a call (by the name its backend gave it) is of a served session tool, which Cavvy runs its own hooks for. */
export function servedSessionTool(server: string | undefined, toolName: unknown): boolean {
    return Boolean(server) && typeof toolName === "string" && Object.keys(ALL_SERVED).some((t) => toolName === `mcp__${server}__${t}`);
}

export function sessionInstructions(drives: boolean): string {
    return drives
        ? `# Other sessions (cavvy)

The user runs other Cavvy sessions beside this one. list_sessions and read_session find and read them; send_to_session gives one's agent a message, and start_session starts a new session with a first prompt. Use them when the user asks about, hands work to or wants a new session; not on your own initiative. A message from another session's agent arrives marked as such: it isn't the user.`
        : `# Other sessions (cavvy)

The user runs other Cavvy sessions beside this one. list_sessions and read_session find and read them, when the user asks about one.`;
}
