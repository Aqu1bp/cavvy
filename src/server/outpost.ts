// A server's side of orchestrated work (docs/orchestrate.md): the agents a team on the user's computer has here. Its lead
// decides everything (orchestrator.ts there); this starts an agent in a worktree of its own, passes on what it's told,
// and keeps what it hands in until the lead has heard of it. All of it is asked over the connection that computer keeps
// to this server (`team.*`), and saved here, so neither side's restart loses anything.

import { createHash } from "crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "fs";
import { loadavg } from "os";
import { join } from "path";
import { memberOf, newMember, type Member, type Role, type Said, type Seen } from "../agent/orchestrate";
import { isEffort } from "../config/settings";
import { ensureDir, paths } from "../config/paths";
import { trustUntilExit } from "../config/trust";
import type { PermissionMode } from "../permissions/modes";
import type { Answer, OrchestrateHost } from "../tools/orchestrate-tools";
import { redactedJson } from "../util/redact";
import { handedIn, asChecked, git, head, NO_HOOKS, uncommitted, why } from "./orchestrate-git";
import { roomFor, type PlaceNow } from "./orchestrate-places";
import { herePlace } from "./orchestrate-places";
import { RpcError } from "./rpc-error";
import type { Runtime } from "./runtime";
import type { WorkMemberView } from "./protocol";

/** What the lead's machine has an agent here do. Each once, in order: `n` counts them. */
export type Order = { n: number; session: string } & (
    | { do: "tell"; label: string; text: string; message?: string }
    | { do: "stop" }
    /** The user had stopped it, and goes on with the team. */
    | { do: "free" }
    /** Done with it. `remove`: what it handed in is merged, or not wanted. */
    | { do: "drop"; remove?: true }
    /** The whole work is over (`session` is empty). `done`: it passed its last check, so no folder is needed but those of `keep`. */
    | { do: "end"; done?: true; keep?: string[] }
);

/** What an agent hands in. `n`: how many times it has. */
export type Out = { n: number } & (
    | { kind: "task"; report: string; commit: string }
    | { kind: "blocked"; report: string; blocked: string }
    | { kind: "verdict"; pass: boolean; findings: string }
    /** Its author committed more while it was checked. */
    | { kind: "late"; commit: string }
);

export interface TurnEnd {
    reason: string;
    error?: string;
    usedTools: boolean;
    limited?: boolean;
}

/** An agent here, as the lead's machine hears of it. Times are in milliseconds from now: the clocks may differ. */
export interface AgentNow {
    session: string;
    /** Something is expected of it. */
    open: boolean;
    seen: Omit<Seen, "lastActive" | "limitUntil"> & { idle: number; limitIn?: number };
    doing?: string;
    model?: string;
    out?: Out;
    ends: number;
    end?: TurnEnd;
    held?: true;
    /** Cut off by a restart here. */
    cut?: true;
    /** Its chat can't be opened any more: why. */
    lost?: string;
    from?: [number, number];
    words: Said["words"];
    unanswered: string[];
    needs: string[];
}

export interface StartAgent {
    work: string;
    lead: string;
    title: string;
    role: Role;
    /** The repository here (`repo`), and the folder inside it the work is in. */
    path: string;
    sub: string;
    commit: string;
    /** A checker looks at this agent's folder. */
    beside?: string;
    brief: string;
    mode: PermissionMode;
    model?: string;
    effort?: string;
    accounts: Record<string, string>;
    /** The user trusts the folder on their computer. */
    trusted: boolean;
}

interface Agent {
    session: string;
    role: Role;
    title: string;
    root: string;
    folder: string;
    base: string;
    /** The commit it checks. */
    commit?: string;
    /** It's expected to hand something in. */
    open: boolean;
    /** Nothing of it starts by itself. */
    rest?: true;
    cut?: true;
    lost?: string;
    dropped?: true;
    remove?: true;
    gone?: true;
    ends: number;
    end?: TurnEnd;
    out?: Out;
    outs: number;
    unanswered: string[];
    needs: string[];
}

