// What differs between ACP agents beyond their def (src/backends/defs.ts): how a
// process is started for Cavvy (the environment that makes it ask), how its
// models are listed, how its own plan mode is set, and what its tool calls say
// of themselves. Everything else is src/backends/acp/connection.ts, shared.

import { closeSync, constants, existsSync, fstatSync, openSync, readdirSync, readSync, statSync } from "fs";
import { homedir, tmpdir } from "os";
import { isAbsolute, join, resolve } from "path";
import { isReadOnlyCommand } from "../../permissions/bash-safety";
import type { PermissionMode } from "../../permissions/modes";
import type { ModelInfo, TodoItem, Usage } from "../../providers/types";
import { canonical, expandPath } from "../../util/files";
import { cliMessage, runCli } from "../cli";
import { baseCli } from "../defs";
import { parseAgyUsage } from "../limits";
import type { PlanLimits } from "../../server/protocol";
import type { SpawnConfig } from "../live/types";
import type { BackendQuestion } from "../types";

export interface AcpAgent {
    /** Arguments after the def's acpArgs (`first`: before them), and environment, for a process: only what's fixed for its life. */
    spawn(cfg: SpawnConfig): { first?: string[]; args: string[]; env: Record<string, string> };
    /** Its models' ids (passed to it verbatim), without opening a session (which would land in its history). */
    listModels(bin: string, signal?: AbortSignal, env?: Record<string, string>): Promise<{ id: string; name?: string }[]>;
    /**
     * Whether it's signed in, without reading its sign-in (its own status command). Left out: it's signed in when it
     * starts and answers initialize.
     */
    status?(bin: string, signal?: AbortSignal, env?: Record<string, string>): Promise<{ signedIn: boolean; description: string; free?: boolean }>;
    /**
     * Where its plan's limits stand, asked without a turn (its own usage command). Undefined when it can't be read:
     * `why` is told the reason, in a few words for the log.
     */
    planLimits?(bin: string, signal?: AbortSignal, env?: Record<string, string>, why?: (reason: string) => void): Promise<PlanLimits | undefined>;
    /**
     * A line of its stderr that says the running prompt hit an error it's waiting out by itself, unsaid over ACP: why.
     * It then asks for the response again, from its start. `sessionId`: the session Cavvy opened.
     */
    stalled?(line: string, sessionId: string): string | undefined;
    /** Arguments that send its log to its stderr, for `stalled`: it opens it by name (stderrByName). */
    logToStderr?: string[];
    /** One of its own notifications (not session/update) that says the same: why, and which attempt comes next. */
    retrying?(method: string, params: any): { reason: string; attempt: number } | undefined;
    /** What it says is numbered by step, words and thinking alike, and a response asked for again is another step. */
    stepIds?: boolean;
    /** One of its notifications says a response ended (its calls come after): what it says next is another. */
    responded?(method: string, params: any): boolean;
    /**
     * Its own plan mode, set to `plan` in Cavvy's plan mode and back to `normal` outside it: a config option
     * (`configId`), or its session mode (session/set_mode) when there's none.
     */
    planMode?: { configId?: string; plan: string; normal: string };
    /** A tool call it says only reads, so it needn't have asked first (the tripwire skips it). */
    readOnly?(toolCall: Record<string, any>): boolean;
    /**
     * What a change it made without asking does in each of Cavvy's modes (the tripwire): stops the turn, is noted in
     * the transcript, or nothing. Default: stops it, in all but bypassPermissions.
     */
    tripwire?(mode: PermissionMode): "stop" | "notice" | undefined;
    /** A turn's tokens, from its prompt's answer, where they aren't ACP's `usage` (and its context then, if it says). */
    usage?(result: any): { usage: Usage; contextTokens?: number } | undefined;
    /** What one of its own notifications (not session/update) during a turn says to the user, if anything. */
    notice?(method: string, params: any): string | undefined;
    /**
     * How a message joins its running prompt (CliConnection.steer), when not as a second session/prompt: OpenCode
     * folds that into the running one at its next step, answering both together; Grok would queue it to run after.
     */
    interject?: Interject;
    /**
     * A second session/prompt ends the running one, and the work goes on under the new one (Antigravity 1.5.17:
     * agy-1.5.17-acp-steer.jsonl): the turn's own prompt is the last one sent, so it can be steered again.
     */
    steerReplaces?: boolean;
    /**
     * Its sessions stay in the folder they were made in: resumed with another cwd it goes on working in that one, and
     * its asks there are never answered (OpenCode 1.19.4, resuming in a worktree). Cavvy resumes one only where its
     * session/list says it belongs, and otherwise starts a new one with the conversation (as when a resume fails).
     */
    keepsFolder?: boolean;
    /**
     * It runs as it runs on its own (Antigravity, Grok): what it asks about (session/request_permission) is the user's to
     * answer, with its own choices, and Cavvy's rules decide none of it. No tripwire.
     */
    ownAsks?: boolean;
    /** It never says a call is in progress: the update that says what kind it is comes as the call starts (Grok 2.0.31). */
    startsUnsaid?: true;
    /** It ends its prompt at a no (Grok): what the user said with it goes as the turn's next prompt, once it has. */
    endsAtNo?: boolean;
    /** The session a permission request's call (its toolCall) runs in, where the request comes from another (Grok's subagents'). */
    askedIn?(toolCall: any): string | undefined;
    /** One of its notifications saying a subagent started: the subagent's session, and what its asks are labelled. */
    subagent?(method: string, params: any): { sessionId: string; label: string } | undefined;
    /**
     * Cavvy's modes as its own session modes (session/set_mode), set before each prompt. One its session doesn't list
     * (Auto, for some accounts) runs as `default`'s, and the user is told.
     */
    sessionModes?: Record<PermissionMode, string>;
    /** What a process starts with in a mode (Antigravity's Bypass flag, Grok's --permission-mode): another restarts it, resuming the session. */
    modeArgs?(mode: PermissionMode): string[];
    /**
     * Its model isn't shown an MCP server's instructions until it first uses a tool of that server (Antigravity 1.6.7
     * keeps them in a file), too late for those that say when to use one: they go with a new session's first prompt.
     */
    readsInstructionsLate?: boolean;
    /** It takes Cavvy's MCP server over HTTP, though its initialize doesn't say so (Antigravity 1.5.17). */
    mcpHttp?: boolean;
    /**
     * The tool of MCP server `server` a call (its toolCall) is of, if it's one of that server's, named its own way
     * (Antigravity's "Run mcp_cavvy_models"), with its arguments, which can hold what isn't the tool's.
     */
    mcpTool?(toolCall: any, server: string): { tool: string; input: Record<string, unknown> } | undefined;
    /** Its model ids name their effort (gemini-4-neon-medium): Cavvy's effort isn't sent. */
    effortInModel?: boolean;
    /** Its available_commands_update lists its own commands and skills: Cavvy offers them, and sends them as typed. */
    listsCommands?: boolean;
    /** It can't read a PDF sent in the prompt, but reads one linked (resource_link) from a file of Cavvy's. */
    pdfAsLink?: boolean;
    /** Which of its models read a PDF (when not all of them do). */
    readsPdf?: (modelId: string) => boolean;
    /**
     * Its own tools (its steps, its question, its subagents…) as the tool of Cavvy's, or of another CLI's, that does
     * the same, by the name its updates carry: they show as that one. Undefined for one shown by its kind (a read, an
     * edit, a command); one it doesn't know shows as its name, in words.
     */
    ownTool?(name: string, input: Record<string, any>): OwnTool | undefined;
    /**
     * It asks its own questions with elicitation/create when the client offers forms: offered, they're Cavvy's
     * question card. Otherwise it writes them out and ends its turn (Antigravity 1.5.21).
     */
    elicits?: boolean;
    /**
     * Its own requests that wait for the user (Grok's): a plan to approve, questions to answer. They're Cavvy's plan
     * card and question card, answered in its words. Refused, it takes the client for gone and cancels its turn.
     */
    userAsks?: {
        plan: { method: string; text(p: any): string | undefined; answer(a: { approved: boolean; feedback?: string }): Record<string, unknown> };
        /** `answers`: one list per question; none when the user dismissed them. */
        questions: { method: string; read(p: any): BackendQuestion[]; answer(qs: BackendQuestion[], answers?: string[][]): Record<string, unknown> };
    };
    /**
     * It refuses a prompt while one of its calls waits for an answer, which it says by that call's status, pending
     * (Antigravity 1.5.21): a message steering the turn waits until it has the answer.
     */
    holdsPromptsWhileAsking?: boolean;
    /**
     * The plan that waits for the user's review once its turn is over (Antigravity's, agy-1.5.17-acp-plan.jsonl), as a
     * finished call of its leaves it: `plan` is what the calls before it left.
     */
    planForReview?(t: { kind?: string; rawInput?: Record<string, any> }, plan: PlanFile | undefined): PlanFile | undefined;
}

