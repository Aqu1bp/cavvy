// Runs orchestrated work (docs/orchestrate.md): does what src/agent/orchestrate.ts
// decides, with sessions, worktrees and Git. Each step saves what it's about to
// do and can be done again after a crash: Git is asked whether a commit is in
// the branch, not remembered. One step at a time for each piece of work.

import { existsSync } from "fs";
import {
    activeTasks, changePlan, decide, loadWorks, memberOf, newMember, notFinished, openTasks, ORCHESTRATE_LIMITS, orchestrateTiming, progressed, removeWork, roleOf, saveWork, stuckTasks, told, turnEnded,
    type Action, type PlannedTask, type Role, type Seen, type Task, type Work,
} from "../agent/orchestrate";
import { EFFORT_LEVELS, type Effort } from "../config/settings";
import type { Answer, OrchestrateHost } from "../tools/orchestrate-tools";
import { narrowerMode } from "../agent/peers";
import { findSessionAnywhere } from "../agent/session";
import type { AttachedPart } from "../providers/types";
import { modelRef } from "../providers/types";
import { ACCOUNT_PROVIDERS } from "../providers/accounts";
import type { PermissionMode } from "../permissions/modes";
import { redact } from "../util/redact";
import { slugify } from "./plans";
import type { Interaction, WorkTask, WorkView } from "./protocol";
import { RpcError } from "./rpc-error";
import type { Runtime } from "./runtime";
import { runGitAsync, type GitRun } from "./worktrees";

/** What it needs of the engine. */
export interface OrchestrateEngine {
    get(id: string): Runtime | undefined;
    /** Throws when it can't be opened (gone, untrusted, open elsewhere). */
    open(id: string): Promise<Runtime>;
    /** `own`: in a worktree of its own at `cwd`'s commit, named from this. */
    create(cwd: string, o: { mode: PermissionMode; accounts: Record<string, string>; work: { id?: string; role: Role }; own?: string; start?: string; listedUnder?: string }): Promise<Runtime>;
    release(id: string): void;
    removeWorktree(from: string, worktree: string, sessions: string[]): Promise<void>;
    archive(ids: string[]): void;
    /** Its row in the sidebar, and the strip over its message box. */
    changed(rt: Runtime): void;
    notify(rt: Runtime, kind: "done" | "error", body: string): void;
    failed(msg: string, e?: unknown): void;
}

/** How often the work is looked at with nothing having happened: what a missed event costs at most. */
const LOOK_MS = 30_000;
const GIT_MS = 120_000;
/** Steps done in a row before it lets go until the next look: a loop that isn't one costs nothing then. */
const MAX_STEPS = 50;
const NO_HOOKS = ["-c", "core.hooksPath=/dev/null"];

const UNANSWERED = "Nobody is here to answer.";
const why = (e: unknown) => redact(e instanceof Error ? e.message : String(e)).replace(/\s+/g, " ").trim().slice(0, 400);
const clip = (s: string, n: number) => (s.length > n ? `${s.slice(0, n - 1)}…` : s);
const git = (cwd: string, args: string[], ms = GIT_MS): Promise<GitRun> => runGitAsync(cwd, args, ms);

async function head(cwd: string): Promise<string | undefined> {
    const r = await git(cwd, ["rev-parse", "--verify", "HEAD"]);
    return r.code === 0 ? r.stdout.trim() : undefined;
}

/** Files with changes that aren't committed; undefined when Git can't say. */
async function uncommitted(cwd: string, untracked = true): Promise<string[] | undefined> {
    const r = await git(cwd, ["status", "--porcelain", `--untracked-files=${untracked ? "normal" : "no"}`]);
    return r.code === 0 ? r.stdout.split("\n").filter(Boolean).map((l) => l.slice(3)) : undefined;
}

const some = (files: string[]) => `${files.slice(0, 8).join(", ")}${files.length > 8 ? ` and ${files.length - 8} more` : ""}`;
const isIn = async (cwd: string, commit: string, of = "HEAD") => (await git(cwd, ["merge-base", "--is-ancestor", commit, of])).code === 0;

export class Orchestrator {
    private works = new Map<string, Work>();
    /** Whose each member session is. */
    private owner = new Map<string, string>();
    private running = new Map<string, Promise<void>>();
    private again = new Set<string>();
    /** Started, but its first step waits: its lead's session is still being made ready, or Cavvy has only just started. */
    private holding = new Set<string>();
    private timer?: ReturnType<typeof setInterval>;
    private asks = new Map<string, ReturnType<typeof setTimeout>>();
    private stopping = false;

    constructor(private engine: OrchestrateEngine) {
        for (const w of loadWorks()) this.keep(w);
        for (const id of this.works.keys()) this.holding.add(id);
    }

    private keep(w: Work) {
        this.works.set(w.id, w);
        for (const id of Object.keys(w.members)) this.owner.set(id, w.id);
        this.owner.set(w.id, w.id);
    }

    private of(session: string): Work | undefined {
        const id = this.owner.get(session);
        return id === undefined ? undefined : this.works.get(id);
    }

    // -----------------------------------------------------------------------
    // Starting

