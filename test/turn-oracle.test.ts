// A turn's changes, checked against an oracle that shares none of their code: Git itself.
//
// Each random history is played twice. For real: turns write lines and run Git commands (commits, merges, pulls,
// rebases, branch switches, resets, stashes), and between turns a person edits, commits and pulls by hand. And in a
// shadow copy of the folder, where the very same Git commands run but the turns write nothing. What differs between the
// two folders afterwards is what the turns wrote: that, file by file and line by line, is what a turn's changes (the
// card, Turn N) and the session's (This session, the header's count) must say. A shadow copied as a turn begins gives
// that turn's; one copied as the session begins, the session's.
//
// Everyone writes whole lines, each one unlike any other, in a part of the file of their own (a few fixed lines apart,
// so Git merges them without conflict): then the lines one folder has and the other hasn't are the diff, whatever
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
//
// CAVVY_ORACLE_SEEDS=300 bun test ./test/turn-oracle.test.ts   plays more histories of each kind
// (CAVVY_ORACLE_FIRST: from which seed, one kind only).
import { afterAll, expect, test } from "bun:test";
import { cpSync, existsSync, mkdirSync, readFileSync, readdirSync, realpathSync, rmSync, statSync, writeFileSync } from "fs";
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
    const wide = seed >= WIDE_FROM, busy = seed >= BUSY_FROM;
    const feats: string[] = [];
    const local = () => r.pick(["main", "other", ...feats, ...feats]);
    for (let turn = 1; turn <= turns && !stopped; turn++) {
        // Between turns, by hand: in the real folder and the session's shadow alike.
        if (turn > 1) {
            for (let n = busy ? 2 + r.int(5) : r.int(3); n > 0 && !stopped; n--) {
                const what = r.pick(["edit", "edit", "commit", "pull", "upstream", ...(wide ? (["pull rebase", "switch", "switch", "merge local", "rebase local"] as const) : []), ...(busy ? (["commit", "switch", "switch", "merge local", "merge local", "merge local"] as const) : [])] as const);
                if (what === "edit") {
                    const e: Edit = { file: r.pick(FILES), zone: "h", at: r.int(5), ...(r.chance(0.7) ? { line: fresh("hand") } : {}) };
                    log.push(`by hand: ${JSON.stringify(e)}`);
                    for (const c of [mine, session]) edit(c.dir, e);
                    pending = true;
                } else if (what === "commit") pending = !each([mine, session], "by hand: commit", (c) => git(c.dir, "add", "-A").ok && git(c.dir, "commit", "-q", "--allow-empty", "-m", "By hand").ok);
                else if (what === "pull") each([mine, session], "by hand: pull", (c) => moved(c, "pull", "-q", "--no-edit", "--no-rebase", "origin", "up"));
                else if (what === "pull rebase") each([mine, session], "by hand: pull --rebase", (c) => moved(c, "pull", "-q", "--rebase", "origin", "up"));
                else if (what === "switch" || what === "merge local" || what === "rebase local") {
                    const to = local();
                    const args = what === "switch" ? ["switch", "-q", to] : what === "merge local" ? ["merge", "-q", "--no-edit", ...(r.chance(0.3) ? ["--no-ff"] : []), to] : ["rebase", "-q", to];
                    each([mine, session], `by hand: git ${args.join(" ")}`, (c) => moved(c, ...args));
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
        const all = [mine, shadow, session];
        await snapshots.begin(turn, `turn ${turn}`);
        log.push(`--- turn ${turn}${cleanStart ? " (nothing uncommitted)" : ""}`);
        let own = 0, branches = 0;
        for (let n = 3 + r.int(6); n > 0 && !stopped; n--) {
            const what = r.pick(["write", "write", "write", "write", "new file", "commit", "commit", "amend", "merge", "merge", "pull", "rebase", "branch", "switch", "soft", "mixed", "hard", "hard to", "upstream", "append", ...(wide ? (["aside", "aside", "merge local", "merge local", "rebase local", "switch local", "switch local", "hard to local"] as const) : [])] as const);
            if (what === "write") {
                const e: Edit = { file: r.pick(FILES), zone: "t", at: r.int(6), ...(r.chance(0.7) ? { line: fresh(`turn${turn}`) } : {}) };
                log.push(`write: ${JSON.stringify(e)}`);
                edit(real, e);
            } else if (what === "new file") {
                const name = `new-${++unique}.txt`;
                log.push(`write: ${name}`);
                writeFileSync(join(real, name), `${fresh(`turn${turn}`)}\n${fresh(`turn${turn}`)}\n`);
            } else if (what === "append") {
                // A file that came in from elsewhere, which nobody changes after: a line at its end.
                const name = r.pick(["up.txt", "side.txt", "other.txt"]);
                const lines = read(join(real, name));
                if (!lines) continue;
                log.push(`write: a line at the end of ${name}`);
                write(join(real, name), [...lines, fresh(`turn${turn}`)]);
            } else if (what === "commit") {
                if (each(all, "git add -A && git commit", (c) => git(c.dir, "add", "-A").ok && git(c.dir, "commit", "-q", "--allow-empty", "-m", `Turn ${turn}`).ok)) own++;
            } else if (what === "amend") {
                if (own) each(all, "git add -A && git commit --amend", (c) => git(c.dir, "add", "-A").ok && git(c.dir, "commit", "-q", "--amend", "--no-edit", "--allow-empty").ok);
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
        const said = (v: Awaited<ReturnType<typeof snapshots.changes>>) => v.files.map((f): [string, number, number] => [f.path, f.added, f.removed]).sort((x, y) => (x[0] < y[0] ? -1 : 1));
        const unsure = (v: Awaited<ReturnType<typeof snapshots.changes>>) => !!v.incomplete || (v.notes ?? []).some((n) => /^May include/.test(n));
        const ended = folder(real);
        for (const [name, view, from] of [[`turn ${turn}`, await snapshots.changes({ scope: "turn", turnId: turn }), shadow.dir], [`the session after turn ${turn}`, await snapshots.changes({ scope: "session" }), session.dir]] as const) {
            // The turn's own view: not a file that ends as it began, where the view doesn't list it.
            const even = (path: string) => from === shadow.dir && !view.files.some((f) => f.path === path) && JSON.stringify(began.get(path)) === JSON.stringify(ended.get(path));
            const wrote = written(from, real);
            evened += wrote.filter(([path]) => even(path)).length;
            const want = JSON.stringify(wrote.filter(([path]) => !even(path))), got = JSON.stringify(said(view));
            if (want === got) continue;
            // Where it can't tell and says so, the files are shown whole: not a wrong number without a word.
            if (unsure(view)) hedged++;
            else {
                // The lines it shows, to tell whose they are: each says who wrote it.
                const lines = view.files.flatMap((f) => f.hunks.flatMap((h) => h.lines.filter((l) => l.t !== "ctx").map((l) => `${l.t === "add" ? "+" : "-"}${f.path}: ${l.text}`)));
                failures.push(`seed ${seed}, ${name}: wrote ${want}, shown ${got}${view.setAside ? ` (${view.setAside})` : ""} ${JSON.stringify(lines)}`);
            }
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

const ONCE_WRONG = [64, 109, 111, 119, 121, 159, 204, 249, 287, 393, 475, 514, 579, 855, 884, 904, 964, 1000, 1066, 1156, 1389, 1478, 1493, 1966, 2149, 2233, 3021, 3245, 10546, 11589, 11751, 11884, 12241, 12443, 13249, 13413, 15023, 15209, 16030, 19856, 23016, 23601, 28055, 28307, 28617, 29390, 31582, 19844, 21616, 22042, 102257, 102307, 103074];
test.skipIf(process.env.CAVVY_ORACLE_SEEDS !== undefined)(`the histories that were once told wrong: ${ONCE_WRONG.length}`, async () => {
    const failures: string[] = [];
    for (const seed of ONCE_WRONG) failures.push(...(await play(seed)).failures);
    expect(failures).toEqual([]);
}, ONCE_WRONG.length * 20_000);