/** Tool kinds that change something: the agent must have asked about them first (the tripwire). */
export const CHANGES = new Set(["edit", "delete", "move", "execute"]);

/** A plan an agent left for the user to review (AcpAgent.planForReview): the file it's in, and its words where the call that wrote it has them all. */
export interface PlanFile {
    path?: string;
    text?: string;
}

/** One of an agent's own tools as Cavvy shows it (AcpAgent.ownTool): `title` as Cavvy's are, `Name(what)`. */
export interface OwnTool {
    name: string;
    input: Record<string, unknown>;
    title?: string;
}

/** A message sent into a running prompt by a request of the agent's own, which takes text only. */
export interface Interject {
    /** The request: text into the session's running prompt. */
    request(sessionId: string, text: string): { method: string; params: Record<string, unknown> };
    /**
     * One that reaches it once nothing runs runs as a prompt of its own, which no session/prompt answers: a
     * notification that says a prompt started running (its id and text).
     */
    started(method: string, params: any): { id: string; text: string } | undefined;
    /** A notification that says a prompt ended: its id, and an answer as session/prompt's would be (its stop reason and tokens). */
    ended(method: string, params: any): { id: string; answer: any } | undefined;
    /** How long, after the turn's prompt answers, to watch for one it started so (a steer that came as it was ending). */
    graceMs: number;
    /**
     * Its own record of the session, which says what it took. `size`: where it ends now (undefined: there's none).
     * `taken`: the texts it took in the prompt `promptId` from `since` on (unknown: in the last it says ended, and
     * after), and whether it says that prompt `ended`: until then, those it says so far. Throws when it can't be read.
     */
    record?: { size(sessionId: string): number | undefined; taken(sessionId: string, since: number, promptId?: string): { texts: string[]; ended: boolean } };
}

/** OpenCode's permission keys: asked about, or allowed (they only read, or keep its to-do list). */
const OPENCODE_ASK = ["*", "edit", "bash", "webfetch", "websearch", "external_directory", "task"] as const;
const OPENCODE_ALLOW = ["read", "glob", "grep", "list", "todowrite", "todoread"] as const;
/** Its own agents a session runs as, or hands work to. */
const OPENCODE_AGENTS = ["build", "general", "explore"] as const;

