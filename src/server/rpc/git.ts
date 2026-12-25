import type { GitCommitHead, GitMethods } from "../protocol";
import { optStr, text, fields, oneOf, optBool, optCount } from "./args";
import { GitHandles, redactedError } from "../../git/handles";
import { gitBranches, gitCreateBranch, gitFetch, gitPull, gitSwitch, gitSyncInfo } from "../../git/sync";
import { gitPrWorktree, gitPullRequests } from "../../git/pr";
import { RpcError } from "../../util/rpc-error";
import { homedir } from "os";
import { gitChanges, replyLines } from "../../git/changes";
import { agentsByWorktree } from "../../git/worktree-agents";
import type { HandlersFor } from "./handler";

/** The files to commit. Those whose names were shown redacted come as handles (pathTokens), beside the rest. */
function commitPaths(p: { readonly paths?: unknown; readonly pathTokens?: unknown }): { paths: string[]; tokens: string[] } {
    const tokens = p.pathTokens ?? [];
    if (!Array.isArray(tokens) || !tokens.every((t): t is string => typeof t === "string" && t !== "" && t.length <= 200)) throw new RpcError("pathTokens must be a list of file handles", "invalid");
    const paths = p.paths;
    if (!Array.isArray(paths) || !(paths.length + tokens.length) || paths.length + tokens.length > 300 || !paths.every((path): path is string => typeof path === "string" && path !== "" && path.length <= 4096 && !path.includes("\0"))) {
        throw new RpcError("paths must contain 1 to 300 file paths", "invalid");
    }
    return { paths, tokens };
}

/** Where the window saw HEAD as it asked for the commit: on a branch (by name, or a handle for one shown redacted), or detached at a commit. */
function commitHead(v: unknown): GitCommitHead {
    const head = fields(v);
    if (head?.detached === true && head.branch === undefined && head.branchToken === undefined && typeof head.sha === "string" && /^[a-f0-9]{40}(?:[a-f0-9]{24})?$/.test(head.sha)) return { detached: true, sha: head.sha };
    if (head?.detached === false && head.branchToken !== undefined && head.branch === undefined && typeof head.branchToken === "string" && head.branchToken && head.branchToken.length <= 200) return { detached: false, branchToken: head.branchToken };
    if (head?.detached === false && head.branchToken === undefined && typeof head.branch === "string" && head.branch && head.branch.length <= 400 && !head.branch.includes("\0")) return { detached: false, branch: head.branch };
    throw new RpcError("expectedHead must describe a branch or detached HEAD with its full SHA", "invalid");
}

function worktreePath(v: unknown): string | undefined {
    if (v !== undefined && (typeof v !== "string" || !v || v.length > 4096 || v.includes("\0"))) throw new RpcError("worktree must be a folder path", "invalid");
    return v;
}

