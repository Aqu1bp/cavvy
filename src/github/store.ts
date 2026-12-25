// What Cavvy keeps of the Pull requests and Issues screens, in its home: the views a person saved for a repository, the
// guides models wrote (each paid for once per commit), and what was open when last looked at, shown until GitHub answers.
// Files marked as viewed are GitHub's own record.
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, unlinkSync } from "fs";
import { join } from "path";
import { cavvyHome } from "../config/paths";
import { writeJson } from "../config/settings";
import { ghFail } from "./api";
import type { Wire } from "../util/wire";
import type { GhGuide, GhList, GhView } from "./types";

const dir = () => join(cavvyHome(), "github");
const viewsFile = () => join(dir(), "views.json");
const MAX_VIEWS = 40;
const MAX_GUIDES = 200;

function readViews(): Record<string, GhView[]> {
    try {
        const v = JSON.parse(readFileSync(viewsFile(), "utf-8"));
        return v && typeof v === "object" && !Array.isArray(v) ? v : {};
    } catch (e) {
        if ((e as NodeJS.ErrnoException).code === "ENOENT") return {};
        throw ghFail("Couldn't read your saved views.");
    }
}
const valid = (v: any): v is GhView => v && typeof v.id === "string" && /^[\w-]{1,64}$/.test(v.id) && typeof v.name === "string" && v.name.trim() && v.name.length <= 60 && (v.kind === "pr" || v.kind === "issue") && typeof v.query === "string" && v.query.length <= 500;

export const githubViews = (repo: string): GhView[] => (readViews()[repo.toLowerCase()] ?? []).filter(valid);

/** Saves a view (over the one with its id), or without a name removes it. */
export function saveGithubView(repo: string, view: Wire<GhView>): GhView[] {
    const all = readViews();
    const key = repo.toLowerCase();
    const list = (all[key] ?? []).filter(valid);
    const at = list.findIndex((v) => v.id === view.id);
    if (view.name === undefined) {
        if (at >= 0) list.splice(at, 1);
    } else {
        const v = { id: view.id, name: String(view.name).trim(), kind: view.kind, query: view.query };
        if (!valid(v)) throw ghFail("Give the view a name of up to 60 characters.", "invalid");
        if (at >= 0) list[at] = v;
        else if (list.length >= MAX_VIEWS) throw ghFail(`${MAX_VIEWS} saved views is the most. Remove one first.`, "invalid");
        else list.push(v);
    }
    mkdirSync(dir(), { recursive: true });
    writeJson(viewsFile(), { ...all, [key]: list }, 0o600);
    return list;
}

const listsFile = () => join(dir(), "lists.json");
const MAX_LISTS = 30;
type Kept = Partial<Record<"pr" | "issue", GhList>>;
function readLists(): Record<string, Kept> {
    try {
        const v = JSON.parse(readFileSync(listsFile(), "utf-8"));
        return v && typeof v === "object" && !Array.isArray(v) ? v : {};
    } catch {
        // None yet, or one that can't be read: GitHub has it.
        return {};
    }
}
/** What was open there when it was last read. */
export function keptList(repo: string, kind: "pr" | "issue"): GhList | undefined {
    const l = readLists()[repo.toLowerCase()]?.[kind];
    return Array.isArray(kind === "pr" ? l?.pulls : l?.issues) ? l : undefined;
}
export function keepList(repo: string, kind: "pr" | "issue", list: GhList) {
    const { [repo.toLowerCase()]: was, ...rest } = readLists();
    // The one looked at last is last; the oldest go. Its next page isn't kept: that place in the list is soon another.
    const { next: _, ...kept } = list;
    try {
        mkdirSync(dir(), { recursive: true });
        writeJson(listsFile(), Object.fromEntries([...Object.entries(rest).slice(-(MAX_LISTS - 1)), [repo.toLowerCase(), { ...was, [kind]: kept }]]), 0o600);
    } catch {
        // A full disk, say: what was read, or done on GitHub, isn't a failure for it.
    }
}
/** Merged or closed: not open the next time either. */
export function dropKept(repo: string, number: number) {
    for (const kind of ["pr", "issue"] as const) {
        const l = keptList(repo, kind);
        const without = <R extends { number: number }>(rows?: R[]) => rows?.filter((r) => r.number !== number);
        if (l && [...(l.pulls ?? []), ...(l.issues ?? [])].some((r) => r.number === number)) keepList(repo, kind, { ...l, ...(l.pulls ? { pulls: without(l.pulls) } : {}), ...(l.issues ? { issues: without(l.issues) } : {}) });
    }
}

const guideDir = () => join(dir(), "guides");
const guideFile = (repo: string, number: number) => join(guideDir(), `${repo.toLowerCase().replace("/", "__")}__${number}.json`);

export function readGuide(repo: string, number: number): GhGuide | undefined {
    try {
        const g = JSON.parse(readFileSync(guideFile(repo, number), "utf-8"));
        return typeof g?.headOid === "string" && Array.isArray(g.steps) ? g : undefined;
    } catch {
        // None, or one that can't be read: written again on request.
        return undefined;
    }
}
export function keepGuide(repo: string, number: number, guide: GhGuide) {
    mkdirSync(guideDir(), { recursive: true });
    writeJson(guideFile(repo, number), guide, 0o600);
    const files = readdirSync(guideDir()).filter((f) => f.endsWith(".json")).map((f) => join(guideDir(), f)).filter((f) => existsSync(f));
    if (files.length <= MAX_GUIDES) return;
    const byAge = files.map((f) => ({ f, at: statSync(f).mtimeMs })).sort((a, b) => a.at - b.at);
    for (const { f } of byAge.slice(0, files.length - MAX_GUIDES)) unlinkSync(f);
}
