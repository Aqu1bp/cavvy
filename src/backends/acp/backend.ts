// ACP agents (OpenCode, Grok Build, Antigravity) as agent backends: one process per Cavvy session on
// the live CLI layer (src/backends/live), kept between turns, as Claude Code's
// are (claude-live.ts). The protocol is connection.ts; what each agent does
// its own way is its def (defs.ts) and agents.ts.
//
// Cavvy never reads or copies the agent's sign-in: it starts the user's own
// installed program, whose environment (childEnv) has Cavvy's provider keys
// removed, so it signs in its own way.

import { NOTE_SERVER_TOOL } from "../../tools/suggestion-note-tools";
import { randomUUID } from "crypto";
import { realpathSync, rmSync } from "fs";
import { homedir, tmpdir } from "os";
import { isAbsolute, join } from "path";
import { asWords } from "../../agent/command-text";
import type { PermissionMode } from "../../permissions/modes";
import type { ProviderDef } from "../../providers/registry";
import { type AssistantMessage, type ChatRequest, type ModelInfo } from "../../providers/types";
import { TurnRecord } from "../claude-live";
import { JsonLinesProcess, cliMessage, extraArgs, findCli, requireCli, stderrByName } from "../cli";
import { cliEnv } from "../../providers/agent-env";
import { STRICTNESS, modeSwitched } from "../codex";
import { agentCli, type AgentCliDef } from "../defs";
import type { AgentCliStatus } from "../index";
import type { ToolResult } from "../../tools/types";
import { liveDebug } from "../live/debug";
import { LiveCliPool, type PoolOptions } from "../live/pool";
import { EXIT_DRAIN_MS, spawnFingerprint, type LiveCliSession, type LiveTurnResult } from "../live/session";
import type { AgentCliAdapter, CliConnection, CliEventSink, SpawnConfig, SpawnSpec, TurnInput } from "../live/types";
import { WholeTurnsOnly, oneOffRefusal } from "../one-off";
import { backendModel, type AgentBackendClient, type BackendResult, type BackendTurn, type SessionHost } from "../types";
import { acpAgent, acpModelTraits, type AcpAgent, type PlanFile } from "./agents";
import { AcpConnection, planAnswered, type AttachedFiles, type SteerSource } from "./connection";
import { AcpGone, AcpRpc } from "./rpc";

/** How long the status check waits for initialize. */
const STATUS_TIMEOUT_MS = 20_000;

/** The def an ACP provider runs, by its id. */
function acpDef(id: string): AgentCliDef {
    const def = agentCli(id);
    if (def?.protocol !== "acp") throw new Error(`${id} isn't an ACP agent`);
    return def;
}

/** How a session's process is started, and spoken to: one per Cavvy session. */
class AcpAdapter implements AgentCliAdapter {
    /** The turn under way, or the last one (set before each). */
    current?: Pick<BackendTurn, "cwd" | "orchestrator" | "readOnly">;
    /** Where the turn under way takes messages to steer it with. */
    steering?: SteerSource;
    /** The user approved the plan the turn under way waits with. */
    planApproved?: () => void;
    conn?: AcpConnection;
    /** The session's attachments as files (AcpAgent.pdfAsLink): kept while the session is, gone with it. */
    private files?: AttachedFiles;

    constructor(
        readonly def: AgentCliDef,
        private agent: AcpAgent,
    ) {}

    private attached(): AttachedFiles | undefined {
        if (!this.agent.pdfAsLink) return undefined;
        return (this.files ??= { dir: join(realpathSync(tmpdir()), `${this.def.id}-attachments-${randomUUID()}`), paths: new Set(), count: 0 });
    }

    /** The session is over: its attachments go. */
    dispose() {
        if (this.files?.count) rmSync(this.files.dir, { recursive: true, force: true });
        this.files = undefined;
    }

