// Folder trust. A cloned repository can ship .cavvy/settings.json (hooks,
// allow rules, env) and .mcp.json (servers that run commands). None of that
// is honored until the user says they trust the folder.
//
// Two kinds of trust: a folder the user trusted (saved, or answered yes this
// session), and a folder trusted for this session only because it had
// nothing to protect when Cavvy started. Agent CLIs (Claude Code,
// Codex) get a project's own configuration only with the first kind: they
// read more of it than Cavvy checks at startup, and `claude -p` shows
// no trust prompt of its own.

import { createHash } from "crypto";
import { existsSync, lstatSync, realpathSync } from "fs";
import { homedir } from "os";
import { basename, dirname, join, relative, resolve, sep } from "path";
import { readJsonCached, readJsonForUpdate, writeJson } from "./settings";
import { cavvyHome, paths } from "./paths";
import { LEGACY } from "./legacy";
import { localFolderOf, sharedLocal } from "./shared-local";
import { CASE_INSENSITIVE_FS, caselessFold, isInside } from "../util/files";
import { readAgentConfig } from "../providers/registry";
import { AGENT_CLIS, agentCli } from "../backends/defs";
import { externalImports } from "../agent/memory";

const file = () => join(cavvyHome(), "trusted.json");
/** Trusted by the user for this session only (home, "/", or the list couldn't be saved); folders inside it too. */
const userTrusted = new Set<string>();
/**
 * Trusted for this session because it had nothing to protect when it was
 * opened: that folder only. A parent opened this way (~/code) doesn't make
 * the projects inside it trusted, which matters when one process opens many
 * folders (the GUI server).
 */
const emptyTrusted = new Set<string>();

interface TrustFile {
    dirs?: string[];
    /** Folders whose trust is their own (someone else's code checked out inside a trusted folder): see trustOwnOnly. */
    own?: string[];
}
/** Asked for every turn, MCP server and permission check: read again only once the file has changed. */
const saved = () => readJsonCached<TrustFile>(file())?.dirs ?? [];
const ownOnly = () => readJsonCached<TrustFile>(file())?.own ?? [];

/**
 * The folder as the disk has it: links followed, its letters as stored (a disk that ignores case takes any spelling).
 * One that doesn't exist (removed, or not made yet), by its parent's. For folders whose trust is their own: another
 * spelling of one mustn't escape it.
 */
function onDisk(p: string): string {
    try {
        return realpathSync.native(p);
    } catch {
        const up = dirname(p);
        return up === p ? p : join(onDisk(up), basename(p));
    }
}

export function isTrusted(dir: string): boolean {
    const d = resolve(dir);
    return emptyTrusted.has(d) || trustedByUser(d);
}

/**
 * The path folded as a disk that ignores case compares names (a folder added as ~/desktop/app is the ~/Desktop/app
 * Git reports); elsewhere as given. Wider than any one disk (files.ts caselessFold): it gives trust only where the
 * disk says it's the same folder (insideByName), and otherwise errs towards less of it.
 */
const caseless = CASE_INSENSITIVE_FS ? (p: string) => folded.get(p) ?? fold(p) : (p: string) => p;
/** Folded paths, kept: the trusted folders are folded on every check, and folding is slow. */
const folded = new Map<string, string>();
function fold(p: string): string {
    if (folded.size >= 1000) folded.clear();
    const f = caselessFold(p);
    folded.set(p, f);
    return f;
}

/** `p` is `t` or inside it, their names folded (caseless): compared name by name, as a folded name can read as `..`. */
function insideFolded(p: string, t: string): boolean {
    const names = caseless(p).split(sep).filter(Boolean);
    return caseless(t)
        .split(sep)
        .filter(Boolean)
        .every((n, i) => n === names[i]);
}

/** `real` (as the disk spells it) is in folder `o` whose trust is its own, as saved: however either's letters are cased. */
const insideOwn = insideFolded;

/** `a` and `b` are the same entry on the disk (not followed if it's a link): two spellings of one name where it ignores case. */
function sameEntry(a: string, b: string): boolean {
    try {
        const x = lstatSync(a);
        const y = lstatSync(b);
        return x.dev === y.dev && x.ino === y.ino;
    } catch {
        return false;
    }
}

/** `p` is inside `t` by name, with the letters of `t`'s part cased either way where the disk takes it for the same name. */
function insideByName(p: string, t: string): boolean {
    if (isInside(p, t)) return true;
    if (!insideFolded(p, t)) return false;
    return sameEntry(p.split(sep).slice(0, t.split(sep).length).join(sep), t);
}