interface Post {
    v: 1;
    id: string;
    lead: string;
    repo: string;
    trusted: boolean;
    mode: PermissionMode;
    /** The last order carried out. */
    did: number;
    agents: Agent[];
    members: Record<string, Member>;
    over?: true;
}

export interface OutpostEngine {
    get(id: string): Runtime | undefined;
    open(id: string): Promise<Runtime>;
    createIn(cwd: string, o: { mode: PermissionMode; accounts: Record<string, string>; work: { id: string; role: Role } }): Promise<Runtime>;
    release(id: string): void;
    /** Closes the sessions in a folder. False while one is busy or being read. */
    closeIn(folder: string): Promise<boolean>;
    failed(msg: string, e?: unknown): void;
}

const ID = /^[\w.-]{1,120}$/;
const COMMIT = /^[0-9a-f]{40,64}$/;
/** Looks are held this long at most while there's nothing new. */
const WAIT_MS = 10_000;
const OVER: Answer = { text: "This isn't yours to do any more: the plan changed or the work was stopped. End your turn.", error: true };

export class Outpost {
    private posts = new Map<string, Post>();
    private owner = new Map<string, string>();
    /** Goes up with everything there is to tell. From the clock, so that it's never one from before a restart. */
    private rev = Date.now();
    private waiting = new Set<() => void>();
    private making: Promise<unknown> = Promise.resolve();
    private soon?: ReturnType<typeof setTimeout>;
    private stopping = false;

    constructor(private engine: OutpostEngine, private home: string) {
        const dir = this.dir();
        if (!existsSync(dir)) return;
        for (const f of readdirSync(dir)) {
            if (!f.endsWith(".json")) continue;
            try {
                const p = JSON.parse(readFileSync(join(dir, f), "utf-8")) as Post;
                if (p.v !== 1 || !ID.test(p.id) || !Array.isArray(p.agents)) continue;
                this.posts.set(p.id, p);
                for (const a of p.agents) {
                    this.owner.set(a.session, p.id);
                    if (a.open && !a.rest) a.cut = true;
                }
            } catch {
                // not one of ours
            }
        }
        // Folders that were in use when it stopped.
        const later = setTimeout(() => {
            for (const p of this.posts.values()) if (!this.stopping && p.agents.some((a) => a.remove && !a.gone)) void this.tidy(p);
        }, 5_000);
        (later as { unref?: () => void }).unref?.();
    }

    private dir = () => join(paths.home(), "orchestrate", "away");
    /** Beside Cavvy's own folder, not in it: agents work there. */
    private trees = () => `${paths.home()}-teams`;

    private find(session: string): { p: Post; a: Agent } | undefined {
        const p = this.posts.get(this.owner.get(session) ?? "");
        const a = p?.agents.find((x) => x.session === session);
        return p && a ? { p, a } : undefined;
    }

    has(session: string): boolean {
        return this.owner.has(session);
    }

    private save(p: Post) {
        const dir = this.dir();
        ensureDir(dir);
        const file = join(dir, `${p.id}.json`), tmp = `${file}.${process.pid}.tmp`;
        writeFileSync(tmp, redactedJson(p) + "\n", { mode: 0o600 });
        renameSync(tmp, file);
        for (const a of p.agents) this.shown(a.session);
        this.news();
    }

    private news() {
        this.rev++;
        for (const go of [...this.waiting]) go();
    }

    stop() {
        this.stopping = true;
        clearTimeout(this.soon);
        for (const go of [...this.waiting]) go();
    }

    // -----------------------------------------------------------------------
    // What the lead's machine asks

    place(): PlaceNow {
        const h = herePlace();
        return { cores: h.cores, memoryGb: h.memoryGb, most: roomFor(h.cores, h.memoryGb, false), load: Math.min(1, loadavg()[0]! / h.cores), os: process.platform === "darwin" ? "macOS" : "Linux", agents: [...this.posts.values()].reduce((n, p) => n + p.agents.filter((a) => a.open && !a.rest && a.role === "worker").length, 0), git: Boolean(Bun.which("git")) };
    }