    spawn(cfg: SpawnConfig): SpawnSpec {
        const bin = requireCli(this.def.id, this.def.cli);
        const own = this.agent.spawn(cfg);
        const all = (log: string[]) => [...extraArgs(this.def.id), ...(own.first ?? []), ...(this.def.acpArgs ?? []), ...log, ...own.args];
        const { bin: run, args } = (this.agent.logToStderr && stderrByName(bin, all(this.agent.logToStderr))) || { bin, args: all([]) };
        // The user's variables for it (agent-env.ts), then what Cavvy sets for it (its permission config).
        const env = { ...cliEnv(this.def.id), ...own.env };
        // It lists Cavvy's tools once, as it opens the session: a task tagged later brings two more, so it opens it again.
        const noting = cfg.orchestrator?.tools.includes(NOTE_SERVER_TOOL) || undefined;
        return { bin: run, args, cwd: cfg.cwd, env, fingerprint: spawnFingerprint({ bin: run, args, cwd: cfg.cwd, env, noting }) };
    }

    async connect(proc: JsonLinesProcess, events: CliEventSink, host: SessionHost): Promise<CliConnection> {
        const conn = new AcpConnection(
            proc,
            events,
            host,
            this.def,
            this.agent,
            this.current?.cwd ?? homedir(),
            () => this.steering,
            () => (this.current?.readOnly ? undefined : this.current?.orchestrator),
            () => this.attached(),
            () => this.planApproved?.(),
        );
        this.conn = conn;
        liveDebug("acp", "spawned", { agent: this.def.id, pid: proc.pid });
        try {
            await conn.initialize();
        } catch (e) {
            if (!(e instanceof AcpGone)) throw e;
            // Gone before it answered: why is in its stderr.
            await Promise.race([proc.exited, Bun.sleep(this.def.stopGraceMs ?? 3000)]);
            await Promise.race([proc.stderrEnded, Bun.sleep(EXIT_DRAIN_MS)]);
            throw new Error(`${this.def.name} stopped: ${cliMessage(proc.stderr()) || "it closed its output"}`);
        }
        return conn;
    }

    status(_accountId: string | undefined, signal?: AbortSignal) {
        return acpStatus(this.def.id, signal).then((status) => ({ status }));
    }

    listModels(signal?: AbortSignal) {
        return acpModels(this.def.id, signal);
    }
}

/**
 * Is it installed, and does it start and answer initialize? Its sign-in isn't read: OpenCode runs its free models
 * without one, so an agent that answers is usable. Its name and version from that answer describe it. An agent with
 * a status of its own (AcpAgent.status) says instead.
 */
export async function acpStatus(providerId: string, signal?: AbortSignal): Promise<AgentCliStatus> {
    const def = acpDef(providerId);
    const base = { signIn: def.cli.signIn, signOut: def.cli.signOut, installHint: def.cli.install };
    const path = findCli(providerId, def.cli);
    if (!path) return { ...base, installed: false, signedIn: false, description: "not installed" };
    // One that says whether it's signed in (Grok: `grok models`), without Cavvy reading its sign-in.
    const own = acpAgent(providerId).status;
    if (own) {
        try {
            const s = await own(path, signal, cliEnv(providerId));
            return { ...base, installed: true, path, signedIn: s.signedIn, ...(s.free ? { free: true } : {}), description: `${def.name}, ${s.description}` };
        } catch (e) {
            if (signal?.aborted) throw new Error("aborted");
            const problem = `${def.name} didn't answer: ${cliMessage((e as Error).message) || "no answer"}`;
            return { ...base, installed: true, path, signedIn: false, probeFailed: true, description: problem, problem };
        }
    }
    const proc = new JsonLinesProcess(path, [...extraArgs(providerId), ...(def.acpArgs ?? [])], { cwd: homedir(), env: cliEnv(providerId) });
    const kill = () => void proc.kill();
    signal?.addEventListener("abort", kill, { once: true });
    const timer = setTimeout(kill, STATUS_TIMEOUT_MS);
    try {
        const rpc = new AcpRpc(proc, () => {}, async () => {
            throw new Error("not now");
        });
        const r = await Promise.race([
            rpc.request("initialize", { protocolVersion: 1, clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false } }),
            proc.exited.then(async (code) => {
                await Promise.race([proc.stderrEnded, Bun.sleep(500)]);
                throw new Error(cliMessage(proc.stderr()) || `exit code ${code}`);
            }),
        ]);
        const info = r?.agentInfo ?? {};
        const name = typeof info.title === "string" ? info.title : typeof info.name === "string" ? info.name : def.name;
        const version = typeof info.version === "string" ? ` ${info.version}` : "";
        return { ...base, installed: true, path, signedIn: true, description: `${name}${version}, answering over ACP` };
    } catch (e) {
        if (signal?.aborted) throw new Error("aborted");
        await Promise.race([proc.stderrEnded, Bun.sleep(500)]);
        const problem = `${def.name} didn't start: ${cliMessage(proc.stderr()) || cliMessage((e as Error).message) || "no answer"}`;
        return { ...base, installed: true, path, signedIn: false, probeFailed: true, description: problem, problem };
    } finally {
        clearTimeout(timer);
        signal?.removeEventListener("abort", kill);
        await proc.stop(def.stopGraceMs ?? 3000);
    }
}

