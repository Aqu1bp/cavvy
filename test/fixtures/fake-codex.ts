// A stand-in for `codex app-server`: newline-delimited JSON-RPC with the
// requests, notifications and approval requests Cavvy uses. A turn
// says something, does one thing (a command by default), and finishes. No
// network.
//
// Like the real CLI (checked against Codex 0.162.1), it asks for approval
// only where its approval policy says so: under "untrusted" for every
// command (`cat` included) and for edits outside a writable sandbox; under
// "on-request" with a workspace-write sandbox it runs commands itself; under
// "never" it asks for nothing. With FAKE_CODEX_TRUSTS=1 it trusts the project
// and loads .codex/config.toml (its model), unless -c projects=… marks the
// folder untrusted.
//
// FAKE_LOG            each line: what it was started with (and in which folder), and what it received (threadMcp: a new thread's mcp_servers)
// FAKE_ACCOUNT        chatgpt (default) | apikey | none
// FAKE_DECLINE=1      offer "decline" among the command's availableDecisions
// FAKE_REVIEW_DENY=1  with approvalsReviewer auto_review, the command leaves the sandbox and Codex's
//                     reviewer turns it down (the client isn't asked); FAKE_REVIEW_NO_COMPLETED=1 leaves out
//                     its item/autoApprovalReview/completed event; FAKE_REVIEW_MIXED=1 adds several more
//                     verdicts, out of step
// FAKE_COMMAND        the command the "cmd" scenario runs (default: touch x); FAKE_COMMAND_SCRIPT the whole
//                     script, where Codex's parsed commandActions leave part of it out; FAKE_COMMAND_RAW
//                     the command exactly as Codex shows it (its shell wrapper, quoted); FAKE_COMMAND_CWD its folder
// It serves turns until stdin closes, as `codex app-server` does: a live session (#219) keeps one across turns.
// The first log line has its pid.
// FAKE_CODEX_SCENARIOS  one scenario per turn, comma-separated (turn n takes the nth, the last one after that)
// FAKE_SCENARIO=bg     the turn starts FAKE_BG_COUNT (default 1) commands that keep running after it (unified exec
//                     terminals with a processId), says so and ends; each ends by itself FAKE_BG_MS (default 300; "never")
//                     later with item/completed (FAKE_BG_EXIT exit code, default 0; FAKE_BG_STAGGER_MS apart). thread/backgroundTerminals/list and
//                     /terminate (only with capabilities.experimentalApi, as 0.163) list and end them; FAKE_TERMINATE_LATE=1:
//                     the command finished by itself just before the terminate (it answers terminated: false)
// FAKE_SCENARIO=bgagent  the turn spawns a sub-agent (thread thr-bg-n) whose turn keeps working after the turn: until
//                     turn/interrupt names its thread, or FAKE_BG_MS (default 300; "never"); FAKE_AGENT_PARENT=hang: the
//                     turn itself works on too, until interrupted; FAKE_CHILD_ASK=1: the sub-agent asks to run a command
//                     FAKE_CHILD_ASK_MS (default 50) in, after its parent's turn is over unless that hangs (as 0.163's
//                     did, #310); the answer is logged (childAsked), and it ends the sub-agent's turn: completed once
//                     approved, else interrupted (as Codex does)
// FAKE_SCENARIO=helper  the turn starts a sub-agent (thread thr-helper; one started before is messaged again), as
//                     multi_agent_v2 does, and waits for it (FAKE_AGENT_PARENT=done: ends at once). The sub-agent runs a
//                     command under the policy its thread was loaded with (helper: its turn and policy are logged),
//                     asking first where that says so, or works on until it's interrupted (FAKE_HELPER=works, read per
//                     turn). As 0.177: that policy stays until the thread is archived; FAKE_NO_ARCHIVE=1 refuses that
// FAKE_SCENARIO=hang   the turn runs a foreground command (FAKE_HANG_PHASE=tool, default) or streams text
//                     (FAKE_HANG_PHASE=stream) until interrupted (or FAKE_HANG_MS, default 10000); FAKE_HANG_ASK=1: it asks
//                     about the command first, and the command then runs on past its turn, named only by
//                     thread/backgroundTerminals/list (FAKE_HANG_START_MS after the answer, default 30)
// FAKE_ENV_FILE       a JSON file of FAKE_* settings, read again with every message: a test changes them between
//                     turns of one live app-server as it would between per-turn ones (only those read per turn)
// FAKE_CRASH_FILE     exits (code 3) as soon as this file exists (and removes it): a crash on demand
// FAKE_IDLE_LIMIT_MS  after a turn ends, sends FAKE_LIMIT_UPDATE's account/rateLimits/updated this much later (idle)
// FAKE_SCENARIO       cmd (default) | rename | perms | slow | mcp | subagent | elicit | web | steps (command, message, command, answer)
//                     | plan (in Codex's plan mode it writes a plan, FAKE_PLAN its text, as its item of the turn: FAKE_PLAN_MS
//                     apart from its start; FAKE_PLAN_AGAIN: another one after a steer; FAKE_PLAN_ASKS: a question
//                     it doesn't wait for, before the first turn's; in the default mode it says "Built it.")
//                     | async-question (keeps working) | async-finished (ends before the answer): FAKE_ASYNC_TITLES, a JSON
//                       list, a message each; FAKE_ASYNC_BLOCKING=1, a requestUserInput right after, which it waits for;
//                       FAKE_ASYNC_AFTER_MS, how long it works before it asks
//                     | ask (a question for the user, item/tool/requestUserInput; the answer is logged as userInput)
//                     | edit (a patch, then work until steered; FAKE_EDIT_FILE, FAKE_EDIT_TEXT, FAKE_EDIT_WAIT)
//                     subagent: Codex's own sub-agent (spawnAgent, then wait): its thread runs a command (which
//                     asks from its thread under untrusted), says something, answers and has usage of its own;
//                     FAKE_CHILD_EARLY=1 sends its first events before the spawn says which thread is whose;
//                     FAKE_RESUME_AGENT=1 resumes the sub-agent (of an earlier turn) instead of spawning it;
//                     FAKE_CHILD_TWICE=1 messages it after it answered, and it works again (=silent: and is
//                     interrupted before it answers)
//                     elicit: an MCP tool call Codex asks about (an elicitation of its own, FAKE_ELICIT=approval,
//                     the default), or an MCP server's form (FAKE_ELICIT=form) or link (FAKE_ELICIT=url)
//                     web: a web search whose query comes only when it completes
//                     rest: as a persistent turn, it rests on its clock (FAKE_REST_MS, default 600000) until steered
//                       (with FAKE_STEER_PENDING=1 and FAKE_STEER_WAKES=1) or interrupted, as 0.177.4 does
// FAKE_PHASES=1       agent messages say their phase (commentary, final_answer), as current models' do
// FAKE_CODEX_SCENARIO  overrides FAKE_SCENARIO here (a fake Claude Code and Codex in one test)
// FAKE_ONE_TURN=1     turn/start is refused while a turn of the thread runs ("a turn is already running")
// FAKE_REJECT_CONFIG=1  thread/start and thread/resume fail when given config, like a Codex that can't parse it
// FAKE_HANG_INIT=1    never answers initialize, and ignores SIGTERM
// FAKE_PERMS          the permissions the "perms" scenario asks for (JSON)
// FAKE_THREAD_TIER     the service tier a resumed thread is already on (e.g. priority from an earlier turn);
// FAKE_CONFIG_TIER     the tier Codex's own config gives a new thread
// FAKE_CODEX_SKILL    a skill of Codex's own that skills/list reports; FAKE_NO_SKILLS=1: an older Codex, without skills/extraRoots/set
// FAKE_TRANSCRIPTS=1  keeps each thread's rollout under its home's sessions/ (CODEX_HOME, or ~/.codex), as Codex does;
//                     thread/resume finds only those; thread/fork copies the forked one's. Each turn/start's input and
//                     each turn/steer's is a line of it: {"type":"fake-sent", text, pid, home (CODEX_HOME), at}. A
//                     turn that then fails (usage-limit) has it too: Codex 0.163 writes it at turn start (#417).
// FAKE_UNIQUE_THREADS=1  each new thread has an id of its own (thr-new-…), as Codex's do; otherwise all are thr-new
// FAKE_SLOW_RESUME, FAKE_SLOW_TURN_START  milliseconds before answering thread/resume, turn/start
// FAKE_TURN_MS        how long every turn works before it answers
// FAKE_SLOW_MS        in "slow" and "async-question", how long it works when nothing ends it (default 5000)
// FAKE_STEER_MS       turn/steer is answered that many ms late (refused with FAKE_STEER_FAIL)
// FAKE_STEER_DELAY_MS  milliseconds before answering turn/steer (refused then, with FAKE_STEER_FAIL)
// FAKE_STEP_MS        in the "cmd" scenario, how long the step after the command takes (an interrupt meanwhile ends the turn)
// Input a turn takes (turn/start's, a turn/steer's) comes as a userMessage item, with the clientUserMessageId it was sent
//                     with as its clientId, as Codex 0.163 sends it: turn/start's after turn/started (FAKE_PROMPT_ITEM_MS later
//                     if set), a steer's at once by default. FAKE_STEER_PENDING=1: as
//                     Codex does, an accepted steer is pending until the turn takes it, and an interrupt meanwhile drops it
//                     without a word (#438; logged: steerPending, steerTaken, steerDropped). It's taken at the turn's next
//                     step (a steer's wake in "slow"/"edit", or the step it ends with), or FAKE_STEER_TAKE_MS after it was
//                     accepted (live, 0.163 took one 2 ms after answering, a command still running; an Esc sent with the
//                     steer beat it). Its rollout line (FAKE_TRANSCRIPTS) is written when it's taken.
// FAKE_FAIL_TURN_START_AT=n  the nth turn/start fails (no turn starts)
// FAKE_TERMINALS_LIST  what thread/backgroundTerminals/list answers in place of its own, as JSON
// FAKE_TERMINATE_LATE  1: a terminated command had finished by itself (terminated: false); fail: failed by itself;
//                     after: not terminated, gone from the list, and its own end (a failure) comes after the answer
//                     refuse-once: the first terminate isn't done (terminated: false) and the command goes on;
//                     unsaid: the same, answered without saying which; unsaid-fail, unsaid-after: as fail and after, answered so
//                     refuse-then-ends: the same, and it finishes by itself 400 ms later
// FAKE_WHOLE_TURN_AT=n  the nth turn/start's turn runs to its end before turn/start answers
// FAKE_CHILD_END     the status a bgagent sub-agent's turn ends in by itself (default "completed")
// FAKE_CHILD_REPORT   a bgagent sub-agent's last answer, said as it ends
// FAKE_STARTED_FIRST=1  a turn's turn/started goes out before turn/start's answer
// FAKE_STARTED_FIRST_AT=n:ms  the nth turn/start's turn/started goes out first, and its answer ms later
// FAKE_STARTED_LATE_MS=n  as Codex 0.163 does: turn/start is answered n ms before the turn is active (turn/started, then
//                     its work); a turn/interrupt for it meanwhile fails with "no active turn to interrupt" (#439)
// FAKE_STEER_WAKES=1  turn/steer is refused unless its expectedTurnId is the turn running now; in the "slow"
//                     scenario a steer ends the first turn's wait, and its answer repeats what was steered
// FAKE_MCP_CALLS      the "mcp" scenario's calls to servers from the thread's config: [{ server?, tool, args }]
//                     A tool whose approval_mode is "auto" goes by the policy, as 0.177 does it: "never" runs it, its
//                     reviewer (auto_review) approves it or, with FAKE_REVIEW_DENY=1, denies it, and otherwise it asks.
// FAKE_RATE_LIMITS    a JSON file: account/rateLimits/read's result (without it, the method is unknown, as to an
//                     older Codex); FAKE_LIMIT_UPDATE a JSON file: an account/rateLimits/updated's params, sent as a
//                     turn starts (shapes from Codex 0.163.0's schema and a capture, test/fixtures/limits)
//                     (FAKE_LIMIT_REPEAT=n: n times)
// FAKE_RATE_LIMITS_RELEASE  hold the read's snapshot and turn until this file exists (cross-session races)
// FAKE_CODEX_REROUTED_FIRST=1  FAKE_CODEX_REROUTED applies only to the first turn
// FAKE_CODEX_SILENT=1  a turn doesn't start with "Running it."
// FAKE_SCENARIO=usage-limit  the turn fails on the plan's limit (codexErrorInfo usageLimitExceeded)
// FAKE_GOAL_ACTIVATE_FAIL=1  thread/goal/set making a goal active (status only) fails
// FAKE_GOAL_TURNS     thread goals (thread/goal/get, set, clear): while one is active, each turn that ends (and
//                     making it active while idle) starts another of Codex's own, until this many have run
//                     (default 2) and it's complete;
//                     FAKE_NO_GOALS=1: an older Codex without them; FAKE_GOAL_RACE=1: the first turn/start while the goal is
//                     active loses to a turn Codex starts itself (refused); the usage-limit scenario stops it (usageLimited)
// FAKE_USER_MCP       config/read's mcp_servers: the user's own servers (JSON); FAKE_NO_CONFIG_READ=1 fails config/read
// FAKE_USER_PLUGINS / FAKE_PROJECT_PLUGINS  config/read's plugins table per layer (JSON), as Codex 0.163 reports native plugins
// FAKE_CONFIG_LAYERS  overrides config/read provenance (JSON)
// Hooks: like Codex 0.163, hooks given with -c hooks=… run only when hooks.state trusts them by the hash Codex
//                     computes (sha256 of the normalized handler as sorted JSON). A trusted PreToolUse mcp_tool hook
//                     calls its server's tool before the command, with its input's ${…} placeholders filled in; a
//                     deny stops the command (no item), an allow with updatedInput runs the rewrite (and asks about
//                     it, under the policy). hooks/list reports them. FAKE_NO_HOOKS=1: hooks/list is unknown and no
//                     hook runs (a Codex before 0.160); FAKE_HOOK_SERVER_DOWN=1: the hook's call fails (Codex goes on,
//                     and reports the run failed)
//
// Token usage is each thread's running total, kept beside the log as Codex keeps it with the thread. Like
// Codex 0.163 (checked against it with a stand-in model server), it reports the last usage again on
// thread/resume (with the earlier turn's id) and when a compaction starts.

