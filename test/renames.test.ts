// Renames among a turn's deleted and added files are paired as `git diff -M` pairs them: checked against Git itself.
import { afterAll, expect, test } from "bun:test";
import { mkdirSync, rmSync, writeFileSync } from "fs";
import { dirname, join } from "path";
import { tmpdir } from "os";
import { pairRenames, type RenameSide } from "../src/agent/renames";
import { blobId } from "../src/server/git-changes";
import { gitArgv, gitEnv } from "../src/util/git";

const root = join(tmpdir(), `cavvy-renames-${process.pid}`);
afterAll(() => rmSync(root, { recursive: true, force: true }));

function git(cwd: string, args: string[]): string {
    const env = gitEnv();
    for (const k of Object.keys(env)) if (k.startsWith("GIT_")) delete env[k];
    const r = Bun.spawnSync(gitArgv(["-c", "core.hooksPath=/dev/null", "-c", "commit.gpgsign=false", "-c", "user.name=T", "-c", "user.email=t@example.invalid", ...args]), { cwd, env: { ...env, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null" }, stdout: "pipe", stderr: "pipe" });
    if (r.exitCode !== 0) throw new Error(`git ${args.join(" ")}: ${r.stderr.toString()}`);
    return r.stdout.toString();
}

/** A small pseudo-random generator, so a failure can be run again. */
function rng(seed: number) {
    return () => {
        seed = (Math.imul(seed ^ (seed >>> 15), 0x2c1b3c6d) + 0x6d2b79f5) | 0;
        return ((seed ^ (seed >>> 13)) >>> 0) / 2 ** 32;
    };
}

/** What Git pairs, and what pairRenames does, for one set of deleted and added files. */
async function both(n: number, before: Record<string, string>, after: Record<string, string>) {
    const dir = join(root, `r${n}`);
    mkdirSync(dir, { recursive: true });
    git(dir, ["init", "-q", "-b", "main"]);
    const put = (files: Record<string, string>) => {
        for (const [p, body] of Object.entries(files)) {
            mkdirSync(dirname(join(dir, p)), { recursive: true });
            writeFileSync(join(dir, p), body);
        }
    };
    put(before);
    git(dir, ["add", "-A"]);
    git(dir, ["commit", "-qm", "a"]);
    for (const p of Object.keys(before)) rmSync(join(dir, p));
    put(after);
    git(dir, ["add", "-A"]);
    const fields = git(dir, ["diff", "--cached", "-M", "--name-status", "-z"]).split("\0");
    const want: [string, string][] = [];
    for (let i = 0; i < fields.length - 1; ) {
        const status = fields[i]!;
        if (status.startsWith("R")) {
            want.push([fields[i + 1]!, fields[i + 2]!]);
            i += 3;
        } else i += 2;
    }
    const side = (files: Record<string, string>) => Object.entries(files).map(([path, body]): RenameSide => ({ path, mode: "100644", oid: blobId(Buffer.from(body), "sha1") }));
    const gone = side(Object.fromEntries(Object.entries(before).filter(([p]) => after[p] === undefined)));
    const came = side(Object.fromEntries(Object.entries(after).filter(([p]) => before[p] === undefined)));
    const bodies = new Map([...Object.values(before), ...Object.values(after)].map((b) => [blobId(Buffer.from(b), "sha1"), Buffer.from(b)]));
    const pairs = await pairRenames(gone, came, async (oids) => new Map(oids.map((o) => [o, bodies.get(o)!])));
    const got = [...pairs].map(([d, s]): [string, string] => [gone[s]!.path, came[d]!.path]);
    const sort = (l: [string, string][]) => l.map((p) => p.join(" → ")).sort();
    return { want: sort(want), got: sort(got) };
}

test("pairs exact renames, edited ones over 50%, and leaves the rest", async () => {
    const lines = (from: number, to: number) => Array.from({ length: to - from + 1 }, (_, i) => `line ${from + i}\n`).join("");
    const r = await both(0, {
        "b.txt": lines(1, 3),
        "dir/x.ts": lines(1, 20),
        "half.txt": lines(1, 10),
        "gone.txt": lines(100, 140),
        "e1": "",
        "x1.txt": "old read\n",
    }, {
        "c.txt": lines(1, 3),
        "other/x.ts": lines(1, 18) + "changed\n",
        "half2.txt": lines(1, 4) + lines(50, 55),
        "new.txt": lines(200, 240),
        "e2": "",
        "y1.txt": "two item\n",
    });
    expect(r.got).toEqual(r.want);
    expect(r.got).toEqual(["b.txt → c.txt", "dir/x.ts → other/x.ts", "e1 → e2"]);
});

test("agrees with git diff -M on random moves and edits", async () => {
    const pool = Array.from({ length: 40 }, (_, i) => `shared line ${i}${"x".repeat(i % 7)}\n`);
    for (let n = 1; n <= 40; n++) {
        const r = rng(n);
        const pick = (k: number) => Array.from({ length: k }, () => pool[Math.floor(r() * pool.length)]!).join("");
        const before: Record<string, string> = {}, after: Record<string, string> = {};
        const names = ["a", "b", "c", "lib/a", "lib/d", "src/b", "x/y/z"];
        for (let i = 0; i < 2 + Math.floor(r() * 5); i++) before[`${names[Math.floor(r() * names.length)]}${i}.txt`] = pick(2 + Math.floor(r() * 12));
        for (const [p, body] of Object.entries(before)) {
            const roll = r();
            if (roll < 0.3) after[p] = body;
            else if (roll < 0.8) {
                const ls = body.split("\n").slice(0, -1);
                // Moved, with some lines changed, added or dropped.
                for (let j = 0; j < Math.floor(r() * 4); j++) ls.splice(Math.floor(r() * (ls.length + 1)), r() < 0.5 ? 1 : 0, pool[Math.floor(r() * pool.length)]!.trimEnd());
                after[`${r() < 0.5 ? "moved/" : ""}${p.split("/").pop()!.replace(".txt", r() < 0.5 ? ".md" : ".txt")}${r() < 0.3 ? "2" : ""}`] = ls.map((l) => l + "\n").join("");
            }
        }
        for (let i = 0; i < Math.floor(r() * 3); i++) after[`new${i}.txt`] = pick(1 + Math.floor(r() * 8));
        const got = await both(n, before, after);
        expect({ n, pairs: got.got }).toEqual({ n, pairs: got.want });
    }
}, 60_000);

test("agrees with git diff -M where many files are alike, CRLF ones and shared basenames too", async () => {
    const pool = ["a", "b", "c", "d", "e", "f", "a long line that is longer than sixty-four bytes, so it is hashed in two spans", "\u0000bin"];
    for (let n = 100; n < 140; n++) {
        const r = rng(n);
        const crlf = r() < 0.3;
        const body = (k: number) => Array.from({ length: k }, () => pool[Math.floor(r() * (pool.length - (r() < 0.9 ? 1 : 0)))]! + (crlf ? "\r\n" : "\n")).join("");
        const before: Record<string, string> = {}, after: Record<string, string> = {};
        const dirs = ["", "a/", "b/", "a/b/"], names = ["f.txt", "g.txt", "h"];
        for (let i = 0; i < 3 + Math.floor(r() * 6); i++) before[`${dirs[Math.floor(r() * dirs.length)]}${names[Math.floor(r() * names.length)]}`] = body(3 + Math.floor(r() * 6));
        for (let i = 0; i < 3 + Math.floor(r() * 6); i++) after[`new/${dirs[Math.floor(r() * dirs.length)]}${names[Math.floor(r() * names.length)]}`] = r() < 0.3 ? Object.values(before)[Math.floor(r() * Object.keys(before).length)]! : body(3 + Math.floor(r() * 6));
        const got = await both(n, before, after);
        expect({ n, pairs: got.got }).toEqual({ n, pairs: got.want });
    }
}, 60_000);