/** Its models, listed without opening a session (agents.ts). */
export async function acpModels(providerId: string, signal?: AbortSignal): Promise<ModelInfo[]> {
    const def = acpDef(providerId);
    const bin = requireCli(providerId, def.cli);
    const agent = acpAgent(providerId);
    const listed = await agent.listModels(bin, signal, cliEnv(providerId));
    // Where each id names its effort (gemini-4-neon-medium), Cavvy's effort setting has nothing to set.
    return listed.map((m) =>
        backendModel(providerId, m.id, m.name ?? m.id, { supportsImages: def.caps.images, ...acpModelTraits(providerId, m.id) }),
    );
}

/** What an agent is told when the user approves its plan, where that goes on as a prompt of its own. */
const PLAN_APPROVED = "I approve the plan. Implement it now.";
/** A plan's file larger than this isn't read: it isn't a plan. */
const MAX_PLAN_BYTES = 512 * 1024;

/** A plan's words as its file has them now (a change to it is an edit of the file), or as the call that wrote it did. */
async function planText(p: PlanFile): Promise<string> {
    let text: string | undefined;
    if (p.path && isAbsolute(p.path)) {
        const file = Bun.file(p.path);
        if (file.size <= MAX_PLAN_BYTES) text = await file.text().catch(() => undefined);
    }
    return (text?.trim() || p.text?.trim()) ?? "";
}

/** A turn running here, for a mode change mid-turn (setMode). */
interface AcpRun {
    t: BackendTurn;
    live?: LiveCliSession;
    /** The mode its process was readied in, for the part of the turn running now. */
    mode: PermissionMode;
    /** That part, aborted (with the turn's own signal too) to stop it. */
    part: AbortController;
    /** It's being stopped to go on under this mode. */
    restartFor?: PermissionMode;
    /** Its plan was approved: it's told so as it goes on. */
    approved?: boolean;
}

export class AcpBackend implements AgentBackendClient {
    readonly agentBackend = true as const;
    readonly pool: LiveCliPool;
    private cli: AgentCliDef;
    private agent: AcpAgent;
    private runs = new Set<AcpRun>();

    constructor(
        readonly def: ProviderDef,
        o: PoolOptions = {},
    ) {
        const base = acpDef(def.id);
        this.cli = { ...base, name: def.name };
        const agent = (this.agent = acpAgent(def.id));
        // An adapter per session (the pool makes one with each): it's told what turn is under way.
        this.pool = new LiveCliPool(() => new AcpAdapter(this.cli, agent), { stopGraceMs: this.cli.stopGraceMs ?? 3000, ...o });
    }