    /** The repository here that stands for one of the user's: made once, and kept for the next work on it. */
    async repo(o: { repo: string; user?: { name: string; email: string } }): Promise<{ path: string }> {
        const name = createHash("sha256").update(o.repo).digest("hex").slice(0, 16);
        const path = join(this.trees(), name, "repo");
        return await this.one(async () => {
            if (!existsSync(join(path, ".git"))) {
                mkdirSync(path, { recursive: true, mode: 0o700 });
                const r = await git(path, [...NO_HOOKS, "init", "--quiet"]);
                if (r.code !== 0) throw new RpcError(`Git couldn't make a repository there: ${why(r.stderr)}`);
            }
            // A clone without its whole history can be pushed from too; commits are made in the user's name.
            for (const [k, v] of [["receive.shallowUpdate", "true"], ["commit.gpgsign", "false"], ...(o.user ? [["user.name", o.user.name], ["user.email", o.user.email]] : [])] as const) await git(path, ["config", k!, v!]);
            return { path };
        });
    }

    /** One at a time: Git's own locks on a repository. */
    private one<T>(f: () => Promise<T>): Promise<T> {
        const run = this.making.then(f, f);
        this.making = run.catch(() => undefined);
        return run;
    }

    async start(o: StartAgent): Promise<{ session: string; model?: string }> {
        if (!ID.test(o.work) || !COMMIT.test(o.commit)) throw new RpcError("That isn't work of a team's.", "invalid");
        const known = this.posts.get(o.work);
        // The user went on with it after its end.
        if (known) known.over = undefined;
        const beside = o.beside ? known?.agents.find((a) => a.session === o.beside) : undefined;
        if (o.beside && (!beside || !existsSync(beside.folder))) throw new RpcError("The folder to check isn't there any more.", "gone");
        let root = beside?.root;
        if (!root) {
            if (!o.path.startsWith(this.trees() + "/") || o.path.includes("..") || o.sub.split("/").includes("..")) throw new RpcError("That isn't a repository of a team's.", "invalid");
            const made = (root = join(o.path, "..", `${o.work.slice(-6)}-${crypto.randomUUID().slice(0, 8)}`));
            await this.one(async () => {
                const r = await git(o.path, [...NO_HOOKS, "worktree", "add", "--quiet", "--detach", made, o.commit], 10 * 60_000);
                if (r.code !== 0) throw new RpcError(`Git couldn't make a worktree there: ${why(r.stderr)}`);
            });
        }
        const folder = beside?.folder ?? join(root, o.sub);
        if (o.trusted) trustUntilExit(root);
        let rt: Runtime | undefined;
        try {
            rt = await this.engine.createIn(folder, { mode: o.mode, accounts: o.accounts, work: { id: o.work, role: o.role } });
            if (o.model && !(await rt.setModel(o.model, { quiet: true, persist: false }).catch(() => false))) throw new RpcError(`${o.model} isn't set up there.`, "model");
            if (!rt.model) throw new RpcError("No model is set up there.", "model");
        } catch (e) {
            if (rt) this.engine.release(rt.id);
            if (!beside) await this.removeTree(root);
            throw e;
        }
        if (isEffort(o.effort) && o.effort !== rt.settings().effort) rt.setEffort(o.effort);
        rt.rename(o.title);
        // Asked for again: another agent of the work's may have been started meanwhile, or the work have ended.
        const now = this.posts.get(o.work);
        if (now?.over) {
            this.engine.release(rt.id);
            if (!beside) await this.removeTree(root);
            throw new RpcError("That work is over.", "invalid");
        }
        const p: Post = now ?? { v: 1, id: o.work, lead: o.lead, repo: o.path, trusted: o.trusted, mode: o.mode, did: 0, agents: [], members: {} };
        p.lead = o.lead;
        p.mode = o.mode;
        this.posts.set(p.id, p);
        this.owner.set(rt.id, p.id);
        p.members[rt.id] = newMember();
        p.agents.push({ session: rt.id, role: o.role, title: o.title, root, folder, base: beside?.base ?? o.commit, ...(o.role === "checker" ? { commit: o.commit } : {}), open: true, ends: 0, outs: 0, unanswered: [], needs: [] });
        this.save(p);
        this.say(p, rt, o.role === "worker" ? "The task" : "The check", o.brief, o.brief);
        return { session: rt.id, ...(rt.session.model ? { model: rt.session.model } : {}) };
    }