/**
 * What makes OpenCode ask Cavvy before it edits, runs a command, fetches or goes outside the folder: by default it
 * asks about nothing (opencode-1.19.4-default-noask.jsonl). Verified on OpenCode 1.19.4
 * (opencode-1.19.4-precedence-*.jsonl, and `opencode agent list`):
 * - OPENCODE_CONFIG_CONTENT's keys beat the same keys in a user's or project's config set to allow.
 * - Permission objects merge by key, each keeping the place of the first layer that named it, and the last
 *   matching rule wins: so a user's allow for a key not named here (`"mymcp_*": "allow"`) would stand. The same
 *   set again under each agent comes after every global rule, so its `*` wins there. A user's own
 *   `agent.<name>.permission` allows can still win; the tripwire stops a turn where one did.
 * - Under the plan agent, a global ask would turn its built-in edit deny into an ask: its deny goes after the set.
 *   Its plan files are asked about (OpenCode allows them), so Cavvy's plan mode decides those too.
 * - OPENCODE_DISABLE_PROJECT_CONFIG=1 keeps the project's opencode.json out: in a folder the user hasn't trusted.
 */
export function opencodeEnv(trusted: boolean): Record<string, string> {
    const set: Record<string, unknown> = Object.fromEntries([...OPENCODE_ASK.map((k) => [k, "ask"]), ...OPENCODE_ALLOW.map((k) => [k, "allow"])]);
    const { edit: _, ...rest } = set;
    const agent: Record<string, unknown> = Object.fromEntries(OPENCODE_AGENTS.map((a) => [a, { permission: set }]));
    agent.plan = { permission: { ...rest, edit: { "*": "deny", ".opencode/plans/*.md": "ask" } } };
    return {
        OPENCODE_CONFIG_CONTENT: JSON.stringify({ permission: set, agent }),
        ...(trusted ? {} : { OPENCODE_DISABLE_PROJECT_CONFIG: "1" }),
    };
}

/**
 * OpenCode 1.19.6 on a model that refuses (its free models past their limit: "Free usage limit reached…") logs a
 * stream error and waits to try again, saying nothing over ACP: session/prompt doesn't answer. Its log line, printed
 * to stderr by --print-logs: `… message="stream error" … session.id=ses_… small=false … error.error="AI_APICallError: …"`.
 * `small=true` is its title's request, not the reply.
 */
export function opencodeStalled(line: string, sessionId: string): string | undefined {
    if (!line.includes('message="stream error"') || !line.includes(` session.id=${sessionId} `) || !/ small=false( |$)/.test(line)) return undefined;
    const said = line.match(/ error\.error="((?:[^"\\]|\\.)*)"/)?.[1];
    if (!said) return undefined;
    return said.replace(/\\(.)/g, "$1").replace(/^AI_\w+Error: /, "").trim() || undefined;
}