    /** It runs whole turns only: no one-off requests (set smallModel to another provider's model for those). */
    async stream(req: ChatRequest): Promise<AssistantMessage> {
        throw oneOffRefusal(this.cli.name, req) ?? new WholeTurnsOnly(this.cli.name);
    }

    listModels(signal?: AbortSignal): Promise<ModelInfo[]> {
        return acpModels(this.def.id, signal);
    }

    /** `command`: its own command's turn (/compact), which may well end without a reply. */
    async runTurn(t: BackendTurn, command = false): Promise<BackendResult> {
        const name = this.cli.name;
        if (t.adopt) return { reason: "error", text: "", actions: [], error: `${name} doesn't start turns of its own.` };
        const key = t.sessionKey;
        // The mode now, not t.mode: a Stop hook's continuation reuses the turn it went on from, readied before a switch.
        const run: AcpRun = { t, mode: t.session.mode(), part: new AbortController() };
        const current = { cwd: t.cwd, orchestrator: t.orchestrator, readOnly: t.readOnly };
        const onAbort = () => run.part.abort();
        t.signal.addEventListener("abort", onAbort, { once: true });
        if (t.signal.aborted) onAbort();
        this.runs.add(run);
        let stopSteering: (() => void) | undefined;
        try {
            let live = this.pool.session(key, this.def.id);
            // Another session than the one running (rewound, or a fresh start): the old process goes.
            if (live.sessionId && t.resumeId !== live.sessionId) {
                liveDebug("acp", "session changed: releasing", { key, was: live.sessionId, now: t.resumeId });
                await this.release(key);
                live = this.pool.session(key, this.def.id);
            } else if (t.forkSession && live.sessionId) {
                // The original is still open. Its next prompt must go to a copy too. Keep its linked attachments.
                await live.restart();
            }
            run.live = live;
            const adapter = live.adapter as AcpAdapter;
            // Only what its process reads between turns: not the prompt and its images, kept until the next turn.
            adapter.current = current;
            const rec = new TurnRecord(t.sink);
            // A message the user sends to steer the turn goes as it's queued (the connection sends it into the running
            // turn), recorded after what was said before it; one taken that never went goes with the next turn.
            const steering: SteerSource = {
                drain: async (live, flush) => rec.sink.drainQueued(() => (flush(), rec.take()), live),
                undelivered: (messages) => rec.sink.undelivered?.(messages),
                steered: (messages) => rec.sink.steered?.(messages),
                steersRead: (messages) => rec.sink.steersRead?.(messages),
            };
            adapter.steering = steering;
            adapter.planApproved = () => this.planApproved(run);
            stopSteering = t.sink.onQueued?.(() => (adapter.steering === steering ? adapter.conn?.steerQueued() : undefined));
            let input: TurnInput = { text: t.prompt, images: t.images, ...(t.documents?.length ? { documents: t.documents } : {}) };
            let sent = false;
            for (;;) {
                // Started in the mode it runs in now: one that starts with flags of its own (Antigravity's Bypass) restarts to change.
                const r = await live.runTurn(input, rec.sink, run.part.signal, { spawn: { ...t, mode: run.mode }, settings: { model: t.model, mode: run.mode, effort: t.effort, fastMode: t.fastMode }, host: t.session });
                liveDebug("acp", "turn result", { key, ref: r.ref, reason: r.reason, unanswered: r.unanswered });
                sent ||= !r.refused;
                const restart = run.restartFor;
                run.restartFor = undefined;
                if (!restart || t.signal.aborted || r.reason !== "aborted") {
                    const plan = r.reason === "done" && !t.signal.aborted ? adapter.conn?.takePlan(r.ref) : undefined;
                    const next = plan && (await this.reviewPlan(run, rec, plan));
                    if (!next || t.signal.aborted) return this.result(t, rec, { ...r, ...(plan && t.signal.aborted ? { reason: "aborted" as const } : {}), refused: r.refused && !sent }, command);
                    // The user answered it: the agent goes on with that, in the mode they chose.
                    input = next;
                    run.mode = t.session.mode();
                    run.restartFor = undefined;
                    run.part = new AbortController();
                    continue;
                }
                // Stopped for the mode, not by the user: it goes on under it (its prompt again, if it never got there).
                liveDebug("acp", "mode restart", { key, mode: restart });
                if (!r.refused) input = { text: run.approved && restart !== "plan" ? PLAN_APPROVED : modeSwitched(restart), images: [] };
                run.approved = undefined;
                run.mode = restart;
                run.part = new AbortController();
            }
        } finally {
            stopSteering?.();
            const adapter = run.live?.adapter as AcpAdapter | undefined;
            if (adapter?.current === current) adapter.steering = adapter.planApproved = undefined;
            this.runs.delete(run);
            t.signal.removeEventListener("abort", onAbort);
        }
    }

