// Review guides kept on disk (docs/pull-requests.md, "Review guide: model, cost, time"):
// <dir>/<owner>/<name>/<number>/<head>-<merge base>.json, files 0600. A pull request keeps its latest five heads'
// guides; a pull request closed more than 30 days ago loses its guides when another guide is written.

import { chmod, mkdir, readFile, readdir, rename, rm, stat, writeFile } from "fs/promises";
import { join } from "path";
import type { GhGuide } from "./types";

/** Heads of one pull request whose guides are kept. */
export const KEEP_HEADS = 5;
const SHA = /^[0-9a-f]{40}([0-9a-f]{24})?$/;
const PART = /^[A-Za-z0-9_.-]{1,100}$/;

export class GuideStore {
    constructor(readonly dir: string) {}

    /** The folder of a pull request's guides, or undefined for a repository name that can't be one. */
    private prDir(repo: string, number: number): string | undefined {
        const [owner, name, extra] = repo.split("/");
        if (extra !== undefined || !owner || !name || !PART.test(owner) || !PART.test(name) || owner.startsWith(".") || name.startsWith(".")) return undefined;
        if (!Number.isSafeInteger(number) || number <= 0) return undefined;
        return join(this.dir, owner, name, String(number));
    }

    /** Every guide kept for the pull request, newest first. A file that can't be read is skipped. */
    async list(repo: string, number: number): Promise<GhGuide[]> {
        const dir = this.prDir(repo, number);
        if (!dir) return [];
        const names = await readdir(dir).catch(() => [] as string[]);
        const out: GhGuide[] = [];
        for (const n of names) {
            const m = /^([0-9a-f]+)-([0-9a-f]+)\.json$/.exec(n);
            if (!m || !SHA.test(m[1]!) || !SHA.test(m[2]!)) continue;
            const g = await readFile(join(dir, n), "utf8")
                .then((t) => JSON.parse(t) as GhGuide)
                .catch(() => undefined);
            if (g && g.head === m[1] && g.base === m[2] && Array.isArray(g.stops) && Array.isArray(g.rest)) out.push(g);
        }
        return out.sort((a, b) => b.createdAt - a.createdAt);
    }

    /** The newest guide for `head` (whatever merge base it was written against). */
    async forHead(repo: string, number: number, head: string): Promise<GhGuide | undefined> {
        return (await this.list(repo, number)).find((g) => g.head === head);
    }

    /** Keeps `g`, then drops the pull request's guides past its latest five heads. */
    async save(g: GhGuide): Promise<void> {
        const dir = this.prDir(g.repo, g.number);
        if (!dir || !SHA.test(g.head) || !SHA.test(g.base)) throw new Error("A guide needs a repository, a number and two commits.");
        await mkdir(dir, { recursive: true, mode: 0o700 });
        const file = join(dir, `${g.head}-${g.base}.json`);
        const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
        await writeFile(tmp, JSON.stringify(g), { mode: 0o600 });
        await chmod(tmp, 0o600);
        await rename(tmp, file);
        const all = await this.list(g.repo, g.number);
        const heads: string[] = [];
        for (const o of all) if (!heads.includes(o.head)) heads.push(o.head);
        const keep = new Set(heads.slice(0, KEEP_HEADS));
        await Promise.all(all.filter((o) => !keep.has(o.head)).map((o) => rm(join(dir, `${o.head}-${o.base}.json`), { force: true })));
    }

    /**
     * Pull requests of `repo` (other than `except`) whose latest guide was written more than `days` ago, oldest first:
     * the ones to ask GitHub about, since only those can have been closed that long.
     */
    async idle(repo: string, except: number, days: number, now = Date.now()): Promise<number[]> {
        const root = this.prDir(repo, 1);
        if (!root) return [];
        const repoDir = join(root, "..");
        const out: { n: number; at: number }[] = [];
        for (const name of await readdir(repoDir).catch(() => [] as string[])) {
            const n = Number(name);
            if (!Number.isSafeInteger(n) || n <= 0 || String(n) !== name || n === except) continue;
            const files = await readdir(join(repoDir, name)).catch(() => [] as string[]);
            let at = 0;
            for (const f of files) at = Math.max(at, (await stat(join(repoDir, name, f)).catch(() => undefined))?.mtimeMs ?? 0);
            if (now - at > days * 86_400_000) out.push({ n, at });
        }
        return out.sort((a, b) => a.at - b.at).map((o) => o.n);
    }

    /** Drops every guide of the pull request. */
    async remove(repo: string, number: number): Promise<void> {
        const dir = this.prDir(repo, number);
        if (dir) await rm(dir, { recursive: true, force: true });
    }
}