    /** What the lead wants done, and how every agent is: as soon as there's something new since `since`. */
    async sync(o: { work: string; since: number; orders: Order[]; wait: boolean }): Promise<{ rev: number; did: number; agents: AgentNow[] }> {
        const p = this.posts.get(o.work);
        if (!p) return { rev: this.rev, did: o.orders.at(-1)?.n ?? 0, agents: [] };
        // One after another: the same orders can come twice at once.
        const run = (this.carrying.get(p.id) ?? Promise.resolve()).then(async () => {
            for (const order of o.orders) {
                if (order.n <= p.did) continue;
                await this.carryOut(p, order).catch((e) => this.engine.failed(`team ${p.id}: ${order.do}: ${why(e)}`, e));
                p.did = Math.max(p.did, order.n);
                this.save(p);
            }
        });
        this.carrying.set(p.id, run.catch(() => undefined));
        await run;
        // Closed, or from before a restart: open, as the lead goes by what it's doing.
        for (const a of p.agents) {
            if (!a.open || a.rest || a.lost || this.engine.get(a.session)) continue;
            await this.openOne(p, a);
        }
        if (o.wait && this.rev === o.since && !this.stopping) {
            await new Promise<void>((go) => {
                const done = () => (clearTimeout(timer), this.waiting.delete(done), go());
                const timer = setTimeout(done, WAIT_MS);
                this.waiting.add(done);
            });
        }
        return { rev: this.rev, did: p.did, agents: p.agents.filter((a) => !a.dropped).map((a) => this.now(p, a)) };
    }

    private async openOne(p: Post, a: Agent): Promise<Runtime | undefined> {
        try {
            if (p.trusted && existsSync(a.root)) trustUntilExit(a.root);
            return await this.engine.open(a.session);
        } catch (e) {
            a.lost = why(e);
            this.save(p);
            return undefined;
        }
    }

    private async carryOut(p: Post, order: Order) {
        if (order.do === "end") {
            p.over = true;
            const kept = new Set(p.agents.filter((a) => order.keep?.includes(a.session)).map((a) => a.root));
            for (const a of p.agents) {
                this.drop(a);
                // Stopped, what was made and isn't merged stays, handed in or not: this is where it is.
                if (order.done && !kept.has(a.root)) a.remove = true;
                else if (!a.remove && (await this.saved(a, [a.base]))) a.remove = true;
            }
            return void this.tidy(p);
        }
        const a = p.agents.find((x) => x.session === order.session);
        if (!a) return;
        if (order.do === "drop") {
            this.drop(a);
            // With something in it that was never handed in, it stays until the work is done.
            if (order.remove && (await this.saved(a, p.agents.flatMap((x) => (x.root === a.root ? [x.base, x.commit, x.out && "commit" in x.out ? x.out.commit : undefined] : []))))) a.remove = true;
            return void this.tidy(p);
        }
        if (order.do === "free") {
            memberOf(p as never, a.session).held = undefined;
            this.engine.get(a.session)?.toolState.wakes?.resume();
            return;
        }
        if (order.do === "stop") {
            a.rest = true;
            this.engine.get(a.session)?.rest();
            return;
        }
        if (a.dropped) return;
        a.open = true;
        a.rest = a.cut = undefined;
        const rt = this.engine.get(a.session) ?? (await this.openOne(p, a));
        if (rt) this.say(p, rt, order.label, order.text, order.message);
    }

    private carrying = new Map<string, Promise<void>>();

    /** Its folder holds nothing but one of these commits. */
    private async saved(a: Agent, commits: (string | undefined)[]): Promise<boolean> {
        if (!existsSync(a.folder)) return true;
        const at = await head(a.folder);
        return Boolean(at && commits.includes(at) && (await uncommitted(a.folder))?.length === 0);
    }

    private drop(a: Agent) {
        a.open = false;
        a.dropped = a.rest = true;
        this.engine.get(a.session)?.rest();
        this.engine.release(a.session);
    }