    /**
     * The plan its turn left for the user to review (AcpAgent.planForReview), that turn over: in Plan mode it's Cavvy's
     * plan card, as Codex's is, and the answer is what the agent is sent next (undefined: nothing). In another mode it's
     * shown, with nothing to approve: the user answers in the conversation, as the agent asks them to. Where nobody can
     * answer (-p, the SDK, a sub-agent), it's the reply.
     */
    private async reviewPlan(run: AcpRun, rec: TurnRecord, plan: PlanFile): Promise<TurnInput | undefined> {
        const { session, signal, model, readOnly, untilQuiet } = run.t;
        const text = await planText(plan);
        if (!text || signal.aborted) return undefined;
        if (readOnly || untilQuiet) {
            rec.sink.emit({ type: "text", text });
            rec.sink.emit({ type: "assistant", message: { role: "assistant", content: [{ type: "text", text }], provider: this.def.id, model: model?.id ?? "default" } });
            return undefined;
        }
        const call = { type: "tool_call" as const, id: `plan-${randomUUID()}`, name: "ExitPlanMode", input: { plan: text } };
        const started = Date.now();
        rec.sink.emit({ type: "tool_start", call, title: "ExitPlanMode" });
        const end = (result: ToolResult) => rec.sink.emit({ type: "tool_end", call, result, durationMs: Date.now() - started });
        if (run.mode !== "plan" || session.mode() !== "plan") {
            // Its reply only names the file. One that's asked about goes in the history with the user's answer (asked.ts).
            rec.keep(text);
            return void end({ isError: true, content: "Not in Plan mode: the user answers this plan in the conversation." });
        }
        let off = () => {};
        const stopped = new Promise<undefined>((resolve) => {
            // An answer that stops the turn itself (the plan taken to another session) comes first.
            const stop = () => setTimeout(() => resolve(undefined), 0);
            signal.addEventListener("abort", stop, { once: true });
            off = () => signal.removeEventListener("abort", stop);
        });
        const a = await Promise.race([session.approvePlan(text), stopped]).finally(off);
        if (!a || (signal.aborted && !a.handoff)) return void end({ isError: true, content: "Interrupted by user", display: { summary: "Interrupted" } });
        if (a.approved) session.setMode(a.mode ?? "default");
        end(planAnswered(a));
        if (a.approved) return { text: PLAN_APPROVED, images: [] };
        const feedback = a.handoff ? undefined : a.feedback?.trim();
        return feedback ? { text: asWords(feedback), images: [] } : undefined;
    }