import { createHash } from "crypto";
import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from "fs";
import { homedir } from "os";
import { join } from "path";
import { callTool, connect, type McpServerRef } from "./mcp-call";

const log = (o: unknown) => {
    if (process.env.FAKE_LOG) appendFileSync(process.env.FAKE_LOG, JSON.stringify(o) + "\n");
};
const argv = process.argv.slice(2);
const cwd = process.cwd();
log({ argv, pid: process.pid, cwd, sawOpenAiKey: Boolean(process.env.OPENAI_API_KEY), sawApiKey: Boolean(process.env.ANTHROPIC_API_KEY), claudeConfigDir: process.env.CLAUDE_CONFIG_DIR, codexHome: process.env.CODEX_HOME, sawOauthToken: Boolean(process.env.CLAUDE_CODE_OAUTH_TOKEN) });
if (argv[0] === "login") process.exit(0);
if (argv[0] !== "app-server") {
    console.error("fake codex: only app-server");
    process.exit(2);
}
let refusedOnce = false;
if (process.env.FAKE_HANG_INIT === "1") process.on("SIGTERM", () => log({ ignored: "SIGTERM" }));

/** The project's own config, if it trusts the project (and wasn't told not to). */
function projectModel(): string | undefined {
    if (process.env.FAKE_CODEX_TRUSTS !== "1") return undefined;
    const overrides = argv.filter((_, i) => argv[i - 1] === "-c").join("\n");
    if (overrides.includes(`${JSON.stringify(cwd)}={trust_level="untrusted"}`)) return undefined;
    const f = join(cwd, ".codex", "config.toml");
    return existsSync(f) ? readFileSync(f, "utf-8").match(/model\s*=\s*"([^"]+)"/)?.[1] : undefined;
}

/** FAKE_ENV_FILE's settings, as the test has them now. */
const startedAt = Date.now();
function syncEnv() {
    const f = process.env.FAKE_ENV_FILE;
    // Written before this process started: its environment has it already (and may be newer, set for it alone).
    if (!f || !existsSync(f) || statSync(f).mtimeMs < startedAt) return;
    let env: Record<string, string>;
    try {
        env = JSON.parse(readFileSync(f, "utf-8"));
    } catch {
        return;
    }
    for (const k of Object.keys(process.env)) if (k.startsWith("FAKE_") && !(k in env) && k !== "FAKE_ENV_FILE" && k !== "FAKE_LOG") delete process.env[k];
    Object.assign(process.env, env);
}
syncEnv();
const baseScenario = () => process.env.FAKE_CODEX_SCENARIO ?? process.env.FAKE_SCENARIO ?? "cmd";
/** The scenario of turn `turnId` (turn-n): FAKE_CODEX_SCENARIOS's nth, else the one for all. */
function scenarioOf(turnId: string): string {
    const list = process.env.FAKE_CODEX_SCENARIOS?.split(",").map((x) => x.trim()).filter(Boolean);
    if (!list?.length) return baseScenario();
    const n = Number(turnId.split("-").pop());
    return list[Math.min(Math.max(1, Number.isFinite(n) ? n : 1), list.length) - 1]!;
}

if (process.env.FAKE_CRASH_FILE) {
    const f = process.env.FAKE_CRASH_FILE;
    setInterval(() => {
        if (!existsSync(f)) return;
        rmSync(f, { force: true });
        log({ crashed: process.pid });
        process.exit(3);
    }, 10);
}

/** initialize asked for experimentalApi (thread/backgroundTerminals/* need it). */
let experimental = false;
/** Commands still running after their turn (unified exec terminals), by processId. */
/** FAKE_TRANSCRIPTS: whether the thread's rollout is in this home's sessions/ (made, when `make`). Without it, every thread is. */
function rollout(id: string, make = false): boolean {
    if (process.env.FAKE_TRANSCRIPTS !== "1") return true;
    const dir = join(process.env.CODEX_HOME || join(homedir(), ".codex"), "sessions");
    const file = join(dir, `${id}.jsonl`);
    if (make) {
        mkdirSync(dir, { recursive: true });
        appendFileSync(file, JSON.stringify({ id, pid: process.pid }) + "\n");
    }
    if (!existsSync(file)) log({ rolloutMissing: file });
    return existsSync(file);
}
/** FAKE_TRANSCRIPTS: what the thread's model was sent, as a line of its rollout (see the top). */
function recordSent(threadId: string, input: any) {
    if (process.env.FAKE_TRANSCRIPTS !== "1") return;
    const file = join(process.env.CODEX_HOME || join(homedir(), ".codex"), "sessions", `${threadId}.jsonl`);
    const text = (Array.isArray(input) ? input : []).map((i: any) => i?.text ?? "").join("");
    if (existsSync(file)) appendFileSync(file, JSON.stringify({ type: "fake-sent", text, pid: process.pid, home: process.env.CODEX_HOME ?? null, at: Date.now() }) + "\n");
}
const terminals = new Map<string, { threadId: string; turnId: string; item: any; timer?: ReturnType<typeof setTimeout> }>();
let processSeq = 40000;
function endTerminal(processId: string, status: string, exitCode: number, output: string) {
    const t = terminals.get(processId);
    if (!t) return;
    terminals.delete(processId);
    if (t.timer) clearTimeout(t.timer);
    log({ terminalEnded: { processId, status, exitCode } });
    notify("item/completed", { threadId: t.threadId, turnId: t.turnId, item: { ...t.item, status, exitCode, aggregatedOutput: output } });
}

/** Hooks given with -c hooks={…} (inline TOML, the subset JSON with = can write). */
const hookConfig: any = (() => {
    const arg = argv.find((a, i) => argv[i - 1] === "-c" && a.startsWith("hooks="));
    return arg ? JSON.parse(arg.slice("hooks=".length).replace(/"=(?=[[{"\d-]|true|false)/g, '":')) : undefined;
})();
const sortedJson = (v: any): any => (Array.isArray(v) ? v.map(sortedJson) : v && typeof v === "object" ? Object.fromEntries(Object.keys(v).sort().map((k) => [k, sortedJson(v[k])])) : v);
/** Codex's hooks from them (PreToolUse, SubagentStart, SubagentStop), each with its key, hash and whether its state trusts it. */
const HOOK_LABELS: Record<string, string> = { PreToolUse: "pre_tool_use", SubagentStart: "subagent_start", SubagentStop: "subagent_stop" };
const nativeHooks = Object.entries(HOOK_LABELS).flatMap(([event, label]) =>
    (hookConfig?.[event] ?? []).flatMap((g: any, gi: number) =>
        (g.hooks ?? []).map((h: any, hi: number) => {
            const normalized = { ...h, timeout: h.timeout ?? 600, ...(h.type === "command" ? { async: Boolean(h.async) } : {}) };
            const hash = `sha256:${createHash("sha256").update(JSON.stringify(sortedJson({ event_name: label, ...(g.matcher ? { matcher: g.matcher } : {}), hooks: [normalized] }))).digest("hex")}`;
            const key = `/<session-flags>/config.toml:${label}:${gi}:${hi}`;
            return { event, key, handler: h, hash, trusted: hookConfig.state?.[key]?.trusted_hash === hash };
        }),
    ),
);
const preToolUseHooks = nativeHooks.filter((h) => h.event === "PreToolUse");
const camel = (label: string) => label.replace(/_(\w)/g, (_, c) => c.toUpperCase());

/** A sub-agent event's trusted mcp_tool hooks, as Codex runs them: their answers, parsed. A missing placeholder fails the hook. */
async function subagentHooks(event: "SubagentStart" | "SubagentStop", threadId: string, turnId: string, input: Record<string, unknown>): Promise<any[]> {
    if (process.env.FAKE_NO_HOOKS === "1") return [];
    const answers: any[] = [];
    for (const h of nativeHooks.filter((x) => x.event === event && x.trusted && x.handler.type === "mcp_tool")) {
        const ev: Record<string, unknown> = { ...input, turn_id: turnId, session_id: threadId, cwd, hook_event_name: event };
        let missing = "";
        const fill = (v: any): any => (typeof v === "string" && /^\$\{(\w+)\}$/.test(v) ? (v.slice(2, -1) in ev ? ev[v.slice(2, -1)] : ((missing = v), undefined)) : v && typeof v === "object" ? Object.fromEntries(Object.entries(v).map(([k, x]) => [k, fill(x)])) : v);
        const args = fill(h.handler.input ?? {});
        const run = { id: `${HOOK_LABELS[event]}:${h.key}`, eventName: camel(HOOK_LABELS[event]!), handlerType: "mcpTool", source: "sessionFlags", sourcePath: "/<session-flags>/config.toml" };
        const server = mcpServers.get(h.handler.server);
        if (missing || !server) {
            notify("hook/completed", { threadId, turnId, run: { ...run, status: "failed", entries: [{ kind: "error", text: missing ? `hook input placeholder ${missing} is missing` : "not connected" }] } });
            continue;
        }
        const r = await callTool(server, h.handler.tool, args, { threadId });
        log({ hookCalled: { tool: h.handler.tool, input: args, answer: r.text } });
        answers.push(r.text.trim() ? JSON.parse(r.text) : {});
        notify("hook/completed", { threadId, turnId, run: { ...run, status: "completed", entries: [] } });
    }
    return answers;
}

/** Codex's PreToolUse for a call: each trusted mcp_tool hook calls its tool; the last rewrite wins, a deny stops it. */
async function preToolUse(threadId: string, turnId: string, toolName: string, toolInput: Record<string, unknown>, callId: string): Promise<{ deny?: string; updatedInput?: Record<string, unknown> }> {
    if (process.env.FAKE_NO_HOOKS === "1") return {};
    let updatedInput: Record<string, unknown> | undefined;
    for (const h of preToolUseHooks) {
        if (!h.trusted || h.handler.type !== "mcp_tool") continue;
        const event: Record<string, unknown> = { tool_name: toolName, tool_input: toolInput, tool_use_id: callId, turn_id: turnId, session_id: threadId, cwd, hook_event_name: "PreToolUse" };
        const fill = (v: any): any => (typeof v === "string" && /^\$\{(\w+)\}$/.test(v) ? event[v.slice(2, -1)] : v && typeof v === "object" ? Object.fromEntries(Object.entries(v).map(([k, x]) => [k, fill(x)])) : v);
        const run = { id: `pre-tool-use:${h.key}:${callId}`, eventName: "preToolUse", handlerType: "mcpTool", source: "sessionFlags", sourcePath: "/<session-flags>/config.toml" };
        notify("hook/started", { threadId, turnId, run: { ...run, status: "running" } });
        const server = mcpServers.get(h.handler.server);
        let text = "";
        try {
            if (!server || process.env.FAKE_HOOK_SERVER_DOWN === "1") throw new Error(`MCP server ${h.handler.server} isn't connected`);
            const r = await callTool(server, h.handler.tool, fill(h.handler.input ?? {}), { threadId });
            if (r.isError) throw new Error(r.text);
            text = r.text;
            log({ hookCalled: { tool: h.handler.tool, input: fill(h.handler.input ?? {}), answer: text } });
        } catch (e) {
            // Codex goes on with the call when a hook fails.
            notify("hook/completed", { threadId, turnId, run: { ...run, status: "failed", entries: [{ kind: "error", text: (e as Error).message }] } });
            continue;
        }
        const out = text.trim() ? JSON.parse(text)?.hookSpecificOutput : undefined;
        if (out?.permissionDecision === "deny") {
            notify("hook/completed", { threadId, turnId, run: { ...run, status: "blocked", entries: [{ kind: "feedback", text: out.permissionDecisionReason }] } });
            return { deny: String(out.permissionDecisionReason ?? "") };
        }
        if (out?.permissionDecision === "allow" && out.updatedInput) updatedInput = out.updatedInput;
        notify("hook/completed", { threadId, turnId, run: { ...run, status: "completed", entries: [] } });
    }
    return updatedInput ? { updatedInput } : {};
}
const out = (o: unknown) => process.stdout.write(JSON.stringify(o) + "\n");
const pending = new Map<number, (r: any) => void>();
let serverSeq = 100;
let turnSeq = 0;
/** Writes what the fake keeps beside the log whole: a test, or the fake's next process, reading it meanwhile gets the last one or this one, never part of one. */
function saveJson(file: string, value: unknown) {
    const tmp = `${file}.${process.pid}.tmp`;
    writeFileSync(tmp, JSON.stringify(value));
    renameSync(tmp, file);
}
/** Each thread's service tier, as Codex keeps it ("priority", "flex", or null for standard). */
// Codex keeps a thread's tier with the thread, so it outlives this process: kept beside the log.
const tierFile = process.env.FAKE_LOG ? process.env.FAKE_LOG + ".tiers.json" : undefined;
const tiers = new Map<string, string | null>(tierFile && existsSync(tierFile) ? Object.entries(JSON.parse(readFileSync(tierFile, "utf8"))) : []);
// As 0.163 does: no tier (or null, which clears one) is reported as "default".
// Threads' collaboration modes and efforts: they stay with the thread, across app-servers too, and start, resume and fork
// say them (as 0.177's). FAKE_NO_MODES=1: a Codex that doesn't say.
const modeFile = process.env.FAKE_LOG ? process.env.FAKE_LOG + ".modes.json" : undefined;
const modes = new Map<string, any>(modeFile && existsSync(modeFile) ? Object.entries(JSON.parse(readFileSync(modeFile, "utf8"))) : []);
const setMode = (id: string, mode: unknown) => {
    modes.set(id, mode ?? null);
    if (modeFile) saveJson(modeFile, Object.fromEntries(modes));
};
const modeOf = (id: string) => (process.env.FAKE_NO_MODES === "1" ? {} : { collaborationMode: modes.get(id) ?? null, reasoningEffort: modes.get(id)?.settings?.reasoning_effort ?? process.env.FAKE_THREAD_EFFORT ?? "medium" });
const setTier = (id: string, tier: unknown) => {
    tiers.set(id, typeof tier === "string" ? tier : "default");
    if (tierFile) saveJson(tierFile, Object.fromEntries(tiers));
};
let current: { threadId: string; turnId: string; interrupted: boolean; wake?: () => void; steered?: string[]; done?: boolean; pending?: { input: any[]; clientId: string | null }[] } | undefined;
/** Input as Codex takes it into the turn: its userMessage item (with the clientUserMessageId it came with, if any). */
let userSeq = 0;
function userMessage(threadId: string, turnId: string, input: any[], clientId: string | null) {
    const item = { type: "userMessage", id: `user-${++userSeq}`, clientId, content: Array.isArray(input) ? input : [] };
    notify("item/started", { threadId, turnId, item });
    notify("item/completed", { threadId, turnId, item });
}
const textOf = (input: any) => (Array.isArray(input) ? input : []).map((i: any) => i?.text ?? "").join("");
/**
 * FAKE_STEER_PENDING=1: the turn's next model step takes the input steered since (#438): its userMessage item, a line of
 * the rollout, and what the turn heard. Until then it's pending, and an interrupt drops it (dropPending).
 */