/** The user said they trust this folder (now or before); a folder trusted only for having nothing to protect doesn't count. */
export function trustedByUser(dir: string): boolean {
    const d = resolve(dir);
    const all = [...userTrusted, ...saved()];
    if (!all.length) return false;
    // Trust reaches the folders inside the one trusted by the name it was trusted by, also when that's reached through
    // a link (a link to a trusted folder leads into it) or spelled with other letter case. Only those that really
    // are inside it: not through a link in it to somewhere else. Trust in a link reaches only what's reached by that
    // name, not the rest of the folder it leads to. Inside a folder whose trust is its own, trust from around it
    // doesn't reach in, however either is spelled.
    const real = onDisk(d);
    const names = real === d ? [d] : [d, real];
    let own: readonly string[] | undefined;
    return all.some((t) => {
        if (!names.some((n) => insideByName(n, t))) return false;
        const there = onDisk(t);
        if (!isInside(real, there)) return false;
        own ??= ownOnly()
            .filter((o) => insideOwn(real, o))
            .map(onDisk);
        return own.every((o) => isInside(there, o));
    });
}

/** The folder's trust is its own (trustOwnOnly: that folder itself, not one around it), whether or not the user has trusted it since. */
export function trustIsOwn(dir: string): boolean {
    const d = caseless(onDisk(resolve(dir)));
    return ownOnly().some((o) => caseless(o) === d);
}

/** A whole repository (a clone: server/git-clone.ts), not a worktree of one, whose .git is a file. */
function isRepository(dir: string): boolean {
    try {
        return lstatSync(join(dir, ".git")).isDirectory();
    } catch {
        return false;
    }
}

/**
 * Someone else's code checked out in a repository of the user's, whose Git hooks could run it: inside a folder whose
 * trust is its own (trustOwnOnly) that the user hasn't trusted. Not for being in a clone of its own, which has no hooks
 * from anywhere else: it's asked about for what's in it, as any folder.
 */
export function othersCode(dir: string): boolean {
    const d = resolve(dir);
    const all = ownOnly();
    return all.length > 0 && all.some((o) => insideOwn(onDisk(d), o) && !isRepository(o)) && !trustedByUser(d);
}

/** `path`, a new worktree of `main`, is trusted for where it is, while `main` is a clone the user hasn't trusted. */
export function escapesOwnTrust(main: string, path: string): boolean {
    return trustIsOwn(main) && !trustedByUser(main) && trustedByUser(path);
}

/**
 * Trust of the folders around `dir` doesn't reach into it: it's trusted only when the user trusts it (or a folder
 * inside it) themselves. For someone else's code checked out inside a trusted repository, such as a fork's pull
 * request in a worktree under it. Saved, so it holds after a restart; forgotten with the folder (forgetTrustInside).
 */
export function trustOwnOnly(dir: string) {
    const d = onDisk(resolve(dir));
    const cur = readJsonForUpdate<TrustFile>(file()) ?? {};
    if ((cur.own ?? []).includes(d)) return;
    writeJson(file(), { ...cur, own: [...(cur.own ?? []), d].sort() }, 0o600);
}

export function trustFolder(dir: string) {
    const d = resolve(dir);
    // Trusting the whole home directory is only remembered for this session.
    if (d === homedir() || d === "/") {
        userTrusted.add(d);
        return;
    }
    let cur: TrustFile;
    try {
        cur = readJsonForUpdate<TrustFile>(file()) ?? {};
    } catch (e) {
        // Don't drop the other trusted folders; trust this one until exit.
        userTrusted.add(d);
        throw e;
    }
    const dirs = new Set(cur.dirs ?? []);
    dirs.add(d);
    writeJson(file(), { ...cur, dirs: [...dirs].sort() }, 0o600);
}

/**
 * Forget saved trust for `dir` and folders inside it (a removed worktree: a
 * new checkout at the same path may hold anything). Trust saved for a folder
 * containing it is untouched.
 */
export function forgetTrustInside(dir: string) {
    const d = resolve(dir);
    // However it was spelled when it was trusted (gone by now, so not asked of the disk): forgetting too much asks again.
    const real = onDisk(d);
    const inside = (t: string) => insideFolded(resolve(t), d) || insideFolded(onDisk(resolve(t)), real);
    for (const t of [...userTrusted]) if (inside(t)) userTrusted.delete(t);
    for (const t of [...emptyTrusted]) if (inside(t)) emptyTrusted.delete(t);
    const cur = readJsonForUpdate<TrustFile>(file()) ?? {};
    const dirs = (cur.dirs ?? []).filter((t) => !inside(t));
    const own = (cur.own ?? []).filter((t) => !isInside(t, real));
    if (dirs.length !== (cur.dirs ?? []).length || own.length !== (cur.own ?? []).length) writeJson(file(), { ...cur, dirs, ...(cur.own ? { own } : {}) }, 0o600);
}

