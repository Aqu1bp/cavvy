// Taking a session's plan to a new session in a worktree of its own.
import { listWorktrees } from "../git/worktrees";
import { isEffort } from "../config/settings";
import { ACCOUNT_PROVIDERS } from "../providers/accounts";
import { redact } from "../util/redact";
import { isInside } from "../util/files";
import { gitRoot } from "../util/git";
import { modelRef } from "../providers/types";
import type { Wire } from "../util/wire";
import { realPath, text, optText, oneOf, isDir } from "./rpc/args";
import { resolve, relative, sep, isAbsolute, join } from "path";
import { cavvyHome } from "../config/paths";
import { currentBase, suggestBranch, createWorktreeWithHooks } from "../git/worktrees";
import { planName, slugify, defaultPlanPath, implementPrompt } from "./plans";
import { IMPLEMENT_MODES, type PlanInfo, type WorktreeInfo, type Methods, type ImplementPlanResult } from "./protocol";
import type { ImplementMode } from "./protocol";
import { RpcError } from "../util/rpc-error";
import { Runtime } from "./runtime";
import type { EngineClient, EngineOptions } from "./engine";
import { projectIn, type NewSession } from "./new-session";
import type { Workspace } from "./workspace";
import type { PermissionMode } from "../permissions/modes";

/** What it needs of the engine. */
export interface PlanHandoffHost {
    createSession(cwd: string, opts?: NewSession): Promise<Runtime>;
    defaultMode(ws: Workspace): PermissionMode;
    readonly o: Pick<EngineOptions, "log">;
    runtime(id: unknown, toRead?: boolean): Runtime;
    readonly runtimes: Map<string, Runtime>;
    watch(client: EngineClient, id: string): void;
}

export class PlanHandoff {
    constructor(private readonly host: PlanHandoffHost) {}

    /** Sessions whose plan is being taken to a worktree, and sessions being archived with theirs: one at a time each. */
    implementing = new Set<string>();

    planOf(rt: Runtime, toolId?: string) {
        const plan = rt.plans.text(toolId);
        if (!plan) throw new RpcError(toolId ? "That plan isn't in this session." : "This session hasn't presented a plan.", "no_plan");
        return plan;
    }

    /** The mode a plan's new session starts in: never plan, which would only plan again. */
    private implementMode(rt: Runtime): { mode: ImplementMode; why: string } {
        const offered = (m: string | undefined): m is ImplementMode => IMPLEMENT_MODES.includes(m as ImplementMode);
        if (offered(rt.modeBeforePlan)) return { mode: rt.modeBeforePlan, why: "the mode this session was in before it started planning" };
        const preferred = this.host.defaultMode(rt.ws);
        if (offered(preferred)) return { mode: preferred, why: "your default mode" };
        return { mode: "default", why: preferred === "plan" ? "your default mode is Plan, which would only plan again" : "your default mode can't be chosen for a plan" };
    }

    planInfo(rt: Runtime, toolId?: string): PlanInfo {
        const plan = this.planOf(rt, toolId);
        const title = planName(plan.text);
        const cwd = rt.ws.cwd;
        let git: PlanInfo["git"];
        let notGit: string | undefined;
        let worktrees: WorktreeInfo[] = [];
        try {
            worktrees = listWorktrees(cwd);
        } catch {
            notGit = `${cwd} isn't in a Git repository, so there's no worktree to make. Save the plan instead.`;
        }
        if (!notGit) {
            const main = worktrees.find((w) => w.main);
            const base = currentBase(cwd);
            if (!main) notGit = "This repository has no main worktree (it's bare), so there's nowhere to put a new one.";
            else if (!base) notGit = "This repository has no commit yet, so a worktree has nothing to start from.";
            else git = { main: main.path, base, branch: suggestBranch(cwd, slugify(title) || "plan") };
        }
        const { mode, why } = this.implementMode(rt);
        return { id: plan.id, plan: plan.text, title, pending: Boolean(plan.interactionId), cwd, git, notGit, mode, modeWhy: why, savePath: defaultPlanPath({ home: cavvyHome(), cwd, title }), home: cavvyHome() };
    }

    /** A managed worktree an earlier attempt made for the plan, checked again from Git's own records. */
    madeWorktree(from: string, path: string, branch: string): { path: string; branch: string; commit?: string } {
        let all: WorktreeInfo[];
        try {
            all = listWorktrees(from);
        } catch {
            throw new RpcError("This folder isn't in a Git repository.", "not_git");
        }
        const w = all.find((x) => x.managed && x.exists && (resolve(x.path) === resolve(path) || realPath(x.path) === realPath(path)));
        if (!w || w.branch !== branch) throw new RpcError(`${path} isn't a worktree Cavvy made for ${branch} in this repository.`, "not_managed");
        return { path: w.path, branch, commit: w.head };
    }