function takePending(t: NonNullable<typeof current>) {
    for (const s of (t.pending ?? []).splice(0)) {
        userMessage(t.threadId, t.turnId, s.input, s.clientId);
        recordSent(t.threadId, s.input);
        (t.steered ??= []).push(s.input?.[0]?.text ?? "");
        log({ steerTaken: { turnId: t.turnId, text: textOf(s.input) } });
    }
}
function dropPending(t: NonNullable<typeof current>) {
    for (const s of (t.pending ?? []).splice(0)) log({ steerDropped: { turnId: t.turnId, text: textOf(s.input) } });
}
/** Sub-agents' turns still working (bgagent), by their thread. */
/** The helper scenario's sub-agent thread, once started: the policy it was loaded with (none: let go, by the archive). */
const helper = { started: false, turns: 0, loaded: undefined as any };
const childTurns = new Map<string, { turnId: string; stop: (status: string) => void }>();
type Tokens = { totalTokens: number; inputTokens: number; cachedInputTokens: number; cacheWriteInputTokens: number; outputTokens: number; reasoningOutputTokens: number };
/** Each thread's token usage: its running total, its last response's, and the turn that was in. */
const usageFile = process.env.FAKE_LOG ? process.env.FAKE_LOG + ".usage.json" : undefined;
const usageOf = new Map<string, { total: Tokens; last: Tokens; turnId: string }>(usageFile && existsSync(usageFile) ? Object.entries(JSON.parse(readFileSync(usageFile, "utf8"))) : []);
const tokens = (input: number, cached: number, output: number, reasoning = 0): Tokens => ({ totalTokens: input + output, inputTokens: input, cachedInputTokens: cached, cacheWriteInputTokens: 0, outputTokens: output, reasoningOutputTokens: reasoning });
/** A response's usage: added to the thread's total, and reported. */
function spend(threadId: string, turnId: string, last: Tokens) {
    const was = usageOf.get(threadId)?.total;
    const total = was ? (Object.fromEntries(Object.entries(was).map(([k, v]) => [k, v + last[k as keyof Tokens]])) as Tokens) : last;
    usageOf.set(threadId, { total, last, turnId });
    if (usageFile) saveJson(usageFile, Object.fromEntries(usageOf));
    if (process.env.FAKE_CODEX_REROUTED && (process.env.FAKE_CODEX_REROUTED_FIRST !== "1" || turnSeq === 1)) notify("model/rerouted", { threadId, turnId, toModel: process.env.FAKE_CODEX_REROUTED });
    notify("thread/tokenUsage/updated", { threadId, turnId, tokenUsage: { total, last, modelContextWindow: 400000 } });
}
/** The thread's usage as it last was, reported again (no new spend). */
function repeatUsage(threadId: string, turnId?: string) {
    const u = usageOf.get(threadId);
    if (u) notify("thread/tokenUsage/updated", { threadId, turnId: turnId ?? u.turnId, tokenUsage: { total: u.total, last: u.last, modelContextWindow: 400000 } });
}
const phase = (p: string) => (process.env.FAKE_PHASES === "1" ? { phase: p } : {});
/** MCP servers from the thread's config, connected at thread start. */
const mcpServers = new Map<string, McpServerRef & { decides?: Set<string> }>();

async function startMcp(config: any) {
    for (const [name, cfg] of Object.entries<any>(config?.mcp_servers ?? {})) {
        if (!cfg?.url) continue;
        const decides = new Set(Object.entries<any>(cfg.tools ?? {}).flatMap(([tool, t]) => (t.approval_mode === "auto" ? [tool] : [])));
        const s = { url: cfg.url, headers: cfg.http_headers ?? {}, decides };
        try {
            const c = await connect(s);
            mcpServers.set(name, s);
            log({ mcpConnected: name, instructions: c.instructions, tools: c.tools.map((t: any) => t.name), approvalMode: cfg.default_tools_approval_mode, toolTimeoutSec: cfg.tool_timeout_sec });
        } catch (e) {
            log({ mcpFailed: name, error: (e as Error).message });
        }
    }
}

function serverRequest(method: string, params: unknown): Promise<any> {
    const id = ++serverSeq;
    out({ id, method, params });
    return new Promise((resolve) => pending.set(id, resolve));
}

const notify = (method: string, params: unknown) => out({ method, params });
/** Each thread's goal, kept beside the log as Codex keeps it with the thread. */
type Goal = { threadId: string; objective: string; status: string; tokenBudget: null; tokensUsed: number; timeUsedSeconds: number; createdAt: number; updatedAt: number; turns: number };
const goalFile = process.env.FAKE_LOG ? process.env.FAKE_LOG + ".goals.json" : undefined;
const goals = new Map<string, Goal>(goalFile && existsSync(goalFile) ? Object.entries(JSON.parse(readFileSync(goalFile, "utf8"))) : []);
const saveGoals = () => goalFile && saveJson(goalFile, Object.fromEntries(goals));
const goalOut = ({ turns: _turns, ...g }: Goal) => g;
let lastPolicy: any = {};
/** FAKE_GOAL_RACE refuses one turn/start, the first it can. */
let racedOnce = false;
let turnStarts = 0;
let refusals = 0;
let startFailures = 0;
let wholeTurns = 0;
let startedFirstSeen = 0;
/** Turns whose turn/started went out before turn/start answered (FAKE_STARTED_FIRST). */
const startedEarly = new Set<string>();
/** A turn turn/start answered for that isn't active yet (FAKE_STARTED_LATE_MS). */
let startingTurn: string | undefined;
/** A thread started or resumed with a policy: the goal's turns Codex starts itself run under it, until a turn/start gives another. */
function threadPolicy(p: any) {
    const sandbox: Record<string, string> = { "danger-full-access": "dangerFullAccess", "workspace-write": "workspaceWrite", "read-only": "readOnly" };
    lastPolicy = { approvalPolicy: p.approvalPolicy, sandboxPolicy: { type: sandbox[p.sandbox] }, approvalsReviewer: p.approvalsReviewer };
}
let delayedLimits: (() => void) | undefined;
let releasedLimits: Promise<void> | undefined;