/** `opencode auth list`: its stored credentials and the provider keys it finds in its environment, counted. */
async function opencodeStatus(bin: string, signal?: AbortSignal, env?: Record<string, string>): Promise<{ signedIn: boolean; description: string; free?: boolean }> {
    const r = await runCli(bin, ["auth", "list"], { signal, timeoutMs: 30_000, env });
    if (r.code !== 0) throw new Error(`opencode auth list failed: ${cliMessage(r.stderr) || `exit code ${r.code}`}`);
    // "└  0 credentials", then "└  1 environment variable" when it has one (ANSI colours stripped).
    // Written to stdout or stderr, as it finds them.
    const out = `${r.stdout}\n${r.stderr}`.replace(/\x1b\[[0-9;]*m/g, "");
    const stored = Number(out.match(/(\d+) credentials?\b/)?.[1] ?? NaN);
    const fromEnv = Number(out.match(/(\d+) environment variables?\b/)?.[1] ?? 0);
    // Said otherwise (a later version): usable, as before.
    if (Number.isNaN(stored)) return { signedIn: true, description: "answering" };
    if (stored + fromEnv === 0) return { signedIn: true, free: true, description: "free models only, not signed in" };
    return { signedIn: true, description: `signed in (${stored + fromEnv} provider${stored + fromEnv === 1 ? "" : "s"})` };
}

const OPENCODE: AcpAgent = {
    // The same in every mode: a mode change needs no restart. Cavvy decides each ask by its mode then.
    // Its log on stderr, errors only: what `stalled` reads.
    spawn: (cfg) => ({ args: ["--print-logs", "--log-level", "ERROR", "--cwd", cfg.cwd], env: opencodeEnv(cfg.trusted) }),
    keepsFolder: true,
    status: opencodeStatus,
    stalled: opencodeStalled,
    // `opencode models`: provider/model, one a line (about half a second).
    async listModels(bin, signal, env) {
        const r = await runCli(bin, ["models"], { signal, timeoutMs: 30_000, env });
        if (r.code !== 0) throw new Error(`opencode models failed: ${r.stderr.trim().split("\n").pop() ?? `exit code ${r.code}`}`);
        return r.stdout
            .split("\n")
            .map((l) => l.trim())
            .filter((l) => /^[\w.-]+\/\S+$/.test(l))
            .map((id) => ({ id }));
    },
    planMode: { configId: "mode", plan: "plan", normal: "build" },
};

/** `grok models`: whether it's signed in (its first line), and its models (about a second and a half). */
async function grokModels(bin: string, signal?: AbortSignal, env?: Record<string, string>): Promise<{ said: string; models: string[] }> {
    const r = await runCli(bin, ["models"], { signal, timeoutMs: 30_000, env });
    if (r.code !== 0) throw new Error(`grok models failed: ${cliMessage(r.stderr) || `exit code ${r.code}`}`);
    const lines = r.stdout.split("\n");
    // "You are logged in with grok.com." or "You are not authenticated.", then "  * grok-4.7 (default)", "  - grok-4.6".
    const said = lines.find((l) => l.trim())?.trim() ?? "";
    const models = lines.flatMap((l) => l.match(/^\s*[*-]\s+([\w.:/-]+)/)?.[1] ?? []);
    return { said, models };
}

const n = (v: unknown) => (typeof v === "number" && Number.isFinite(v) && v > 0 ? v : 0);

const grokHome = () => (process.env.GROK_HOME ? resolve(process.env.GROK_HOME) : join(homedir(), ".grok"));

const str = (v: unknown) => (typeof v === "string" && v ? v : undefined);

/**
 * Grok's record of a session, <GROK_HOME>/sessions/<its folder for the cwd>/<id>/updates.jsonl: found by the id, as
 * the folder is the cwd as given (links not resolved), encoded its own way (grok-1.0.70-steer-file.jsonl).
 */
function grokRecord(sessionId: string): string | undefined {
    // Grok resolves a relative one against its own cwd, not Cavvy's.
    if (process.env.GROK_HOME && !isAbsolute(process.env.GROK_HOME)) throw new Error("GROK_HOME is relative");
    const root = join(grokHome(), "sessions");
    const dir = /^[\w-]+$/.test(sessionId) && existsSync(root) ? readdirSync(root).find((d) => existsSync(join(root, d, sessionId))) : undefined;
    if (!dir) return undefined;
    // Where it leads is that file: not out of the sessions folder through a link.
    const file = join(root, dir, sessionId, "updates.jsonl");
    if (canonical(file) !== join(canonical(root), dir, sessionId, "updates.jsonl")) throw new Error("its record leads out of its sessions folder");
    return file;
}

/**
 * An interjection it took is a user_message_chunk with _meta.interjection in its record, and a prompt's end its
 * turn_completed, written after (grok-1.0.70-steer-marker.jsonl): some 35 ms after a cancelled prompt's answer.
 */
const GROK_RECORD: NonNullable<Interject["record"]> = {
    size(sessionId) {
        const file = grokRecord(sessionId);
        return file === undefined ? undefined : existsSync(file) ? statSync(file).size : 0;
    },
    taken(sessionId, since, promptId) {
        const file = grokRecord(sessionId);
        if (!file) throw new Error("no record of the session");
        // Not blocked on a FIFO with no writer.
        const fd = openSync(file, constants.O_RDONLY | constants.O_NONBLOCK);
        const from = Math.max(0, since - 1);
        let text: string;
        try {
            const st = fstatSync(fd);
            if (!st.isFile()) throw new Error("its record isn't a file");
            const size = st.size;
            if (size < since || size - from > 32 << 20) throw new Error(`its record is ${size} bytes, the turn's from ${since}`);
            const buf = Buffer.alloc(size - from);
            readSync(fd, buf, 0, buf.length, from);
            text = buf.toString("utf8");
        } finally {
            closeSync(fd);
        }
        // From the turn's first whole line, to the last (one being written has no newline yet).
        const lines = (since > 0 ? text.slice(text.indexOf("\n") + 1) : text).split("\n").slice(0, -1);
        let taken: string[] = [];
        let last: string[] = [];
        let incomplete = false;
        for (const line of lines) {
            if (!line.trim()) continue;
            let u: any;
            try {
                u = JSON.parse(line)?.params?.update;
            } catch {
                // Keep positive evidence on either side of a damaged line. Absence is no longer conclusive.
                incomplete = true;
                continue;
            }
            if (u?.sessionUpdate === "turn_completed") {
                if (promptId && u.prompt_id === promptId) return { texts: taken, ended: !incomplete };
                // Another prompt's end: what came before was its, but for the last one's with no id to tell.
                [last, taken] = [taken, []];
                incomplete = false;
            } else if (u?.sessionUpdate === "user_message_chunk" && u._meta?.interjection === true) {
                const t = u.content?._meta?.displayText ?? String(u.content?.text ?? "").match(/<user_query>\n([\s\S]*?)\n<\/user_query>/)?.[1];
                if (typeof t === "string") taken.push(t);
                else incomplete = true;
            }
        }
        return { texts: promptId ? taken : [...last, ...taken], ended: false };
    },
};

/** One of Grok's own tools as Cavvy's (its name: _meta["x.ai/tool"].name). The others show by their kind. */
function grokTool(name: string, i: Record<string, any>): OwnTool | undefined {
    switch (name) {
        case "list_dir":
            return { name: "LS", input: { path: str(i.target_directory) ?? str(i.path) ?? "." } };
        case "web_search":
            return str(i.query) ? { name: "WebSearch", input: { query: i.query } } : undefined;
        case "spawn_subagent":
            return { name: "Task", input: { description: str(i.description) ?? "subagent", prompt: str(i.prompt) ?? "", ...(str(i.subagent_type) ? { subagent_type: i.subagent_type } : {}) } };
        case "use_tool": {
            // An MCP server's: <server>__<tool>.
            const args = i.tool_input && typeof i.tool_input === "object" && !Array.isArray(i.tool_input) ? i.tool_input : {};
            return str(i.tool_name) && /^[\w-]+__[\w-]+$/.test(i.tool_name) ? { name: `mcp__${i.tool_name}`, input: args } : undefined;
        }
    }
    return undefined;
}

/**
 * Grok Build 1.0.70 (`grok agent --no-leader stdio`): test/fixtures/protocol/grok-1.0.70-*.jsonl. It runs as it runs on
 * its own, in its own mode for Cavvy's (`grok --permission-mode`, seen on 2.0.31): it asks, has its reviewer judge, or
 * goes ahead, by its own rules (and the user's Claude Code ones, which it reads).
 */
const GROK: AcpAgent = {
    spawn: (cfg) => ({ first: GROK.modeArgs!(cfg.mode), args: [], env: {} }),
    // Over what its settings and the user's Claude Code ones say. It lasts as long as the process: a session resumed in
    // another has that one's. Plan is a mode of the session, set in a process that asks (planMode).
    modeArgs: (mode) => ["--permission-mode", mode === "plan" ? "default" : mode],
    async listModels(bin, signal, env) {
        return (await grokModels(bin, signal, env)).models.map((id) => ({ id }));
    },
    async status(bin, signal, env) {
        const { said } = await grokModels(bin, signal, env);
        // Signed out it says "You are not authenticated." (with an empty GROK_HOME), and session/new answers -32000.
        if (/not (authenticated|logged in|signed in)/i.test(said)) return { signedIn: false, description: "not signed in" };
        const m = said.match(/logged in with (.+?)\.?$/i);
        return { signedIn: true, description: m ? `signed in with ${m[1]}` : said || "signed in" };
    },
    // session/set_mode plan and default (grok-1.0.70-controls.jsonl). Plan mode lasts across session/resume
    // (grok-1.0.70-plan-resume.jsonl), so it's set on every session opened.
    planMode: { plan: "plan", normal: "default" },
    // In plan mode it writes its plan file, then asks for a yes to it; approved, it leaves plan mode itself and goes on.
    // A no with words has it change the plan and ask again; `answers` goes by the question's text, each a list
    // (grok 1.0.112: test/fixtures/fake-acp.ts speaks as it did).
    userAsks: {
        plan: {
            method: "_x.ai/exit_plan_mode",
            text: (p) => str(p?.planContent),
            answer: (a) => (a.approved ? { outcome: "approved" } : { outcome: "rejected", ...(a.feedback ? { feedback: a.feedback } : {}) }),
        },
        questions: {
            method: "_x.ai/ask_user_question",
            read: (p) =>
                (Array.isArray(p?.questions) ? p.questions : [])
                    .filter((q: any) => str(q?.question))
                    .map((q: any) => ({
                        question: q.question,
                        options: (Array.isArray(q.options) ? q.options : []).filter((o: any) => str(o?.label)).map((o: any) => ({ label: o.label, ...(str(o.description) ? { description: o.description } : {}) })),
                        multiSelect: q.multiSelect === true,
                        attach: true,
                    })),
            answer: (qs, answers) => (answers ? { outcome: "accepted", answers: Object.fromEntries(qs.map((q, i) => [q.question, answers[i] ?? []])) } : { outcome: "cancelled" }),
        },
    },
    ownAsks: true,
    tripwire: () => undefined,
    ownTool: grokTool,
    startsUnsaid: true,
    endsAtNo: true,
    askedIn: (t) => str(t?._meta?.["x.ai/requestingSessionId"]),
    // _x.ai/session_notification subagent_spawned, from the session that started it, before the subagent's first call.
    subagent(method, p) {
        const u = p?.update;
        if (method !== "_x.ai/session_notification" || u?.sessionUpdate !== "subagent_spawned" || !str(u.child_session_id)) return undefined;
        return { sessionId: u.child_session_id, label: str(u.description) ?? str(u.subagent_type) ?? "Grok subagent" };
    },
    // Its answer's _meta: the turn's total over its model calls (`usage`, input counting cache reads), and the last
    // call's context (totalTokens). costUsdTicks' unit isn't documented: no cost.
    usage(r) {
        const m = r?._meta;
        if (!m || typeof m !== "object") return undefined;
        const u = m.usage && typeof m.usage === "object" ? m.usage : m;
        const cached = n(u.cachedReadTokens);
        const written = n(u.cacheCreationTokens);
        const usage: Usage = { inputTokens: Math.max(0, n(u.inputTokens) - cached - written), outputTokens: n(u.outputTokens) };
        if (cached) usage.cacheReadTokens = cached;
        if (written) usage.cacheWriteTokens = written;
        if (n(u.reasoningTokens)) usage.reasoningTokens = n(u.reasoningTokens);
        return { usage, ...(n(m.totalTokens) ? { contextTokens: n(m.totalTokens) } : {}) };
    },
    // A response that broke off (its connection dropped) is asked for again and streamed from its start, thinking
    // included (grok-1.0.112-retry.jsonl).
    retrying(method, p) {
        const u = p?.update;
        if (method !== "_x.ai/session_notification" || u?.sessionUpdate !== "retry_state" || u.type !== "retrying") return undefined;
        return { reason: String(u.reason ?? "").trim() || "Grok Build is retrying", attempt: Number(u.attempt) || 1 };
    },
    responded: (method, p) => method === "_x.ai/session_notification" && p?.update?.sessionUpdate === "response_completed",
    // An image too small for it is dropped before it's sent (grok-1.0.70-image.jsonl).
    notice(method, p) {
        const u = p?.update;
        if (method !== "_x.ai/session_notification" || u?.sessionUpdate !== "image_dropped") return undefined;
        const notes = Array.isArray(u.notes) ? u.notes.filter((x: unknown) => typeof x === "string") : [];
        // "Image 1 was dropped before send: too small (16×16 = 256 px); images must have at least 512 total pixels."
        return notes.join(" ") || "Grok Build dropped an image it couldn't take.";
    },
    // A second session/prompt waits in its queue for the running one to end (grok-1.0.70-concurrent-prompt.jsonl).
    // _x.ai/interject joins the running one at its next step: after a tool, or once the answer being written is done,
    // with another model call (grok-1.0.70-steer.jsonl, -steer-late.jsonl). Its answer is {status: "queued"}, the
    // turn's prompt answers once for all of it, and a stop drops one not yet taken (-steer-cancel.jsonl). With
    // nothing running it starts a prompt of its own (-steer-params.jsonl): _x.ai/queue/changed names it running with
    // the text, and its turn_completed ends it. Nothing live says it took one: its own record does (GROK_RECORD), read
    // when a turn is stopped, once it says the prompt ended (a second at most), to hand back only what it didn't take.
    interject: {
        request: (sessionId, text) => ({ method: "_x.ai/interject", params: { sessionId, text } }),
        started: (method, p) => (method === "_x.ai/queue/changed" && typeof p?.runningPromptId === "string" && typeof p.runningText === "string" ? { id: p.runningPromptId, text: p.runningText } : undefined),
        ended(method, p) {
            const u = p?.update;
            if (method !== "_x.ai/session_notification" || u?.sessionUpdate !== "turn_completed" || typeof u.prompt_id !== "string") return undefined;
            return { id: u.prompt_id, answer: { stopReason: u.stop_reason, _meta: { usage: u.usage } } };
        },
        graceMs: 500,
        record: GROK_RECORD,
    },
};

/** How long `agy models` may take. */
const AGY_LIST_MS = 30_000;

/** What agy says signed out ("Please sign in to view available models. Launch the CLI without arguments to sign in."). */
export const AGY_SIGNED_OUT = /\b(please sign in|sign in to|not signed in|not logged in|log ?in required|authentication required)\b/i;

/** `agy models`: its models (id, a tab, its name), one a line; signed out, it says so and lists none. */
export async function agyModels(bin: string, signal?: AbortSignal, env?: Record<string, string>): Promise<{ signedIn: boolean; models: { id: string; name: string }[] }> {
    const started = Date.now();
    const r = await runCli(bin, ["models"], { signal, timeoutMs: AGY_LIST_MS, env });
    const said = `${r.stdout}\n${r.stderr}`;
    if (AGY_SIGNED_OUT.test(said)) return { signedIn: false, models: [] };
    // Stopped when it took too long, it says nothing.
    if (r.code !== 0) throw new Error(cliMessage(r.stderr) || cliMessage(r.stdout) || (Date.now() - started >= AGY_LIST_MS ? `no answer in ${AGY_LIST_MS / 1000} seconds` : `exit code ${r.code}`));
    const models = r.stdout
        .split("\n")
        .map((l) => /^([\w.-]+)\t(.+)$/.exec(l.trim()))
        .filter((m): m is RegExpExecArray => Boolean(m))
        .map((m) => ({ id: m[1]!, name: m[2]!.trim() }));
    return { signedIn: true, models };
}

/** How long `agy -p /usage` may take (about 8 s measured, most of it agy starting). */
const AGY_USAGE_MS = 45_000;

/** agy binaries whose `/usage` wasn't its own answer (a turn, tokens, another shape): not asked again while Cavvy runs. */
const agyUsageRefused = new Set<string>();

/**
 * Where its plan's limits stand: `agy -p /usage --output-format json`, which agy 1.5.20 answers by itself, with no
 * turn and no tokens (about 8 s and 200 MB, measured), with `agy models` beside it to name each group's models. It
 * takes no model that doesn't exist (it refuses one before the command), so the answer is checked instead: one that
 * isn't the usage command's own (`command.name` usage, no turns, no tokens) may have reached a model, and agy isn't
 * asked again while Cavvy runs. Run outside any project, so no folder's settings or trust apply.
 */
export async function agyUsage(bin: string, signal?: AbortSignal, env?: Record<string, string>, why?: (reason: string) => void): Promise<PlanLimits | undefined> {
    if (agyUsageRefused.has(bin)) {
        why?.("/usage wasn't answered by Antigravity itself, so it isn't asked again until Cavvy restarts");
        return undefined;
    }
    const at = Date.now();
    const [r, listed] = await Promise.all([
        runCli(bin, ["-p", "/usage", "--output-format", "json"], { signal, timeoutMs: AGY_USAGE_MS, cwd: tmpdir(), env }),
        agyModels(bin, signal, env).catch(() => undefined),
    ]);
    if (r.stopped || signal?.aborted || (r.code !== 0 && !r.stdout.trim())) {
        if (r.stopped === "timeout") why?.("/usage didn't answer in time");
        else if (!r.stopped && !signal?.aborted) why?.(`/usage exited with ${r.code}${cliMessage(r.stderr) ? `: ${cliMessage(r.stderr)}` : ""}`);
        return undefined;
    }
    let o: Record<string, any> | undefined;
    try {
        const j = JSON.parse(r.stdout);
        o = j && typeof j === "object" ? j : undefined;
    } catch {
        o = undefined;
    }
    const refuse = () => {
        agyUsageRefused.add(bin);
        why?.("/usage wasn't answered by Antigravity itself, so it isn't asked again until Cavvy restarts");
        return undefined;
    };
    // A turn's reply may say anything, "sign in" included: what it says is read only once it isn't one.
    const u = o?.usage && typeof o.usage === "object" ? o.usage : undefined;
    if ((typeof o?.num_turns === "number" && o.num_turns !== 0) || (u && Object.values(u).some((v) => v !== 0))) return refuse();
    if (AGY_SIGNED_OUT.test(`${r.stdout}\n${r.stderr}`)) {
        why?.("Antigravity isn't signed in");
        return undefined;
    }
    // No turn and no tokens, said: its counts there, every one zero.
    if (!o || o.command?.name !== "usage" || o.num_turns !== 0 || u?.input_tokens !== 0 || u?.output_tokens !== 0 || !Object.values(u).every((v) => v === 0) || !o.command.data || typeof o.command.data !== "object") return refuse();
    if (!listed?.signedIn) {
        why?.(listed ? "Antigravity isn't signed in" : "agy models didn't answer, so the groups' models aren't known");
        return undefined;
    }
    const limits = parseAgyUsage(o.command.data, listed.models, at);
    if (!limits) why?.("/usage listed no limits");
    return limits;
}

/**
 * Antigravity's CLI 1.5.17 (`agy acp`): test/fixtures/protocol/agy-1.5.17-acp-*.jsonl. It runs as it does on its own:
 * - Its modes are default, accept-edits, auto (where the account has it) and plan, set by session/set_mode, live
 *   between prompts; a prompt keeps the mode it began in (-mode-midturn.jsonl). Bypass is its own
 *   --dangerously-skip-permissions, which it starts with (-mode-bypass.jsonl).
 * - It asks about edits and commands in default, commands in accept-edits and plan, and what its reviewer won't clear
 *   in auto, each with Allow (allow_once) and Deny (reject_once) only (-always.jsonl). Before each call of an MCP
 *   server's tool too, naming it "Run mcp_<server>_<tool>" (-mcp-http.jsonl), and since 1.6.4 as its call_mcp_tool,
 *   with the server, the tool and its arguments in its input (agy-1.6.4-acp-mcp-http.jsonl).
 * - Its tool calls name their input its own way: CommandLine, Path, Content (-mode-default.jsonl).
 * - Each model id names its effort, and session/set_config_option model takes one so, setting both (-controls.jsonl).
 * - It lists its own skills (~/.agents/skills, its own folders) with its commands (-handshake.jsonl).
 */
const ANTIGRAVITY: AcpAgent = {
    spawn: (cfg) => ({
        args: [...ANTIGRAVITY.modeArgs!(cfg.mode), ...[...new Set((cfg.additionalDirectories ?? []).map((d) => expandPath(d, cfg.cwd)))].flatMap((d) => ["--add-dir", d])],
        env: {},
    }),
    modeArgs: (mode) => (mode === "bypassPermissions" ? ["--dangerously-skip-permissions"] : []),
    sessionModes: { default: "default", acceptEdits: "accept-edits", auto: "auto", plan: "plan", bypassPermissions: "default" },
    async listModels(bin, signal, env) {
        const l = await agyModels(bin, signal, env);
        if (!l.signedIn) throw new Error("Antigravity isn't signed in. Run `agy` in a terminal to sign in.");
        return l.models;
    },
    planLimits: agyUsage,
    async status(bin, signal, env) {
        const l = await agyModels(bin, signal, env);
        return l.signedIn ? { signedIn: true, description: `signed in, ${l.models.length} model${l.models.length === 1 ? "" : "s"}` } : { signedIn: false, description: "not signed in" };
    },
    ownAsks: true,
    tripwire: () => undefined,
    mcpHttp: true,
    readsInstructionsLate: true,
    mcpTool(t, server) {
        const raw = t?.rawInput ?? {};
        if (t?.name === "call_mcp_tool") {
            const tool = str(raw.ToolName);
            const args = raw.Arguments;
            return tool && raw.ServerName === server ? { tool, input: args && typeof args === "object" && !Array.isArray(args) ? args : {} } : undefined;
        }
        const title = str(t?.title);
        const prefix = `Run mcp_${server}_`;
        if (!title?.startsWith(prefix) || (t.kind !== undefined && t.kind !== "other")) return undefined;
        const tool = title.slice(prefix.length);
        return tool ? { tool, input: raw } : undefined;
    },
    // Its connection lost, it asks again without a word over ACP; its log says so (agy 1.6.4):
    // `I1224 14:09:55.983484     388 machine_generate.go:599] Run: attempt 1 failed (stream reading error: unexpected EOF), retrying in 4s`.
    // (That log is left out of what the process is said to have written: JsonLinesProcess.stderr.)
    logToStderr: ["--log-file", "/dev/stderr"],
    stalled: (line) => line.match(/\] Run: attempt \d+ failed \((.+)\), retrying in /)?.[1],
    stepIds: true,
    effortInModel: true,
    listsCommands: true,
    pdfAsLink: true,
    // As each response ends, before its calls (agy-1.5.17-acp-steer.jsonl).
    responded: (method, p) => method === "session/update" && p?.update?.sessionUpdate === "usage_update",
    steerReplaces: true,
    // Its read_file shows a PDF to its Gemini models only: another refuses it ("not supported by the current model").
    readsPdf: (id) => id.startsWith("gemini-"),
    ownTool: agyTool,
    elicits: true,
    holdsPromptsWhileAsking: true,
    // A file of its own it asks for feedback on; a change to the plan is an edit of that file. Once it changes anything
    // else, it isn't waiting any more (told to go ahead by a message steering the turn, say).
    planForReview(t, plan) {
        const i = t.rawInput ?? {};
        if (t.kind === "edit" && i.ArtifactMetadata?.RequestFeedback === true) return { path: str(i.Path), text: str(i.Content) };
        const changed = t.kind === "execute" ? !isReadOnlyCommand(str(i.CommandLine) ?? "") : CHANGES.has(t.kind ?? "") && !i.ArtifactMetadata;
        return changed ? undefined : plan;
    },
};

