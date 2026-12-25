// Talking to `codex app-server`: starting it, its JSON-RPC over stdio, and what its errors mean.

import { dirname, resolve } from "path";
import { randomUUID } from "crypto";
import { APP_NAME } from "../config/name";
import { APP_TITLE, APP_VERSION } from "../config/paths";
import { cliEnv } from "../providers/agent-env";
import { codexHookArgs, type CodexHookEvent } from "./codex-hooks";
import { gitRoot } from "../util/git";
import { redact } from "../util/redact";
import { EXIT_DRAIN_MS } from "./live/session";
import { PendingRequests } from "./live/requests";
import { cliMessage, JsonLinesProcess, requireCli, CODEX_CLI, extraArgs } from "./cli";
import { ProviderError } from "../providers/types";

/**
 * Codex answered a request with an error: it got the request and declined it (a turn/start it refused started no
 * turn). Not a request that failed because Codex went away before answering: what it did with that isn't known.
 */
export class CodexAnswerError extends ProviderError {
    readonly unreadableThread?: string;

    constructor(message: string, readonly code?: number) {
        // Codex 0.177.4 repeats the rollout path before the cause, often past cliMessage's
        // cutoff. A lock or permission error can have the same prefix. Keep only the id.
        const corrupt = code === -32603 && message.startsWith("failed to read thread: thread-store internal error: failed to read session metadata ")
            && / (?:is empty|does not start with session metadata|stream did not contain valid UTF-8)$/.test(message);
        const id = corrupt ? /[\\/]rollout-\d{4}-\d\d-\d\dT\d\d-\d\d-\d\d-([\w-]+)\.jsonl: /.exec(message)?.[1] : undefined;
        super(id ? "Codex couldn't read the saved conversation." : `Codex: ${cliMessage(message)}`);
        this.unreadableThread = id;
    }
}

/** Its input closed before the request could be written. No turn started from that request. */
export class CodexNotSent extends ProviderError {}

/** A JSON-RPC peer over a JsonLinesProcess: our requests, its notifications and requests. */
export class Rpc {
    private seq = 0;
    private pending = new PendingRequests();
    private starts = new Map<string, { id: number; threadId: string }>();
    private closedWith?: Error;
    readonly done: Promise<void>;

    constructor(
        readonly proc: JsonLinesProcess,
        private onNotification: (method: string, params: any) => void,
        private onRequest: (method: string, params: any) => Promise<unknown>,
        /** Sees every message both ways (CAVVY_DEBUG). */
        private tap?: (dir: "in" | "out", m: any) => void,
    ) {
        this.done = this.pump();
    }

    private async pump() {
        try {
            for await (const m of this.proc.messages({ quietAfterExitMs: EXIT_DRAIN_MS })) {
                this.tap?.("in", m);
                if (typeof m.method === "string" && m.id !== undefined) {
                    const id = m.id;
                    this.onRequest(m.method, m.params ?? {}).then(
                        (result) => this.send({ id, result }),
                        (e) => this.send({ id, error: { code: -32603, message: redact((e as Error).message ?? String(e)) } }),
                    );
                } else if (typeof m.method === "string") {
                    const p = m.params ?? {};
                    // A turn/started could be the goal's. Only our exact client id on this thread's user
                    // item identifies our turn if its acknowledgement is late or never arrives.
                    if (this.starts.size && (m.method === "item/started" || m.method === "item/completed") && p.item?.type === "userMessage") {
                        const start = this.starts.get(p.item.clientId);
                        if (start && start.threadId === p.threadId && typeof p.turnId === "string" && p.turnId) this.pending.take(start.id)?.resolve({ turn: { id: p.turnId } });
                    }
                    this.onNotification(m.method, p);
                } else if (m.id !== undefined) {
                    const p = this.pending.take(m.id);
                    if (!p) continue;
                    if (m.error) p.reject(new CodexAnswerError(String(m.error.message ?? "request failed"), m.error.code));
                    else p.resolve(m.result);
                }
            }
        } finally {
            const code = await Promise.race([this.proc.exited, Bun.sleep(500).then(() => undefined)]);
            const why = cliMessage(this.proc.stderr());
            this.closedWith = new ProviderError(`Codex stopped${why ? `: ${why}` : code !== undefined ? ` (exit ${code})` : ""}`);
            this.pending.close(this.closedWith);
        }
    }

    request<T = any>(method: string, params: unknown, signal?: AbortSignal, timeoutMs?: number): Promise<T> {
        if (signal?.aborted) return Promise.reject(new CodexNotSent(`Stopped before ${method} could be sent.`));
        if (this.closedWith || this.proc.hasExited) return Promise.reject(new CodexNotSent(this.closedWith?.message ?? `Codex stopped before ${method} could be sent.`));
        const id = ++this.seq;
        // No deadline where the answer (or the turn's own events) says which turn started: Esc needs it to stop that
        // turn, however late it comes.
        const starts = method === "turn/start" || method === "thread/compact/start";
        const result = this.pending.wait(id, `Codex ${method}`, starts ? 0 : timeoutMs, signal);
        if (method === "turn/start") {
            const { clientUserMessageId: client, threadId } = params as { clientUserMessageId?: string; threadId?: string };
            if (client && threadId) {
                this.starts.set(client, { id, threadId });
                const forget = () => this.starts.delete(client);
                void result.then(forget, forget);
            }
        }
        this.send({ id, method, params }, { id, method });
        return result;
    }