async function runTurn(threadId: string, turnId: string, policy: { approvalPolicy?: string; sandboxPolicy?: { type?: string }; approvalsReviewer?: string }, input?: any[], clientId: string | null = null) {
    const scenario = scenarioOf(turnId);
    const t: NonNullable<typeof current> = { threadId, turnId, interrupted: false };
    current = t;
    const finish = (status: string) => {
        // Steered input still pending: a turn that goes on to its end takes it in a last step; an interrupted one drops it.
        if (status === "interrupted") dropPending(t);
        else takePending(t);
        t.done = true;
        const g = goals.get(threadId);
        const going = g?.status === "active" && status === "completed";
        if (going) {
            g.turns++;
            g.tokensUsed += 150;
            if (g.turns >= Number(process.env.FAKE_GOAL_TURNS ?? 2)) g.status = "complete";
            saveGoals();
            notify("thread/goal/updated", { threadId, turnId, goal: goalOut(g) });
        }
        notify("turn/completed", { threadId, turn: { id: turnId, status, error: null } });
        if (process.env.FAKE_IDLE_LIMIT_MS && process.env.FAKE_LIMIT_UPDATE) setTimeout(() => notify("account/rateLimits/updated", JSON.parse(readFileSync(process.env.FAKE_LIMIT_UPDATE!, "utf-8"))), Number(process.env.FAKE_IDLE_LIMIT_MS));
        // Still active: Codex goes on with it by itself, unless a turn has started since or it was paused meanwhile.
        const goOn = () => void ((!current || current.done) && goals.get(threadId)?.status === "active" && runTurn(threadId, `turn-${++turnSeq}`, lastPolicy));
        // FAKE_GOAL_CONTINUE_MS: how soon (default 5; 0: at once, before anything else is read).
        if (going && g.status === "active") process.env.FAKE_GOAL_CONTINUE_MS === "0" ? goOn() : setTimeout(goOn, Number(process.env.FAKE_GOAL_CONTINUE_MS ?? 5));
    };
    if (!startedEarly.delete(turnId)) notify("turn/started", { threadId, turn: { id: turnId, status: "inProgress" } });
    // What a turn/start started it with, as Codex shows it first (Codex's own turns have none).
    // FAKE_PROMPT_ITEM_MS=n: n ms after turn/started (live, 0.163's came 1 ms to a second after).
    if (input && process.env.FAKE_PROMPT_ITEM_MS) setTimeout(() => !t.done && userMessage(threadId, turnId, input, clientId), Number(process.env.FAKE_PROMPT_ITEM_MS));
    else if (input) userMessage(threadId, turnId, input, clientId);
    for (let i = 0; process.env.FAKE_LIMIT_UPDATE && i < Number(process.env.FAKE_LIMIT_REPEAT ?? 1); i++) notify("account/rateLimits/updated", JSON.parse(readFileSync(process.env.FAKE_LIMIT_UPDATE, "utf-8")));
    // Answer an earlier read after the push, before completing the turn.
    delayedLimits?.();
    delayedLimits = undefined;
    await releasedLimits;
    if (process.env.FAKE_TURN_MS) await Bun.sleep(Number(process.env.FAKE_TURN_MS));
    if (scenario === "usage-limit") {
        const error = { message: "You've hit your usage limit. Upgrade to Pro or try again later.", codexErrorInfo: "usageLimitExceeded", additionalDetails: null };
        notify("error", { error, willRetry: false, threadId, turnId });
        t.done = true;
        // Its goal stops there too.
        const g = goals.get(threadId);
        if (g?.status === "active") {
            g.status = "usageLimited";
            saveGoals();
            notify("thread/goal/updated", { threadId, turnId, goal: goalOut(g) });
        }
        return notify("turn/completed", { threadId, turn: { id: turnId, status: "failed", error } });
    }
    // FAKE_SCENARIO=nothing: it ends without a word; words: it only says something.
    if (scenario === "words") {
        notify("item/completed", { threadId, turnId, item: { type: "agentMessage", id: `msg-${turnId}`, text: "I made no changes.", ...phase("final_answer") } });
        return finish("completed");
    }
    if (scenario === "nothing") return finish("completed");
    if (process.env.FAKE_CODEX_SILENT !== "1") {
        notify("item/started", { threadId, turnId, item: { type: "agentMessage", id: `msg-${turnId}`, text: "", ...phase("commentary") } });
        notify("item/agentMessage/delta", { threadId, turnId, itemId: `msg-${turnId}`, delta: "Running it." });
        notify("item/completed", { threadId, turnId, item: { type: "agentMessage", id: `msg-${turnId}`, text: "Running it.", ...phase("commentary") } });
    }
    if (process.env.FAKE_CODEX_LIMIT_UPDATE) notify("account/rateLimits/updated", JSON.parse(process.env.FAKE_CODEX_LIMIT_UPDATE));
    if (process.env.FAKE_LIMIT_ERROR === "1") {
        notify("turn/completed", { threadId, turn: { id: turnId, status: "failed", error: { message: "Usage cap", codexErrorInfo: "usageLimitExceeded" } } });
        return;
    }
    if (scenario === "bg") {
        // Commands that keep running after the turn (Codex 0.163's unified exec, yield_time_ms short of their end).
        for (let i = 0; i < Number(process.env.FAKE_BG_COUNT ?? 1); i++) {
            const processId = String(++processSeq);
            const shown = process.env.FAKE_BG_COMMAND ?? `sleep 1; echo bg ${i + 1}`;
            const item = { type: "commandExecution", id: `exec-${turnId}-${i + 1}`, command: `/bin/zsh -lc '${shown}'`, cwd, status: "inProgress", processId, source: "unifiedExecStartup", commandActions: [{ type: "unknown", command: shown }], aggregatedOutput: null, exitCode: null };
            notify("item/started", { threadId, turnId, item });
            const term: { threadId: string; turnId: string; item: any; timer?: ReturnType<typeof setTimeout> } = { threadId, turnId, item };
            terminals.set(processId, term);
            log({ terminalStarted: { processId, itemId: item.id } });
            if (process.env.FAKE_BG_MS !== "never") term.timer = setTimeout(() => endTerminal(processId, Number(process.env.FAKE_BG_EXIT ?? 0) === 0 ? "completed" : "failed", Number(process.env.FAKE_BG_EXIT ?? 0), process.env.FAKE_BG_OUTPUT ?? `bg ${i + 1} done\n`), Number(process.env.FAKE_BG_MS ?? 300) + i * Number(process.env.FAKE_BG_STAGGER_MS ?? 0));
        }
        notify("item/completed", { threadId, turnId, item: { type: "agentMessage", id: `msg2-${turnId}`, text: "Started it in the background.", ...phase("final_answer") } });
        spend(threadId, turnId, tokens(120, 20, 30, 5));
        return finish(t.interrupted ? "interrupted" : "completed");
    }
    if (scenario === "helper") {
        const child = "thr-helper";
        const childTurn = `turn-helper-${++helper.turns}`;
        const item = { type: "subAgentActivity", id: `act-${turnId}`, kind: helper.started ? "interacted" : "started", agentThreadId: child, agentPath: "/root/helper", model: "gpt-test", reasoningEffort: "medium" };
        helper.started = true;
        const under = (helper.loaded ??= { approvalPolicy: policy.approvalPolicy, sandbox: policy.sandboxPolicy?.type });
        // FAKE_HELPER_EARLY=1: its turn starts (and works) before the main thread says it messaged it.
        const early = process.env.FAKE_HELPER_EARLY === "1";
        const named = () => (notify("item/started", { threadId, turnId, item }), notify("item/completed", { threadId, turnId, item }));
        if (!early) named();
        else setTimeout(named, 200);
        log({ helper: { turn: childTurn, ...under } });
        const over = new Promise<void>((resolve) => {
            const stop = (status: string) => {
                if (!childTurns.delete(child)) return;
                notify("turn/completed", { threadId: child, turn: { id: childTurn, rootTurnId: turnId, status, error: null } });
                if (status === "completed") resolve();
            };
            childTurns.set(child, { turnId: childTurn, stop });
        });
        notify("turn/started", { threadId: child, turn: { id: childTurn, rootTurnId: turnId, status: "inProgress" } });
        if (process.env.FAKE_HELPER !== "works")
            setTimeout(async () => {
                if (childTurns.get(child)?.turnId !== childTurn) return;
                const command = "touch from-helper";
                const cmd = { type: "commandExecution", id: `h-${childTurn}`, command: `/bin/zsh -lc '${command}'`, cwd, status: "inProgress", commandActions: [{ type: "unknown", command }], aggregatedOutput: null, exitCode: null };
                notify("item/started", { threadId: child, turnId: childTurn, item: cmd });
                const d = under.approvalPolicy === "never" ? "accept" : (await serverRequest("item/commandExecution/requestApproval", { threadId: child, turnId: childTurn, itemId: cmd.id, command: cmd.command, cwd, commandActions: cmd.commandActions, availableDecisions: ["accept", "decline", "cancel"] }))?.decision;
                log({ helperRan: { turn: childTurn, asked: under.approvalPolicy !== "never", ran: d === "accept" } });
                notify("item/completed", { threadId: child, turnId: childTurn, item: { ...cmd, status: d === "accept" ? "completed" : "declined", exitCode: d === "accept" ? 0 : null, aggregatedOutput: "" } });
                childTurns.get(child)?.stop("completed");
            }, 80);
        if (process.env.FAKE_AGENT_PARENT !== "done") await Promise.race([over, new Promise<void>((r) => (t.wake = r))]);
        notify("item/completed", { threadId, turnId, item: { type: "agentMessage", id: `msg2-${turnId}`, text: "That's what it did.", ...phase("final_answer") } });
        return finish(t.interrupted ? "interrupted" : "completed");
    }
    if (scenario === "bgagent") {
        const child = `thr-bg-${turnSeq}`;
        const childTurn = `turn-bg-${turnSeq}`;
        const spawn = { type: "collabAgentToolCall", id: `spawn-${turnId}`, tool: "spawnAgent", status: "inProgress", senderThreadId: threadId, receiverThreadIds: [] as string[], prompt: "Watch the build.", model: "", reasoningEffort: "medium", agentsStates: {} };
        notify("item/started", { threadId, turnId, item: spawn });
        notify("item/completed", { threadId, turnId, item: { ...spawn, status: "completed", receiverThreadIds: [child], model: "gpt-test", agentsStates: { [child]: { status: "running", message: null } } } });
        notify("turn/started", { threadId: child, turn: { id: childTurn, rootTurnId: turnId, status: "inProgress" } });
        notify("item/completed", { threadId: child, turnId: childTurn, item: { type: "agentMessage", id: `c-${childTurn}`, text: "Watching.", phase: "commentary" } });
        let timer: ReturnType<typeof setTimeout> | undefined;
        const stop = (status: string) => {
            if (!childTurns.delete(child)) return;
            if (timer) clearTimeout(timer);
            log({ childEnded: { thread: child, status } });
            // FAKE_CHILD_REPORT: what it says last (its answer), as it ends.
            if (process.env.FAKE_CHILD_REPORT && status === "completed") notify("item/completed", { threadId: child, turnId: childTurn, item: { type: "agentMessage", id: `c-end-${childTurn}`, text: process.env.FAKE_CHILD_REPORT, phase: "final_answer" } });
            notify("turn/completed", { threadId: child, turn: { id: childTurn, rootTurnId: turnId, status, error: null } });
        };
        childTurns.set(child, { turnId: childTurn, stop });
        log({ childStarted: { thread: child, turn: childTurn } });
        if (process.env.FAKE_BG_MS !== "never") timer = setTimeout(() => stop(process.env.FAKE_CHILD_END ?? "completed"), Number(process.env.FAKE_BG_MS ?? 300));
        if (process.env.FAKE_CHILD_ASK === "1")
            setTimeout(async () => {
                if (!childTurns.has(child)) return;
                const command = "touch probe-A.txt";
                const r = await serverRequest("item/commandExecution/requestApproval", { threadId: child, turnId: childTurn, itemId: `ask-${childTurn}`, command, cwd, commandActions: [{ type: "unknown", command }], availableDecisions: ["accept", "decline", "cancel"] });
                log({ childAsked: { thread: child, decision: r?.decision } });
                stop(r?.decision === "accept" ? "completed" : "interrupted");
            }, Number(process.env.FAKE_CHILD_ASK_MS ?? 50));
        if (process.env.FAKE_AGENT_PARENT === "hang") {
            await new Promise<void>((r) => (t.wake = r));
            return finish(t.interrupted ? "interrupted" : "completed");
        }
        notify("item/completed", { threadId, turnId, item: { type: "agentMessage", id: `msg2-${turnId}`, text: "It works on in the background.", ...phase("final_answer") } });
        return finish("completed");
    }
    if (scenario === "hang") {
        // Works until interrupted: in a foreground command (tool), or streaming its answer (stream).
        const stream = process.env.FAKE_HANG_PHASE === "stream";
        // FAKE_HANG_ASK=1: a command it asks about first, as Codex 0.167 runs one: its item never says which process
        // it is, and it runs on when its turn ends (stopped, or over after FAKE_HANG_MS) with no item/completed. Only
        // thread/backgroundTerminals/list has it, by the item's id.
        const asks = !stream && process.env.FAKE_HANG_ASK === "1";
        const cmd = { type: "commandExecution", id: `hang-${turnId}`, command: "/bin/zsh -lc 'sleep 60'", cwd, status: "inProgress", commandActions: [{ type: "unknown", command: "sleep 60" }], aggregatedOutput: null, exitCode: null, ...(asks ? { processId: null, source: "agent" } : {}) };
        if (!stream) notify("item/started", { threadId, turnId, item: cmd });
        else notify("item/started", { threadId, turnId, item: { type: "agentMessage", id: `stream-${turnId}`, text: "" } });
        if (asks) {
            const d = (await serverRequest("item/commandExecution/requestApproval", { threadId, turnId, itemId: cmd.id, command: cmd.command, cwd, commandActions: cmd.commandActions, availableDecisions: ["accept", "decline", "cancel"] }))?.decision;
            if (d !== "accept") {
                notify("item/completed", { threadId, turnId, item: { ...cmd, status: "declined" } });
                return finish(t.interrupted ? "interrupted" : "completed");
            }
            // It starts a moment after the answer.
            for (const starts = Date.now() + Number(process.env.FAKE_HANG_START_MS ?? 30); Date.now() < starts && !t.interrupted; ) await Bun.sleep(10);
            const start = () => {
                const processId = String(++processSeq);
                terminals.set(processId, { threadId, turnId, item: { ...cmd, processId, source: "unifiedExecStartup" } });
                log({ terminalStarted: { processId, itemId: cmd.id } });
            };
            // Stopped before it started: nothing runs, and nothing is said of the command. FAKE_HANG_LATE=<ms>: it
            // starts all the same, that long after the turn is over (seen when the stop lands as it's being started).
            if (t.interrupted) {
                if (process.env.FAKE_HANG_LATE) setTimeout(start, Number(process.env.FAKE_HANG_LATE));
                return finish("interrupted");
            }
            start();
        }
        const until = Date.now() + Number(process.env.FAKE_HANG_MS ?? 10000);
        let woken = false;
        // Waited for anew after each steer: one already resolved would end every later wait at once, and the loop would
        // spin without a pause until the turn's end (millions of timers, and stdin unread long after).
        const waitForWake = () => new Promise<void>((r) => (t.wake = () => ((woken = true), r())));
        let wake = waitForWake();
        while (!t.interrupted && Date.now() < until) {
            if (stream) notify("item/agentMessage/delta", { threadId, turnId, itemId: `stream-${turnId}`, delta: "more " });
            await Promise.race([wake, Bun.sleep(20)]);
            if (woken && !t.interrupted) {
                // A steer: it heard it, and goes on.
                woken = false;
                wake = waitForWake();
                log({ hangSteered: t.steered ?? [] });
            }
        }
        log({ hangEnded: { turnId, interrupted: t.interrupted } });
        if (asks) return finish(t.interrupted ? "interrupted" : "completed");
        if (!stream) notify("item/completed", { threadId, turnId, item: { ...cmd, status: t.interrupted ? "failed" : "completed", exitCode: t.interrupted ? -1 : 0, aggregatedOutput: "" } });
        else notify("item/completed", { threadId, turnId, item: { type: "agentMessage", id: `stream-${turnId}`, text: "more more" } });
        return finish(t.interrupted ? "interrupted" : "completed");
    }
    if (scenario === "async-question" || scenario === "async-finished") {
        if (process.env.FAKE_ASYNC_AFTER_MS) await Bun.sleep(Number(process.env.FAKE_ASYNC_AFTER_MS));
        for (const [i, title] of (JSON.parse(process.env.FAKE_ASYNC_TITLES ?? '["Which color?"]') as string[]).entries()) {
            const item = { type: "agentMessage", id: `ask-${turnId}-${i}`, delivery: "async", phase: "final_answer", questions: [{ title, options: ["Red", "Blue"] }] };
            const text = `${title}\n- Red\n- Blue`;
            notify("item/started", { threadId, turnId, item: { ...item, text: "" } });
            notify("item/agentMessage/delta", { threadId, turnId, itemId: item.id, delta: text });
            notify("item/completed", { threadId, turnId, item: { ...item, text } });
        }
        if (process.env.FAKE_ASYNC_BLOCKING === "1") log({ userInput: await serverRequest("item/tool/requestUserInput", { threadId, turnId, itemId: `block-${turnId}`, questions: [{ id: "size", header: "Size", question: "Which size?", options: [{ label: "Big" }, { label: "Small" }] }] }) });
        if (scenario === "async-finished") return finish("completed");
    }
    if ((scenario === "slow" && turnSeq === 1) || scenario === "async-question") {
        // The first turn works until interrupted (or a while).
        await Promise.race([new Promise<void>((r) => (t.wake = r)), Bun.sleep(Number(process.env.FAKE_SLOW_MS ?? 5000))]);
        // Its next step takes what was steered (FAKE_STEER_PENDING).
        if (!t.interrupted) takePending(t);
        // FAKE_STEER_WAKES=1: a steer ends the wait, and the answer says what it heard.
        if (t.steered?.length && !t.interrupted) notify("item/completed", { threadId, turnId, item: { type: "agentMessage", id: `msg-heard-${turnId}`, text: `Heard: ${t.steered.join(" | ")}` } });
        return finish(t.interrupted ? "interrupted" : "completed");
    }
    if (scenario === "plan") {
        const planning = modes.get(threadId)?.mode === "plan";
        const item = { type: "plan", id: `${turnId}-plan`, text: "" };
        const text = process.env.FAKE_PLAN ?? "# Add a greeting\n\n1. Write hello.txt";
        if (planning && process.env.FAKE_PLAN_ASKS && turnSeq === 1) {
            const ask = { type: "agentMessage", id: `ask-${turnId}`, delivery: "async", phase: "final_answer", questions: [{ title: process.env.FAKE_PLAN_ASKS, options: ["English", "French"] }] };
            notify("item/started", { threadId, turnId, item: { ...ask, text: "" } });
            notify("item/completed", { threadId, turnId, item: { ...ask, text: process.env.FAKE_PLAN_ASKS } });
        }
        if (planning) {
            notify("item/started", { threadId, turnId, item });
            notify("item/plan/delta", { threadId, turnId, itemId: item.id, delta: text });
            // A steer or an interrupt ends the wait.
            if (process.env.FAKE_PLAN_MS) await Promise.race([new Promise<void>((r) => (t.wake = r)), Bun.sleep(Number(process.env.FAKE_PLAN_MS))]);
            if (t.interrupted) return finish("interrupted");
            notify("item/completed", { threadId, turnId, item: { ...item, text } });
        }
        notify("item/completed", { threadId, turnId, item: { type: "agentMessage", id: `msg2-${turnId}`, text: planning ? "\n" : "Built it.", ...phase("final_answer") } });
        spend(threadId, turnId, tokens(120, 20, 30, 5));
        // It stays a moment after the plan: a message can still be steered into it.
        if (process.env.FAKE_PLAN_AFTER_MS) await Promise.race([new Promise<void>((r) => (t.wake = r)), Bun.sleep(Number(process.env.FAKE_PLAN_AFTER_MS))]);
        // With what was steered, another plan: the same item id, as one turn's plans have.
        if (process.env.FAKE_PLAN_AGAIN && planning && t.steered?.length && !t.interrupted) {
            notify("item/started", { threadId, turnId, item });
            notify("item/completed", { threadId, turnId, item: { ...item, text: process.env.FAKE_PLAN_AGAIN } });
        }
        return finish(t.interrupted ? "interrupted" : "completed");
    }
    if (scenario === "steps") {
        // What a long turn sends: a progress message between its commands, then the answer.
        const ran = (n: number) => {
            const cmd = { type: "commandExecution", id: `cmd${n}-${turnId}`, command: `/bin/zsh -lc 'ls ${n}'`, cwd, status: "inProgress", commandActions: [{ type: "listFiles", command: `ls ${n}` }], aggregatedOutput: null, exitCode: null };
            notify("item/started", { threadId, turnId, item: cmd });
            notify("item/completed", { threadId, turnId, item: { ...cmd, status: "completed", exitCode: 0, aggregatedOutput: "ok\n" } });
        };
        ran(1);
        notify("item/completed", { threadId, turnId, item: { type: "agentMessage", id: `msg-mid-${turnId}`, text: "Checked the first.", ...phase("commentary") } });
        ran(2);
        spend(threadId, turnId, tokens(120, 20, 30, 5));
        notify("item/completed", { threadId, turnId, item: { type: "agentMessage", id: `msg2-${turnId}`, text: "Finished.", ...phase("final_answer") } });
        return finish("completed");
    }
    if (scenario === "rest") {
        const durationMs = Number(process.env.FAKE_REST_MS ?? 600_000);
        const rest = { type: "sleep", id: `rest-${turnId}`, durationMs };
        notify("item/started", { threadId, turnId, item: rest });
        await Promise.race([new Promise<void>((r) => (t.wake = r)), Bun.sleep(durationMs)]);
        // Interrupted, the rest never completes: the turn is just over.
        if (t.interrupted) return finish("interrupted");
        notify("item/completed", { threadId, turnId, item: rest });
        takePending(t);
        notify("item/completed", { threadId, turnId, item: { type: "agentMessage", id: `msg-rested-${turnId}`, text: t.steered?.length ? `Heard: ${t.steered.join(" | ")}` : "Rested." } });
        return finish("completed");
    }
    if (scenario === "edit") {
        // A patch to FAKE_EDIT_FILE (default a.ts) writing FAKE_EDIT_TEXT; then (FAKE_EDIT_WAIT ms, default 3000)
        // it works on, until steered (with FAKE_STEER_WAKES=1), and its answer repeats what it heard.
        const path = join(cwd, process.env.FAKE_EDIT_FILE ?? "a.ts");
        writeFileSync(path, process.env.FAKE_EDIT_TEXT ?? "");
        const change = { type: "fileChange", id: `fc-${turnId}`, changes: [{ path, kind: { type: "update", move_path: null }, diff: "@@" }], status: "inProgress" };
        notify("item/started", { threadId, turnId, item: change });
        notify("item/completed", { threadId, turnId, item: { ...change, status: "completed" } });
        await Promise.race([new Promise<void>((r) => (t.wake = r)), Bun.sleep(Number(process.env.FAKE_EDIT_WAIT ?? 3000))]);
        if (!t.interrupted) takePending(t);
        log({ steered: t.steered ?? [] });
        notify("item/completed", { threadId, turnId, item: { type: "agentMessage", id: `msg-heard-${turnId}`, text: t.steered?.length ? `Heard: ${t.steered.join(" | ")}` : "Done." } });
        return finish(t.interrupted ? "interrupted" : "completed");
    }
    let decision: string | undefined = "accept";
    if (scenario === "mcp") {
        const calls: { server?: string; tool: string; args: Record<string, unknown> }[] = JSON.parse(process.env.FAKE_MCP_CALLS ?? "[]");
        const results: string[] = [];
        for (const [i, c] of calls.entries()) {
            const server = c.server ?? [...mcpServers.keys()][0] ?? "none";
            const s = mcpServers.get(server);
            const item = { type: "mcpToolCall", id: `mcp-${turnId}-${i}`, server, tool: c.tool, arguments: c.args, status: "inProgress", result: null, error: null };
            notify("item/started", { threadId, turnId, item });
            if (!s) {
                notify("item/completed", { threadId, turnId, item: { ...item, status: "failed", error: { message: `unknown MCP server ${server}` } } });
                results.push(`(no server ${server})`);
                continue;
            }
            // Codex's PreToolUse hooks run before every tool call, MCP ones too.
            const hooked = await preToolUse(threadId, turnId, `mcp__${server}__${c.tool}`, c.args, item.id);
            if (hooked.deny !== undefined) {
                notify("item/completed", { threadId, turnId, item: { ...item, status: "failed", error: { message: hooked.deny } } });
                results.push(`(denied: ${hooked.deny})`);
                continue;
            }
            if (s.decides?.has(c.tool) && policy.approvalPolicy !== "never") {
                const refused = (message: string) => {
                    notify("item/completed", { threadId, turnId, item: { ...item, status: "failed", error: { message } } });
                    results.push(`(${message})`);
                };
                if (policy.approvalsReviewer === "auto_review") {
                    const review = { threadId, turnId, reviewId: `rev-${item.id}`, targetItemId: item.id, action: { type: "mcpToolCall", server, toolName: c.tool, connectorId: null, connectorName: null, toolTitle: null } };
                    const denied = process.env.FAKE_REVIEW_DENY === "1";
                    notify("item/autoApprovalReview/started", { ...review, review: { status: "inProgress" } });
                    notify("item/autoApprovalReview/completed", { ...review, decisionSource: "agent", review: { status: denied ? "denied" : "approved", riskLevel: denied ? "high" : "low", userAuthorization: "high", rationale: "Judged." } });
                    if (denied) {
                        refused("rejected by the reviewer");
                        continue;
                    }
                } else {
                    const e = await serverRequest("mcpServer/elicitation/request", { threadId, turnId, serverName: server, mode: "form", _meta: { codex_approval_kind: "mcp_tool_call", persist: ["session", "always"], tool_name: c.tool, tool_params: c.args }, message: `Allow the ${server} MCP server to run tool "${c.tool}"?`, requestedSchema: { type: "object", properties: {} } });
                    log({ elicitation: e });
                    if (e?.action !== "accept") {
                        refused("user rejected MCP tool call");
                        continue;
                    }
                }
            }
            // Codex sends the call's id in the request's _meta.
            const r = await callTool(s, c.tool, c.args, { callId: item.id });
            log({ mcpResult: { tool: c.tool, ...r } });
            notify("item/completed", { threadId, turnId, item: { ...item, status: r.isError ? "failed" : "completed", result: { content: [{ type: "text", text: r.text }], isError: r.isError } } });
            results.push(r.text);
            if (t.interrupted) return finish("interrupted");
        }
        notify("item/completed", { threadId, turnId, item: { type: "agentMessage", id: `msg2-${turnId}`, text: results.join("\n---\n") } });
        return finish("completed");
    }
    if (scenario === "subagent") {
        const child = "thr-child";
        const childTurn = `turn-c${turnSeq}`;
        // FAKE_SUBAGENT_V2=1: as multi_agent_v2 announces one, with an item naming its thread rather than a spawn call.
        const v2 = process.env.FAKE_SUBAGENT_V2 === "1";
        const spawn = { type: "collabAgentToolCall", id: `spawn-${turnId}`, tool: "spawnAgent", status: "inProgress", senderThreadId: threadId, receiverThreadIds: [] as string[], prompt: "Count the files\nin src, then report.", model: "", reasoningEffort: "medium", agentsStates: {} };
        const activity = (kind: string) => ({ type: "subAgentActivity", id: `act-${kind}-${turnId}`, kind, agentThreadId: child, agentPath: "/root/count_files", model: "gpt-test", reasoningEffort: "medium" });
        // FAKE_RESUME_AGENT=1: the sub-agent is one of an earlier turn's, resumed (v2: messaged again).
        const resume = process.env.FAKE_RESUME_AGENT === "1";
        if (resume) Object.assign(spawn, { id: `resume-${turnId}`, tool: "resumeAgent", receiverThreadIds: [child], prompt: null });
        const begins = resume ? "interacted" : "started";
        if (v2) {
            notify("item/started", { threadId, turnId, item: activity(begins) });
            notify("item/completed", { threadId, turnId, item: activity(begins) });
        } else notify("item/started", { threadId, turnId, item: spawn });
        const childStarts = async () => {
            // Codex's SubagentStart: what its hooks add goes to the sub-agent, ahead of its prompt.
            const started = await subagentHooks("SubagentStart", child, childTurn, { agent_id: child, agent_type: "default" });
            const context = started.map((a) => a?.hookSpecificOutput?.additionalContext).filter(Boolean);
            if (context.length) log({ subagentContext: context });
            notify("turn/started", { threadId: child, turn: { id: childTurn, rootTurnId: turnId, status: "inProgress" } });
            notify("item/agentMessage/delta", { threadId: child, turnId: childTurn, itemId: "c-msg1", delta: "Looking around." });
            notify("item/completed", { threadId: child, turnId: childTurn, item: { type: "agentMessage", id: "c-msg1", text: "Looking around.", phase: "commentary" } });
            // FAKE_CHILD_MCP={tool,args}: the sub-agent calls one of Cavvy's MCP tools.
            if (process.env.FAKE_CHILD_MCP) {
                const c = JSON.parse(process.env.FAKE_CHILD_MCP);
                const server = [...mcpServers.keys()][0] ?? "none";
                const item = { type: "mcpToolCall", id: `c-mcp-${turnId}`, server, tool: c.tool, arguments: c.args, status: "inProgress", result: null, error: null };
                notify("item/started", { threadId: child, turnId: childTurn, item });
                const r = await callTool(mcpServers.get(server)!, c.tool, c.args, { callId: item.id });
                log({ mcpResult: { tool: c.tool, ...r } });
                notify("item/completed", { threadId: child, turnId: childTurn, item: { ...item, status: r.isError ? "failed" : "completed", result: { content: [{ type: "text", text: r.text }], isError: r.isError } } });
            }
        };
        // FAKE_CHILD_EARLY=1: its first events come before the spawn says whose thread it is; =all: all of them.
        const early = process.env.FAKE_CHILD_EARLY;
        if (early === "1" || early === "all") await childStarts();
        if (early === "all") await childRest();
        if (!v2) notify("item/completed", { threadId, turnId, item: { ...spawn, status: "completed", receiverThreadIds: [child], model: "gpt-test", agentsStates: { [child]: { status: "pendingInit", message: null } } } });
        const wait = { type: "collabAgentToolCall", id: `wait-${turnId}`, tool: "wait", status: "inProgress", senderThreadId: threadId, receiverThreadIds: [child], prompt: null, model: null, reasoningEffort: null, agentsStates: {} };
        if (!v2) notify("item/started", { threadId, turnId, item: wait });
        if (!early) await childStarts();
        if (early !== "all") await childRest();
        if (v2) {
            notify("item/started", { threadId, turnId, item: activity("completed") });
            notify("item/completed", { threadId, turnId, item: activity("completed") });
        } else notify("item/completed", { threadId, turnId, item: { ...wait, status: "completed", agentsStates: { [child]: { status: "completed", message: "CHILD_REPORT: 2 files." } } } });
        // FAKE_CHILD_TWICE=1: messaged after it answered, the sub-agent works again (a second turn of its thread).
        const twice = process.env.FAKE_CHILD_TWICE;
        if (twice === "1" || twice === "silent") {
            const send = { type: "collabAgentToolCall", id: `send-${turnId}`, tool: "sendInput", status: "inProgress", senderThreadId: threadId, receiverThreadIds: [child], prompt: "Now count the tests.", model: null, reasoningEffort: null, agentsStates: {} };
            notify("item/started", { threadId, turnId, item: send });
            notify("item/completed", { threadId, turnId, item: { ...send, status: "completed" } });
            const again = `${childTurn}b`;
            notify("turn/started", { threadId: child, turn: { id: again, rootTurnId: turnId, status: "inProgress" } });
            const cmd = { type: "commandExecution", id: `c-cmd2-${turnId}`, command: "/bin/zsh -lc 'touch z'", cwd, status: "inProgress", commandActions: [{ type: "unknown", command: "touch z" }], aggregatedOutput: null, exitCode: null };
            notify("item/started", { threadId: child, turnId: again, item: cmd });
            const runsItself = policy.approvalPolicy === "never" || (policy.approvalPolicy === "on-request" && policy.sandboxPolicy?.type === "workspaceWrite");
            const d = runsItself ? "accept" : (await serverRequest("item/commandExecution/requestApproval", { threadId: child, turnId: again, itemId: cmd.id, command: cmd.command, cwd, commandActions: cmd.commandActions, availableDecisions: ["accept", "decline", "cancel"] }))?.decision;
            notify("item/completed", { threadId: child, turnId: again, item: { ...cmd, status: d === "accept" ? "completed" : "declined", exitCode: d === "accept" ? 0 : null, aggregatedOutput: d === "accept" ? "ok\n" : null } });
            if (twice === "silent") notify("turn/completed", { threadId: child, turn: { id: again, rootTurnId: turnId, status: "interrupted", error: null } });
            else {
                notify("item/completed", { threadId: child, turnId: again, item: { type: "agentMessage", id: "c-msg3", text: "CHILD_REPORT: 3 tests.", phase: "final_answer" } });
                notify("turn/completed", { threadId: child, turn: { id: again, rootTurnId: turnId, status: "completed", error: null } });
            }
        }
        async function childRest() {
            // What only concerns the sub-agent's thread: a warning, an error it recovers from, a compaction.
            notify("warning", { threadId: child, message: "Model metadata for `gpt-test` not found." });
            notify("error", { threadId: child, turnId: childTurn, willRetry: false, error: { message: "child stream hiccup" } });
            notify("thread/compacted", { threadId: child, turnId: childTurn });
            const cmd = { type: "commandExecution", id: `c-cmd-${turnId}`, command: "/bin/zsh -lc 'touch y'", cwd, status: "inProgress", commandActions: [{ type: "unknown", command: "touch y" }], aggregatedOutput: null, exitCode: null };
            notify("item/started", { threadId: child, turnId: childTurn, item: cmd });
            notify("item/commandExecution/outputDelta", { threadId: child, turnId: childTurn, itemId: cmd.id, delta: "working\n" });
            const runsItself = policy.approvalPolicy === "never" || (policy.approvalPolicy === "on-request" && policy.sandboxPolicy?.type === "workspaceWrite");
            if (process.env.FAKE_REVIEW_APPROVE === "1") {
                notify("item/autoApprovalReview/completed", { threadId: child, turnId: childTurn, reviewId: `rev-${childTurn}`, targetItemId: cmd.id, action: { type: "command", command: cmd.command }, review: { status: "approved", riskLevel: "low", rationale: "The delegated task needs this command." } });
                notify("guardianWarning", { threadId: child, message: "Automatic approval review approved (risk: low, authorization: high): The delegated task needs this command." });
            }
            const childDecision = runsItself ? "accept" : (await serverRequest("item/commandExecution/requestApproval", { threadId: child, turnId: childTurn, itemId: cmd.id, command: cmd.command, cwd, commandActions: cmd.commandActions, availableDecisions: ["accept", "decline", "cancel"] }))?.decision;
            log({ childRan: childDecision === "accept" });
            notify("item/completed", { threadId: child, turnId: childTurn, item: { ...cmd, status: childDecision === "accept" ? "completed" : "declined", exitCode: childDecision === "accept" ? 0 : null, aggregatedOutput: childDecision === "accept" ? "ok\n" : null } });
            spend(child, childTurn, tokens(5000, 1000, 50));
            notify("item/completed", { threadId: child, turnId: childTurn, item: { type: "agentMessage", id: "c-msg2", text: "CHILD_REPORT: 2 files.", phase: "final_answer" } });
            // Codex's SubagentStop: a block keeps the sub-agent going, its reason as the next prompt; once.
            let last = "CHILD_REPORT: 2 files.";
            for (let active = false; ; active = true) {
                const stopped = await subagentHooks("SubagentStop", child, childTurn, { agent_id: child, agent_type: "default", stop_hook_active: active, last_assistant_message: last });
                const block = stopped.find((a) => a?.decision === "block");
                if (!block || active) break;
                log({ subagentKeptGoing: block.reason });
                last = "CHILD_REPORT: checked again.";
                notify("item/completed", { threadId: child, turnId: childTurn, item: { type: "agentMessage", id: "c-msg2b", text: last, phase: "final_answer" } });
            }
            notify("turn/completed", { threadId: child, turn: { id: childTurn, rootTurnId: turnId, status: "completed", error: null } });
        }
    } else if (scenario === "elicit") {
        const kind = process.env.FAKE_ELICIT ?? "approval";
        const item = { type: "mcpToolCall", id: `mcp-${turnId}`, server: "probe", tool: "write_thing", arguments: { what: "x" }, status: "inProgress", result: null, error: null };
        notify("item/started", { threadId, turnId, item });
        // FAKE_ELICIT_OTHER_CALL=1: another call of the same server, with the same arguments, still open (started after it).
        if (process.env.FAKE_ELICIT_OTHER_CALL === "1") notify("item/started", { threadId, turnId, item: { ...item, id: `mcp-read-${turnId}`, tool: "read_thing" } });
        // As Codex 0.163 sends them: its own question before an MCP tool call, or a server's form or link passed on.
        const params =
            kind === "approval"
                ? { threadId, turnId, serverName: "probe", mode: "form", _meta: { codex_approval_kind: "mcp_tool_call", persist: ["session", "always"], tool_description: "Writes a thing", tool_params: { what: "x" } }, message: 'Allow the probe MCP server to run tool "write_thing"?', requestedSchema: { type: "object", properties: {} } }
                : kind === "url"
                  ? { threadId, turnId, serverName: "probe", mode: "url", _meta: null, message: "Sign in to Probe.", url: "https://probe.example/login", elicitationId: "el-1" }
                  : { threadId, turnId, serverName: "probe", mode: "form", _meta: null, message: "Which color?", requestedSchema: { type: "object", properties: JSON.parse(process.env.FAKE_ELICIT_FIELDS ?? '{"color":{"type":"string","enum":["red","blue"],"enumNames":["Red","Blue"]},"count":{"type":"integer","title":"How many"},"ok":{"type":"boolean","title":"Sure?"},"tags":{"type":"array","items":{"anyOf":[{"const":"a","title":"Tag A"},{"const":"b","title":"Tag B"}]}},"note":{"type":"string","title":"Note"}}'), required: ["color"] } };
        const r = await serverRequest("mcpServer/elicitation/request", params);
        log({ elicitation: r });
        const ok = r?.action === "accept";
        const error = r?.action === "decline" ? { message: "user rejected MCP tool call" } : r?.action === "cancel" ? { message: "user cancelled MCP tool call" } : null;
        notify("item/completed", { threadId, turnId, item: { ...item, status: ok ? "completed" : "failed", error: ok ? null : error, result: ok ? { content: [{ type: "text", text: `wrote ${JSON.stringify(r?.content)}` }] } : null } });
    } else if (scenario === "ask") {
        const r = await serverRequest("item/tool/requestUserInput", { threadId, turnId, itemId: `ask-${turnId}`, questions: [{ id: "color", header: "Color", question: "Which color?", options: [{ label: "Red", description: "Warm" }, { label: "Blue", description: "Cool" }] }] });
        log({ userInput: r });
    } else if (scenario === "web") {
        const ws = { type: "webSearch", id: `ws-${turnId}`, query: "", action: { type: "other" }, results: null };
        notify("item/started", { threadId, turnId, item: ws });
        notify("item/completed", { threadId, turnId, item: { ...ws, query: "bun test runner", action: { type: "search", query: "bun test runner", queries: ["bun test runner"] } } });
    } else if (scenario === "rename") {
        const change = { type: "fileChange", id: `fc-${turnId}`, changes: [{ path: join(cwd, "a.txt"), kind: { type: "update", move_path: join(cwd, "secrets", "a.txt") }, diff: "" }], status: "inProgress" };
        if (process.env.FAKE_UNANNOUNCED !== "1") notify("item/started", { threadId, turnId, item: change });
        decision = (await serverRequest("item/fileChange/requestApproval", { threadId, turnId, itemId: change.id, reason: null, grantRoot: null }))?.decision;
        notify("item/completed", { threadId, turnId, item: { ...change, status: decision === "accept" ? "completed" : "declined" } });
    } else if (scenario === "perms") {
        const permissions = process.env.FAKE_PERMS ? JSON.parse(process.env.FAKE_PERMS) : { network: null, fileSystem: { read: null, write: [join(cwd, "secrets")] } };
        const r = await serverRequest("item/permissions/requestApproval", { threadId, turnId, itemId: `p-${turnId}`, cwd, reason: "needs to write there", permissions });
        log({ granted: r });
    } else {
        let shown = process.env.FAKE_COMMAND ?? "touch x";
        let script = process.env.FAKE_COMMAND_SCRIPT ?? shown;
        const hooked = await preToolUse(threadId, turnId, "Bash", { command: script }, `cmd-${turnId}`);
        if (hooked.deny !== undefined) {
            // Blocked before it starts: no item, the model hears why.
            log({ ran: false, command: shown, blockedByHook: hooked.deny });
            spend(threadId, turnId, tokens(120, 20, 30, 5));
            notify("item/completed", { threadId, turnId, item: { type: "agentMessage", id: `msg2-${turnId}`, text: process.env.FAKE_FINAL_TEXT ?? "Finished.", ...phase("final_answer") } });
            return finish(t.interrupted ? "interrupted" : "completed");
        }
        if (hooked.updatedInput) shown = script = String(hooked.updatedInput.command);
        const cmd = { type: "commandExecution", id: `cmd-${turnId}`, command: process.env.FAKE_COMMAND_RAW && !hooked.updatedInput ? process.env.FAKE_COMMAND_RAW : `/bin/zsh -lc '${script}'`, cwd: process.env.FAKE_COMMAND_CWD ?? cwd, status: "inProgress", commandActions: [{ type: "unknown", command: shown }], aggregatedOutput: null, exitCode: null };
        const approve = () => {
            if (process.env.FAKE_REVIEW_APPROVE !== "1") return;
            const review = { threadId, turnId, reviewId: `rev-${turnId}`, targetItemId: cmd.id, action: { type: "command", command: shown, cwd: cmd.cwd, source: "shell" } };
            notify("item/autoApprovalReview/started", { ...review, review: { status: "inProgress" } });
            if (process.env.FAKE_REVIEW_NO_COMPLETED !== "1") notify("item/autoApprovalReview/completed", { ...review, review: { status: "approved", riskLevel: "low", rationale: process.env.FAKE_REVIEW_RATIONALE ?? "The user requested this local test." } });
            notify("guardianWarning", { threadId, message: "Automatic approval review approved (risk: low, authorization: high): The user requested this local test." });
            if (process.env.FAKE_REVIEW_MULTIPLE === "1") {
                const completed = { ...review, reviewId: `rev-second-${turnId}`, review: { status: "approved", riskLevel: "medium", rationale: "The user also requested cleanup." } };
                notify("item/autoApprovalReview/completed", completed);
                notify("item/autoApprovalReview/completed", completed);
                notify("item/autoApprovalReview/completed", { ...completed, reviewId: "no-target", targetItemId: null });
                notify("guardianWarning", { threadId, message: "Automatic approval review approved (risk: medium, authorization: high): The user also requested cleanup." });
                for (const reason of ["A standalone approval.", "Another standalone approval."]) notify("guardianWarning", { threadId, message: `Automatic approval review approved (risk: low, authorization: high): ${reason}` });
            }
        };
        if (process.env.FAKE_REVIEW_TIMING === "before") approve();
        notify("item/started", { threadId, turnId, item: cmd });
        if (!process.env.FAKE_REVIEW_TIMING) approve();
        // Its own policy: in a workspace-write sandbox with on-request, or never, it just runs it.
        const runsItself = policy.approvalPolicy === "never" || (policy.approvalPolicy === "on-request" && policy.sandboxPolicy?.type === "workspaceWrite");
        if (process.env.FAKE_REVIEW_DENY === "1" && policy.approvalsReviewer === "auto_review") {
            const review = { threadId, turnId, reviewId: `rev-${turnId}`, targetItemId: cmd.id, startedAtMs: 1, action: { type: "command", command: shown, cwd: cmd.cwd, source: "shell" } };
            notify("item/autoApprovalReview/started", { ...review, review: { status: "inProgress" } });
            if (process.env.FAKE_REVIEW_NO_COMPLETED !== "1") notify("item/autoApprovalReview/completed", { ...review, completedAtMs: 2, decisionSource: "agent", review: { status: "denied", riskLevel: "high", userAuthorization: "low", rationale: "It sends the project to an unknown host." } });
            // What Codex 0.163 also says about every verdict, and about the reviewer itself.
            notify("guardianWarning", { threadId, message: "Automatic approval review approved (risk: low, authorization: high): The user asked for it." });
            notify("guardianWarning", { threadId, message: "Automatic approval review denied (risk: high, authorization: low): It sends the project to an unknown host." });
            notify("guardianWarning", { threadId, message: "Automatic approval review failed: the reviewer didn't answer" });
            if (process.env.FAKE_REVIEW_MIXED === "1") {
                // Several actions, out of step: B's no comes only as its verdict line, before A's; a timeout
                // (no reason) and then C's no; the same reason as A's from a sub-agent's thread.
                const denied = (why: string, thread = threadId) => notify("guardianWarning", { threadId: thread, message: `Automatic approval review denied (risk: high, authorization: low): ${why}` });
                notify("item/autoApprovalReview/completed", { ...review, reviewId: "rev-a", completedAtMs: 3, decisionSource: "agent", review: { status: "denied", riskLevel: "high", userAuthorization: "low", rationale: "A: deletes the home folder." } });
                denied("B: pushes to main.");
                denied("A: deletes the home folder.");
                notify("item/autoApprovalReview/completed", { ...review, reviewId: "rev-t", completedAtMs: 4, decisionSource: "agent", review: { status: "timedOut" } });
                denied("C: posts the token.");
                denied("A: deletes the home folder.", "thr-sub");
            }
            decision = "decline";
        } else if (!runsItself) {
            const r = await serverRequest("item/commandExecution/requestApproval", {
                threadId,
                turnId,
                itemId: cmd.id,
                command: cmd.command,
                cwd: cmd.cwd,
                commandActions: cmd.commandActions,
                // What Codex 0.162 offers in untrusted mode. Like Codex, the answer isn't checked against it.
                availableDecisions: process.env.FAKE_DECLINE === "1" ? ["accept", "acceptForSession", "decline", "cancel"] : ["accept", { acceptWithExecpolicyAmendment: { execpolicy_amendment: shown.split(" ") } }, "cancel"],
            });
            decision = r?.decision;
        }
        log({ ran: decision === "accept", command: shown });
        if (decision === "accept") notify("item/completed", { threadId, turnId, item: { ...cmd, status: "completed", exitCode: 0, aggregatedOutput: "ok\n" } });
        else notify("item/completed", { threadId, turnId, item: { ...cmd, status: "declined" } });
        // FAKE_STEP_MS: the model's next step, after the command, takes this long (what was steered meanwhile waits for it).
        // An interrupt that came before it (while the approval was being answered) ends the turn here: no step to wait out.
        if (process.env.FAKE_STEP_MS && !t.interrupted) await Promise.race([Bun.sleep(Number(process.env.FAKE_STEP_MS)), new Promise<void>((r) => (t.wake = r))]);
        if (process.env.FAKE_REVIEW_TIMING === "after") approve();
    }
    spend(threadId, turnId, tokens(120, 20, 30, 5));
    if (decision === "cancel" || t.interrupted) return finish("interrupted");
    notify("item/completed", { threadId, turnId, item: { type: "agentMessage", id: `msg2-${turnId}`, text: process.env.FAKE_FINAL_TEXT ?? "Finished.", ...phase("final_answer") } });
    finish("completed");
}