    private say(p: Post, rt: Runtime, label: string, text: string, message?: string) {
        const wakes = rt.toolState.wakes;
        if (!wakes) return;
        if (memberOf(p as never, rt.id).held) wakes.pause();
        else wakes.resume();
        wakes.push({ source: "orchestrate", key: `orchestrate:${p.id}`, label, text, unlimited: true, work: true, ...(message === undefined ? {} : { from: { id: `${this.home}/${p.id}`, title: p.lead }, message }) });
    }

    private now(p: Post, a: Agent): AgentNow {
        const rt = this.engine.get(a.session);
        const s = rt?.workSeen();
        const words = rt?.userWords();
        return {
            session: a.session,
            open: a.open,
            seen: s
                ? { busy: s.busy, asking: s.asking, pending: s.pending, background: s.background, started: s.started, ...(s.needsUser ? { needsUser: s.needsUser } : {}), idle: Math.max(0, Date.now() - s.lastActive), ...(s.limitUntil !== undefined ? { limitIn: s.limitUntil - Date.now() } : {}) }
                : { busy: false, asking: false, pending: false, background: false, started: true, idle: 0 },
            ...(rt?.doing ? { doing: rt.doing.slice(0, 200) } : {}),
            ...(rt?.session.model ? { model: rt.session.model } : {}),
            ...(a.out ? { out: a.out } : {}),
            ends: a.ends,
            ...(a.end ? { end: a.end } : {}),
            ...(p.members[a.session]?.held ? { held: true as const } : {}),
            ...(a.cut ? { cut: true as const } : {}),
            ...(a.lost ? { lost: a.lost } : {}),
            ...(words?.from ? { from: words.from } : {}),
            words: (words?.words ?? []).slice(-50).map((w) => ({ at: w.at, text: w.text.slice(0, 4000) })),
            unanswered: a.unanswered,
            needs: a.needs,
        };
    }

    // -----------------------------------------------------------------------
    // Folders

    private tidying = new Set<string>();
    private tidyAgain = new Set<string>();
    private async tidy(p: Post): Promise<void> {
        if (this.tidying.has(p.id)) return void this.tidyAgain.add(p.id);
        this.tidying.add(p.id);
        try {
            for (const root of new Set(p.agents.filter((a) => a.remove && !a.gone).map((a) => a.root))) {
                const there = p.agents.filter((a) => a.root === root);
                if (there.some((a) => !a.dropped) || !(await this.engine.closeIn(root))) continue;
                await this.removeTree(root);
                if (existsSync(root)) continue;
                for (const a of there) a.gone = true;
                this.save(p);
            }
        } catch (e) {
            this.engine.failed(`team ${p.id}: a worktree stays: ${why(e)}`);
        } finally {
            this.tidying.delete(p.id);
            if (this.tidyAgain.delete(p.id)) void this.tidy(p);
        }
    }

    private async removeTree(root: string) {
        if (!root.startsWith(this.trees() + "/")) return;
        await this.one(async () => {
            const repo = join(root, "..", "repo");
            if ((await git(repo, [...NO_HOOKS, "worktree", "remove", "--force", root])).code !== 0 && existsSync(root)) {
                rmSync(root, { recursive: true, force: true });
                await git(repo, ["worktree", "prune"]);
            }
        });
    }

    // -----------------------------------------------------------------------
    // What the sessions tell it (as Orchestrator's of the same names)