    private result(t: BackendTurn, rec: TurnRecord, r: LiveTurnResult, command = false): BackendResult {
        const name = this.cli.name;
        if (r.unanswered) t.sink.emit({ type: "notice", level: "warn", message: `${name} didn't answer the stop in time. The turn ended here; if it stays busy, its next turn says so.` });
        const out = rec.take();
        const refused = { ...(r.refused ? { refused: true } : {}), ...(r.unanswered ? { unanswered: true } : {}) };
        if (r.reason === "error") {
            const error = r.error ?? `${name} stopped with an error.`;
            return { ...out, reason: "error", error, resumeFailed: Boolean(t.resumeId && r.resumeFailed && r.refused), ...(r.forkUnsupported ? { forkUnsupported: true } : {}), ...refused };
        }
        if (r.reason === "done" && !rec.any && !command) t.sink.emit({ type: "notice", level: "warn", message: `${name} ended the turn without a reply.` });
        return { ...out, reason: r.reason, ...refused };
    }

    /** Not supported: it compacts by itself, if at all (Agent.compactBackend says so before this). */
    /** Its own /compact, as a prompt on the session being continued (agy-1.5.17-acp-compact.jsonl). */
    async compact(t: Omit<BackendTurn, "prompt" | "images"> & { instructions?: string }): Promise<BackendResult> {
        if (this.cli.caps.compact !== "command") return { reason: "error", text: "", actions: [], error: `Compaction isn't supported for ${this.cli.name}.` };
        return this.runTurn({ ...t, prompt: `/compact${t.instructions ? ` ${t.instructions}` : ""}`, images: [] }, true);
    }

    /**
     * Asks are decided by the mode when they come; its own plan mode follows at the next turn (apply). A mode its
     * process must start in (Grok's), or that its own mode takes only from its next prompt (Antigravity's),
     * can't change mid-turn: a stricter one stops the turn, which goes on under it (in a process that resumed the
     * session, where the process must start so); a looser one waits for the next turn, but for one a plan is
     * approved into (planApproved).
     */
    setMode() {
        for (const run of this.runs) {
            const m = run.t.session.mode();
            if (run.restartFor || this.stale(run.mode, m)) this.restartIn(run, m);
        }
    }

    private restartIn(run: AcpRun, m: PermissionMode) {
        run.restartFor = m;
        // The prompt's turn, held to the deadline: unanswered, it ends with why, and the process goes.
        void run.live?.interrupt(undefined, { error: `${this.cli.name} didn't stop a turn running under the permission mode from before, so it was stopped. Send your message again to go on under the new mode.` });
        run.part.abort();
    }

    /** The user approved the plan `run` waited with, and picked the mode it's carried out in. */
    private planApproved(run: AcpRun) {
        const m = run.t.session.mode();
        // The process it's in does: it leaves its plan mode itself.
        if (this.starts(run.mode, m)) return void (run.mode = m);
        run.approved = true;
        this.restartIn(run, m);
    }

    /**
     * A turn readied in mode `was` can't go on in `now`: `now` is stricter, and the agent's own mode for it is another
     * (set from its next prompt), or its process starts otherwise.
     */
    private stale(was: PermissionMode, now: PermissionMode): boolean {
        if (STRICTNESS[now] <= STRICTNESS[was]) return false;
        const own = this.agent.sessionModes;
        // An agent that decides what it asks about has to be in its plan mode for Plan.
        return !this.starts(was, now) || Boolean(own && own[was] !== own[now]) || Boolean(this.agent.ownAsks && this.agent.planMode && now === "plan");
    }

    /** Whether a process started in mode `was` is as one started in `now`. */
    private starts(was: PermissionMode, now: PermissionMode): boolean {
        return JSON.stringify(this.agent.modeArgs?.(was)) === JSON.stringify(this.agent.modeArgs?.(now));
    }

    async restart(key: string): Promise<void> {
        await this.pool.get(key, this.def.id)?.restart();
    }

    async release(key: string): Promise<void> {
        const adapter = this.pool.get(key, this.def.id)?.adapter as AcpAdapter | undefined;
        await this.pool.release(key, this.def.id);
        adapter?.dispose();
    }

    async shutdown(): Promise<void> {
        const adapters = this.pool.list().map((s) => s.adapter as AcpAdapter);
        await this.pool.shutdownAll();
        for (const a of adapters) a.dispose();
    }
}