export const git = {
    async "session.changes"(engine, client, p) {
        return engine.runtime(p.id).git.changes();
    },
    async "session.gitChanges"(engine, client, p) {
        const { scope, commit, base, path } = p;
        if (!oneOf(scope, ["uncommitted", "branch", "commit", "last-turn", "turn", "session"])) throw new RpcError("Unknown changes scope", "invalid");
        if (commit !== undefined && (typeof commit !== "string" || !/^[0-9a-f]{4,64}$/i.test(commit))) throw new RpcError("commit must be a commit id", "invalid");
        const ignoreWhitespace = optBool(p.ignoreWhitespace, "ignoreWhitespace");
        const full = optBool(p.full, "full");
        const summary = optBool(p.summary, "summary");
        const lines = optCount(p.lines, "lines", "a count");
        const turnId = optCount(p.turnId, "turnId", "a checkpoint id");
        if (scope === "turn" && turnId === undefined) throw new RpcError("turnId is required for a turn scope", "invalid");
        // A base must be one git lists (checked against for-each-ref); here it's only kept sane.
        if (base !== undefined && (typeof base !== "string" || !base || base.length > 400)) throw new RpcError("base must be a branch name", "invalid");
        if (path !== undefined && typeof path !== "string") throw new RpcError("path must be a string", "invalid");
        if (path?.includes("\0") || (typeof base === "string" && base.includes("\0"))) throw new RpcError("path and base can't contain NUL", "invalid");
        const worktree = worktreePath(p.worktree);
        return engine.runtime(p.id).git.review({ scope, base, baseToken: optStr(p.baseToken), path, pathToken: optStr(p.pathToken), turnId, worktree, commit: scope === "commit" ? commit : undefined, ignoreWhitespace, full, lines, summary });
    },
    async "session.gitLog"(engine, client, p) {
        return engine.runtime(p.id).git.log(worktreePath(p.worktree));
    },
    async "session.worktrees"(engine, client, p) {
        const list = await engine.runtime(p.id).git.worktrees();
        // Every loaded session's sub-agents, not only this one's: what works where, whoever started it.
        const found = agentsByWorktree(list.map((w) => w.path), [...engine.runtimes.values()].flatMap((rt) => rt.agentRuns.map((agent) => ({ sessionId: rt.id, agent }))), homedir());
        return list.map((w) => (found.has(w.path) ? { ...w, agents: found.get(w.path) } : w));
    },
    async "session.gitPublishInfo"(engine, client, p) {
        return engine.runtime(p.id).git.publishInfo();
    },
    async "session.gitPrState"(engine, client, p) {
        return engine.runtime(p.id).git.prState();
    },
    async "session.gitPublish"(engine, client, p) {
        const { fingerprint, action } = p;
        if (typeof fingerprint !== "string" || !/^[a-f0-9]{64}$/.test(fingerprint) || !oneOf(action, ["push", "pr"])) throw new RpcError("Invalid publish confirmation.", "invalid");
        const yesNo = (v: unknown, name: string) => {
            if (v !== undefined && typeof v !== "boolean") throw new RpcError(`${name} must be a boolean.`, "invalid");
            return v;
        };
        const upTo = (v: unknown, name: string, max: number) => {
            if (v !== undefined && (typeof v !== "string" || v.length > max || v.includes("\0"))) throw new RpcError(`Invalid ${name}.`, "invalid");
            return v;
        };
        const confirmProtected = yesNo(p.confirmProtected, "confirmProtected");
        const draft = yesNo(p.draft, "draft");
        return engine.runtime(p.id).git.publish({ fingerprint, action, confirmProtected, base: upTo(p.base, "base", 400), title: upTo(p.title, "title", 250), body: upTo(p.body, "body", 16000), draft });
    },
    async "session.gitCommit"(engine, client, p) {
        const { paths, tokens } = commitPaths(p);
        const { message, newBranch } = p;
        if (typeof message !== "string" || !message.trim() || Buffer.byteLength(message) > 65_536 || message.includes("\0")) {
            throw new RpcError("message must be nonempty, at most 64 KiB, and contain no NUL bytes", "invalid");
        }
        const expectedHead = p.expectedHead === undefined ? undefined : commitHead(p.expectedHead);
        if (newBranch !== undefined && (typeof newBranch !== "string" || !newBranch || newBranch.length > 200 || newBranch.startsWith("-") || /[\x00-\x20\x7f]/.test(newBranch))) throw new RpcError("newBranch must be a branch name", "invalid");
        return engine.runtime(p.id).git.commit(paths, message, expectedHead, tokens, newBranch);
    },
    async "session.gitCommitMessage"(engine, client, p) {
        const { paths, tokens } = commitPaths(p);
        return engine.runtime(p.id).git.commitMessage(paths, tokens);
    },
    async "session.gitPrText"(engine, client, p) {
        if (p.base !== undefined && (typeof p.base !== "string" || p.base.length > 400 || p.base.includes("\0"))) throw new RpcError("base must be a branch name", "invalid");
        return engine.runtime(p.id).git.prText(p.base || undefined);
    },
    async "session.gitBranchName"(engine, client, p) {
        return engine.runtime(p.id).git.branchName(text(p.text, "text", 20_000));
    },
    async "git.sync"(engine, client, p) {
        const cwd = engine.gitFolder(p.cwd);
        const info = await gitSyncInfo(cwd);
        // A read as a turn ends, on focus or after a Git action: what it finds, every session there shows.
        engine.branchMoved(cwd);
        return info;
    },
    async "git.branches"(engine, client, p) {
        const list = await gitBranches(engine.gitFolder(p.cwd));
        const suggested = typeof p.sessionId === "string" ? engine.runtimes.get(p.sessionId)?.branchFromTitle() : undefined;
        return suggested && !list.local.some((b) => b.name === suggested) ? { ...list, suggested } : list;
    },
    async "git.changes"(engine, client, p) {
        const cwd = engine.gitFolder(p.cwd);
        if (p.path !== undefined && (typeof p.path !== "string" || !p.path || p.path.includes("\0"))) throw new RpcError("path must be a string", "invalid");
        try {
            // Names are redacted as a session's are; nothing here is opened by its handle.
            // `path`: that file's lines, when its row is opened.
            const info = await gitChanges(cwd, { scope: "uncommitted", path: p.path });
            return new GitHandles().shown(p.path === undefined ? replyLines(info, { summary: true }) : info, cwd);
        } catch (e) {
            throw redactedError(e);
        }
    },
    async "git.fetch"(engine, client, p) {
        return await engine.gitAction(p.cwd, false, (cwd) => gitFetch(cwd));
    },
    async "git.pull"(engine, client, p) {
        return await engine.gitAction(p.cwd, true, (cwd) => gitPull(cwd));
    },
    async "git.switch"(engine, client, p) {
        const branch = text(p.branch, "branch", 400);
        return await engine.gitAction(p.cwd, true, (cwd) => gitSwitch(cwd, { branch, remote: p.remote === true }));
    },
    async "git.createBranch"(engine, client, p) {
        // Longer than a branch name may be, and gitCreateBranch says so in its own words.
        const name = text(p.name, "name", 1000);
        return await engine.gitAction(p.cwd, true, (cwd) => gitCreateBranch(cwd, name));
    },
    async "git.pullRequests"(engine, client, p) {
        return await gitPullRequests(engine.gitFolder(p.cwd));
    },
    async "git.prWorktree"(engine, client, p) {
        const pr = text(p.pr, "pr", 400);
        return await engine.gitAction(p.cwd, false, (cwd) => gitPrWorktree(cwd, pr, engine.o.log));
    },
} satisfies HandlersFor<keyof GitMethods>;