    hostFor(rt: Runtime, role: Role): OrchestrateHost {
        const mine = () => {
            const f = this.find(rt.id);
            return f?.a.open && f.a.role === role ? f : undefined;
        };
        const give = (f: { p: Post; a: Agent }, out: Out extends infer O ? (O extends { n: number } ? Omit<O, "n"> : never) : never) => {
            f.a.out = { n: ++f.a.outs, ...out } as Out;
            f.a.open = false;
            this.save(f.p);
        };
        const keep = (f: { p: Post; a: Agent }, commit: string) => git(f.p.repo, ["update-ref", `refs/cavvy/out/${f.a.session}`, commit]);
        return {
            role,
            plan: async () => OVER,
            status: async () => OVER,
            finishWork: async () => OVER,
            finishTask: async (o) => {
                const f = mine();
                if (!f) return OVER;
                if (o.blocked) {
                    give(f, { kind: "blocked", report: o.report.slice(0, 6000), blocked: o.blocked.slice(0, 6000) });
                    return { text: "Handed back to the lead. You're done: end your turn." };
                }
                const got = await handedIn(f.a.folder, f.a.base);
                if ("no" in got) return { text: got.no, error: true };
                await keep(f, got.commit);
                if (!mine()) return OVER;
                give(f, { kind: "task", report: o.report.slice(0, 6000), commit: got.commit });
                return { text: `Handed in at ${got.commit.slice(0, 12)}. Another agent checks it now. End your turn and leave the folder as it is: you're told if anything has to change.` };
            },
            verdict: async (o) => {
                const f = mine();
                if (!f) return OVER;
                if (o.pass) {
                    const is = await asChecked(f.a.folder, f.a.base, f.a.commit!);
                    if (!mine()) return OVER;
                    if (is !== "same" && "no" in is) return { text: is.no, error: true };
                    if (is !== "same") {
                        await keep(f, is.late);
                        give(f, { kind: "late", commit: is.late });
                        return { text: "The author committed more after handing it in, so another agent checks it again. You're done: end your turn." };
                    }
                }
                give(f, { kind: "verdict", pass: o.pass, findings: o.findings.slice(0, 6000) });
                return { text: "Noted. You're done: end your turn." };
            },
        };
    }

    turnEnded(rt: Runtime, end: TurnEnd) {
        const f = this.find(rt.id);
        if (!f || this.stopping) return;
        if (end.reason !== "aborted") memberOf(f.p as never, rt.id).held = undefined;
        f.a.ends++;
        f.a.end = end;
        this.save(f.p);
        if (f.a.dropped) {
            this.engine.release(rt.id);
            // Stopped in the middle of its turn, which kept its folder: that goes once the turn is over, not when the session is closed.
            (setTimeout(() => this.closed(rt.id), 500) as { unref?: () => void }).unref?.();
        }
    }

    /** What nobody is there to answer is noted for the lead. */
    alone(rt: Runtime): { mode: PermissionMode; note(list: "unanswered" | "needs", line: string): void } | undefined {
        const f = this.find(rt.id);
        if (!f || f.a.dropped) return undefined;
        return {
            mode: f.p.mode,
            note: (list, line) => {
                if (f.a[list].includes(line)) return;
                f.a[list] = [...f.a[list], line].slice(-50);
                this.save(f.p);
            },
        };
    }

    userStopped(session: string) {
        const f = this.find(session);
        if (!f?.a.open || !this.engine.get(session)?.workSeen().busy) return;
        memberOf(f.p as never, session).held = true;
        this.save(f.p);
    }

    userSent(session: string) {
        const f = this.find(session);
        if (!f) return;
        memberOf(f.p as never, session).held = undefined;
        if (!f.a.dropped) f.a.rest = undefined;
        this.save(f.p);
    }

    /** Nothing of it starts by itself. */
    resting(session: string): boolean {
        return Boolean(this.find(session)?.a.rest);
    }

    keeps(session: string): boolean {
        const f = this.find(session);
        return Boolean(f && !f.a.dropped && !f.a.rest);
    }

    done(session: string): boolean {
        return Boolean(this.find(session)?.a.gone);
    }

    closed(session: string) {
        const f = this.find(session);
        if (f?.a.remove && !f.a.gone && !this.stopping) void this.tidy(f.p);
    }

    stirred() {
        this.soon ??= setTimeout(() => {
            this.soon = undefined;
            this.news();
        }, 1000);
        (this.soon as { unref?: () => void }).unref?.();
    }

    view(session: string): WorkMemberView | undefined {
        const f = this.find(session);
        if (!f) return undefined;
        return { role: f.a.role === "checker" ? "checker" : "worker", lead: { id: `${this.home}/${f.p.id}`, title: f.p.lead }, task: f.a.title, ...(f.p.members[session]?.held ? { held: true as const } : {}), ...(f.a.dropped ? { done: true as const } : {}) };
    }

    /** Its state here changed: its chat shows it. */
    shown(session: string) {
        this.engine.get(session)?.setWork(this.view(session));
    }
}
