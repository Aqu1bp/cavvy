// A turn's changes, checked against an oracle that shares none of their code: Git itself.
//
// Each random history is played twice. For real: turns write lines and run Git commands (commits, merges, pulls,
// rebases, branch switches, resets, stashes), and between turns a person edits, commits and pulls by hand. And in a
// shadow copy of the folder made as a turn begins, where the very same Git commands run but the turn writes nothing.
// What differs between the two afterwards is what the turn wrote: in the folder, and on any branch it committed to
// and then left. That, file by file and line by line, is what a turn's changes (the card, Turn N) must say.
//
// The session's (This session, the header's count) is what its turns wrote, as recorded: the turns' truths combined
// in order, here in the test, with `git merge-file` run by the test itself. A file runs from how the first turn that
// wrote it found it to how the last one left it while each began where the one before left it; where something else
// changed the file in between, the earlier turns' change is taken out of the version the later one began from, if Git
// merges that cleanly and putting the change back gives that version again; else the two stay apart, each as
// recorded. Checked on every history besides: a file is listed only if a turn's own truth lists it; a file's mark
// (GitFileDiff.since) is what comparing its last recorded version with the folder's file says; a file's counts are
// the lines its diff draws; and, while nothing but the turns has touched a file they wrote and none has left work on
// a branch, the answer is what a shadow copied as the session began differs from the folder in (what This session
// meant before: what of the session's work the folder has).
//
// Everyone writes whole lines, each one unlike any other, in a part of the file of their own (a few fixed lines apart,
// so Git merges them without conflict): then the lines one version has and the other hasn't are the diff, whatever
// algorithm draws it. Left out on purpose, because they're the turn's own by rule (docs/git.md): a cherry-pick, a
// revert, `git am`, a squash merge. A hard reset is played only in a turn that began with nothing uncommitted: over
// work that wasn't the turn's, throwing it away is the turn's doing, and the shadow would throw it away too. Nor is one
// played once a turn has begun over the person's uncommitted lines: a commit of the session's may hold them since, and
// throwing that away is the session's doing likewise.
//
// One answer other than Git's is right too: a file that is the same when a turn ends as when it began isn't listed for
// that turn, though a hard reset took a line of it out and the turn wrote the same line back. Nothing in the folder or
// in the reflog tells that from a reset that left the files alone (`evened` in the tally).
//
// From seed 10,000 on a history plays more of what Git offers: a turn also commits on a branch of its own and leaves it,
// then merges it, rebases onto it, switches or resets to it; and by hand between turns the person pulls with a rebase,
// switches, merges or rebases onto such a branch. The histories below it are played as they always were.
// From seed 100,000 on the person does more between turns: two to six things, most of them moves of the folder (the
// session's commit merged into another branch by hand, and the folder's branch fast-forwarded to that one).
// From seed 200,000 on the person also works in the turns' own part of a file between turns: a line put in next to
// theirs, a line of that part taken out (theirs or not), a file put back as the last commit has it.
//
// CAVVY_ORACLE_SEEDS=300 bun test ./test/turn-oracle.test.ts   plays more histories of each kind
// (CAVVY_ORACLE_FIRST: from which seed, one kind only; CAVVY_ORACLE_DUMP=<file>: each turn's view, a line each).
import { afterAll, expect, test } from "bun:test";
import { appendFileSync, cpSync, existsSync, mkdirSync, readFileSync, readdirSync, realpathSync, rmSync, statSync, writeFileSync } from "fs";
import { join } from "path";
import { isolate } from "./helpers/isolate";

const iso = isolate();
const { TurnSnapshots } = await import("../src/agent/turn-snapshots");
const { gitArgv, gitEnv } = await import("../src/util/git");
afterAll(() => iso.cleanup());

const SEEDS = Number(process.env.CAVVY_ORACLE_SEEDS ?? 10);
const FIRST = Number(process.env.CAVVY_ORACLE_FIRST ?? 1);
/** Histories from this seed on play more: see `wide` in play(). */
const WIDE_FROM = 10_000;
const BUSY_FROM = 100_000;
const NEAR_FROM = 200_000;
const IDENTITY = ["-c", "maintenance.auto=false", "-c", "core.hooksPath=/dev/null", "-c", "commit.gpgsign=false", "-c", "user.name=Cavvy Test", "-c", "user.email=test@example.invalid", "-c", "advice.detachedHead=false"];