/** The user's own trust in this folder (and the ones inside it), for this session only: not saved. */
export function trustUntilExit(dir: string) {
    userTrusted.add(resolve(dir));
}

/** Trust this folder (not the ones inside it) for this session because there's nothing to protect yet (not the user's say-so). */
export function trustForSession(dir: string) {
    emptyTrusted.add(resolve(dir));
}

/**
 * A project's own configuration for an agent CLI, which that CLI would load
 * (hooks, skills, sub-agents, commands, permission rules). Claude Code also
 * reads .mcp.json, which Cavvy's own check already covers.
 */
export function agentProjectConfig(cwd: string, provider: string, has: (path: string) => boolean = existsSync): string[] {
    return agentCli(provider)?.projectConfig?.(cwd, has) ?? [];
}

/**
 * Whether `cwd`'s local settings count in full there: its own do wherever it's trusted; a worktree made for a session
 * has its main checkout's (localFolderOf), which do only where that checkout is trusted, or the worktree by the user
 * themselves. A file that turns up there later (a pull) isn't taken in a worktree trusted for having had nothing to protect.
 */
export function localTrusted(cwd: string, at = localFolderOf(cwd), text?: string): boolean {
    if (at === cwd || isTrusted(at) || trustedByUser(cwd)) return true;
    // Or it's exactly what the user's own saves wrote there this run (localSaved), as `text` (the copy being read) has it.
    return text !== undefined && madeByUser.get(resolve(at)) === digest(text);
}

/** Main checkouts' places whose local file holds just what the user's own saves wrote this run, from a trusted session worktree: its digest. */
const madeByUser = new Map<string, string>();
const digest = (text: string) => createHash("sha256").update(text).digest("hex");

/**
 * The user saved `cwd`'s local file (settings.ts updateSettings), from `before` (none: the save made it) to `after`. From
 * a trusted worktree made for a session, where it's the main checkout's: what it holds now is theirs (localTrusted),
 * when the save made it or was made over what their saves had written.
 */
export function localSaved(cwd: string, before: string | undefined, after: string) {
    const at = localFolderOf(cwd);
    if (at === cwd || !isTrusted(cwd)) return;
    const key = resolve(at);
    if (before === undefined || madeByUser.get(key) === digest(before)) madeByUser.set(key, digest(after));
}

/** Whether the folder has anything that trust would unlock. `has` says whether a path exists (a commit's tree, for a checkout yet to be made). */
export function projectConfigSummary(cwd: string, has: (path: string) => boolean = existsSync): string[] {
    const found: string[] = [];
    // Each of Cavvy's files where it's read from, by `has` (inProjectDir asks the disk): in Harness's .harness/ when only that has it.
    const own = (name: string, suffix = "") => {
        for (const dir of [".cavvy", LEGACY.dir]) if (has(join(cwd, dir, name))) return found.push(`${dir}/${name}${suffix}`);
    };
    own("settings.json");
    // A worktree Cavvy made for a session reads the main checkout's (localFolderOf): protected as its own while the main
    // checkout isn't trusted. Trusted, what's in it is what the user saved there (as a folder trusted for having
    // nothing to protect has: rules added later come from the user).
    const shared = localFolderOf(cwd);
    const local = shared === cwd ? undefined : paths.localSettings(cwd);
    if (!local) own("settings.local.json");
    // Named from the main checkout's folder (alpha/.cavvy/…): it isn't in the worktree the prompt is for.
    else if (!isTrusted(shared) && existsSync(local)) found.push(relative(dirname(sharedLocal(cwd)?.main ?? shared), local));
    if (has(paths.projectMcp(cwd))) found.push(".mcp.json");
    own("commands", "/");
    own("agents", "/");
    // Agent CLIs that are turned on load their own project configuration only in a folder the user trusted.
    for (const d of AGENT_CLIS) if (readAgentConfig(d.id)) found.push(...agentProjectConfig(cwd, d.id, has));
    // Skills are instructions for the model, read natively from both folders whatever the model (src/agent/skills.ts).
    own("skills", "/");
    if (has(join(cwd, ".claude", "skills"))) found.push(".claude/skills/");
    // Memory files load in a folder with nothing to protect, but their imports stay inside the project
    // until the user trusts it (src/agent/memory.ts): one that imports from outside has something to unlock.
    // Only on disk: `has` for a commit's tree can't read what the files say, so a caller checking
    // a commit reads its memory files itself (committedExternalImports, in src/server/runs.ts).
    if (has === existsSync) found.push(...externalImports(cwd));
    // Someone else's code in a trusted repository (a fork's pull request): the repository's Git hooks can run its
    // files as you commit, so it's asked about even with nothing of the above.
    if (has === existsSync && othersCode(cwd)) found.push("Git hooks");
    return [...new Set(found)];
}