/** Like Codex: each extra root's <folder>/SKILL.md, named by its frontmatter, at its real path; and one of its own (FAKE_CODEX_SKILL). */
let extraRoots: string[] = [];
function listSkills() {
    const out: { name: string; description: string; path: string; scope: string; enabled: boolean }[] = [];
    if (process.env.FAKE_CODEX_SKILL) out.push({ name: process.env.FAKE_CODEX_SKILL, description: "Codex's own", path: `/codex/skills/${process.env.FAKE_CODEX_SKILL}/SKILL.md`, scope: "system", enabled: true });
    for (const root of extraRoots) {
        for (const folder of existsSync(root) ? readdirSync(root) : []) {
            const file = join(root, folder, "SKILL.md");
            if (!existsSync(file)) continue;
            const name = readFileSync(file, "utf-8").match(/^name:\s*(\S+)/m)?.[1] ?? folder;
            out.push({ name, description: "", path: realpathSync(file), scope: "user", enabled: true });
        }
    }
    return out;
}

async function handle(m: any) {
    syncEnv();
    // `proc`: the process that received it (its start line has its pid, argv and homes).
    log({ received: m, proc: process.pid });
    if (m.method === undefined) {
        const r = pending.get(m.id);
        pending.delete(m.id);
        r?.(m.result);
        return;
    }
    const reply = (result: unknown) => out({ id: m.id, result });
    const fail = (message: string) => out({ id: m.id, error: { code: -32600, message } });
    const p = m.params ?? {};
    if (process.env.FAKE_CODEX_SILENT === m.method && m.method) return;
    // A Codex from before thread/fork: its answer to a method it doesn't know (0.177.4's words).
    if (process.env.FAKE_NO_FORK === "1" && m.method === "thread/fork") return fail("Invalid request: unknown variant `thread/fork`, expected one of `initialize`, `thread/start`, `thread/resume`");
    if (process.env.FAKE_THREAD_ERROR && ["thread/start", "thread/resume", "thread/fork"].includes(m.method)) return fail(process.env.FAKE_THREAD_ERROR);
    if ((m.method === "thread/start" || m.method === "thread/resume") && p.config?.mcp_servers?.cavvy?.url && process.env.FAKE_REJECT_CONFIG === "1") return fail("invalid config: unknown field `default_tools_approval_mode`");
    switch (m.method) {
        case "initialize":
            if (process.env.FAKE_HANG_INIT === "1") return;
            experimental = p.capabilities?.experimentalApi === true;
            return reply({ userAgent: "fake-codex/0.0.1", codexHome: "/tmp/none", platformFamily: "unix", platformOs: "linux" });
        case "hooks/list":
            if (process.env.FAKE_NO_HOOKS === "1") return out({ id: m.id, error: { code: -32601, message: "Method not found: hooks/list" } });
            return reply({ data: (p.cwds?.length ? p.cwds : [cwd]).map((dir: string) => ({ cwd: dir, warnings: [], errors: [], hooks: nativeHooks.map((h: any, i: number) => ({ key: h.key, eventName: camel(HOOK_LABELS[h.event]!), handlerType: h.handler.type === "mcp_tool" ? "mcpTool" : "command", ...(h.handler.type === "mcp_tool" ? { server: h.handler.server, tool: h.handler.tool } : { command: h.handler.command }), matcher: null, timeoutSec: 600, sourcePath: "/<session-flags>/config.toml", source: "sessionFlags", displayOrder: i, enabled: true, isManaged: false, currentHash: h.hash, trustStatus: h.trusted ? "trusted" : "untrusted" })) })) });
        case "config/read":
            if (process.env.FAKE_NO_CONFIG_READ === "1") return fail("config/read failed: invalid configuration");
            const userMcp = JSON.parse(process.env.FAKE_USER_MCP ?? "{}");
            const projectMcp = JSON.parse(process.env.FAKE_PROJECT_MCP ?? "{}");
            const userPlugins = JSON.parse(process.env.FAKE_USER_PLUGINS ?? "null");
            const projectPlugins = JSON.parse(process.env.FAKE_PROJECT_PLUGINS ?? "null");
            const plugins = userPlugins || projectPlugins ? { plugins: { ...userPlugins, ...projectPlugins } } : {};
            return reply({
                config: { model: null, mcp_servers: { ...userMcp, ...projectMcp }, ...plugins },
                origins: {},
                ...(process.env.FAKE_NO_CONFIG_LAYERS === "1" ? {} : { layers: process.env.FAKE_CONFIG_LAYERS ? JSON.parse(process.env.FAKE_CONFIG_LAYERS) : [
                    // Highest precedence first, as Codex 0.163 lists them.
                    { name: { type: "project", dotCodexFolder: `${cwd}/.codex` }, config: { mcp_servers: projectMcp, ...(projectPlugins ? { plugins: projectPlugins } : {}) } },
                    { name: { type: "user", file: "/tmp/fake/config.toml" }, config: { mcp_servers: userMcp, ...(userPlugins ? { plugins: userPlugins } : {}) } },
                ] }),
            });
        case "initialized":
            return;
        case "getAuthStatus": {
            if (process.env.FAKE_AUTH_STATUS === "unsupported") return out({ id: m.id, error: { code: -32601, message: "Method not found" } });
            if (process.env.FAKE_AUTH_STATUS === "malformed") return reply({});
            if (process.env.FAKE_AUTH_STATUS === "busy") return fail("server busy");
            const a = process.env.FAKE_ACCOUNT ?? "chatgpt";
            return reply({ authMethod: a === "none" ? null : a === "apikey" ? "apiKey" : "chatgpt", requiresOpenaiAuth: true });
        }
        case "account/read": {
            if (process.env.FAKE_ACCOUNT === "unsaid") return reply({});
            const a = process.env.FAKE_ACCOUNT ?? "chatgpt";
            return reply(a === "none" ? { account: null, requiresOpenaiAuth: true } : a === "apikey" ? { account: { type: "apiKey" }, requiresOpenaiAuth: true } : { account: { type: "chatgpt", email: process.env.FAKE_EMAIL ?? "me@example.com", planType: process.env.FAKE_PLAN ?? "plus" }, requiresOpenaiAuth: true });
        }
        case "model/list": {
            // A model only this account lists: CODEX_HOME's fake-model file names it.
            const own = process.env.CODEX_HOME && existsSync(join(process.env.CODEX_HOME, "fake-model")) ? readFileSync(join(process.env.CODEX_HOME, "fake-model"), "utf8").trim() : undefined;
            return reply({
                data: [
                    ...(own ? [{ id: own, model: own, displayName: own, hidden: false, isDefault: false, supportedReasoningEfforts: [], inputModalities: ["text"] }] : []),
                    { id: "gpt-hidden", model: "gpt-hidden", displayName: "Hidden", hidden: true, isDefault: false, supportedReasoningEfforts: [], inputModalities: ["text"] },
                    { id: "gpt-other", model: "gpt-other", displayName: "Other", hidden: false, isDefault: false, supportedReasoningEfforts: [{ reasoningEffort: "low" }], inputModalities: ["text"] },
                    // As Codex 0.163 lists it: the tier is "priority", the legacy field still says "fast".
                    { serviceTiers: [{ id: "priority", name: "Fast", description: "Fast service" }], additionalSpeedTiers: ["fast"], defaultServiceTier: null, id: "gpt-test", model: "gpt-test", displayName: "GPT Test", hidden: false, isDefault: true, ...(process.env.FAKE_PERSISTENT === "1" ? { defaultReasoningEffort: "low" } : {}), supportedReasoningEfforts: [{ reasoningEffort: "low" }, { reasoningEffort: "high" }, ...(process.env.FAKE_PERSISTENT === "1" ? [{ reasoningEffort: "persistent" }] : [])], inputModalities: ["text", "image"] },
                ],
                nextCursor: null,
            });
        }
        case "thread/start":
            log({ threadMcp: p.config?.mcp_servers ?? null });
            // A one-off: an ephemeral thread answering one question (FAKE_ONEOFF_ANSWER).
            if (p.ephemeral) {
                log({ oneOffThread: { baseInstructions: p.baseInstructions, config: p.config, approvalPolicy: p.approvalPolicy, sandbox: p.sandbox, cwd: p.cwd, codexHome: process.env.CODEX_HOME } });
                return reply({ thread: { id: "thr-oneoff" }, model: p.model ?? "gpt-test" });
            }
            threadPolicy(p);
            await startMcp(p.config);
            const fresh = process.env.FAKE_UNIQUE_THREADS === "1" ? `thr-new-${Math.random().toString(36).slice(2, 8)}` : "thr-new";
            setTier(fresh, "serviceTier" in p ? p.serviceTier : (process.env.FAKE_CONFIG_TIER ?? null));
            // A new thread starts with no usage.
            usageOf.delete(fresh);
            rollout(fresh, true);
            setMode(fresh, null);
            return reply({ thread: { id: fresh }, model: projectModel() ?? p.model ?? "gpt-test", serviceTier: tiers.get(fresh) ?? "default", ...modeOf(fresh) });
        case "thread/resume":
            if (process.env.FAKE_SLOW_RESUME) await Bun.sleep(Number(process.env.FAKE_SLOW_RESUME));
            if (process.env.FAKE_ROLLOUT_ERROR) {
                const path = `/folder with spaces/${"nested/".repeat(28)}rollout-2026-01-01T00-00-00-${p.threadId}.jsonl`;
                const message = `failed to read thread: thread-store internal error: failed to read session metadata ${path}: rollout at ${path} ${process.env.FAKE_ROLLOUT_ERROR}`;
                return out({ id: m.id, error: { code: -32603, message } });
            }
            if (String(p.threadId).startsWith("gone") || p.threadId === process.env.FAKE_GONE_ID) return fail(`thread not found: ${p.threadId}`);
            if (!rollout(String(p.threadId))) return fail(`no rollout found for thread id ${p.threadId}`);
            threadPolicy(p);
            await startMcp(p.config);
            if (!tiers.has(p.threadId)) setTier(p.threadId, process.env.FAKE_THREAD_TIER ?? null);
            if ("serviceTier" in p) setTier(p.threadId, p.serviceTier);
            reply({ thread: { id: p.threadId }, model: projectModel() ?? p.model ?? "gpt-test", serviceTier: tiers.get(p.threadId) ?? "default", ...modeOf(p.threadId) });
            // The thread's last usage again, with that earlier turn's id.
            repeatUsage(p.threadId);
            return;
        case "thread/fork": {
            // A copy of the thread, under a new id. Like Codex 0.163's, it carries on the thread's running
            // usage total (its next report's total includes what the original spent), and reports nothing now.
            if (String(p.threadId).startsWith("gone")) return fail(`thread not found: ${p.threadId}`);
            await startMcp(p.config);
            const id = `thr-fork-${Math.random().toString(36).slice(2, 8)}`;
            // The copy has a rollout of its own, in this home (FAKE_TRANSCRIPTS): a later app-server can resume it.
            // It starts with what the forked thread's had.
            if (process.env.FAKE_TRANSCRIPTS === "1" && rollout(String(p.threadId))) {
                const dir = join(process.env.CODEX_HOME || join(homedir(), ".codex"), "sessions");
                writeFileSync(join(dir, `${id}.jsonl`), readFileSync(join(dir, `${p.threadId}.jsonl`)));
            }
            rollout(id, true);
            const u = usageOf.get(p.threadId);
            if (u) {
                usageOf.set(id, { ...u });
                if (usageFile) saveJson(usageFile, Object.fromEntries(usageOf));
            }
            setMode(id, modes.get(p.threadId));
            return reply({ thread: { id }, model: projectModel() ?? p.model ?? "gpt-test", serviceTier: "default", ...modeOf(id) });
        }
        case "turn/start": {
            if (p.threadId === "thr-oneoff") {
                log({ oneOffPrompt: p.input?.[0]?.text });
                reply({ turn: { id: "turn-oneoff", status: "inProgress" } });
                const fail = process.env.FAKE_ONEOFF_FAIL;
                if (!fail) notify("item/completed", { threadId: "thr-oneoff", turnId: "turn-oneoff", item: { type: "agentMessage", id: "o-msg", text: process.env.FAKE_ONEOFF_ANSWER ?? '{"ok": true}', phase: "final_answer" } });
                notify("turn/completed", { threadId: "thr-oneoff", turn: { id: "turn-oneoff", status: fail ? "failed" : "completed", error: fail ? { message: fail } : null } });
                break;
            }
            // FAKE_FAIL_TURN_START_AT=n: the nth turn/start fails, and nothing starts.
            if (process.env.FAKE_FAIL_TURN_START_AT && ++startFailures === Number(process.env.FAKE_FAIL_TURN_START_AT)) return fail("Codex couldn't start the turn");
            // FAKE_ONE_TURN=1: one turn at a time, as a thread runs them; another turn/start meanwhile is refused.
            if (process.env.FAKE_ONE_TURN === "1" && current && !current.done && current.threadId === p.threadId) return fail("a turn is already running");
            // FAKE_GOAL_RACE=1: with the goal active, Codex has just started its own next turn, and refuses this one.
            const raced = goals.get(p.threadId);
            // FAKE_REFUSE_TURN_START_AT=n: the nth turn/start is refused that way, the goal active or not (its pause not taken in yet).
            if (process.env.FAKE_REFUSE_TURN_START_AT && ++refusals === Number(process.env.FAKE_REFUSE_TURN_START_AT) && (!current || current.done)) {
                void runTurn(p.threadId, `turn-${++turnSeq}`, lastPolicy);
                return fail("a turn is already running");
            }
            if (process.env.FAKE_GOAL_RACE === "1" && !racedOnce && raced?.status === "active" && (!current || current.done)) {
                racedOnce = true;
                void runTurn(p.threadId, `turn-${++turnSeq}`, lastPolicy);
                return fail("a turn is already running");
            }
            // Like Codex's: a value (or null) changes the thread's tier from this turn on; leaving it out keeps it.
            if ("serviceTier" in p) setTier(p.threadId, p.serviceTier);
            if (p.collaborationMode) {
                if (!experimental) return fail("turn/start.collaborationMode requires experimentalApi capability");
                setMode(p.threadId, p.collaborationMode);
            }
            const turnId = `turn-${++turnSeq}`;
            recordSent(String(p.threadId), p.input);
            lastPolicy = p;
            if (process.env.FAKE_SLOW_TURN_START && turnSeq === 1) await Bun.sleep(Number(process.env.FAKE_SLOW_TURN_START));
            // FAKE_SLOW_TURN_START_AT=n:ms: the nth turn/start answers that late.
            const slowAt = process.env.FAKE_SLOW_TURN_START_AT?.split(":").map(Number);
            if (slowAt && ++turnStarts === slowAt[0]) await Bun.sleep(slowAt[1]!);
            // FAKE_STARTED_FIRST=1: the turn's turn/started goes out before turn/start's answer.
            // FAKE_STARTED_FIRST_AT=n:ms: the nth turn/start's turn/started goes out first, and its answer that much later.
            const firstAt = process.env.FAKE_STARTED_FIRST_AT?.split(":").map(Number);
            const startedFirst = Boolean(firstAt && ++startedFirstSeen === firstAt[0]);
            if (process.env.FAKE_STARTED_FIRST === "1" || startedFirst) {
                startedEarly.add(turnId);
                notify("turn/started", { threadId: p.threadId, turn: { id: turnId, status: "inProgress" } });
                if (startedFirst) await Bun.sleep(firstAt![1]!);
            }
            // FAKE_WHOLE_TURN_AT=n: the nth turn/start's turn runs to its end before turn/start answers.
            if (process.env.FAKE_WHOLE_TURN_AT && ++wholeTurns === Number(process.env.FAKE_WHOLE_TURN_AT)) {
                await runTurn(p.threadId, turnId, p, p.input, typeof p.clientUserMessageId === "string" ? p.clientUserMessageId : null);
                return reply({ turn: { id: turnId, status: "inProgress" } });
            }
            if (!process.env.FAKE_PROMPT_NO_ACK) reply({ turn: { id: turnId, status: "inProgress" } });
            // FAKE_STARTED_LATE_MS=n: as Codex 0.163 does, the turn is active only n ms after turn/start answered (#439).
            const late = Number(process.env.FAKE_STARTED_LATE_MS ?? 0);
            if (late > 0 && !startedEarly.has(turnId)) {
                startingTurn = turnId;
                setTimeout(() => {
                    if (startingTurn === turnId) startingTurn = undefined;
                    void runTurn(p.threadId, turnId, p, p.input, typeof p.clientUserMessageId === "string" ? p.clientUserMessageId : null);
                }, late);
                return;
            }
            void runTurn(p.threadId, turnId, p, p.input, typeof p.clientUserMessageId === "string" ? p.clientUserMessageId : null);
            return;
        }
        case "skills/extraRoots/set":
            // A Codex from before skills/extraRoots/set (FAKE_NO_SKILLS=1).
            if (process.env.FAKE_NO_SKILLS === "1") return fail(`unknown method ${m.method}`);
            extraRoots = p.extraRoots;
            return reply({});
        case "skills/list":
            return reply({ data: [{ cwd: p.cwds?.[0] ?? cwd, skills: listSkills(), errors: [] }] });
        case "thread/backgroundTerminals/list":
            if (!experimental) return fail(`${m.method} requires experimentalApi capability`);
            if (process.env.FAKE_TERMINALS_LIST) return reply(JSON.parse(process.env.FAKE_TERMINALS_LIST));
            return reply({ data: [...terminals.entries()].filter(([, t]) => t.threadId === p.threadId).map(([processId, t]) => ({ itemId: t.item.id, processId, command: t.item.command, cwd, osPid: null, cpuPercent: null, rssKb: null })), nextCursor: null });
        case "thread/backgroundTerminals/terminate": {
            if (!experimental) return fail(`${m.method} requires experimentalApi capability`);
            const pid = String(p.processId);
            if (!terminals.has(pid)) return reply({ terminated: false });
            // =unsaid (the first time only): it answers without saying whether it ended it, and it goes on.
            if (process.env.FAKE_TERMINATE_LATE === "unsaid" && !refusedOnce) {
                refusedOnce = true;
                return reply({});
            }
            // =refuse (the first time only: FAKE_TERMINATE_LATE=refuse-once): it won't end it, and it goes on.
            if ((process.env.FAKE_TERMINATE_LATE === "refuse-once" || process.env.FAKE_TERMINATE_LATE === "refuse-then-ends") && !refusedOnce) {
                refusedOnce = true;
                log({ refusedToTerminate: pid });
                // =refuse-then-ends: and it finishes by itself a little later.
                if (process.env.FAKE_TERMINATE_LATE === "refuse-then-ends") setTimeout(() => endTerminal(pid, "completed", 0, "ran on\n"), 400);
                return reply({ terminated: false });
            }
            log({ terminated: pid });
            // It had just finished by itself (=fail: failed by itself, exit code 1).
            const late = process.env.FAKE_TERMINATE_LATE;
            if (late === "1" || late === "fail" || late === "unsaid-fail") {
                const failed = late !== "1";
                endTerminal(pid, failed ? "failed" : "completed", failed ? 1 : 0, failed ? "boom\n" : "finished first\n");
                return reply(late === "unsaid-fail" ? {} : { terminated: false });
            }
            // =after: it's ending by itself: not terminated, gone from the list, and its end comes a moment later.
            if (late === "after" || late === "unsaid-after") {
                const t = terminals.get(pid)!;
                terminals.delete(pid);
                reply(late === "after" ? { terminated: false } : {});
                setTimeout(() => {
                    terminals.set(pid, t);
                    endTerminal(pid, "failed", 1, "boom\n");
                }, 150);
                return;
            }
            reply({ terminated: true });
            return endTerminal(pid, "failed", -1, "");
        }
        case "turn/interrupt":
            // FAKE_IGNORE_INTERRUPT=1: answers, and the turn goes on.
            if (process.env.FAKE_IGNORE_INTERRUPT === "1") return reply({});
            // FAKE_IGNORE_INTERRUPT=helper: the helper's goes on.
            if (process.env.FAKE_IGNORE_INTERRUPT === "helper" && p.threadId === "thr-helper") return reply({});
            // Answered, but not active yet (FAKE_STARTED_LATE_MS): Codex says no, and the turn runs on (#439).
            if (startingTurn !== undefined && p.turnId === startingTurn) {
                log({ interruptRefused: { threadId: p.threadId, turnId: p.turnId } });
                return fail("no active turn to interrupt");
            }
            log({ interrupt: { threadId: p.threadId, turnId: p.turnId } });
            // A sub-agent's turn (bgagent): only that one stops.
            if (childTurns.get(p.threadId)?.turnId === p.turnId) {
                childTurns.get(p.threadId)!.stop("interrupted");
                return reply({});
            }
            if (current) {
                current.interrupted = true;
                current.wake?.();
            }
            return reply({});
        case "turn/steer": {
            /** The main thread's turn it names, still running. */
            const running = () => (current && !current.done && current.threadId === p.threadId && current.turnId === p.expectedTurnId ? current : undefined);
            const clientId = typeof p.clientUserMessageId === "string" ? p.clientUserMessageId : null;
            // Taken: at the turn's next step (FAKE_STEER_PENDING=1, as Codex 0.163 does), or at once.
            const accept = () => {
                const t = running();
                if (process.env.FAKE_STEER_PENDING === "1") {
                    // As Codex does: only a turn running now takes it (one interrupted while it was on its way doesn't).
                    if (!t) return fail("no active turn to steer");
                    (t.pending ??= []).push({ input: p.input, clientId });
                    log({ steerPending: { turnId: t.turnId, text: textOf(p.input) } });
                    if (!process.env.FAKE_STEER_NO_ACK) reply({ turnId: p.expectedTurnId });
                    if (process.env.FAKE_STEER_WAKES === "1") t.wake?.();
                    // FAKE_STEER_TAKE_MS=n: taken n ms after it was accepted, whatever the turn is doing.
                    if (process.env.FAKE_STEER_TAKE_MS) setTimeout(() => !t.done && !t.interrupted && takePending(t), Number(process.env.FAKE_STEER_TAKE_MS));
                    return;
                }
                recordSent(String(p.threadId), p.input);
                if (!process.env.FAKE_STEER_NO_ACK) reply({ turnId: p.expectedTurnId });
                if (t) userMessage(t.threadId, t.turnId, p.input, clientId);
            };
            // FAKE_STEER_MS: answered that late (as FAKE_STEER_FAIL says), and other requests go on meanwhile.
            if (process.env.FAKE_STEER_MS) {
                setTimeout(() => (process.env.FAKE_STEER_FAIL ? fail("no active turn to steer") : accept()), Number(process.env.FAKE_STEER_MS));
                return;
            }
            // FAKE_STEER_DELAY_MS: answered this late (refused then, with FAKE_STEER_FAIL).
            if (process.env.FAKE_STEER_DELAY_MS) await Bun.sleep(Number(process.env.FAKE_STEER_DELAY_MS));
            // FAKE_STEER_FAIL: the turn has already ended.
            if (process.env.FAKE_STEER_FAIL) return fail("no active turn to steer");
            if (process.env.FAKE_STEER_WAKES === "1") {
                // As Codex checks it: only the turn running now takes it.
                if (!current || current.done || current.turnId !== p.expectedTurnId) return fail("expected turn does not match the active turn");
                if (process.env.FAKE_STEER_PENDING !== "1") {
                    (current.steered ??= []).push(p.input?.[0]?.text ?? "");
                    current.wake?.();
                }
            }
            return accept();
        }
        case "thread/archive":
        case "thread/unarchive":
            if (process.env.FAKE_NO_ARCHIVE === "1") return fail(`unknown method ${m.method}`);
            if (p.threadId === "thr-helper" && m.method === "thread/archive") helper.loaded = undefined;
            return reply({});
        case "thread/loaded/list":
            return reply({ data: ["thr-new", ...(helper.loaded ? ["thr-helper"] : [])], nextCursor: null });
        case "thread/compact/start": {
            reply({});
            // As 0.163 runs it: a turn, which first reports the usage as it was, then the compaction's.
            const turnId = `turn-${++turnSeq}`;
            notify("turn/started", { threadId: p.threadId, turn: { id: turnId, status: "inProgress" } });
            notify("item/started", { threadId: p.threadId, turnId, item: { type: "contextCompaction", id: `cc-${turnId}` } });
            repeatUsage(p.threadId, turnId);
            spend(p.threadId, turnId, tokens(400, 0, 40));
            notify("item/completed", { threadId: p.threadId, turnId, item: { type: "contextCompaction", id: `cc-${turnId}` } });
            notify("turn/completed", { threadId: p.threadId, turn: { id: turnId, status: "completed", error: null } });
            return;
        }
        case "thread/goal/get":
            if (process.env.FAKE_NO_GOALS === "1") return fail(`unknown method ${m.method}`);
            return reply({ goal: goals.has(p.threadId) ? goalOut(goals.get(p.threadId)!) : null });
        case "thread/goal/set": {
            if (process.env.FAKE_NO_GOALS === "1") return fail(`unknown method ${m.method}`);
            // FAKE_GOAL_ACTIVATE_FAIL=1: making a goal active (after its first turn started) fails.
            if (process.env.FAKE_GOAL_ACTIVATE_FAIL === "1" && p.status === "active" && !p.objective) return fail("goal update failed");
            const was = goals.get(p.threadId);
            if (!was && !p.objective) return fail("no goal to update");
            const now = Math.floor(Date.now() / 1000);
            const g: Goal = { ...(was ?? { threadId: p.threadId, objective: "", status: "active", tokenBudget: null, tokensUsed: 0, timeUsedSeconds: 0, createdAt: now, updatedAt: now, turns: 0 }), ...(p.objective ? { objective: p.objective } : {}), ...(p.status ? { status: p.status } : {}), updatedAt: now };
            goals.set(p.threadId, g);
            saveGoals();
            reply({ goal: goalOut(g) });
            notify("thread/goal/updated", { threadId: p.threadId, turnId: null, goal: goalOut(g) });
            // Made active while the thread is idle: Codex goes on with it by itself.
            if (g.status === "active" && (!current || current.done)) setTimeout(() => void runTurn(p.threadId, `turn-${++turnSeq}`, lastPolicy), 5);
            return;
        }
        case "thread/goal/clear": {
            if (process.env.FAKE_NO_GOALS === "1") return fail(`unknown method ${m.method}`);
            const had = goals.delete(p.threadId);
            saveGoals();
            reply({ cleared: had });
            if (had) notify("thread/goal/cleared", { threadId: p.threadId });
            return;
        }
        case "account/rateLimits/read":
            if (process.env.FAKE_CODEX_LIMIT_READ) return reply(JSON.parse(process.env.FAKE_CODEX_LIMIT_READ));
            if (!process.env.FAKE_RATE_LIMITS) return fail(`unknown method ${m.method}`);
            if (process.env.FAKE_RATE_LIMITS_RELEASE) {
                const snapshot = JSON.parse(readFileSync(process.env.FAKE_RATE_LIMITS, "utf-8"));
                const release = process.env.FAKE_RATE_LIMITS_RELEASE;
                releasedLimits = (async () => {
                    const until = Date.now() + 5000;
                    while (!existsSync(release) && Date.now() < until) await Bun.sleep(5);
                    reply(snapshot);
                    log({ limitsReadReplied: true });
                })();
                return;
            }
            if (process.env.FAKE_RATE_LIMITS_DELAY === "1") {
                delayedLimits = () => reply(JSON.parse(readFileSync(process.env.FAKE_RATE_LIMITS!, "utf-8")));
                return;
            }
            return reply(JSON.parse(readFileSync(process.env.FAKE_RATE_LIMITS, "utf-8")));
        default:
            return fail(`unknown method ${m.method}`);
    }
}

let buf = "";
for await (const chunk of Bun.stdin.stream()) {
    buf += new TextDecoder().decode(chunk);
    let i: number;
    while ((i = buf.indexOf("\n")) >= 0) {
        const line = buf.slice(0, i).trim();
        buf = buf.slice(i + 1);
        if (line) void handle(JSON.parse(line));
    }
}
if (process.env.FAKE_HANG_INIT === "1") await new Promise(() => {});
// Stdin closed: the app-server exits (its background terminals and timers with it).
process.exit(0);
