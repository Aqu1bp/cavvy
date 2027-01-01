// The result sheet owns a run until it is dismissed, even if Home remounts.
import { createSignal } from "solid-js";
import type { PermissionModeId, RunResult } from "@shared/protocol";
import { toWire, type Attachment } from "./attachments";
import { basename } from "./format";
import { branchName } from "./home-project";
import { RpcError, type Rpc } from "./rpc";

export interface RunRequest {
    path: string;
    models: string[];
    text: string;
    attachments: Attachment[];
    mode: PermissionModeId;
    /** The branch they start from (its full name); none: the folder's last commit. */
    from?: string;
}

type Phase =
    | { kind: "starting" }
    | { kind: "confirm"; message: string }
    | { kind: "trust"; folder: string; message: string; project: boolean }
    | { kind: "error"; message: string }
    | { kind: "unknown"; message: string }
    | { kind: "done"; results: RunResult[] };

interface RunConnection {
    start: (req: RunRequest, confirmPaid: boolean) => Promise<{ results: RunResult[] }>;
    trust: (folder: string, trust: boolean) => Promise<unknown>;
    refresh: () => void;
}

/** Capture the connection when the user presses Send. Trust and paid confirmation stay on that machine. */
export function runOn(link: Rpc, refresh: () => void): RunConnection {
    return {
        start: ({ path, models, text, attachments, mode, from }, confirmPaid) =>
            link.call("runs.start", { path, models, text, ...toWire(attachments), mode, from, confirmPaid }),
        trust: (path, trust) => link.call("projects.trust", { path, trust }),
        refresh,
    };
}

export function createRunSheet(connect: () => RunConnection) {
    const [sheet, setSheet] = createSignal<{ req: RunRequest; io: RunConnection; phase: Phase; confirmPaid: boolean; resolve: (started: boolean) => void }>();
    const setPhase = (phase: Phase) => setSheet((s) => s && { ...s, phase });

    async function attempt() {
        const s = sheet();
        if (!s) return;
        setPhase({ kind: "starting" });
        try {
            const r = await s.io.start(s.req, s.confirmPaid);
            if (sheet()?.req !== s.req) return;
            setPhase({ kind: "done", results: r.results });
            s.io.refresh();
        } catch (e) {
            const message = (e as Error).message;
            if (e instanceof RpcError && e.code === "disconnected") return setPhase({ kind: "unknown", message: "Lost connection — some sessions may already be running; check the sidebar before resending" });
            if (e instanceof RpcError && e.code === "confirm_paid") return setPhase({ kind: "confirm", message });
            if (e instanceof RpcError && (e.code === "needs_trust" || e.code === "needs_project_trust")) return setPhase({ kind: "trust", folder: e.folder ?? s.req.path, message, project: e.code === "needs_project_trust" });
            setPhase({ kind: "error", message });
        }
    }

    /** True only when at least one model started; cancellation preserves the draft. */
    function startRun(req: RunRequest): Promise<boolean> {
        if (sheet()) return Promise.resolve(false);
        return new Promise((resolve) => {
            setSheet({ req, io: connect(), phase: { kind: "starting" }, confirmPaid: false, resolve });
            void attempt();
        });
    }

    function close() {
        const s = sheet();
        if (!s || s.phase.kind === "starting") return;
        setSheet(undefined);
        s.resolve(s.phase.kind === "done" && s.phase.results.some((r) => r.ok));
    }

    function confirm() {
        if (sheet()?.phase.kind !== "confirm") return;
        setSheet((s) => s && { ...s, confirmPaid: true });
        void attempt();
    }

    async function decide(folder: string, trust: boolean) {
        const s = sheet();
        if (s?.phase.kind !== "trust" || folder !== s.phase.folder || (!trust && !s.phase.project)) return;
        setPhase({ kind: "starting" });
        try {
            await s.io.trust(folder, trust);
        } catch (e) {
            return setPhase({ kind: "error", message: (e as Error).message });
        }
        await attempt();
    }

    function title(): string {
        const s = sheet();
        if (!s) return "";
        const p = s.phase;
        switch (p.kind) {
            case "starting": return `Starting ${s.req.models.length} models…`;
            case "confirm": return "Start paid models?";
            case "trust": return "Trust this project first?";
            case "done": return `Sent to ${p.results.filter((r) => r.ok).length} of ${p.results.length} models`;
            case "error": return "The run didn't start";
            case "unknown": return "Run outcome unknown";
        }
    }

    return { sheet, startRun, close, confirm, decide, title };
}

export function runPrompt(req: RunRequest): string {
    return `“${req.text.replace(/\s+/g, " ").trim().slice(0, 90) || "Attached files"}”`;
}

export function runSource(req: RunRequest): string {
    return `Each worktree starts from ${req.from ? branchName(req.from) : `${basename(req.path)}'s last commit`}.`;
}

export type { Phase as RunPhase };