/**
 * A step of Antigravity's update_steps as a to-do. Its statuses are pending, in_progress, done, skipped and failed (its
 * tool's description, agy 1.5.21); a to-do's are three, so a skipped or failed step is over, and says which.
 */
function stepTodo(title: string, status: unknown): TodoItem {
    if (status === "in_progress" || status === "pending") return { content: title, status, activeForm: title };
    if (status === "skipped" || status === "failed") return { content: `${title} (${status})`, status: "completed", activeForm: title };
    return { content: title, status: status === "done" || status === "completed" ? "completed" : "pending", activeForm: title };
}

/** Antigravity's ask_question's questions (agy-1.5.21-acp-ask.jsonl), as Cavvy's AskUserQuestion has them. */
function agyQuestions(i: Record<string, any>): { question: string; options: { label: string }[]; multiSelect: boolean }[] {
    const qs: any[] = Array.isArray(i.questions) ? i.questions : [];
    return qs
        .filter((q) => typeof q?.question === "string")
        .map((q) => ({
            question: q.question,
            options: (Array.isArray(q.options) ? q.options : []).map((o: any) => ({ label: typeof o === "string" ? o : String(o?.label ?? "") })).filter((o: { label: string }) => o.label),
            multiSelect: q.is_multi_select === true,
        }));
}