    /** One prompt, given to a lead in a worktree of its own. Throws RpcError; nothing is left behind then. */
    async start(o: { cwd: string; text: string; attachments?: AttachedPart[]; mode: PermissionMode; model?: string; effort?: Effort; accounts?: Record<string, string>; branch?: string; asked?: { id: string; title: string } }): Promise<Runtime> {
        const text = o.text.trim();
        if (!text) throw new RpcError("Add what to build after /orchestrate", "invalid");
        // Any other mode stops for the user at every step, and nobody is there.
        if (o.mode !== "auto" && o.mode !== "bypassPermissions") throw new RpcError("Orchestrate needs Auto or Bypass mode: agents work without asking you.", "needs_mode");
        if ((await git(o.cwd, ["rev-parse", "--verify", "HEAD"]).catch(() => undefined))?.code !== 0) throw new RpcError("Orchestrate needs a Git repository with a commit.", "not_git");
        const dirty = (await uncommitted(o.cwd)) ?? [];
        const rt = await this.engine.create(o.cwd, { mode: o.mode, accounts: o.accounts ?? {}, work: { role: "lead" }, own: text, start: o.branch });
        try {
            // Bypass may have been turned off since: the session says what it really is in.
            if (rt.mode !== o.mode) throw new RpcError("Orchestrate needs Auto or Bypass mode: agents work without asking you.", "needs_mode");
            if (o.model && !(await rt.setModel(o.model, { quiet: true, persist: false }))) throw new RpcError(`Couldn't start on ${o.model}.`);
            if (!rt.model) throw new RpcError("No model is set up. Add one in Settings, then try again.", "no_model");
            if (o.effort) rt.setEffort(o.effort);
            const folder = rt.ws.cwd;
            const branch = await this.makeBranch(folder, text);
            const base = await head(folder);
            if (!base) throw new RpcError("Git couldn't read the new worktree.");
            const w: Work = { v: 1, id: rt.id, title: clip(text.replace(/\s+/g, " "), 120), prompt: text, folder, branch, base, mode: rt.mode, state: "working", tasks: [], members: { [rt.id]: newMember() }, finalRounds: 0, left: [], unanswered: [], starts: 0, restarts: [], createdAt: Date.now() };
            saveWork(w);
            this.keep(w);
            this.holding.add(w.id);
            const note = [
                o.asked ? `The user asked for this in session ${o.asked.id} (“${clip(o.asked.title, 80)}”). Read it (ReadSession, or read_session among Cavvy's tools) if this leaves open what they mean.` : "",
                `Your worktree is on the branch ${branch}.`,
            ].filter(Boolean).join("\n");
            void rt.beginWork(text, o.attachments, note).catch((e) => this.engine.failed(`orchestrate ${w.id}: ${why(e)}`, e));
            this.holding.delete(w.id);
            // The user's own folder is as it was, and what isn't committed there isn't here.
            if (dirty.length) rt.workNotice(`Your ${dirty.length === 1 ? "uncommitted file isn't" : `${dirty.length} uncommitted files aren't`} included.`);
            this.publish(w);
            this.look();
            return rt;
        } catch (e) {
            this.works.delete(rt.id);
            this.owner.delete(rt.id);
            removeWork(rt.id);
            this.engine.release(rt.id);
            throw e;
        }
    }

    private async makeBranch(folder: string, text: string): Promise<string> {
        const slug = slugify(text).split("-").slice(0, 6).join("-").slice(0, 48).replace(/-+$/, "") || "work";
        const there = async (b: string) => (await git(folder, ["show-ref", "--verify", "--quiet", `refs/heads/${b}`])).code === 0;
        // Git can't have orchestrate/x beside a branch named orchestrate.
        const like = (await there("orchestrate")) ? `orchestrate-${slug}` : `orchestrate/${slug}`;
        for (let i = 1; i < 100; i++) {
            const name = i === 1 ? like : `${like}-${i}`;
            if (await there(name)) continue;
            const r = await git(folder, [...NO_HOOKS, "switch", "-c", name]);
            if (r.code === 0) return name;
            throw new RpcError(`Git couldn't make the branch ${name}: ${why(r.stderr)}`);
        }
        throw new RpcError("Couldn't find a free name for the branch.");
    }

    /** Cavvy has started: work that was going on goes on. */
    resumeAll() {
        for (const w of this.works.values()) {
            if (w.state === "working") {
                const now = Date.now();
                w.restarts = [...w.restarts.filter((t) => now - t < 3_600_000), now];
                // Agents that owe a report were cut off, or had it lost on the way. The lead: looked at once it's open (restarted).
                for (const t of activeTasks(w)) for (const s of [t.worker, t.checker]) if (s && roleOf(w, s)) memberOf(w, s).resume = "restart";
                if (w.final?.checker) memberOf(w, w.final.checker).resume = "restart";
                this.restarted.add(w.id);
                if (w.restarts.length > orchestrateTiming.restarts) this.pauseNow(w, `Cavvy restarted ${w.restarts.length} times within an hour while this was going on.`, true);
                else this.save(w);
            }
            this.holding.delete(w.id);
            void this.kick(w.id);
        }
        this.look();
    }
    private restarted = new Set<string>();

    /** Looked at now and then while any of it goes on. */
    private look() {
        const going = [...this.works.values()].some((w) => w.state === "working");
        if (going && !this.timer && !this.stopping) {
            this.timer = setInterval(() => {
                for (const w of this.works.values()) if (w.state === "working") void this.kick(w.id);
            }, LOOK_MS);
            this.timer.unref?.();
        } else if (!going && this.timer) {
            clearInterval(this.timer);
            this.timer = undefined;
        }
    }

    stop() {
        this.stopping = true;
        clearInterval(this.timer);
        this.timer = undefined;
        for (const t of this.asks.values()) clearTimeout(t);
        this.asks.clear();
    }

    // -----------------------------------------------------------------------
    // One step after another

    private kick(id: string): Promise<void> {
        if (this.stopping || this.holding.has(id)) return Promise.resolve();
        const now = this.running.get(id);
        if (now) {
            this.again.add(id);
            return now;
        }
        const run = this.steps(id)
            .catch((e) => this.engine.failed(`orchestrate ${id}: ${why(e)}`, e))
            .finally(() => {
                this.running.delete(id);
                if (this.again.delete(id)) void this.kick(id);
            });
        this.running.set(id, run);
        return run;
    }

    private async steps(id: string) {
        for (let i = 0; i < MAX_STEPS; i++) {
            const w = this.works.get(id);
            if (!w || w.state !== "working" || this.stopping) return;
            if (!(await this.openAll(w))) return;
            const a = decide(w, (s) => this.engine.get(s)?.workSeen(), Date.now());
            if (!a || this.stopping) return;
            await this.act(w, a);
        }
    }

    /** The sessions the next step looks at, open. False when one can't be and the work is paused for it. */
    private async openAll(w: Work): Promise<boolean> {
        const ids = [w.id, ...activeTasks(w).flatMap((t) => [t.worker, t.checker]), w.final?.checker].filter((s): s is string => Boolean(s) && Boolean(roleOf(w, s!)));
        for (const s of ids) {
            if (this.engine.get(s)) continue;
            if (!findSessionAnywhere(s)) {
                // Another worker or checker takes its place (decide); without its lead there's no work.
                if (s !== w.id) continue;
                this.forget(w);
                return false;
            }
            try {
                const rt = await this.engine.open(s);
                // Messages held since the restart: the user sent them for the work to go on with.
                if (this.restarted.has(w.id)) rt.sendHeld();
            } catch (e) {
                this.pauseNow(w, `An agent's chat couldn't be opened: ${why(e)}`, true);
                return false;
            }
        }
        if (this.restarted.delete(w.id) && this.engine.get(w.id)?.lastTurnStatus === "aborted") memberOf(w, w.id).resume = "restart";
        return w.state === "working";
    }

    private async act(w: Work, a: Action) {
        switch (a.do) {
            case "tell":
                return this.tellOn(w, a.session, a.what);
            case "interrupt":
                memberOf(w, a.session).resume = "hung";
                this.save(w);
                return this.engine.get(a.session)?.interrupt({ queueBack: true });
            case "pause":
                return this.pauseNow(w, a.why, true);
            case "lost":
                delete w.members[a.session];
                this.owner.delete(a.session);
                if (!a.task) w.final!.checker = undefined;
                else if (a.task.checker === a.session) a.task.checker = undefined;
                else Object.assign(a.task, { state: "waiting", worker: undefined, folder: undefined } satisfies Partial<Task>);
                return this.save(w);
            case "giveUp":
                return this.giveUp(w, a.session, a.task, a.why);
            case "start":
                return this.startWorker(w, a.task);
            case "check":
                return this.startChecker(w, a.task);
            case "merge":
                return this.merge(w, a.task);
        }
    }

    private save(w: Work) {
        try {
            saveWork(w);
        } catch (e) {
            // Not saved, a restart would do things again or not at all: it stops here until it can be.
            this.engine.failed(`orchestrate ${w.id}: couldn't save: ${why(e)}`, e);
            if (w.state === "working") {
                w.state = "paused";
                w.note = `Its progress can't be saved: ${why(e)}`;
                this.cut(w, "paused");
                const lead = this.engine.get(w.id);
                if (lead) this.engine.notify(lead, "error", w.note);
            }
        }
        this.publish(w);
        this.look();
    }

    /** News for a member, as Cavvy's: into its running turn, or a turn of its own. */
    private say(w: Work, session: string, label: string, text: string, message?: string) {
        const rt = this.engine.get(session);
        const wakes = rt?.toolState.wakes;
        if (!rt || !wakes) return;
        // A stop of ours or the user's held them; told now, it's to go on.
        wakes.resume();
        const lead = message === undefined ? undefined : this.engine.get(w.id);
        wakes.push({ source: "orchestrate", key: `orchestrate:${w.id}`, label: redact(label), text: redact(text), unlimited: true, work: true, ...(lead ? { from: { id: w.id, title: lead.title ?? w.title }, message } : {}) });
    }

    private tellOn(w: Work, session: string, what: Extract<Action, { do: "tell" }>["what"]) {
        const r = roleOf(w, session);
        if (!r) return;
        told(w, session, what);
        this.save(w);
        const t = r.task;
        const again = t?.found && r.role === "worker" ? `\n\nWhat the last check found:\n${t.found}` : "";
        const reminder = r.role === "lead" ? `\n\n${this.standing(w)}` : r.role === "worker" ? `\n\nYour task is “${t!.title}”, in your first message.${again}\n\nWhen it's done and committed, call FinishTask. If you can't do it, call FinishTask with blocked.` : "\n\nEnd with GiveVerdict.";
        if (what === "brief") {
            if (r.role === "lead") return this.say(w, session, "Started the work", `The user asked for this, in their words:\n\n${w.prompt}\n\nYour worktree is on the branch ${w.branch}.`);
            const text = r.role === "worker" ? this.brief(w, t!) : this.checkBrief(w, t);
            return this.say(w, session, r.role === "worker" ? "The task" : "The check", text, text);
        }
        const first = {
            retry: "The last turn stopped with an error that tends to pass. Go on from where you were.",
            restart: "Cavvy restarted, which cut off what you were doing. Go on from where you were: look at what's there before you do anything again.",
            paused: "The work goes on after a pause. Go on from where you were.",
            hung: `Nothing came from you for ${Math.round(orchestrateTiming.hungMs / 60_000)} minutes, so what you were doing was stopped. Don't start it the same way again: run what doesn't end by itself in the background, and give commands a time limit.`,
            nudge: r.role === "lead" ? "Your turn ended, no agent is working and the work isn't finished. Go on: plan what's next, or hand the work in with FinishWork." : "Your turn ended without anything handed in. Go on.",
        }[what];
        const label = { retry: "Trying again after an error", restart: "Continued after a restart", paused: "Continued", hung: "Stopped a step that hung", nudge: "Reminded to go on" }[what];
        this.say(w, session, label, first + reminder);
    }

    private brief(w: Work, t: Task): string {
        const done = t.needs.map((id) => w.tasks.find((x) => x.id === id)).filter((x): x is Task => Boolean(x));
        return [
            `# Task: ${t.title}`,
            t.brief,
            `## Done when\n${t.doneWhen}`,
            done.length ? `## Already in your worktree\n${done.map((d) => `- ${d.title}${d.report ? `: ${clip(d.report.replace(/\s+/g, " "), 600)}` : ""}`).join("\n")}` : "",
            t.found ? `## An earlier try\nIt failed: ${t.found}` : "",
            `## The whole, for context only\nYour task is one part of what the user asked for:\n\n${quote(clip(w.prompt, 4000))}`,
        ].filter(Boolean).join("\n\n");
    }

    private checkBrief(w: Work, t?: Task): string {
        if (!t)
            return [
                "# Check the whole work",
                `Here is what the user asked for, in their own words:\n\n${quote(w.prompt)}`,
                `Your folder is a fresh checkout of the result, commit ${w.final!.commit.slice(0, 12)}. Everything that changed: \`git diff ${w.base.slice(0, 12)}..HEAD\`. Install what it needs first, as the repository says.`,
                "Is all of it there, and does it work? Judge by the user's words, not by the plan: a part the agents left out or put off is a problem, whatever reason they give.",
                `## What the lead says (claims, not evidence)\n${w.summary ?? ""}${w.left.length ? `\n\nLeft for the user:\n${w.left.map((l) => `- ${l}`).join("\n")}` : ""}`,
            ].join("\n\n");
        return [
            `# Check a task: ${t.title}`,
            `## What was asked\n${t.brief}`,
            `## Done when\n${t.doneWhen}`,
            t.commit === t.base ? "## The change\nNo commit was made. Check whether the task needed none." : `## The change\nCommit ${t.commit!.slice(0, 12)}, checked out in your folder: \`git diff ${t.base!.slice(0, 12)}..${t.commit!.slice(0, 12)}\`.`,
            `## What its author says (claims, not evidence)\n${t.report ?? ""}`,
            t.found ? `## What the check before found\n${t.found}\n\nCheck that it's fixed, and the rest as well.` : "",
        ].filter(Boolean).join("\n\n");
    }

    /** How the plan stands, in a few lines. */
    private standing(w: Work): string {
        if (!w.tasks.length) return "There's no plan yet.";
        const lines = w.tasks.filter((t) => t.state !== "cancelled").map((t) => `- ${t.id}. ${t.title}: ${t.state}${t.state === "waiting" && t.needs.length ? ` (needs ${t.needs.join(", ")})` : ""}`);
        const stuck = stuckTasks(w).map(({ task, on }) => `Task ${task.id} can't start: it needs task ${on.id}, which ${on.state === "failed" ? "failed" : "was cancelled"}.`);
        return [`The plan now:\n${lines.join("\n")}`, ...stuck].join("\n\n");
    }

    // -----------------------------------------------------------------------
    // Agents

    /** No freer than the user chose, and no freer than the lead is now if they've since asked for more say. */
    private modeNow(w: Work): PermissionMode {
        const lead = this.engine.get(w.id)?.mode;
        return lead && lead !== "plan" ? narrowerMode(w.mode, lead) : w.mode;
    }

    private accounts(w: Work): Record<string, string> {
        const lead = this.engine.get(w.id)!;
        return Object.fromEntries(ACCOUNT_PROVIDERS.map((p) => [p, lead.session.accountId(p)]));
    }

    /** A new session of the work's, on its model. Undefined when the work moved on meanwhile (`still`). */
    private async hire(w: Work, role: Role, cwd: string, o: { title: string; own: boolean; model?: string; effort?: string; still: () => boolean }): Promise<Runtime | undefined> {
        const lead = this.engine.get(w.id)!;
        const rt = await this.engine.create(cwd, { mode: this.modeNow(w), accounts: this.accounts(w), work: { id: w.id, role }, listedUnder: lead.session.meta.from, ...(o.own ? { own: o.title } : {}) });
        const ref = o.model ?? (lead.model ? modelRef(lead.model) : lead.session.model);
        try {
            if (ref && !(await rt.setModel(ref, { quiet: true, persist: false }))) throw new Error(`${ref} can't be used.`);
        } catch (e) {
            this.engine.release(rt.id);
            throw new ModelError(`Its agent couldn't start on ${ref}: ${why(e)}`);
        }
        const effort = o.effort ?? lead.settings().effort;
        if (effort && EFFORT_LEVELS.includes(effort as Effort) && effort !== rt.settings().effort) rt.setEffort(effort as Effort);
        rt.rename(o.title);
        if (this.stopping || w.state !== "working" || !o.still()) {
            this.engine.release(rt.id);
            return undefined;
        }
        w.starts++;
        w.members[rt.id] = newMember();
        this.owner.set(rt.id, w.id);
        return rt;
    }

    private async startWorker(w: Work, t: Task) {
        try {
            const rt = await this.hire(w, "worker", w.folder, { title: t.title, own: true, model: t.model, effort: t.effort, still: () => t.state === "waiting" && w.tasks.includes(t) });
            if (!rt) return;
            const base = await head(rt.ws.cwd);
            if (!base) throw new Error("Git couldn't read its worktree.");
            Object.assign(t, { state: "working", worker: rt.id, checker: undefined, folder: rt.ws.cwd, base, commit: undefined } satisfies Partial<Task>);
            // Saved with its session's id before it's told anything: after a crash no second one is started for it.
            this.save(w);
        } catch (e) {
            if (!(e instanceof ModelError)) return this.pauseNow(w, `An agent couldn't be started: ${why(e)}`, true);
            this.fail(w, t, e.message);
        }
    }

    private async startChecker(w: Work, t?: Task) {
        const final = w.final;
        const still = () => (t ? t.state === "checking" && !t.checker && w.tasks.includes(t) : w.final === final && !final?.checker);
        try {
            // A task's where it was made, its author idle: what it installed and built is there. The whole's in a fresh checkout, as the user would get it.
            const rt = await this.hire(w, "checker", t ? t.folder! : w.folder, { title: `Check: ${t ? t.title : w.title}`.slice(0, 120), own: !t, still });
            if (!rt) return;
            if (t) t.checker = rt.id;
            else {
                final!.checker = rt.id;
                // The lead may have committed since it handed in: what's checked is what's there.
                final!.commit = (await head(rt.ws.cwd)) ?? final!.commit;
            }
            this.save(w);
        } catch (e) {
            this.pauseNow(w, `A check couldn't be started: ${why(e)}`, true);
        }
    }

    private giveUp(w: Work, session: string, t: Task | undefined, reason: string) {
        this.cutOne(session);
        // A checker that says nothing says nothing of the work either: as a check that found it couldn't be established.
        if (!t) return this.finalFound(w, `The check itself wasn't finished: ${reason}`);
        if (t.checker === session && t.state === "checking") return this.found(w, t, `The check itself wasn't finished: ${reason}`, true);
        this.fail(w, t, reason);
    }

    private fail(w: Work, t: Task, reason: string) {
        t.state = "failed";
        t.found = clip(reason, ORCHESTRATE_LIMITS.report);
        this.save(w);
        this.say(w, w.id, `Task ${t.id} failed: ${t.title}`, `Task ${t.id} (“${t.title}”) failed.\n\n${t.found}${t.folder ? `\n\nWhat its agent did is still in ${t.folder}.` : ""}\n\nFind out why, then plan it again (PlanTasks with id ${t.id}: a new agent starts over), split it, or cancel it.\n\n${this.standing(w)}`);
        for (const s of [t.worker, t.checker]) if (s) this.engine.release(s);
    }

    // -----------------------------------------------------------------------
    // What the agents hand in (the tools)

    /** The tools' side of a session that's part of a work. Roles are checked again on each call: the work moves on. */
    hostFor(rt: Runtime, role: Role): OrchestrateHost {
        const gone: Answer = { text: "This isn't yours to do any more: the plan changed or the work was stopped. End your turn.", error: true };
        const mine = () => {
            const w = this.of(rt.id);
            const r = w && roleOf(w, rt.id);
            return w && r?.role === role ? { w, r } : undefined;
        };
        return {
            role,
            plan: async (tasks, cancel) => this.plan(mine()?.w, rt, tasks, cancel),
            status: async (task) => this.status(mine()?.w, task),
            finishWork: async (o) => this.finishWork(mine()?.w, o),
            finishTask: async (o) => {
                const m = mine();
                return m?.r.task && m.w.state === "working" ? this.finishTask(m.w, m.r.task, rt, o) : gone;
            },
            verdict: async (o) => {
                const m = mine();
                if (!m || m.w.state !== "working") return gone;
                progressed(m.w, rt.id);
                const text = clip(o.findings, ORCHESTRATE_LIMITS.report);
                if (!m.r.task) await (o.pass ? this.finalPassed(m.w, rt) : this.finalFound(m.w, text));
                else if (!o.pass) this.found(m.w, m.r.task, text);
                else {
                    m.r.task.state = m.r.task.commit === m.r.task.base ? "done" : "merging";
                    m.r.task.found = undefined;
                    this.save(m.w);
                    if (m.r.task.state === "done") this.merged(m.w, m.r.task);
                }
                void this.kick(m.w.id);
                return { text: "Noted. You're done: end your turn." };
            },
        };
    }

    /** After the end only the user starts it again: by writing to the lead (userSent). */
    private reopened = new Set<string>();

    private async plan(w: Work | undefined, rt: Runtime, tasks: PlannedTask[], cancel: string[]): Promise<Answer> {
        if (!w) return { text: "This work is over.", error: true };
        const ended = w.state !== "working";
        if (ended && !this.reopened.has(w.id)) return { text: w.state === "paused" ? "The work is paused. It goes on when the user resumes it." : "This work has ended. Only the user can have it go on.", error: true };
        if (w.final && !ended) return { text: "The whole is being checked. Wait for what it finds.", error: true };
        // A model or effort that isn't there is said now, not when its agent would start.
        for (const t of tasks) {
            const model = typeof t.model === "string" ? t.model.trim() : "";
            const effort = typeof t.effort === "string" ? t.effort.trim() : "";
            const no = model || effort ? await rt.toolState.peers?.checkStart?.({ ...(model ? { model } : {}), ...(effort ? { effort } : {}) }) : undefined;
            if (no) return { text: no, error: true };
        }
        const change = changePlan(w, tasks, cancel);
        if ("error" in change) return { text: `${change.error} Nothing was changed.`, error: true };
        if (ended) {
            Object.assign(w, { state: "working", note: undefined, endedAt: undefined, finalRounds: 0, final: undefined, summary: undefined } satisfies Partial<Work>);
            this.reopened.delete(w.id);
        }
        progressed(w, w.id);
        this.save(w);
        for (const s of change.stopped) this.cutOne(s);
        for (const t of change.told) this.say(w, t.worker!, "The task changed", `The lead changed your task. It's now:\n\n${this.brief(w, t)}`);
        void this.kick(w.id);
        return { text: `${this.standing(w)}\n\nAgents start by themselves as tasks become ready. End your turn when there's nothing else for you to do: you're told of news.` };
    }

    private status(w: Work | undefined, task?: string): Answer {
        if (!w) return { text: "This work is over.", error: true };
        if (task) {
            const t = w.tasks.find((x) => x.id === task);
            if (!t) return { text: `There's no task ${task}.`, error: true };
            return { text: redact([`${t.id}. ${t.title}: ${t.state}`, `Brief: ${t.brief}`, `Done when: ${t.doneWhen}`, t.needs.length ? `Needs: ${t.needs.join(", ")}` : "", t.worker ? `Its agent's session: ${t.worker} (${this.doing(t.worker)})` : "", t.folder ? `Folder: ${t.folder}` : "", t.commit ? `Commit: ${t.commit}` : "", t.report ? `Report: ${t.report}` : "", t.found ? `Last finding: ${t.found}` : ""].filter(Boolean).join("\n\n")) };
        }
        const agents = activeTasks(w).map((t) => `Task ${t.id}: ${this.doing(t.state === "checking" ? t.checker : t.worker)}`);
        return { text: [this.standing(w), agents.length ? `Agents:\n${agents.join("\n")}` : "No agent is working.", w.unanswered.length ? `Asked of the user, unanswered:\n${w.unanswered.map((u) => `- ${u}`).join("\n")}` : ""].filter(Boolean).join("\n\n") };
    }

    private doing(session?: string): string {
        const s = session ? this.engine.get(session)?.workSeen() : undefined;
        if (!s) return "no agent open";
        return s.asking ? "waiting for the user's answer" : s.limitUntil !== undefined ? "waiting for its usage limit to reset" : s.busy ? `working, last sign of life ${Math.max(0, Math.round((Date.now() - s.lastActive) / 1000))}s ago` : "idle";
    }

    private async finishTask(w: Work, t: Task, rt: Runtime, o: { report: string; blocked?: string }): Promise<Answer> {
        const report = clip(o.report, ORCHESTRATE_LIMITS.report);
        if (o.blocked) {
            t.report = report;
            this.fail(w, t, `Its agent couldn't do it: ${o.blocked}`);
            void this.kick(w.id);
            return { text: "Handed back to the lead. You're done: end your turn." };
        }
        const dirty = await uncommitted(t.folder!);
        if (!dirty) return { text: `Git can't read ${t.folder}. Put it right, then call this again.`, error: true };
        if (dirty.length) return { text: `Not handed in: these aren't committed: ${some(dirty)}. Commit what belongs to the task, remove or ignore the rest, then call this again.`, error: true };
        const commit = await head(t.folder!);
        if (!commit || !(await isIn(t.folder!, t.base!, commit))) return { text: `Not handed in: HEAD in ${t.folder} doesn't contain ${t.base!.slice(0, 12)}, which you started from. Put your commits on top of it, then call this again.`, error: true };
        // Cancelled, or the work stopped, while Git was asked.
        if (w.state !== "working" || t.state !== "working" || t.worker !== rt.id) return { text: "This isn't yours to do any more: the plan changed or the work was stopped. End your turn.", error: true };
        Object.assign(t, { state: "checking", checker: undefined, commit, report } satisfies Partial<Task>);
        progressed(w, rt.id);
        this.save(w);
        void this.kick(w.id);
        return { text: `Handed in at ${commit.slice(0, 12)}${commit === t.base ? " (no commits: nothing was changed)" : ""}. Another agent checks it now. End your turn and leave the folder as it is: you're told if anything has to change.` };
    }

    /** A check said no. `unfinished`: it never said anything, so another looks, and its author has nothing to fix. */
    private found(w: Work, t: Task, findings: string, unfinished = false) {
        t.rounds++;
        t.found = findings;
        if (t.checker) this.engine.release(t.checker);
        if (t.rounds >= ORCHESTRATE_LIMITS.rounds) return this.fail(w, t, `It didn't pass its check ${t.rounds} times. The last one found:\n\n${findings}`);
        t.checker = undefined;
        t.state = unfinished ? "checking" : "working";
        this.save(w);
        if (!unfinished) this.say(w, t.worker!, "The check found problems", `The check of your task found this:\n\n${findings}\n\nFix it, commit, and hand it in again with FinishTask. If a finding is wrong, say why in the report.`);
    }

    private async merge(w: Work, t: Task) {
        const commit = t.commit!;
        const wait = (label: string, text: string) => {
            t.blocked = true;
            const m = memberOf(w, w.id);
            // Told again and again and still in the way: the user's to look at.
            if (++m.nudgesInAll > ORCHESTRATE_LIMITS.nudgesInAll) return this.pauseNow(w, `Task ${t.id} can't be merged: ${label}`, true);
            this.save(w);
            this.say(w, w.id, label, `Task ${t.id} (“${t.title}”) passed its check but can't be merged into your folder: ${text} It's tried again when your turn ends.`);
        };
        // Merged before a crash, and not noted.
        if (!(await isIn(w.folder, commit))) {
            const on = (await git(w.folder, ["symbolic-ref", "--quiet", "--short", "HEAD"])).stdout.trim();
            if (on !== w.branch) return wait(`The work's folder isn't on ${w.branch}`, `it's ${on ? `on ${on}` : "on no branch"}. Switch it back to ${w.branch}.`);
            const dirty = await uncommitted(w.folder, false);
            if (!dirty || dirty.length) return wait("Uncommitted changes stop a merge", `it has uncommitted changes (${some(dirty ?? ["Git can't read them"])}). Commit or discard them.`);
            const r = await git(w.folder, [...NO_HOOKS, "merge", "--no-ff", "--no-edit", "--no-stat", "-m", `Merge: ${t.title}`, commit]);
            if (r.code !== 0) {
                const conflicts = (await git(w.folder, ["diff", "--name-only", "--diff-filter=U"])).stdout.split("\n").filter(Boolean);
                // Left as it was before, whatever stopped it.
                if ((await git(w.folder, ["rev-parse", "--verify", "--quiet", "MERGE_HEAD"])).code === 0) {
                    const undone = await git(w.folder, [...NO_HOOKS, "merge", "--abort"]);
                    if (undone.code !== 0) return this.pauseNow(w, `A merge couldn't be undone in ${w.folder}: ${why(undone.stderr)}`, true);
                }
                if (!conflicts.length) return wait("A merge failed", `Git says: ${why(r.stderr || r.stdout)}`);
                Object.assign(t, { state: "working", checker: undefined, found: `It conflicts with what was merged meanwhile, in ${some(conflicts)}.` } satisfies Partial<Task>);
                this.save(w);
                return this.say(w, t.worker!, "It conflicts with other work", `Your task passed its check, but it conflicts with what was merged meanwhile, in ${some(conflicts)}. In your folder, run \`git merge ${w.branch}\`, settle each conflict so that both changes hold, run the checks again, commit, and hand it in again with FinishTask.`);
            }
        }
        t.state = "done";
        t.found = undefined;
        this.save(w);
        this.merged(w, t);
    }

    private merged(w: Work, t: Task) {
        const left = openTasks(w);
        this.say(w, w.id, `Task ${t.id} done: ${t.title}`, `Task ${t.id} (“${t.title}”) passed its check${t.commit === t.base ? "; it changed nothing" : ` and is merged into ${w.branch}`}.\n\nIts report:\n${clip(t.report ?? "", 3000)}\n\n${this.standing(w)}${left.length ? "" : "\n\nEvery task is in. Run the whole yourself as the user would, then plan what's wrong or hand it in with FinishWork."}`);
        void this.tidy(w, t);
    }

    /** A merged task's worktree goes: only clean, with its commits in the work's branch, and nothing open in it. */
    private async tidy(w: Work, t: Task) {
        try {
            if (t.state !== "done" || !t.folder || !existsSync(t.folder) || t.folder === w.folder) return;
            const now = await head(t.folder);
            const dirty = await uncommitted(t.folder);
            if (!now || !dirty || dirty.length || !(await isIn(w.folder, now))) return;
            await this.engine.removeWorktree(w.folder, t.folder, Object.keys(w.members).filter((s) => s !== w.id));
        } catch (e) {
            // It stays: tried again at the end.
            this.engine.failed(`orchestrate ${w.id}: a worktree stays: ${why(e)}`);
        }
    }

    // -----------------------------------------------------------------------
    // The end

    private async finishWork(w: Work | undefined, o: { summary: string; left: string[]; cannot?: string }): Promise<Answer> {
        if (!w || w.state !== "working") return { text: "This work isn't going on, so there's nothing to hand in.", error: true };
        if (w.final) return { text: "It's being checked already. End your turn.", error: true };
        if (o.cannot) {
            w.summary = clip(o.summary, ORCHESTRATE_LIMITS.report);
            w.left = o.left.slice(0, 30);
            this.end(w, "problems", o.cannot);
            return { text: "Ended as unfinished. Tell the user in your reply what works, what doesn't, and why." };
        }
        const open = notFinished(w);
        if (open) return { text: `Not handed in. ${open}`, error: true };
        const dirty = await uncommitted(w.folder);
        if (!dirty || dirty.length) return { text: `Not handed in: your folder has changes that aren't committed: ${some(dirty ?? ["Git can't read them"])}. Commit or remove them first.`, error: true };
        const commit = await head(w.folder);
        if (!commit) return { text: "Git can't read your folder. Put it right, then call this again.", error: true };
        if (commit === w.base) return { text: "Not handed in: the branch has no commits, so there's nothing to check. If the work can't be done, say so with cannot.", error: true };
        if (w.state !== "working" || w.final) return { text: "The work was stopped meanwhile. End your turn.", error: true };
        Object.assign(w, { final: { commit }, summary: clip(o.summary, ORCHESTRATE_LIMITS.report), left: o.left.slice(0, 30).map((l) => clip(l, 500)) } satisfies Partial<Work>);
        progressed(w, w.id);
        this.save(w);
        void this.kick(w.id);
        return { text: "Handed in. Another agent compares it with what the user asked for. End your turn: you're told what it finds." };
    }

    private async finalPassed(w: Work, checker: Runtime) {
        const passed = w.final!.commit;
        // Something was committed since: what passed isn't what the user would get.
        const now = await head(w.folder);
        const dirty = await uncommitted(w.folder);
        if (w.state !== "working" || w.final?.checker !== checker.id) return;
        if (now !== passed || !dirty || dirty.length) {
            w.final = undefined;
            this.save(w);
            return this.say(w, w.id, "The branch changed during the check", "The check passed, but your folder has changed since it was handed in. Commit what belongs there, then hand it in again with FinishWork.");
        }
        this.end(w, "done");
        this.say(w, w.id, "The check passed", `The whole passed its check, so the work is done. Write the user the last message, for someone who has read none of this: what there is now and how to try it, what was checked, what you decided for them, and what's left for them. It's on the branch ${w.branch}. Short, plain, and nothing that isn't so.${this.unansweredText(w)}`);
    }

    private finalFound(w: Work, findings: string) {
        const checker = w.final?.checker;
        w.final = undefined;
        w.finalRounds++;
        if (checker) this.engine.release(checker);
        if (w.finalRounds >= ORCHESTRATE_LIMITS.rounds) {
            this.end(w, "problems", findings);
            return this.say(w, w.id, "Ended with problems", `The whole didn't pass its check ${w.finalRounds} times, so the work ends here, unfinished. The last check found:\n\n${findings}\n\nWrite the user the last message: what works, what doesn't, and what you'd do next. It's on the branch ${w.branch}. Don't call it done.${this.unansweredText(w)}`);
        }
        this.save(w);
        this.say(w, w.id, "The check found problems", `The check of the whole against the user's words found this:\n\n${findings}\n\nPlan tasks that put it right, then hand the work in again.`);
    }

    private unansweredText(w: Work): string {
        return w.unanswered.length ? `\n\nAsked of the user while nobody answered (say what came of each):\n${w.unanswered.map((u) => `- ${u}`).join("\n")}` : "";
    }

    private end(w: Work, state: "done" | "problems" | "stopped", note?: string) {
        Object.assign(w, { state, note: note ? clip(note, 2000) : undefined, endedAt: Date.now(), final: undefined } satisfies Partial<Work>);
        this.reopened.delete(w.id);
        this.save(w);
        for (const s of Object.keys(w.members)) if (s !== w.id) this.engine.release(s);
        for (const t of w.tasks) void this.tidy(w, t);
        const lead = this.engine.get(w.id);
        if (lead && state !== "stopped") this.engine.notify(lead, state === "done" ? "done" : "error", state === "done" ? "Done and checked" : "Finished with problems");
    }

    // -----------------------------------------------------------------------
    // Pausing and stopping

    private cutOne(session: string) {
        const rt = this.engine.get(session);
        rt?.interrupt({ queueBack: true });
    }

    /** Every agent stops what it's doing; those cut off are told to go on when the work does. */
    private cut(w: Work, resume: "paused" | undefined) {
        for (const s of Object.keys(w.members)) {
            const rt = this.engine.get(s);
            if (!rt) continue;
            const now = rt.workSeen();
            if (!now.busy && !now.asking && !now.pending) continue;
            if (resume && roleOf(w, s)) memberOf(w, s).resume = resume;
            rt.interrupt({ queueBack: true });
            // Idle with something on its way: that waits too.
            rt.toolState.wakes?.pause();
        }
    }

    private pauseNow(w: Work, note: string | undefined, tell: boolean) {
        if (w.state !== "working") return;
        w.state = "paused";
        w.note = note ? clip(note, 1000) : undefined;
        this.cut(w, "paused");
        this.save(w);
        const lead = this.engine.get(w.id);
        if (tell && lead) this.engine.notify(lead, "error", `Paused: ${clip(note ?? "", 200)}`);
    }

    private lead(id: string): Work {
        const w = this.works.get(id);
        if (!w) throw new RpcError("This session doesn't lead any work.", "not_found");
        return w;
    }

    /** The strip's buttons. */
    async control(id: string, action: "pause" | "resume" | "stop") {
        const w = this.lead(id);
        if (action === "pause") return this.pauseNow(w, undefined, false);
        if (action === "stop") return this.stopWork(w);
        if (w.state === "paused") return this.resume(w);
        // Going on with an agent the user had stopped.
        if (w.state === "working") {
            for (const m of Object.values(w.members)) if (m.held) Object.assign(m, { held: undefined, resume: "paused" });
            this.save(w);
            void this.kick(w.id);
        }
    }

    private resume(w: Work, byMessage = false) {
        w.state = "working";
        w.note = undefined;
        w.restarts = [];
        for (const [s, m] of Object.entries(w.members)) {
            const held = m.held;
            Object.assign(m, { ...newMember(), resume: m.resume });
            // What was stopped or waiting for a retry is told to go on; the lead hears the user's own message instead.
            if (roleOf(w, s) && (held || this.engine.get(s)?.lastTurnStatus === "aborted" || this.engine.get(s)?.lastTurnStatus === "error")) m.resume = "paused";
            if (byMessage && s === w.id) m.resume = undefined;
            this.engine.get(s)?.toolState.wakes?.resume();
        }
        this.save(w);
        void this.kick(w.id);
    }

    private stopWork(w: Work) {
        if (w.state !== "working" && w.state !== "paused") return;
        for (const t of openTasks(w)) t.state = "cancelled";
        w.state = "stopped";
        this.cut(w, undefined);
        this.end(w, "stopped");
    }

    /** The user pressed Stop or Esc in a session: its lead's pauses the work, a worker's holds that one. */
    userStopped(session: string) {
        const w = this.of(session);
        if (!w || w.state !== "working") return;
        if (session === w.id) return this.pauseNow(w, undefined, false);
        if (!roleOf(w, session)) return;
        memberOf(w, session).held = true;
        this.save(w);
    }

    /** The user wrote to a session: what they stopped there goes on. */
    userSent(session: string) {
        const w = this.of(session);
        if (!w) return;
        if (session === w.id) {
            if (w.state === "paused") return this.resume(w, true);
            if (w.state !== "working") this.reopened.add(w.id);
            return;
        }
        const m = w.members[session];
        if (!m?.held) return;
        m.held = m.resume = undefined;
        this.save(w);
    }

    /** The lead's chat is archived or deleted: the work stops, and its agents' chats go to the archive. */
    leave(session: string) {
        const w = this.works.get(session);
        if (!w) return;
        this.stopWork(w);
        this.forget(w);
    }

    private forget(w: Work) {
        const members = Object.keys(w.members).filter((s) => s !== w.id && findSessionAnywhere(s));
        this.works.delete(w.id);
        for (const s of [w.id, ...Object.keys(w.members)]) this.owner.delete(s);
        removeWork(w.id);
        this.engine.archive(members);
        this.engine.get(w.id)?.setWork(undefined);
        this.look();
    }

    /** A session was deleted. */
    deleted(session: string) {
        const w = this.of(session);
        if (!w || session === w.id) return;
        const r = roleOf(w, session);
        delete w.members[session];
        this.owner.delete(session);
        if (r?.role === "worker" && r.task) this.fail(w, r.task, "The user deleted its agent's chat.");
        else if (r?.task) r.task.checker = undefined;
        else if (r?.final) w.final!.checker = undefined;
        this.save(w);
        void this.kick(w.id);
    }

    // -----------------------------------------------------------------------
    // What the engine and the sessions tell it

    /** A member's turn ended and nothing of the user's follows it. */
    turnEnded(rt: Runtime, reason: string, usedTools: boolean, error?: string, limited = false) {
        const w = this.of(rt.id);
        if (!w || w.state !== "working" || this.stopping) return;
        const r = roleOf(w, rt.id);
        if (!r) return this.engine.release(rt.id);
        const out = turnEnded(w, rt.id, { reason, usedTools, error, limited }, Date.now());
        if (out && "pause" in out) return this.pauseNow(w, out.pause, true);
        if (out) this.giveUp(w, rt.id, r.task, out.giveUp);
        else this.save(w);
        void this.kick(w.id);
    }

    /** An agent asks the user something: nobody may be there. */
    asked(rt: Runtime, it: Interaction) {
        const w = this.of(rt.id);
        if (!w || w.state !== "working" || !roleOf(w, rt.id)) return;
        this.publish(w);
        const key = `${rt.id}:${it.id}`;
        const t = setTimeout(() => {
            this.asks.delete(key);
            const what = rt.answerForAbsent(it.id, `${UNANSWERED} ${it.kind === "question" ? "Decide this yourself, as you think the user would want it, and say in your report what you decided." : "So it isn't allowed. Don't reach the same thing another way. Do what you can without it, and say in your report what it would have been for."}`);
            if (!what) return;
            w.unanswered.push(clip(redact(what), 300));
            if (w.unanswered.length > 50) w.unanswered.shift();
            this.save(w);
        }, orchestrateTiming.answerMs);
        (t as { unref?: () => void }).unref?.();
        this.asks.set(key, t);
    }

    answered(rt: Runtime, id: string) {
        const key = `${rt.id}:${id}`;
        const t = this.asks.get(key);
        if (!t) return;
        clearTimeout(t);
        this.asks.delete(key);
        const w = this.of(rt.id);
        if (w) queueMicrotask(() => this.publish(w));
    }

    /** Not in the sidebar: a member other than the lead. */
    hidden(session: string): boolean {
        return this.owner.has(session) && this.owner.get(session) !== session;
    }

    /** Not to be closed with no window on it: the work needs it. */
    keeps(session: string): boolean {
        const w = this.of(session);
        return Boolean(w && w.state === "working" && roleOf(w, session));
    }

    /** What a member's turn ends with isn't news for the user; the work says when it's over (end, pauseNow). */
    quiet(session: string, kind: string): boolean {
        const w = this.of(session);
        if (!w || (kind !== "done" && kind !== "error")) return false;
        return session !== w.id || w.state === "working" || w.state === "paused" || (w.endedAt !== undefined && Date.now() - w.endedAt < 10 * 60_000);
    }

    /** The lead's row: at work while its team is. */
    rowStatus(session: string): "running" | "waiting" | undefined {
        const w = this.works.get(session);
        if (!w || w.state !== "working") return undefined;
        const asks = Object.keys(w.members).some((s) => roleOf(w, s) && this.engine.get(s)?.status === "waiting");
        return asks ? "waiting" : "running";
    }

    startedAt(session: string): number | undefined {
        return this.works.get(session)?.createdAt;
    }

    // -----------------------------------------------------------------------
    // What's shown

    view(session: string): WorkView | undefined {
        const w = this.of(session);
        if (!w) return undefined;
        if (session !== w.id) {
            const t = w.tasks.find((x) => x.worker === session || x.checker === session);
            return { role: t?.worker === session ? "worker" : "checker", lead: { id: w.id, title: this.engine.get(w.id)?.title ?? w.title }, ...(t ? { task: t.title } : {}), ...(w.members[session]?.held ? { held: true as const } : {}) };
        }
        const tasks = w.tasks.map((t): WorkTask => {
            const session = t.state === "checking" ? (t.checker ?? t.worker) : t.worker;
            const s = session && roleOf(w, session) ? this.engine.get(session)?.workSeen() : undefined;
            const m = session ? w.members[session] : undefined;
            return {
                id: t.id,
                title: redact(t.title),
                state: t.state,
                ...(session ? { session } : {}),
                ...(s?.asking ? { asks: true as const } : {}),
                ...(m?.held && roleOf(w, session!) ? { held: true as const } : {}),
                ...(s?.limitUntil !== undefined ? { until: s.limitUntil } : m?.retryAt !== undefined && roleOf(w, session!) ? { retryAt: m.retryAt } : {}),
                ...(t.state === "failed" && t.found ? { note: redact(clip(t.found.replace(/\s+/g, " "), 300)) } : {}),
            };
        });
        const lead = this.engine.get(w.id)?.workSeen();
        const leadRetry = w.members[w.id]?.retryAt;
        return {
            role: "lead",
            state: w.state,
            ...(w.note ? { note: redact(w.note) } : {}),
            branch: w.branch,
            since: w.createdAt,
            ...(w.endedAt ? { endedAt: w.endedAt } : {}),
            tasks,
            ...(w.final ? { checking: w.final.checker ? { session: w.final.checker, ...(this.engine.get(w.final.checker)?.status === "waiting" ? { asks: true as const } : {}) } : {} } : {}),
            ...(w.state === "working" && lead?.limitUntil !== undefined ? { until: lead.limitUntil } : w.state === "working" && leadRetry !== undefined ? { retryAt: leadRetry } : {}),
            left: [...w.left, ...w.unanswered.map((u) => `Unanswered: ${u}`)].map(redact),
        };
    }

    private publish(w: Work) {
        for (const s of Object.keys(w.members)) this.engine.get(s)?.setWork(this.view(s));
        const lead = this.engine.get(w.id);
        if (lead) this.engine.changed(lead);
    }
}

class ModelError extends Error {}

const quote = (s: string) => s.split("\n").map((l) => `> ${l}`).join("\n");