    /**
     * Steps, each only once the one before it worked: a managed worktree on the
     * new branch (createWorktree, its trust checks unchanged); a session there
     * (workspaceFor, so a folder with configuration still asks for trust) with
     * the planning session's accounts, model, effort and speed; links both ways; the plan
     * as its first prompt; and last, the planning session's card answered so it
     * stops, still in plan mode. A worktree made for a session that then
     * couldn't start is kept and reported (`failed`): it may already hold the
     * user's work by the time they read it, and `resume` starts the session in it.
     */
    async implementPlan(client: EngineClient, p: Wire<Methods["session.implementPlan"]["params"]>): Promise<ImplementPlanResult> {
        const rt = this.host.runtime(text(p.id, "id", 200));
        const toolId = optText(p.toolId, "toolId", 200);
        const branch = text(p.branch, "branch", 200);
        const base = optText(p.base, "base", 200);
        const folder = optText(p.folder, "folder", 255);
        const resume = optText(p.resume, "resume", 4096);
        if (!oneOf(p.mode, IMPLEMENT_MODES)) throw new RpcError("Choose how the new session handles edits: auto-accept them, ask, or auto mode.", "invalid_mode");
        const mode = p.mode;
        const plan = this.planOf(rt, toolId);
        const sourceModel = rt.model ? modelRef(rt.model) : rt.session.model;
        if (!sourceModel) throw new RpcError("Choose a model for the planning session before implementing its plan.", "no_model");
        if (this.implementing.has(rt.id)) throw new RpcError("This plan is already being taken to a worktree.", "busy");
        this.implementing.add(rt.id);
        try {
            const from = rt.ws.cwd;
            const made = resume ? this.madeWorktree(from, resume, branch) : await createWorktreeWithHooks({ path: from, branch, base, folder }, this.host.o.log);
            // The new session works where the planning one did, relative to its worktree.
            const top = gitRoot(from);
            const sub = top ? relative(realPath(top), realPath(from)) : "";
            // Only a real folder inside the worktree: a checked-out symlink could lead anywhere.
            const candidate = sub && sub !== ".." && !sub.startsWith(`..${sep}`) && !isAbsolute(sub) ? join(made.path, sub) : "";
            const there = candidate && isDir(candidate) && isInside(realPath(candidate), realPath(made.path)) ? candidate : made.path;
            const failed = (e: unknown, sessionId?: string): ImplementPlanResult => {
                const code = e instanceof RpcError ? e.code : undefined;
                const folder = code === "needs_trust" ? ((e as RpcError).folder ?? there) : undefined;
                return { path: made.path, branch: made.branch, sessionId, failed: { message: redact((e as Error).message), code, folder } };
            };
            let next: Runtime;
            try {
                const accounts = Object.fromEntries(ACCOUNT_PROVIDERS.map((provider) => [provider, rt.session.accountId(provider)]));
                // Listed under the planning session's project; its worktree is on the plan's branch.
                next = await this.host.createSession(there, { mode, accounts, from: projectIn(this.host.runtimes, rt.id, from), onBranch: true });
            } catch (e) {
                return failed(e);
            }
            try {
                // Keep the runtime's id before model setup: a provider failure must identify
                // the session that already exists, so the user can open it instead of duplicating it.
                if (!(await next.models.setModel(sourceModel))) throw new RpcError("The planning session's model is unavailable in the new session. Choose an available model there before implementing the plan.", "model_unavailable");
                if (plan.interactionId && (this.host.runtimes.get(rt.id) !== rt || rt.plans.text(plan.id)?.interactionId !== plan.interactionId)) {
                    throw new RpcError("The planning session was interrupted or its plan was answered while the worktree was being created. The worktree and new session are kept, but implementation was not started.", "expired");
                }
                const effort = rt.settings().effort;
                if (isEffort(effort)) next.setEffort(effort);
                if (next.model?.supportsFastMode) next.setFastMode(rt.fastModeEnabled());
                const title = rt.title ?? rt.firstPrompt()?.replace(/\s+/g, " ").slice(0, 80);
                const named = base ?? currentBase(from) ?? made.commit?.slice(0, 12) ?? "HEAD";
                const link = { title, folder: from, path: made.path, branch: made.branch, base: named, at: Date.now(), plan: plan.id };
                next.plans.addLink({ role: "from", session: rt.id, ...link });
                rt.plans.addLink({ role: "to", session: next.id, ...link });
                this.host.watch(client, next.id);
                await next.send(implementPrompt({ plan: plan.text, title, sessionId: rt.id, from, fromRoot: top ?? from, path: made.path, branch: made.branch, base: named, commit: made.commit }));
            } catch (e) {
                return failed(e, next.id);
            }
            if (plan.interactionId) rt.handOffPlan(plan.interactionId, `It went to a new session (${next.id}) in a new Git worktree at ${made.path}, on branch ${made.branch}.`);
            return { path: made.path, branch: made.branch, sessionId: next.id };
        } finally {
            this.implementing.delete(rt.id);
        }
    }
}