function git(cwd: string, ...args: string[]): { ok: boolean; out: string } {
    const env = gitEnv();
    for (const k of Object.keys(env)) if (k.startsWith("GIT_")) delete env[k];
    const r = Bun.spawnSync(gitArgv([...IDENTITY, ...args]), { cwd, env: { ...env, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null", GIT_EDITOR: "true" }, stdout: "pipe", stderr: "pipe" });
    return { ok: r.exitCode === 0, out: r.stdout.toString() };
}

/** A small seeded generator (mulberry32): a history is its seed. */
function random(seed: number) {
    let a = seed >>> 0;
    const next = () => {
        a = (a + 0x6d2b79f5) >>> 0;
        let t = a;
        t = Math.imul(t ^ (t >>> 15), t | 1);
        t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
        return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
    return { int: (n: number) => Math.floor(next() * n), chance: (p: number) => next() < p, pick: <T>(of: readonly T[]): T => of[Math.floor(next() * of.length)]! };
}

const FILES = ["f1.txt", "f2.txt", "f3.txt"];
/** Whose part of a file: the turns', the three branches kept elsewhere (up, side, other), the person's own hand. */
type Zone = "t" | "u" | "s" | "o" | "h";
const ZONES: Zone[] = ["t", "u", "s", "o", "h"];

function fileBody(name: string): string {
    const lines = [`${name}:top`];
    for (const [i, z] of ZONES.entries()) {
        for (let n = 1; n <= 4; n++) lines.push(`${name}:${z}:${n}`);
        // Fixed lines between two parts, or the file's last line.
        if (i < ZONES.length - 1) for (let n = 1; n <= 3; n++) lines.push(`${name}:after-${z}:${n}`);
    }
    lines.push(`${name}:end`);
    return lines.join("\n") + "\n";
}

const read = (path: string) => (existsSync(path) ? readFileSync(path, "utf-8").split("\n").filter((l, i, all) => i < all.length - 1 || l !== "") : undefined);
const write = (path: string, lines: string[]) => writeFileSync(path, lines.length ? lines.join("\n") + "\n" : "");

/** Where a part's lines are in `lines`: [first, one past the last]. */
function zone(lines: string[], name: string, z: Zone): [number, number] {
    const i = ZONES.indexOf(z);
    const from = i === 0 ? lines.indexOf(`${name}:top`) + 1 : lines.indexOf(`${name}:after-${ZONES[i - 1]}:3`) + 1;
    const to = i === ZONES.length - 1 ? lines.indexOf(`${name}:end`) : lines.indexOf(`${name}:after-${z}:1`);
    if (from <= 0 || to < from) throw new Error(`${name}: part ${z} not found`);
    return [from, to];
}

/** A change to one part of a file, by position: the same in every copy that has that part alike. */
type Edit = { file: string; zone: Zone; at: number; line?: string };
function edit(dir: string, e: Edit) {
    const path = join(dir, e.file);
    const lines = read(path);
    if (!lines) return;
    const [from, to] = zone(lines, e.file, e.zone);
    const at = from + Math.min(e.at, to - from - (e.line === undefined ? 1 : 0));
    if (e.line !== undefined) lines.splice(at, 0, e.line);
    else if (to > from) lines.splice(at, 1);
    write(path, lines);
}

/** The folder's files (not Git's own), each one's lines. */
function folder(dir: string): Map<string, string[]> {
    const out = new Map<string, string[]>();
    const walk = (rel: string) => {
        for (const name of readdirSync(join(dir, rel))) {
            if (name === ".git") continue;
            const at = rel ? `${rel}/${name}` : name;
            if (statSync(join(dir, at)).isDirectory()) walk(at);
            else out.set(at, read(join(dir, at))!);
        }
    };
    walk("");
    return out;
}

/** What `real` has that `shadow` hasn't, and the reverse, per file: [path, lines added, lines removed], by path. */
function written(shadow: string, real: string): [string, number, number][] {
    const a = folder(shadow), b = folder(real);
    const out: [string, number, number][] = [];
    for (const path of new Set([...a.keys(), ...b.keys()])) {
        const was = new Set(a.get(path) ?? []), now = new Set(b.get(path) ?? []);
        const added = [...now].filter((l) => !was.has(l)).length, removed = [...was].filter((l) => !now.has(l)).length;
        if (added || removed || a.has(path) !== b.has(path)) out.push([path, added, removed]);
    }
    return out.sort((x, y) => (x[0] < y[0] ? -1 : 1));
}

/** A version of a file, as text: its lines; none where there's no such file. */
type Text = string | undefined;
const linesOf = (t: Text) => (t === undefined ? [] : t.split("\n").filter((l, i, all) => i < all.length - 1 || l !== ""));
/** Lines `now` has that `old` hasn't, and the reverse: every line is unlike any other, so that is the diff. */
function count(old: Text, now: Text): [number, number] {
    const was = new Set(linesOf(old)), is = new Set(linesOf(now));
    return [[...is].filter((l) => !was.has(l)).length, [...was].filter((l) => !is.has(l)).length];
}
/** A folder's files as text, by path. */
function texts(dir: string): Map<string, string> {
    const out = new Map<string, string>();
    const walk = (rel: string) => {
        for (const name of readdirSync(join(dir, rel))) {
            if (name === ".git") continue;
            const at = rel ? `${rel}/${name}` : name;
            if (statSync(join(dir, at)).isDirectory()) walk(at);
            else out.set(at, readFileSync(join(dir, at), "utf-8"));
        }
    };
    walk("");
    return out;
}

let merges = 0;
/** `git merge-file -p current base other`, run here: its answer, or undefined on a conflict. A file that isn't there is an empty one. */
/** Whether `there` has the change from `old` to `now` still, by a count of each line. */
function holds(old: Text, now: Text, there: Text): boolean {
    if (there === now) return true;
    const counted = (text: Text) => {
        const by = new Map<string, number>();
        if (text) for (const line of text.replace(/\n$/, "").split("\n")) by.set(line, (by.get(line) ?? 0) + 1);
        return by;
    };
    const a = counted(old), b = counted(now), c = counted(there);
    return [...new Set([...a.keys(), ...b.keys()])].every((line) => {
        const was = a.get(line) ?? 0, is = b.get(line) ?? 0, has = c.get(line) ?? 0;
        return is > was ? has >= is : is < was ? has <= is : true;
    });
}

function mergeFile(current: Text, base: Text, other: Text): string | undefined {
    const dir = join(realpathSync(iso.home), `merge-${++merges}`);
    mkdirSync(dir, { recursive: true });
    for (const [name, text] of [["current", current], ["base", base], ["other", other]] as const) writeFileSync(join(dir, name), text ?? "");
    const r = Bun.spawnSync(["git", "merge-file", "-p", "current", "base", "other"], { cwd: dir, env: { PATH: process.env.PATH ?? "", GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null" }, stdout: "pipe", stderr: "ignore" });
    rmSync(dir, { recursive: true, force: true });
    return r.exitCode === 0 ? r.stdout.toString() : undefined;
}

/** A change to a file as a turn's truth has it, and the session's truth as its turns' are combined: the pieces of each file. */
interface Wrote { old: Text; now: Text; turns: number[]; left?: boolean }
/**
 * A file's mark against the folder's file (`there`; `has`: there is one), as the app says it. `lefts`: its pieces left
 * on branches; `last`: its last piece, which the session's view (`all`) goes by where none is left, or the folder
 * holds each one that is: compared exactly, or, where the folder's file is one of those commits' as it is, by
 * whether it has that piece's lines.
 */
function markOf(lefts: { old: Text; now: Text }[], last: { old: Text; now: Text; left?: boolean } | undefined, has: boolean, there: Text, all: boolean): "changed" | "gone" | undefined {
    const since = (now: Text) => (!has ? (now === undefined ? undefined : "gone") : now !== there ? "changed" : undefined);
    if (!lefts.length) return all && last ? since(last.now) : undefined;
    let held = false, same = false;
    for (const l of lefts) {
        const s = since(l.now);
        if (!s) same = true;
        // Apart while the folder's file hasn't every line of it.
        else if (s === "changed" && holds(l.old, l.now, there)) held = true;
        else return s;
    }
    if (!all || !last || (!held && !same)) return undefined;
    if (same) return last.left || holds(last.old, last.now, there) ? undefined : "changed";
    return since(last.now);
}
class Recorded {
    private files = new Map<string, { done: Wrote[]; cur: Wrote; apart?: true }>();
    /** The next turn's change to a file, joined to what the turns before did to it where that can be done exactly. */
    /** `left`: committed on a branch the folder then left. */
    add(turn: number, path: string, old: Text, now: Text, left = false) {
        const st = this.files.get(path);
        if (!st) return void this.files.set(path, { done: [], cur: { old, now, turns: [turn], left } });
        const cur = st.cur;
        // A turn's own two are in two places: apart by where they are.
        const same = cur.turns.includes(turn);
        if (!same) {
            const turns = [...cur.turns, turn];
            if (cur.now === old) return void (st.cur = { old: cur.old, now, turns, left });
            const without = mergeFile(cur.old, cur.now, old);
            if (without !== undefined && mergeFile(without, cur.old, cur.now) === (old ?? "")) return void (st.cur = { old: cur.old === undefined && without === "" ? undefined : without, now, turns, left });
        }
        // Apart from another turn's change, not from the same turn's on a branch it left.
        if (!same) st.apart = true;
        st.done.push(cur);
        st.cur = { old, now, turns: [turn], left };
    }
    has(path: string) {
        return this.files.has(path);
    }
    /**
     * As the view lists them: [path, added, removed], how many pieces, and the versions the folder is held to (`last`):
     * those of work left on branches that are still apart (each one), else the last one recorded.
     */
    listed(): { path: string; added: number; removed: number; pieces: number; apart: boolean; lefts: Wrote[]; last: Wrote }[] {
        const out: ReturnType<Recorded["listed"]> = [];
        for (const [path, st] of this.files) {
            const pieces = [...st.done, st.cur].filter((p) => p.old !== p.now);
            if (!pieces.length) continue;
            const counts = pieces.map((p) => count(p.old, p.now));
            out.push({ path, added: counts.reduce((n, c) => n + c[0], 0), removed: counts.reduce((n, c) => n + c[1], 0), pieces: pieces.length, apart: !!st.apart && pieces.length > 1, lefts: pieces.filter((p) => p.left), last: pieces.at(-1)! });
        }
        return out.sort((x, y) => (x.path < y.path ? -1 : 1));
    }
}

interface Copy {
    dir: string;
    /** A turn's own commits on top of one another at HEAD: what a reset by one undoes. */
    real: boolean;
}

/** One history. What went wrong, if anything; and what it took. */
async function play(seed: number): Promise<{ failures: string[]; turns: number; hedged: number; evened: number; stopped?: string; log: string[] }> {
    const r = random(seed);
    const base = join(realpathSync(iso.home), `oracle-${seed}`);
    const ext = join(base, "ext"), real = join(base, "real"), log: string[] = [];
    let unique = 0;
    const fresh = (who: string) => `${who}:${++unique}`;
    mkdirSync(ext, { recursive: true });
    git(ext, "init", "-q", "-b", "main");
    for (const f of FILES) writeFileSync(join(ext, f), fileBody(f));
    git(ext, "add", "-A");
    git(ext, "commit", "-q", "-m", "Base");
    // Elsewhere: three branches, each changing its own part of the files and adding a file.
    const elsewhere = (branch: string, z: Zone) => {
        git(ext, "switch", "-q", branch);
        for (const f of FILES) if (r.chance(0.7)) edit(ext, { file: f, zone: z, at: r.int(4), ...(r.chance(0.75) ? { line: fresh(branch) } : {}) });
        if (!existsSync(join(ext, `${branch}.txt`))) writeFileSync(join(ext, `${branch}.txt`), `${fresh(branch)}\n${fresh(branch)}\n`);
        git(ext, "add", "-A");
        git(ext, "commit", "-q", "--allow-empty", "-m", `More on ${branch}`);
        git(ext, "switch", "-q", "main");
    };
    for (const [b, z] of [["up", "u"], ["side", "s"], ["other", "o"]] as const) {
        git(ext, "branch", b);
        elsewhere(b, z);
    }
    git(base, "clone", "-q", ext, real);

    const session: Copy = { dir: join(base, "session"), real: false };
    const mine: Copy = { dir: real, real: true };
    const copy = (to: string) => {
        cpSync(real, to, { recursive: true });
        git(to, "update-index", "-q", "--refresh");
    };
    copy(session.dir);
    const snapshots = new TurnSnapshots(join(base, "history"), real);
    const failures: string[] = [];
    let hedged = 0, evened = 0, stopped: string | undefined, checked = 0;

    /** The same Git commands in every copy; a copy where they end otherwise has left the others' history. */
    const each = (copies: Copy[], what: string, run: (c: Copy) => boolean) => {
        log.push(what);
        const results = copies.map(run);
        if (results.some((x) => x !== results[0])) stopped ??= `"${what}" ended differently in the copies (${results.join(", ")})`;
        return results[0]!;
    };
    const dirty = (dir: string, untracked = false) => git(dir, "status", "--porcelain", ...(untracked ? [] : ["--untracked-files=no"])).out.trim() !== "";
    /** Over a folder with nothing uncommitted, as Git asks for most of these: set aside, then put back. */
    const clean = (c: Copy, run: () => boolean): boolean => {
        const stashed = dirty(c.dir) && git(c.dir, "stash", "-q").ok;
        const ok = run();
        if (stashed && !git(c.dir, "stash", "pop", "-q").ok) stopped ??= "a stash couldn't be put back";
        return ok;
    };
    const undo = (c: Copy) => {
        git(c.dir, "merge", "--abort");
        git(c.dir, "rebase", "--abort");
    };
    const moved = (c: Copy, ...args: string[]) => clean(c, () => {
        git(c.dir, "fetch", "-q", "origin");
        const ok = git(c.dir, ...args).ok;
        if (!ok) undo(c);
        return ok;
    });

    const turns = 2 + r.int(3);
    /** By hand and not committed yet; a turn has begun over such lines. */
    let pending = false, taken = false;
    // From seed 10,000 on, the branches the turns made are merged, rebased onto, reset to and switched to as well, by
    // the turns and by hand between them, and a pull by hand may rebase. Histories below it are played as they were.
    const wide = seed >= WIDE_FROM, busy = seed >= BUSY_FROM, near = seed >= NEAR_FROM;
    const feats: string[] = [];
    const local = () => r.pick(["main", "other", ...feats, ...feats]);
    /** The session's truth: its turns' truths, combined as they come. */
    const recorded = new Recorded();
    /**
     * While nothing but the turns has touched a file they wrote, and no turn has left work on a branch: the session's
     * shadow still tells what the turns wrote, and the session's answer must be that too.
     */
    let untouched = true;
    /**
     * Every file a turn wrote in, one it left as it began too: a line it committed and then took out without
     * committing that is still in its commit, and is in the folder again once what was uncommitted is lost (a switch
     * by hand through a branch without the line). The folder then no longer says what the turns did.
     */
    const wroteIn = new Set<string>();
    /** The session's shadow is played along while it can be: not once the person has worked in the turns' part of a file, which it hasn't alike. */
    let shadowed = true;
    let endedTexts = new Map<string, string>();
    const tips = () => new Map(git(real, "for-each-ref", "--format=%(refname:short) %(objectname)", "refs/heads").out.trim().split("\n").filter(Boolean).map((l) => l.split(" ") as [string, string]));
    for (let turn = 1; turn <= turns && !stopped; turn++) {
        // Between turns, by hand: in the real folder and the session's shadow alike.
        if (turn > 1) {
            for (let n = busy ? 2 + r.int(5) : r.int(3); n > 0 && !stopped; n--) {
                const what = r.pick(["edit", "edit", "commit", "pull", "upstream", ...(wide ? (["pull rebase", "switch", "switch", "merge local", "rebase local"] as const) : []), ...(busy ? (["commit", "switch", "switch", "merge local", "merge local", "merge local"] as const) : []), ...(near ? (["beside", "beside", "beside", "cut", "cut", "discard", "discard"] as const) : [])] as const);
                const both = shadowed ? [mine, session] : [mine];
                if (what === "edit") {
                    const e: Edit = { file: r.pick(FILES), zone: "h", at: r.int(5), ...(r.chance(0.7) ? { line: fresh("hand") } : {}) };
                    log.push(`by hand: ${JSON.stringify(e)}`);
                    for (const c of both) edit(c.dir, e);
                    pending = true;
                } else if (what === "beside" || what === "cut") {
                    // In the turns' own part of a file: a line of the person's among theirs, or one of that part's lines gone.
                    const e: Edit = { file: r.pick(FILES), zone: "t", at: r.int(8), ...(what === "beside" ? { line: fresh("hand") } : {}) };
                    log.push(`by hand: ${JSON.stringify(e)}`);
                    edit(real, e);
                    shadowed = false;
                    pending = true;
                } else if (what === "discard") {
                    // A file put back as the last commit has it: what was uncommitted in it, the turns' and the person's, is gone.
                    const f = r.pick(FILES);
                    log.push(`by hand: git checkout HEAD -- ${f}`);
                    git(real, "checkout", "-q", "HEAD", "--", f);
                    shadowed = false;
                } else if (what === "commit") pending = !each(both, "by hand: commit", (c) => git(c.dir, "add", "-A").ok && git(c.dir, "commit", "-q", "--allow-empty", "-m", "By hand").ok);
                else if (what === "pull") each(both, "by hand: pull", (c) => moved(c, "pull", "-q", "--no-edit", "--no-rebase", "origin", "up"));
                else if (what === "pull rebase") each(both, "by hand: pull --rebase", (c) => moved(c, "pull", "-q", "--rebase", "origin", "up"));
                else if (what === "switch" || what === "merge local" || what === "rebase local") {
                    const to = local();
                    const args = what === "switch" ? ["switch", "-q", to] : what === "merge local" ? ["merge", "-q", "--no-edit", ...(r.chance(0.3) ? ["--no-ff"] : []), to] : ["rebase", "-q", to];
                    each(both, `by hand: git ${args.join(" ")}`, (c) => moved(c, ...args));
                } else {
                    log.push("elsewhere: more on up");
                    elsewhere("up", "u");
                }
            }
        }
        if (stopped) break;
        const cleanStart = !dirty(real, true);
        taken ||= pending;
        const shadow: Copy = { dir: join(base, `turn-${turn}`), real: false };
        copy(shadow.dir);
        const began = folder(real);
        // Something else changed a file the turns wrote, since the last one ended.
        const beganTexts = texts(real);
        for (const path of new Set([...endedTexts.keys(), ...beganTexts.keys()])) if ((recorded.has(path) || wroteIn.has(path)) && endedTexts.get(path) !== beganTexts.get(path)) untouched = false;
        const tipsBefore = tips();
        const movesBefore = git(real, "reflog", "show", "--format=%H", "HEAD").out.split("\n").filter(Boolean).length;
        const all = shadowed ? [mine, shadow, session] : [mine, shadow];
        await snapshots.begin(turn, `turn ${turn}`);
        log.push(`--- turn ${turn}${cleanStart ? " (nothing uncommitted)" : ""}`);
        let own = 0, branches = 0;
        /** The turn's commits it amended, each to what it became. */
        const amended = new Map<string, string>();
        for (let n = 3 + r.int(6); n > 0 && !stopped; n--) {
            const what = r.pick(["write", "write", "write", "write", "new file", "commit", "commit", "amend", "merge", "merge", "pull", "rebase", "branch", "switch", "soft", "mixed", "hard", "hard to", "upstream", "append", ...(wide ? (["aside", "aside", "merge local", "merge local", "rebase local", "switch local", "switch local", "hard to local"] as const) : [])] as const);
            if (what === "write") {
                const e: Edit = { file: r.pick(FILES), zone: "t", at: r.int(6), ...(r.chance(0.7) ? { line: fresh(`turn${turn}`) } : {}) };
                log.push(`write: ${JSON.stringify(e)}`);
                wroteIn.add(e.file);
                edit(real, e);
            } else if (what === "new file") {
                const name = `new-${++unique}.txt`;
                log.push(`write: ${name}`);
                wroteIn.add(name);
                writeFileSync(join(real, name), `${fresh(`turn${turn}`)}\n${fresh(`turn${turn}`)}\n`);
            } else if (what === "append") {
                // A file that came in from elsewhere, which nobody changes after: a line at its end.
                const name = r.pick(["up.txt", "side.txt", "other.txt"]);
                const lines = read(join(real, name));
                if (!lines) continue;
                log.push(`write: a line at the end of ${name}`);
                wroteIn.add(name);
                write(join(real, name), [...lines, fresh(`turn${turn}`)]);
            } else if (what === "commit") {
                if (each(all, "git add -A && git commit", (c) => git(c.dir, "add", "-A").ok && git(c.dir, "commit", "-q", "--allow-empty", "-m", `Turn ${turn}`).ok)) own++;
            } else if (what === "amend") {
                if (own) {
                    const was = git(real, "rev-parse", "HEAD").out.trim();
                    each(all, "git add -A && git commit --amend", (c) => git(c.dir, "add", "-A").ok && git(c.dir, "commit", "-q", "--amend", "--no-edit", "--allow-empty").ok);
                    // (The same commit again where nothing changed and the clock's second hasn't: then there's one.)
                    const is = git(real, "rev-parse", "HEAD").out.trim();
                    if (is !== was) amended.set(was, is);
                }
            } else if (what === "merge") {
                const args = ["merge", "-q", "--no-edit", ...(r.chance(0.4) ? ["--no-ff"] : []), r.pick(["origin/up", "origin/side"])];
                each(all, `git ${args.join(" ")}`, (c) => moved(c, ...args));
                own = 0;
            } else if (what === "pull") {
                const args = ["pull", "-q", "--no-edit", r.pick(["--no-rebase", "--rebase", "--ff-only"]), "origin", "up"];
                each(all, `git ${args.join(" ")}`, (c) => moved(c, ...args));
                own = 0;
            } else if (what === "rebase") {
                each(all, "git rebase origin/up", (c) => moved(c, "rebase", "-q", "origin/up"));
                own = 0;
            } else if (what === "branch") {
                const name = `feat-${turn}-${++branches}`;
                if (each(all, `git switch -c ${name}`, (c) => git(c.dir, "switch", "-q", "-c", name).ok)) feats.push(name);
            } else if (what === "aside") {
                // Work committed on a branch of its own and left there: for a merge, a rebase or a switch to find later.
                const name = `feat-${turn}-${++branches}`;
                if (!each(all, `git switch -c ${name}`, (c) => git(c.dir, "switch", "-q", "-c", name).ok)) continue;
                feats.push(name);
                const e: Edit = { file: r.pick(FILES), zone: "t", at: r.int(6), line: fresh(`turn${turn}`) };
                log.push(`write: ${JSON.stringify(e)}`);
                wroteIn.add(e.file);
                edit(real, e);
                each(all, "git add -A && git commit", (c) => git(c.dir, "add", "-A").ok && git(c.dir, "commit", "-q", "--allow-empty", "-m", `Turn ${turn}, aside`).ok);
                each(all, "git switch -", (c) => moved(c, "switch", "-q", "-"));
                own = 0;
            } else if (what === "merge local" || what === "rebase local" || what === "switch local") {
                const to = local();
                const args = what === "switch local" ? ["switch", "-q", to] : what === "merge local" ? ["merge", "-q", "--no-edit", ...(r.chance(0.3) ? ["--no-ff"] : []), to] : ["rebase", "-q", to];
                each(all, `git ${args.join(" ")}`, (c) => moved(c, ...args));
                own = 0;
            } else if (what === "hard to local") {
                if (cleanStart && !taken) {
                    const to = local();
                    each(all, `git reset --hard ${to}`, (c) => git(c.dir, "reset", "-q", "--hard", to).ok);
                    own = 0;
                }
            } else if (what === "switch") {
                const to = r.pick(["main", "other", "main"]);
                each(all, `git switch ${to}`, (c) => moved(c, "switch", "-q", to));
                own = 0;
            } else if (what === "soft" || what === "mixed") {
                if (own) {
                    each(all, `git reset --${what} HEAD~1`, (c) => git(c.dir, "reset", "-q", `--${what}`, "HEAD~1").ok);
                    own--;
                }
            } else if (what === "hard") {
                if (own && cleanStart && !taken) {
                    each(all, "git reset --hard HEAD~1", (c) => git(c.dir, "reset", "-q", "--hard", "HEAD~1").ok);
                    own--;
                }
            } else if (what === "hard to") {
                if (cleanStart && !taken) {
                    each(all, "git reset --hard origin/up", (c) => git(c.dir, "fetch", "-q", "origin").ok && git(c.dir, "reset", "-q", "--hard", "origin/up").ok);
                    own = 0;
                }
            } else {
                log.push("elsewhere: more on up");
                elsewhere("up", "u");
            }
        }
        await snapshots.end();
        if (stopped) break;
        checked++;
        type View = Awaited<ReturnType<typeof snapshots.changes>>;
        const said = (v: View) => v.files.map((f): [string, number, number] => [f.path, f.added, f.removed]).sort((x, y) => (x[0] < y[0] ? -1 : 1));
        const unsure = (v: View) => !!v.incomplete || (v.notes ?? []).some((n) => /^May include/.test(n));
        // The lines it shows, to tell whose they are: each says who wrote it.
        const drawn = (v: View) => v.files.flatMap((f) => f.hunks.flatMap((h) => h.lines.filter((l) => l.t !== "ctx").map((l) => `${l.t === "add" ? "+" : "-"}${f.path}: ${l.text}`)));
        const fail = (name: string, what: string, v: View) => failures.push(`seed ${seed}, ${name}: ${what}${v.setAside ? ` (${v.setAside})` : ""}${v.notes?.length ? ` (${v.notes.join(" ")})` : ""} ${JSON.stringify(drawn(v))}`);
        /** A file's counts are the lines its diff draws; and its pieces' counts add up to them. */
        const counted = (name: string, v: View) => {
            for (const f of v.files) {
                if (f.deferred || f.truncated) continue;
                const lines = f.hunks.flatMap((h) => h.lines);
                const add = lines.filter((l) => l.t === "add").length, del = lines.filter((l) => l.t === "del").length;
                if (add !== f.added || del !== f.removed) fail(name, `${f.path} counts +${f.added} −${f.removed}, draws +${add} −${del}`, v);
                if (f.pieces && (f.pieces.reduce((n, p) => n + p.added, 0) !== f.added || f.pieces.reduce((n, p) => n + p.removed, 0) !== f.removed || f.pieces.reduce((n, p) => n + p.hunks, 0) !== f.hunks.length)) fail(name, `${f.path}'s pieces don't add up to it`, v);
            }
        };
        const ended = folder(real);
        endedTexts = texts(real);
        const shadowTexts = texts(shadow.dir);
        const head = git(real, "rev-parse", "HEAD").out.trim();

        // What the turn wrote. On a branch it committed to and left: each branch whose tip it moved, that isn't where
        // the folder ended and that no other such branch has. As the shadow's same branch has the file
        // (the commit as it would be had the turn written nothing), and as the real one has it.
        const view = await snapshots.changes({ scope: "turn", turnId: turn });
        const now = tips();
        const moved_ = [...now].filter(([b, tip]) => tipsBefore.get(b) !== tip && tip !== head);
        // In the order the turn last switched or reset away from each, as the view lists them: a later turn's change
        // joins the last one. (Not a rebase that passed through it.)
        const moves = git(real, "reflog", "show", "--format=%H %gs", "HEAD").out.split("\n").filter(Boolean).reverse().map((l) => [l.slice(0, l.indexOf(" ")), l.slice(l.indexOf(" ") + 1)] as const);
        const path_ = moves.slice(Math.max(0, movesBefore - 1));
        const leftAt = (tip: string) => path_.findLastIndex(([to, why], i) => i > 0 && path_[i - 1]![0] === tip && to !== tip && /^(?:checkout|reset): /.test(why));
        const left = moved_.filter(([b, tip]) => !moved_.some(([other, top]) => top === tip && other < b)).sort(([, x], [, y]) => leftAt(x) - leftAt(y));
        /**
         * The other such branches with this one's commit under theirs: what they have of its work as well, they say.
         * A commit the turn amended is under its amendment, and so under what was made on that: a branch left at the
         * commit before it was amended has the same work, in a commit of its own.
         */
        const under = (tip: string, top: string) => {
            for (let x: string | undefined = tip, n = 0; x && n < 64; x = amended.get(x), n++) if (git(real, "merge-base", "--is-ancestor", x, top).ok) return true;
            return false;
        };
        const over = new Map(left.map(([b, tip]) => [b, left.filter(([other, top]) => other !== b && top !== tip && under(tip, top)).map(([other]) => other)]));
        const trees = new Map<string, Map<string, string>>();
        const tree = (branch: string) => trees.get(branch) ?? trees.set(branch, at(real, branch)).get(branch)!;
        const at = (dir: string, branch: string) => new Map(git(dir, "ls-tree", "-r", "--name-only", branch).out.split("\n").filter(Boolean).map((path) => [path, git(dir, "show", `${branch}:${path}`).out] as const));
        const pieces = new Map<string, { old: Text; now: Text; left: boolean }[]>();
        const piece = (path: string, old: Text, text: Text, left = false) => pieces.set(path, [...(pieces.get(path) ?? []), { old, now: text, left }]);
        const onBranch = new Map<string, { old: Text; now: Text }[]>();
        const leftOn = new Set<string>();
        let inHead: Map<string, string> | undefined;
        for (const [branch, tip] of left) {
            const is = at(real, branch), was = at(shadow.dir, branch);
            // Not what the commit the folder ended on has too: what the turn wrote in the commit both have (where the
            // two parted) is in the folder. That, as the shadow's same commit and the real one differ, is put onto the
            // shadow's branch: from there to the real branch is what was left.
            // (The very commit where the shadow has it, one from before the turn: the shadow's own two may be one commit,
            // where it made the same commit twice within a second.)
            const parted = git(real, "merge-base", tip, head).out.trim(), partedShadow = parted && git(shadow.dir, "cat-file", "-e", `${parted}^{commit}`).ok ? parted : git(shadow.dir, "merge-base", branch, "HEAD").out.trim();
            const both = parted && partedShadow ? { is: at(real, parted), was: at(shadow.dir, partedShadow) } : undefined;
            for (const path of new Set([...was.keys(), ...is.keys()])) {
                // Only where the commit the folder ended on still has that work: a later commit there may have taken it
                // out again, and then the branch has it and the folder hasn't. It has it where every line that work put
                // in is there as often, and no more of a line it took out.
                const shared = !!both && both.was.get(path) !== both.is.get(path);
                const whole = shared && holds(both!.was.get(path), both!.is.get(path), (inHead ??= at(real, head)).get(path));
                const put = whole ? mergeFile(was.get(path), both!.was.get(path), both!.is.get(path)) : undefined;
                const old = put === undefined || (put === "" && !was.has(path) && !both!.is.has(path)) ? was.get(path) : put;
                if (old === is.get(path)) continue;
                if (over.get(branch)!.some((other) => holds(old, is.get(path), tree(other).get(path)))) continue;
                // The very change the folder shows for the file is said once, there.
                if (old === shadowTexts.get(path) && is.get(path) === endedTexts.get(path) && JSON.stringify(began.get(path)) !== JSON.stringify(ended.get(path))) continue;
                piece(path, old, is.get(path), true);
                onBranch.set(path, [...(onBranch.get(path) ?? []), { old, now: is.get(path) }]);
                leftOn.add(branch);
            }
        }
        // In the folder: not a file that ends as it began, where the view doesn't list it in the folder.
        const inFolder = (path: string) => view.files.some((f) => f.path === path && (!f.pieces || f.pieces.some((p) => p.label === "In the folder")));
        for (const path of new Set([...shadowTexts.keys(), ...endedTexts.keys()])) {
            if (shadowTexts.get(path) === endedTexts.get(path)) continue;
            if (!inFolder(path) && JSON.stringify(began.get(path)) === JSON.stringify(ended.get(path))) {
                evened++;
                // Not Git's answer, knowingly: the session's shadow no longer says what the turns' answers add up to.
                untouched = false;
                continue;
            }
            piece(path, shadowTexts.get(path), endedTexts.get(path));
        }
        const wrote = [...pieces].map(([path, ps]): [string, number, number] => [path, ps.reduce((n, x) => n + count(x.old, x.now)[0], 0), ps.reduce((n, x) => n + count(x.old, x.now)[1], 0)]).sort((x, y) => (x[0] < y[0] ? -1 : 1));
        if (process.env.CAVVY_ORACLE_DUMP) appendFileSync(process.env.CAVVY_ORACLE_DUMP, JSON.stringify({ seed, turn, files: said(view), lines: drawn(view), setAside: view.setAside, notes: view.notes, incomplete: !!view.incomplete, ...(leftOn.size ? { left: [...leftOn] } : {}) }) + "\n");
        counted(`turn ${turn}`, view);
        if (JSON.stringify(wrote) !== JSON.stringify(said(view))) {
            // Where it can't tell and says so, the files are shown whole: not a wrong number without a word.
            if (unsure(view)) hedged++;
            else fail(`turn ${turn}`, `wrote ${JSON.stringify(wrote)}, shown ${JSON.stringify(said(view))}`, view);
        } else {
            // Work left on a branch is marked while the folder hasn't the file as it was committed; nothing else on a turn's view is.
            for (const f of view.files) {
                // (Left on several branches: while the folder hasn't it as any one of them has it.)
                const want = markOf(onBranch.get(f.path) ?? [], undefined, endedTexts.has(f.path), endedTexts.get(f.path), false);
                if (f.since !== want) fail(`turn ${turn}`, `${f.path} marked ${f.since}, should be ${want}`, view);
            }
        }
        if (leftOn.size) untouched = false;
        // A command of the turn's (a switch, a merge) changed a file the turns before wrote: the folder no longer says what they did.
        for (const path of new Set([...beganTexts.keys(), ...shadowTexts.keys()])) if ((recorded.has(path) || wroteIn.has(path)) && beganTexts.get(path) !== shadowTexts.get(path)) untouched = false;

        // What the session wrote: its turns' truths, combined. (A turn told wrong, or hedged, would put it out too.)
        for (const [path, ps] of pieces) for (const x of ps) recorded.add(turn, path, x.old, x.now, x.left);
        const whole = await snapshots.changes({ scope: "session" });
        const name = `the session after turn ${turn}`;
        counted(name, whole);
        const want = recorded.listed();
        const wanted = JSON.stringify(want.map((f) => [f.path, f.added, f.removed]));
        if (unsure(whole)) hedged++;
        else if (wanted !== JSON.stringify(said(whole))) fail(name, `recorded ${wanted}, shown ${JSON.stringify(said(whole))}`, whole);
        else {
            for (const f of whole.files) {
                const w = want.find((x) => x.path === f.path)!;
                // Apart where they couldn't be joined, and said to be.
                if ((f.pieces?.length ?? 1) !== w.pieces && !(w.pieces === 1 && f.pieces?.length === 1)) fail(name, `${f.path} in ${f.pieces?.length ?? 1} pieces, recorded in ${w.pieces}`, whole);
                if (!!f.between !== w.apart) fail(name, `${f.path} ${f.between ? "said" : "not said"} to be changed between turns`, whole);
                // The mark: the last version recorded against the folder's file, compared here.
                const mark = markOf(w.lefts, w.last, endedTexts.has(f.path), endedTexts.get(f.path), true);
                if (f.since !== mark) fail(name, `${f.path} marked ${f.since}, should be ${mark}`, whole);
            }
        }
        // Only what a turn's own truth lists. (A turn's answer that can't tell, and says so, shows a file whole: the
        // session has it from there, with what the turn said.)
        if (!unsure(whole)) for (const f of whole.files) if (!recorded.has(f.path)) fail(name, `${f.path} listed, which no turn wrote`, whole);
        // And what it meant before, while that's the same thing.
        if (untouched && shadowed && !unsure(whole)) {
            const before = JSON.stringify(written(session.dir, real));
            if (before !== wanted) failures.push(`seed ${seed}, ${name}: nothing else touched the turns' files, yet the folder has ${before} of them and they recorded ${wanted}`);
        }
        rmSync(shadow.dir, { recursive: true, force: true });
        // CAVVY_ORACLE_LOG=1: with a history told wrong, where HEAD went in it.
        if (failures.length && process.env.CAVVY_ORACLE_LOG) log.push(...git(real, "reflog", "-60", "--format=%h %gs").out.trim().split("\n").reverse().map((l) => `reflog: ${l}`));
        if (failures.length) break;
    }
    if (!failures.length) rmSync(base, { recursive: true, force: true });
    return { failures, turns: checked, hedged, evened, stopped, log };
}

test(`what the turns wrote, by Git's own account: ${SEEDS} random histories`, async () => {
    const failures: string[] = [];
    let turns = 0, hedged = 0, evened = 0, stopped = 0, failed = 0;
    for (let seed = FIRST; seed < FIRST + SEEDS; seed++) {
        const played = await play(seed);
        turns += played.turns;
        hedged += played.hedged;
        evened += played.evened;
        if (played.stopped) stopped++;
        if (process.env.CAVVY_ORACLE_LOG) console.log(`seed ${seed}${played.stopped ? `, cut short: ${played.stopped}` : ""}\n${played.log.map((l) => `    ${l}`).join("\n")}`);
        if (played.failures.length) failures.push(...played.failures, ...(failed++ < 3 ? played.log.map((l) => `    ${l}`) : []));
    }
    console.log(`turn-oracle: ${SEEDS} histories from seed ${FIRST}: ${turns} turns checked, ${hedged} answers hedged with a note, ${evened} files that ended as they began, ${stopped} histories cut short (Git ended differently in a copy)`);
    expect(failures).toEqual([]);
    // Nearly every history is played to its end and answered outright: else the test says little.
    expect(turns).toBeGreaterThan(SEEDS);
}, 60_000 + SEEDS * 20_000);

// Histories a wider run once found wrong, each for a different reason: work from before the turn that one of its
// commits took and a switch left behind; a commit by hand between turns that holds the session's lines, made before or
// after an edit by hand; its commits rebased, or merged over while something was uncommitted, then switched away from;
// a reset followed by the same merge again, or of a rebased commit made by hand; a rebase that only makes a line of
// its history, or that moves another branch's commits with its own; a pull by hand over a commit by hand. From 10,000:
// lines uncommitted before the turn that it took out before committing and leaving; a switch by hand to a branch with
// the session's commits next to lines of its own; a rebase by hand, then a switch by hand; the way back to where the
// turn began after a commit took what was uncommitted there; commits moved onto an empty commit of the turn's; a
// rebase that drops commits the branch had copies of; two of the session's branches merged by hand, their lines side
// by side; a rebase onto the turn's own branch after a reset; the session's branch merged where its commit had taken
// lines not yet committed.
const WIDE = Number(process.env.CAVVY_ORACLE_SEEDS ?? 10);
test.skipIf(process.env.CAVVY_ORACLE_FIRST !== undefined).each([
    [WIDE_FROM, "with the branches the turns made merged, rebased onto and switched to"],
    [BUSY_FROM, "with more done by hand between turns"],
    [NEAR_FROM, "with the person working in the turns' own lines between turns"],
] as const)(`the same from seed %d, %s: ${WIDE} random histories`, async (from) => {
    const failures: string[] = [];
    let turns = 0, hedged = 0, evened = 0, stopped = 0, failed = 0;
    for (let seed = from + 1; seed <= from + WIDE; seed++) {
        const played = await play(seed);
        turns += played.turns;
        hedged += played.hedged;
        evened += played.evened;
        if (played.stopped) stopped++;
        if (played.failures.length) failures.push(...played.failures, ...(failed++ < 3 ? played.log.map((l) => `    ${l}`) : []));
    }
    console.log(`turn-oracle: ${WIDE} histories from seed ${from + 1}: ${turns} turns checked, ${hedged} answers hedged with a note, ${evened} files that ended as they began, ${stopped} histories cut short (Git ended differently in a copy)`);
    expect(failures).toEqual([]);
    expect(turns).toBeGreaterThan(WIDE);
}, 60_000 + WIDE * 20_000);

const ONCE_WRONG = [64, 109, 111, 119, 121, 125, 159, 204, 249, 287, 328, 393, 475, 514, 579, 855, 884, 904, 964, 1000, 1066, 1156, 1389, 1478, 1489, 1493, 1966, 2149, 2233, 3021, 3245, 6391, 10546, 11589, 11751, 11884, 12241, 12443, 13249, 13413, 15023, 15209, 16030, 19844, 19856, 21616, 22042, 23016, 23601, 28055, 28307, 28617, 29390, 31582, 101676, 102257, 102307, 103074, 201415, 204300];
test.skipIf(process.env.CAVVY_ORACLE_SEEDS !== undefined)(`the histories that were once told wrong: ${ONCE_WRONG.length}`, async () => {
    const failures: string[] = [];
    for (const seed of ONCE_WRONG) failures.push(...(await play(seed)).failures);
    expect(failures).toEqual([]);
}, ONCE_WRONG.length * 20_000);