    notify(method: string, params?: unknown) {
        this.send(params === undefined ? { method } : { method, params });
    }

    /** Gone (its output ended): requests fail at once. */
    get closed(): boolean {
        return this.closedWith !== undefined;
    }

    private send(m: unknown, request?: { id: number; method: string }) {
        this.tap?.("out", m);
        void this.proc.send(m).then((ok) => {
            if (ok || this.proc.hasExited || this.closedWith) return;
            // A closed input with stdout still open can't answer this request or receive an approval response.
            // Earlier requests may have reached it. Only the failed write is known not to have gone.
            if (request) this.pending.take(request.id)?.reject(new CodexNotSent(`Codex closed its input before ${request.method} could be sent.`));
            if (this.proc.inputEnded) return; // Cavvy requested a graceful shutdown. Let it finish.
            this.closedWith = new ProviderError("Codex closed its input.");
            this.pending.close(this.closedWith);
            void this.proc.kill();
        });
    }
}

/**
 * In a folder the user hasn't trusted, Codex must not load the project's own
 * config (.codex/), even if Codex itself was told to trust the project. Codex
 * looks trust up by the git root (and, to be safe, any folder above), so all
 * of them are marked untrusted for this run.
 */
export function untrustedArgs(cwd: string): string[] {
    const dirs = new Set<string>();
    for (let d = resolve(cwd); ; d = dirname(d)) {
        dirs.add(d);
        if (dirname(d) === d) break;
    }
    const root = gitRoot(cwd);
    if (root) dirs.add(resolve(root));
    return ["-c", `projects={${[...dirs].map((d) => `${JSON.stringify(d)}={trust_level="untrusted"}`).join(",")}}`];
}

/** Start app-server (no handshake yet). */
export function spawnRpc(providerId: string, cwd: string, onNotification: (method: string, params: any) => void, onRequest: (method: string, params: any) => Promise<unknown>, opts: { trusted?: boolean; accountId?: string; hooks?: CodexHookEvent[] } = {}): Rpc {
    const bin = requireCli(providerId, CODEX_CLI);
    const args = ["app-server", ...extraArgs(providerId), ...(opts.trusted === false ? untrustedArgs(cwd) : []), ...(opts.hooks?.length ? codexHookArgs(opts.hooks) : [])];
    return new Rpc(new JsonLinesProcess(bin, args, { cwd, env: cliEnv(providerId, opts.accountId, cwd) }), onNotification, onRequest);
}

/** `experimental`: turn/start's collaborationMode (Codex's plan mode) needs it. */
export async function handshake(rpc: Rpc, experimental = false) {
    await rpc.request("initialize", { clientInfo: { name: CODEX_CLIENT_NAME, title: APP_TITLE, version: APP_VERSION }, capabilities: experimental ? { experimentalApi: true } : null });
    rpc.notify("initialized");
}

/** Start app-server and do the handshake; the signal (or the timeout) stops it at any point. */
export async function connect(providerId: string, cwd: string, signal?: AbortSignal, accountId?: string): Promise<Rpc> {
    const rpc = spawnRpc(providerId, cwd, () => {}, async () => {
        throw new Error("not supported");
    }, { accountId });
    const kill = () => void rpc.proc.kill();
    signal?.addEventListener("abort", kill, { once: true });
    try {
        await withTimeout(handshake(rpc), 30_000, "Codex didn't start (no answer to initialize)");
    } catch (e) {
        void rpc.proc.kill();
        throw e;
    } finally {
        signal?.removeEventListener("abort", kill);
    }
    return rpc;
}

export function withTimeout<T>(p: Promise<T>, ms: number, message: string): Promise<T> {
    let timer: ReturnType<typeof setTimeout>;
    return Promise.race([p, new Promise<T>((_, reject) => (timer = setTimeout(() => reject(new ProviderError(message)), ms)))]).finally(() => clearTimeout(timer));
}

/** Our name to Codex: it records it as the originator of the threads we start. */
export const CODEX_CLIENT_NAME = `${APP_NAME}_cli`;

/**
 * An id for input we send (turn/start's, turn/steer's clientUserMessageId), which Codex 0.163 gives back as its userMessage
 * item's clientId. A turn's own input has one too, so its item is never taken for a steer waiting with the same words
 * (CodexSteering.steerTaken): only an item with no clientId (an older Codex) is matched by its words.
 */
export const clientMessageId = (kind: "turn" | "steer") => `${CODEX_CLIENT_NAME}-${kind}-${randomUUID()}`;

/** Only a missing or unreadable rollout for this thread can retire its saved id, or a Codex from before thread/fork, which can never copy it. */
export function threadGone(e: unknown, id: string | undefined): boolean {
    if (!id || !(e instanceof CodexAnswerError)) return false;
    return e.unreadableThread === id || /unknown variant `thread\/fork`/.test(e.message) || /^Codex: (?:no rollout found for thread id|thread not found:)\s*(\S+)/i.exec(e.message)?.[1] === id;
}

/** Retry without our server only on a rejection of its config. Other errors may have come after the thread opened. */
export function toolsRejected(e: unknown, name: string): boolean {
    if (!(e instanceof CodexAnswerError)) return false;
    if (/unknown field .?(?:default_tools_approval_mode|supports_parallel_tool_calls)\b/i.test(e.message)) return true;
    return /invalid|unknown field|unsupported|failed to parse/i.test(e.message) && e.message.includes(`mcp_servers.${name}.`);
}