/**
 * Antigravity 1.5.21's own tools that aren't a read, an edit or a command (agy-1.5.21-acp-own-tools.jsonl), as the
 * tool that does the same: its steps are Cavvy's to-dos, its question Cavvy's question, its web search Cavvy's; its
 * subagents, tasks, schedules and workflows are worded as Claude Code's that do the same.
 */
export function agyTool(name: string, i: Record<string, any>): OwnTool | undefined {
    const s = (k: string) => str(i[k])?.trim() || undefined;
    const titled = (as: string, input: Record<string, unknown>, what?: string): OwnTool => {
        const line = what?.split("\n")[0]!.trim();
        return { name: as, input, title: line ? `${as}(${line.length > 80 ? `${line.slice(0, 79)}…` : line})` : as };
    };
    const action = s("Action")?.toLowerCase();
    switch (name) {
        case "update_steps": {
            const steps: any[] = Array.isArray(i.steps) ? i.steps : [];
            const todos = steps.filter((x) => typeof x?.title === "string" && x.title.trim()).map((x) => stepTodo(x.title.trim(), x.status));
            return { name: "TodoWrite", input: { todos }, title: "TodoWrite" };
        }
        case "ask_question": {
            const questions = agyQuestions(i);
            return titled("AskUserQuestion", { question: questions.map((q) => q.question).join("; "), questions }, questions[0]?.question);
        }
        case "search_web": {
            const query = s("query") ?? s("Query");
            const domain = s("domain");
            return query ? titled("WebSearch", { query, ...(domain ? { allowed_domains: [domain] } : {}) }, query) : undefined;
        }
        case "invoke_subagent": {
            const description = s("Role") ?? s("TypeName") ?? "subagent";
            return titled("Agent", { description, prompt: str(i.Prompt) ?? "", ...(s("TypeName") ? { subagent_type: s("TypeName") } : {}), ...(s("Model") ? { model: s("Model") } : {}) }, description);
        }
        case "define_subagent":
            return titled("DefineAgent", i, s("Name"));
        case "manage_subagents":
            if (action === "list") return titled("ListAgents", i);
            if (action === "kill") return titled("StopAgents", i);
            return titled("ManageAgents", i, action);
        case "send_message":
            return titled("SendMessage", { to: s("Recipient") ?? "", message: str(i.Message) ?? "" }, s("Message"));
        case "manage_task":
            if (action === "list") return titled("TaskList", i);
            if (action === "kill") return titled("TaskStop", i, s("TaskId"));
            if (action === "input") return titled("SendTaskInput", i, s("TaskId"));
            return titled("TaskOutput", i, s("TaskId"));
        case "schedule": {
            const secs = typeof i.DurationSeconds === "number" && i.DurationSeconds > 0 ? i.DurationSeconds : undefined;
            const when = s("CronExpression") ?? (secs ? `in ${inWords(secs)}` : undefined);
            return titled("CronCreate", i, when);
        }
        case "run_workflow":
            return titled("Workflow", i, s("Description") ?? s("ScriptPath"));
        case "swarm":
            return titled("Swarm", i, s("title") ?? s("action"));
    }
    return undefined;
}

/** A wait in words: "90 seconds", "2 minutes", "1 hour". */
function inWords(secs: number): string {
    const [n, unit] = secs % 3600 === 0 ? [secs / 3600, "hour"] : secs % 60 === 0 ? [secs / 60, "minute"] : [secs, "second"];
    return `${n} ${unit}${n === 1 ? "" : "s"}`;
}

const AGENTS: Record<string, AcpAgent> = { opencode: OPENCODE, grok: GROK, antigravity: ANTIGRAVITY };

/** What its model `modelId` is like, listed or not: effort named in its id, whether it reads a PDF. */
export function acpModelTraits(id: string, modelId: string): Partial<ModelInfo> {
    // A named instance (antigravity@work) runs its CLI's agent.
    const agent = AGENTS[baseCli(id)];
    if (!agent) return {};
    return { ...(agent.effortInModel ? { supportsReasoning: false } : {}), ...(agent.readsPdf ? { supportsPdf: agent.readsPdf(modelId) } : {}) };
}

export function acpAgent(id: string): AcpAgent {
    const a = AGENTS[baseCli(id)];
    if (!a) throw new Error(`No ACP agent ${id}`);
    return a;
}
