// Pull requests and issues (gui/src/components/github): the lists, one of them with what was said and whether it can
// merge, its files with the threads on their lines, its checks, and a guide. What's read, kept and done is the window's
// (gui/src/state/github.ts); this says it as rows for the phone.

import { createEffect, createMemo, createSignal, on, onCleanup, untrack } from "solid-js";
import type { GhAction, GhActor, GhCheck, GhComment, GhIssue, GhIssueRow, GhLabel, GhMergeMethod, GhPull, GhPullRow, GhThread } from "@shared/protocol";
import { ISSUE_WORDS, PULL_WORDS, REVIEW_WORDS } from "../../../../gui/src/components/github/bits";
import { canTriage } from "../../../../gui/src/components/github/Side";
import { plain } from "@words/find-text";
import { basename, duration, plural, stripAnsi } from "@words/format";
import { checkGroups, checksTotal, checkWords, EVENT_WORDS, githubWords, ISSUE_VIEWS, looseThreads, mergeAsk, mergeFacts, METHODS, OPEN, PULL_VIEWS, pullGroups, readIn, refOf, reviewed, reviewParts, reviewWords, threadComment, timeline, timelineRows, type Job } from "../../../../gui/src/lib/github";
import { modelName } from "../../../../gui/src/lib/model-name";
import { lineRef, linesLabel, locate, type ReviewComment } from "@words/review-comments";
import { app, homeOn, rpc } from "../../../../gui/src/state/app";
import { connOn, linkFor } from "../../../../gui/src/state/machines";
import { homeAt } from "../../../../gui/src/state/home";
import { toast } from "../../../../gui/src/state/toasts";
import * as gh from "../../../../gui/src/state/github";
import type { Entry, Failure, Place, Verdict } from "../../../../gui/src/state/github";
import { setFolderPickerOpen } from "../../../../gui/src/state/ui";
import { act } from "../act";
import { machineList, machineOfKey } from "../hub";
import { markdown } from "../md";
import { asked, page, type PageRow } from "../page";
import { short } from "../paths";
import { diffRows } from "../rows";
import { view } from "../view";
import { isAway, nameOn, reachable } from "./sessions";

/** A project's folder and the machine it's on: whose repository. */
interface At { on: string; cwd: string }
type Kind = "pr" | "issue";
/** One of them. */
interface One extends At { kind: Kind; number: number }

// ---- whose repository

const HERE = "phone.github";
const kept = (): At | undefined => { try { return JSON.parse(localStorage.getItem(HERE) ?? "null") ?? undefined; } catch { return undefined; } };
/** Which project is being looked for. */
const [entering, setEntering] = createSignal<number>();
let enters = 0;
/** The project the lists are of. */
const [here, setHere] = createSignal<At | undefined>(kept(), { equals: (a, b) => a?.on === b?.on && a?.cwd === b?.cwd });
const goHere = (a: At | undefined) => (setEntering(undefined), setHere(a), a ? localStorage.setItem(HERE, JSON.stringify(a)) : localStorage.removeItem(HERE));

const madeOf = (a: At, link: NonNullable<Place["at"]["there"]>["link"]): Place => gh.placeOf(a.cwd, { there: { on: a.on, link }, mode: homeOn() === a.on ? homeAt().mode : undefined });
/** For something done there: once that machine is connected. */
const placeOf = async (a: At) => madeOf(a, await linkFor(a.on));
/** Where they were found: what's been read there shows in a view opened while that machine is away. */
const found = new Map<string, Place>();
/** Something read from there, as an entry is. */
type Shown = { error?: unknown; at: number; load: () => unknown } | undefined;
/** The same for a view: undefined until it's been connected to. `shown`: what's on screen from there. */
function placed(at: () => At | undefined, shown?: () => Shown[]) {
    const [place, setPlace] = createSignal<Place>();
    // What's read comes over a connection of its own: that can drop while the machine still answers.
    const up = createMemo(() => { const on = at()?.on; return reachable(on) && !/^(reconnecting|unavailable)$/.test(connOn(on)); });
    createEffect(on([at, up], ([a, there], prev) => {
        let live = true;
        let timer: ReturnType<typeof setTimeout> | undefined;
        onCleanup(() => ((live = false), clearTimeout(timer)));
        if (!a) return void setPlace(undefined);
        const key = `${a.on}\n${a.cwd}`;
        if (untrack(place)?.key !== key) setPlace(machineOfKey(a.on) && found.get(key));
        const away = prev?.[1] === false;
        const go = (): unknown => placeOf(a).then((p) => {
            found.set(key, p);
            if (!live) return;
            setPlace(p);
            // Connected again: what couldn't be read meanwhile, or may have changed, is read again.
            untrack(() => shown?.().forEach((e) => { if (e && (e.error || (away && Date.now() - e.at > 5000))) void e.load(); }));
        }, () => { if (live && there) timer = setTimeout(go, 3000); });
        go();
    }));
    /** Nothing came of it yet, and that machine can't be reached. */
    const away = (): Failure | undefined => { const a = at(); return a && !place() && isAway(a.on) ? { text: machineOfKey(a.on) ? `Can't reach ${nameOn(a.on)}.` : "That machine was removed." } : undefined; };
    return { place, away };
}
/** What went wrong reading, with the way on (bits.tsx Trouble). */
const trouble = (e: Failure | undefined, a: At | undefined) => e && {
    text: e.text, code: e.code, folder: e.folder,
    // Signed in from a session's card where there's one on that machine, else in a terminal there.
    signIn: e.code === "sign_in" ? { session: app.activeId !== undefined && a && machineOfSession(app.activeId) === a.on ? app.activeId : undefined } : undefined,
};
const machineOfSession = (id: string) => (app.sessions.find((s) => s.id === id) ?? app.archived.find((s) => s.id === id))?.machine;
const STUCK = /^(sign_in|gh_missing|needs_trust|not_github|not_found|invalid)$/;

// ---- the lists

/** The query each list was left on. */
const [left, setLeft] = createSignal<Record<string, string>>({});
const listKey = (a: At, kind: Kind) => `${a.on}\n${a.cwd}\n${kind}`;
const queryOf = (a: At, kind: Kind) => left()[listKey(a, kind)] ?? OPEN;
const [paging, setPaging] = createSignal(false);

const who = (a: GhActor & { team?: true }) => ({ login: a.login, bot: a.bot, team: a.team });
const label = (l: GhLabel) => ({ name: l.name, color: l.color });
const REVIEW = { approved: ["Approved", "good"], changes: ["Changes requested", "danger"], required: ["Review needed", undefined] } as const;
function pullLine(v: GhPullRow, base: string | undefined) {
    const over = v.state === "merged" || v.state === "closed" || v.state === "draft";
    return {
        n: v.number, title: v.title, state: v.state, who: who(v.author), into: v.base !== base ? v.base : undefined, at: v.updatedAt, labels: v.labels.map(label), comments: v.comments || undefined, add: v.added, del: v.removed, checks: v.checks, said: v.checks && checkWords(v.checks),
        flags: [v.conflicts && ["Conflicts", "warning"], v.autoMerge && ["Auto-merge", "accent"], !v.conflicts && !over && v.decision && REVIEW[v.decision]].filter(Boolean),
    };
}
const issueLine = (v: GhIssueRow) => ({
    n: v.number, title: v.title, state: v.state, who: who(v.author), at: v.updatedAt, labels: v.labels.map(label), comments: v.comments || undefined,
    pulls: v.pulls.filter((x) => !x.repo).slice(0, 2).map((x) => ({ n: x.number, state: x.state })), people: v.assignees.slice(0, 3).map(who),
});

view<{ kind: Kind }>("gh-list", ({ kind }) => {
    const { place, away } = placed(here, () => [list(), views()]);
    const list = createMemo(() => { const p = place(); return p && gh.listEntry(p, kind, queryOf(here()!, kind)); });
    const views = createMemo(() => { const p = place(); return p && gh.viewsEntry(p); });
    createEffect(on(list, (l) => void l?.load()));
    // Again when the folder's repository is another one: they're the repository's.
    createEffect(on(() => [views(), list()?.data?.repo] as const, ([v]) => void v?.load()));
    const look = () => { const l = list(); if (l && Date.now() - l.at > 5000) void l.load(); };
    seen[kind] = look;
    onCleanup(() => { if (seen[kind] === look) delete seen[kind]; });
    act({ [`gh.again:${kind}`]: () => list()?.load() });
    return () => {
        const a = here();
        const l = list();
        const d = l?.data;
        const q = a ? queryOf(a, kind).trim() : OPEN;
        const mine = (views()?.data?.all ?? []).filter((v) => v.kind === kind);
        const builtIn = kind === "pr" ? PULL_VIEWS : ISSUE_VIEWS;
        const grouped = kind === "pr" && q === OPEN;
        const groups = kind === "pr" ? pullGroups(d?.pulls ?? [], d?.me ?? "", grouped).map((g, _, all) => ({ title: grouped && (all.length > 1 || g.id !== "rest") ? g.title : undefined, rows: g.items.map((i) => ({ ...pullLine(i.pull, d?.base), above: i.link?.above || undefined, below: i.link?.below || undefined, stack: i.link && !i.link.above ? i.link.size : undefined })) })) : d?.issues?.length ? [{ title: undefined, rows: d.issues.map(issueLine) }] : [];
        const error = away() ?? l?.error;
        const stuck = Boolean(error && (!d || STUCK.test(error.code ?? "")));
        return {
            at: a, project: a && basename(a.cwd), machine: machineList().length > 1 ? nameOn(a?.on) : undefined, query: a ? queryOf(a, kind) : OPEN,
            views: [...builtIn.map((v) => ({ name: v.name, query: v.query, on: q === v.query || undefined })), ...mine.map((v) => ({ id: v.id, name: v.name, query: v.query, on: q === v.query || undefined }))],
            save: (q && ![...builtIn, ...mine].some((v) => v.query === q)) || undefined,
            loading: entering() !== undefined || (Boolean(a) && !d && !error) || undefined, busy: l?.loading || undefined, trouble: stuck ? trouble(error, a) : undefined, old: !stuck && error ? error.text : undefined,
            groups: stuck ? [] : groups, more: d?.next && !stuck ? plural(d.total, "result") : undefined, paging: paging() || undefined,
            empty: d && !stuck && !groups.length ? (q === OPEN ? (kind === "pr" ? "No open pull requests" : "No open issues") : "Nothing matches") : undefined,
        };
    };
});

const soon: Partial<Record<Kind, ReturnType<typeof setTimeout>>> = {};
const search = (a: At, kind: Kind, q: string) => (clearTimeout(soon[kind]), void setLeft((m) => ({ ...m, [listKey(a, kind)]: q })));
act({
    /** The lists are gone to: of a session's project, or of the one they were last on, unless the list of sessions shows another machine alone. */
    async "gh.enter"(p) {
        if (p.session) {
            const at = gh.inView(p.session);
            const machine = at?.at.there?.on ?? machineOfSession(p.session);
            if (at && machine !== undefined) return goHere({ on: machine, cwd: at.cwd });
        }
        const was = here();
        const known = (k: string | undefined) => k !== undefined && machineList().some((m) => m.key === k);
        if (was && known(was.on) && (!p.on || p.on === was.on)) return;
        const on = known(p.on) ? (p.on as string) : (homeOn() ?? machineList().find((m) => reachable(m.key))?.key ?? machineList()[0]?.key);
        if (on === undefined) return goHere(undefined);
        if (homeOn() === on && app.homeCwd) return goHere({ on, cwd: app.homeCwd });
        // Not the other machine's meanwhile.
        goHere(undefined);
        const mine = ++enters;
        setEntering(mine);
        try {
            const cwd = (await (await linkFor(on)).call("projects.recent", {})).find((x) => x.git && x.exists)?.path;
            if (entering() === mine) goHere(cwd ? { on, cwd } : undefined);
        } finally {
            if (entering() === mine) setEntering(undefined);
        }
    },
    "gh.place": (p) => goHere({ on: p.on, cwd: p.cwd }),
    /** Another folder: a project from now on, and the one shown. */
    async "gh.folder"(p) {
        const link = await linkFor(p.on);
        const path = await new Promise<string | undefined>((then) => setFolderPickerOpen({ then, link }));
        if (!path) return;
        const info = await link.call("projects.remember", { path });
        if (!info.exists) throw new Error(`${path} isn't a folder`);
        goHere({ on: p.on, cwd: info.path });
        return { close: 1 };
    },
    "gh.view": (p) => { const a = here(); if (a) search(a, p.kind, p.query); },
    "gh.find"(p) {
        const a = here();
        if (!a) return;
        const kind = p.kind as Kind;
        clearTimeout(soon[kind]);
        if (p.now) return search(a, p.kind, p.text);
        soon[kind] = setTimeout(() => search(a, p.kind, p.text), 450);
    },
    async "gh.more"(p) {
        const a = here();
        if (!a || paging()) return;
        setPaging(true);
        try {
            await gh.moreOf(await placeOf(a), p.kind, queryOf(a, p.kind));
        } finally {
            setPaging(false);
        }
    },
    async "gh.save"(p) {
        const a = here();
        if (!a || !p.name?.trim()) return;
        await gh.saveView(await placeOf(a), { id: crypto.randomUUID(), name: p.name.trim().slice(0, 60), kind: p.kind, query: queryOf(a, p.kind).trim() });
    },
    async "gh.unsave"(p) {
        const a = here();
        if (!a) return;
        const at = await placeOf(a);
        const v = gh.viewsEntry(at).data?.all.find((x) => x.id === p.id);
        if (!v) return;
        await gh.saveView(at, { id: v.id });
        toast("View removed", "info", { label: "Undo", run: () => void gh.saveView(at, { ...v }) });
    },
    async "gh.trust"(p) {
        const at = await placeOf(p as never);
        const again = () => void (p.number ? entryOf(at, p as never) : gh.listEntry(at, p.kind, queryOf(p as never, p.kind))).load();
        gh.trustPlace(at, p.folder, again);
    },
    /** The session's own sign-in card, there. */
    "gh.signIn": (p) => (void rpc.call("session.askSignIn", { id: p.session, target: "gh" }).catch((e) => toast(gh.failureOf(e).text, "error")), { open: p.session }),
    /** A link in something said there: another of this repository's, or a page. */
    "gh.link": (p) => { const r = refOf(p.url, p.repo ?? ""); return r && { number: r.number, kind: r.pull ? "pr" : "issue", either: r.pull ? undefined : true }; },
    async "gh.face"(p) {
        const l = await (await linkFor(p.on)).call("plugins.logo", { owner: p.login });
        return l && { type: l.mediaType, data: l.data };
    },
});

/** Every machine's projects that are in Git. */
page<{ kind: Kind }>("gh-projects", () => {
    const list = asked(() => Promise.all(machineList().map(async (m) => ({ key: m.key, projects: reachable(m.key) ? await linkFor(m.key).then((l) => l.call("projects.recent", {}), () => []) : undefined }))));
    const [q, setQ] = createSignal("");
    act({ "gh.projects.find": (p) => void setQ(p.text ?? "") });
    return () => {
        const now = here();
        const all = list.get() ?? [];
        const w = q().trim().toLowerCase();
        return {
            title: "Project", loading: !list.get() && !list.error(), error: list.error(),
            search: w || all.reduce((n, m) => n + (m.projects?.length ?? 0), 0) > 8 ? { text: q(), placeholder: "Find a project", do: ["gh.projects.find"] } : undefined,
            sections: all.map((m) => {
                const on = (cwd: string) => m.key === now?.on && cwd === now.cwd;
                const rows = (m.projects ?? []).filter((x) => x.git && x.exists).map((x) => ({ path: x.path, name: x.name }));
                if (now?.on === m.key && !rows.some((x) => x.path === now.cwd)) rows.unshift({ path: now.cwd, name: basename(now.cwd) });
                return {
                    title: all.length > 1 ? nameOn(m.key) : undefined, foot: m.projects ? undefined : "Offline",
                    rows: [...rows.filter((x) => !w || x.path.toLowerCase().includes(w)).map((x): PageRow => ({ k: "row", id: `${m.key}\n${x.path}`, icon: "folder", label: x.name, detail: short(x.path), on: on(x.path), do: ["gh.place", { on: m.key, cwd: x.path }], closes: true })), m.projects && { k: "row" as const, id: `${m.key}\n+`, icon: "folder.badge.plus", label: "Another folder…", do: ["gh.folder", { on: m.key }] as [string, Record<string, unknown>] }],
                };
            }),
        };
    };
});

// ---- one of them

const entryOf = (p: Place, o: One): Entry<GhPull> | Entry<GhIssue> => (o.kind === "pr" ? gh.pullEntry(p, o.number) : gh.issueEntry(p, o.number));
const isPull = (d: GhPull | GhIssue | undefined): d is GhPull => d !== undefined && "headOid" in d;
const repoAt = (url: string | undefined) => /^https:\/\/github\.com\/([^/]+\/[^/]+)\//.exec(url ?? "")?.[1] ?? "";
const words = (text: string, repo: string) => markdown(githubWords(text, repo));
/** How it's to be merged, as picked by hand; by pull request. */
const [methods, setMethods] = createSignal<Record<string, GhMergeMethod>>({});
const oneKey = (o: One) => `${o.on}\n${o.cwd}\n${o.kind}\n${o.number}`;
/** What's being done to it, so its button says so. */
const [doings, setDoings] = createSignal<Record<string, string>>({});
/** The lists that are open: how each looks again. */
const seen: Partial<Record<Kind, () => void>> = {};
async function while_(o: One, what: string, run: () => Promise<unknown>) {
    const k = oneKey(o);
    if (doings()[k]) return;
    setDoings((d) => ({ ...d, [k]: what }));
    try {
        const r = await run();
        // Till it shows what came of it: a merged one mustn't offer to merge meanwhile.
        if (what !== "rerun") await entryOf(await placeOf(o), o).load();
        return r;
    } finally {
        setDoings(({ [k]: _, ...d }) => d);
    }
}

const saidOf = (c: GhComment, repo: string, o: { review?: boolean; about?: boolean } = {}) => ({ id: c.id, who: who(c.author), at: c.at, edited: c.edited, md: c.body.trim() ? words(c.body, repo) : undefined, url: c.url, mine: (!o.about && c.mine) || undefined, review: o.review || undefined });
const threadOf = (t: GhThread, repo: string) => ({
    id: t.id, path: t.path, name: t.path.slice(t.path.lastIndexOf("/") + 1), line: t.line !== undefined ? `${t.startLine ? `${t.startLine}–` : ""}${t.line}` : undefined, outdated: t.outdated || undefined, resolved: t.resolved || undefined, settles: t.canResolve || undefined, answers: t.comments[0]?.databaseId !== undefined || undefined,
    first: `${t.comments[0]?.author.login}: ${plain(t.comments[0]?.body ?? "").trim().split("\n")[0]}`, quote: t.hunk?.split("\n").slice(1).slice(-4), said: t.comments.map((c) => saidOf(c, repo, { review: true })), more: t.more && plural(t.more, "more comment"), url: t.comments[0]?.url,
});

/** Kept up to date while it's on screen (Item.tsx useLive): again when the app is come back to, and sooner while GitHub is working something out. */
function live(entry: () => Entry<GhPull> | Entry<GhIssue> | undefined) {
    createEffect(on(entry, (e) => { if (e && Date.now() - e.at > 5000) void e.load(); }));
    let tries = 0;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let due = false;
    createEffect(() => {
        const e = entry();
        void e?.at;
        due = false;
        const d = e?.data;
        clearTimeout(timer);
        if (!e || e.loading || !isPull(d)) return;
        const wait = d.merge.status === "checking" ? (tries < 6 ? 1500 * 2 ** tries++ : undefined) : ((tries = 0), readIn(d, Date.now()));
        if (wait !== undefined) timer = setTimeout(() => { if (document.hidden) due = true; else void e.load(); }, wait);
    });
    const back = () => { const e = entry(); if (e && !document.hidden && (due || Date.now() - e.at > 15_000)) void e.load(); };
    document.addEventListener("visibilitychange", back);
    onCleanup(() => (clearTimeout(timer), document.removeEventListener("visibilitychange", back)));
}

function mergeOf(v: GhPull, o: One) {
    const f = mergeFacts(v, methods()[oneKey(o)]);
    const m = v.merge;
    const how = f.how;
    /** As it stands when it's pressed: what's read meanwhile doesn't change what a yes is to. */
    const ask = (admin?: true) => { const a = { ...(admin ? { admin } : {}), head: v.headOid, base: v.base, method: how, deleteBranch: f.canDelete && !f.later && gh.deletesBranch() }; return { text: mergeAsk(a, m.queue), yes: m.queue ? "Add" : "Merge", do: a }; };
    const at = { head: v.headOid, base: v.base };
    return {
        tone: f.tone, title: f.title, ended: !f.live && v.endedAt ? { by: v.endedBy, at: v.endedAt } : undefined,
        lines: !f.live ? [] : [
            f.checks ? { k: "checks", text: f.checks, counts: v.checks, job: v.checks!.failed ? ["Fix", "checks"] : undefined } : !m.missing && { k: "none", text: "No checks" },
            f.missing && { k: "wait", text: f.missing },
            f.against && { k: "bad", text: f.against },
            f.approved && { k: "good", text: f.approved },
            f.waiting && { k: "wait", text: f.waiting },
            f.threads && { k: "threads", text: f.threads, job: ["Address", "comments"] },
            f.base === "conflicts" ? { k: "warn", text: `Conflicts with \`${v.base}\``, job: ["Resolve", "conflicts"] } : f.base === "behind" ? { k: "warn", text: `Behind \`${v.base}\``, update: at } : f.base === "clear" && { k: "good", text: `No conflicts with \`${v.base}\`` },
        ].filter(Boolean),
        ready: f.live && v.state === "draft" && (v.about.canWrite || v.mine) ? true : undefined,
        auto: f.live && v.state !== "draft" && v.about.canWrite && m.auto ? { text: `${METHODS[m.auto.method].does}, by ${m.auto.by}`, do: at } : undefined,
        // In the queue there's nothing left to press.
        go: f.live && v.state !== "draft" && v.about.canWrite && !m.auto && m.status !== "queued" ? {
            held: f.held || undefined, off: (!f.ready && !m.canAuto) || undefined, label: m.queue || (!f.ready && m.canAuto) ? "Merge when ready" : METHODS[how].does, ask: !f.ready && m.canAuto ? undefined : ask(), auto: m.canAuto ? { ...at, method: how } : undefined, both: (f.ready && m.canAuto) || undefined,
            methods: m.queue ? undefined : v.about.methods.map((x) => ({ id: x, name: METHODS[x].name, on: x === how || undefined })), past: f.past ? ask(true) : undefined, deletes: f.canDelete && !f.later ? gh.deletesBranch() : undefined,
        } : undefined,
    };
}

/** Named as "#12" in text, or a pull request of a session's: `either`, `url` as the window's own screen has them. */
view<One & { url?: string; either?: boolean }>("gh-item", (o) => {
    const [kind, setKind] = createSignal<Kind>(o.kind);
    const one = createMemo((): One => ({ on: o.on, cwd: o.cwd, kind: kind(), number: o.number }));
    const { place, away } = placed(() => o, () => [entry()]);
    const entry = createMemo(() => { const p = place(); return p && entryOf(p, one()); });
    live(entry);
    const data = () => entry()?.data as GhPull | GhIssue | undefined;
    const top = () => data() ?? (o.url || !place() ? undefined : gh.rowOf(place()!, kind(), o.number));
    createEffect(() => { if (o.either && kind() === "issue" && entry()?.error?.code === "not_found" && !data()) setKind("pr"); });
    // Its files are what's looked at next, and the slowest to come: read while the rest is.
    createEffect(on(() => kind() === "pr" && Boolean(top()) && place(), (p) => { if (p) { const f = gh.filesEntry(p, o.number); if (!f.data && !f.error) void f.load(); } }));
    return () => {
        const d = data();
        const h = top();
        const e = entry();
        const error = away() ?? e?.error;
        const at = { ...one() };
        // The same number in another repository is another pull request: that one's is a page.
        if (o.url && (d ? d.url.toLowerCase() !== o.url.toLowerCase() : error?.code === "not_found")) return { at, elsewhere: o.url };
        if (!h) return { at, loading: !error || undefined, trouble: trouble(error, o) };
        const p = isPull(d) ? d : undefined;
        const row = kind() === "pr" ? (h as GhPullRow) : undefined;
        const i = kind() === "issue" ? (d as GhIssue | undefined) : undefined;
        const repo = repoAt(d?.url);
        const open = h.state === "open" || h.state === "draft";
        const may = d && (d.mine || d.about.canWrite);
        const threads = p?.threads ?? [];
        const drafts = p && place() ? gh.waitingFor(place()!, p).length : 0;
        const over = (t: readonly GhThread[]) => t.map((x) => threadOf(x, repo));
        return {
            at, repo, title: h.title, state: h.state, stateWord: row ? PULL_WORDS[row.state] : ISSUE_WORDS[(h as GhIssueRow).state], who: who(h.author), updated: h.updatedAt, head: row?.head, base: row?.base, add: row?.added, del: row?.removed, files: row?.files, checks: row?.checks, comments: row ? undefined : h.comments || undefined,
            url: d?.url, trouble: d ? undefined : trouble(error, o), old: d && error ? error.text : undefined, busy: doings()[oneKey(one())], open: open || undefined, me: d && { login: d.about.me },
            loaded: Boolean(d) || undefined, edits: d?.canEdit || undefined, drafts: (p?.state === "open" && may) || undefined, mine: d?.mine || undefined, review: p && open ? { n: drafts } : undefined,
            jobs: p && open ? { checks: Boolean(p.checks?.failed), comments: threads.some((t) => !t.resolved), conflicts: p.merge.status === "conflicts" } : undefined,
            end: !may || p?.state === "merged" ? undefined : p ? (open ? "close" : "reopen") : open ? "issue" : "reopen",
            about: d && saidOf({ id: d.id, author: d.author, body: d.body, at: d.createdAt, url: d.url }, repo, { about: true }),
            merge: p && mergeOf(p, one()),
            reviewers: p && p.reviewers.map((r) => ({ who: who(r), state: r.asked ? undefined : r.state, word: r.asked || !r.state ? "Waiting for a review" : REVIEW_WORDS[r.state] })), asks: (p && open && (canTriage(p) || p.mine)) || undefined,
            labels: d?.labels.map(label), people: d?.assignees.map(who), triage: (d && canTriage(d)) || undefined,
            stack: p?.stack.length ? { rows: [...p.stack].reverse().map((s) => ({ n: s.number, title: s.title, state: s.state, checks: s.checks, here: s.number === o.number || undefined })), base: p.stack[0]!.base } : undefined,
            links: (p ? p.issues.map((x) => ({ n: x.number, title: x.title, state: x.state, repo: x.repo, kind: "issue" })) : (i?.pulls ?? []).map((x) => ({ n: x.number, title: PULL_WORDS[x.state], state: x.state, repo: x.repo, kind: "pr" }))),
            earlier: d?.earlier && plural(d.earlier, "earlier entry", "earlier entries"),
            rows: d && [
                ...timelineRows(d.events).map((r) => {
                    if (r.kind === "commits") return { k: "commits", id: r.key, who: [...new Set(r.commits.map((c) => c.author.login))].slice(0, 2).join(", "), at: r.commits.at(-1)!.at, list: r.commits.map((c) => ({ oid: c.oid.slice(0, 7), text: c.subject, url: `https://github.com/${repo}/commit/${c.oid}` })) };
                    const x = r.event;
                    if (x.t === "comment") return { k: "said", id: r.key, said: saidOf(x, repo) };
                    if (x.t === "review") return { k: "review", id: r.key, who: who(x.author), state: x.state, text: reviewed(x.state), at: x.at, said: x.body.trim() ? saidOf(x, repo, { about: true }) : undefined, threads: over(threads.filter((t) => t.review === x.id)) };
                    return { k: "event", id: r.key, what: x.what, who: who(x.author), text: EVENT_WORDS[x.what], detail: x.detail, at: x.at };
                }),
                ...looseThreads(d.events, threads).map((t) => ({ k: "thread", id: t.id, threads: over([t]) })),
            ],
        };
    };
});

const pullOf = async (o: One) => { const p = await placeOf(o); const v = gh.pullEntry(p, o.number).data; if (!v) throw new Error("Still reading it."); return { p, v }; };
const onIt = async (o: One, action: GhAction, more: Parameters<typeof gh.act>[3] = {}) => void (await gh.act(await placeOf(o), o.number, action, { issue: o.kind === "issue", ...more }).catch(() => undefined));
/** A session on its way, also after a folder was trusted first. */
const working = (o: One) => (on: boolean) => setDoings(({ [oneKey(o)]: _, ...d }) => (on ? { ...d, [oneKey(o)]: "work" } : d));
/** To the session made, where one was. */
const made = async (run: () => Promise<unknown>) => { const was = app.activeId; await run(); return app.activeId !== was && app.activeId !== undefined ? { open: app.activeId } : undefined; };
act({
    /** Read again: it, or its files. */
    "gh.again": async (p) => { const at = await placeOf(p as One); await (p.files ? gh.filesEntry(at, p.number) : entryOf(at, p as One)).load(); },
    async "gh.work"(p) { if (doings()[oneKey(p as One)]) return; const { p: at, v } = await pullOf(p as One); return made(() => gh.workOn(at, v, p.job as Job, working(p as One))); },
    async "gh.start"(p) { if (doings()[oneKey(p as One)]) return; const at = await placeOf(p as One); const v = gh.issueEntry(at, p.number).data; return v && made(() => gh.startIssue(at, v, working(p as One))); },
    /** Come back to a list; nothing when it has gone meanwhile (a session opened over it). */
    "gh.seen": (p) => seen[p.kind as Kind]?.(),
    "gh.state": (p) => while_(p as One, "state", () => onIt(p as One, { do: "state", open: p.open, ...(p.dropped ? { dropped: true } : {}) })),
    "gh.draft": (p) => while_(p as One, "state", () => onIt(p as One, { do: "ready", ready: false })),
    "gh.ready": (p) => while_(p as One, "ready", async () => { const { p: at, v } = await pullOf(p as One); await gh.mergeWith(at, v, { do: "ready", ready: true }); }),
    "gh.merge": (p) => while_(p as One, "merge", async () => { const { p: at, v } = await pullOf(p as One); await gh.mergeWith(at, v, { do: "merge", ...p.ask }); }),
    /** With a way of merging, on; without, off. */
    "gh.auto": (p) => while_(p as One, "auto", async () => { const { p: at, v } = await pullOf(p as One); await gh.mergeWith(at, v, { do: "auto-merge", ...p.ask }, p.ask.method && "Merges once it's ready"); }),
    "gh.update": (p) => while_(p as One, "update", async () => { const { p: at, v } = await pullOf(p as One); await gh.mergeWith(at, v, { do: "update-branch", ...p.ask }, "Branch updated"); }),
    "gh.method": (p) => void setMethods((m) => ({ ...m, [oneKey(p as One)]: p.method })),
    "gh.deletes": (p) => void gh.setDeletesBranch(p.on),
    "gh.settle": async (p) => gh.settle(await placeOf(p as One), p.number, p.thread, p.resolved),
    "gh.delete": (p) => onIt(p as One, { do: "delete-comment", comment: p.comment, review: p.review }, { show: (d: GhPull | GhIssue) => {
        d.events = d.events.filter((e) => e.id !== p.comment);
        if (isPull(d)) for (const t of d.threads) t.comments = t.comments.filter((c) => c.id !== p.comment);
        if (isPull(d)) d.threads = d.threads.filter((t) => t.comments.length);
    } }),
    async "gh.copy"(p) {
        const c = commentOf(await placeOf(p as One), p as One, p.comment);
        return c && { text: c };
    },
    async "gh.rerun"(p) {
        const { p: at, v } = await pullOf(p as One);
        await while_(p as One, "rerun", () => gh.rerun(at, v).catch(() => undefined));
    },
    "gh.log": async (p) => ({ text: stripAnsi(await gh.checkLog(await placeOf(p as One), p.job)) }),
});
/** Something said, as it was written. */
function commentOf(p: Place, o: One, id: string): string | undefined {
    const d = entryOf(p, o).data;
    if (!d) return undefined;
    if (d.id === id) return d.body;
    const all = [...d.events, ...(isPull(d) ? d.threads.flatMap((t) => t.comments) : [])];
    const c = all.find((x) => x.id === id && "body" in x);
    return c && (c as GhComment).body;
}

// ---- writing: a comment, an answer, or something said again

interface Write extends One { what: "comment" | "reply" | "edit" | "about" | "draft"; id?: string; review?: boolean }
view<Write>("gh-write", (o) => {
    const { place } = placed(() => o);
    const [own, setOwn] = createSignal<string>();
    const [preview, setPreview] = createSignal(false);
    const [busy, setBusy] = createSignal(false);
    // Kept as it's typed, by where it goes, as the window does.
    const where = o.what === "comment" ? `comment:${o.kind === "issue" ? "i" : "p"}${o.number}` : o.what === "reply" ? `reply:${o.id}` : undefined;
    createEffect(on(place, (p) => { if (p && where === undefined && own() === undefined) setOwn((o.what === "draft" ? gh.reviewDrafts(p, gh.pullEntry(p, o.number).data!).find((c) => c.id === o.id)?.text : commentOf(p, o, o.id ?? "")) ?? ""); }));
    // Whose it's written for: the folder's repository can be another one by the time it's sent.
    let repo: string | undefined;
    createEffect(() => { const p = place(); repo ??= p && (entryOf(p, o).data as GhPull | GhIssue | undefined)?.about.repo; });
    const text = () => { const p = place(); return where === undefined ? own() : p && gh.typed(p, where); };
    const key = `${o.what}:${o.id ?? ""}:${oneKey(o)}`;
    act({
        [`gh.typed:${key}`]: (q) => { const p = place(); where === undefined ? setOwn(q.text) : p && gh.setTyped(p, where, q.text); },
        [`gh.preview:${key}`]: (q) => void setPreview(q.on),
        [`gh.send:${key}`]: async () => {
            const p = place();
            const said = text() ?? "";
            if (!p || busy() || (!said.trim() && o.what !== "about")) return;
            if (o.what === "draft") return gh.setReviewDrafts(p, gh.pullEntry(p, o.number).data!, (all) => all.map((c) => (c.id === o.id ? { ...c, text: said.trim() } : c))), { close: 1 };
            const first = o.what === "reply" ? gh.pullEntry(p, o.number).data?.threads.find((t) => t.id === o.id)?.comments[0]?.databaseId : undefined;
            const action: GhAction | undefined = o.what === "comment" ? { do: "comment", body: said.trim() } : o.what === "about" ? { do: "edit", body: said.trim() } : o.what === "edit" ? { do: "edit-comment", comment: o.id!, review: o.review, body: said.trim() } : first ? { do: "reply", comment: first, body: said.trim() } : undefined;
            if (!action) return;
            setBusy(true);
            try {
                await gh.act(p, o.number, action, { issue: o.kind === "issue", repo });
                if (where !== undefined) gh.sentText(p, where, said);
                return { close: 1 };
            } catch {
                // Said already; what was written stays.
            } finally {
                setBusy(false);
            }
        },
    });
    return () => {
        const p = place();
        const said = text();
        return {
            key, title: { comment: "Comment", reply: "Reply", edit: "Edit comment", about: "Edit description", draft: "Edit comment" }[o.what], text: said, busy: busy() || undefined,
            send: { comment: "Comment", reply: "Reply", edit: "Save", about: "Save", draft: "Save" }[o.what], ready: (Boolean(p) && !busy() && (Boolean(said?.trim()) || o.what === "about")) || undefined,
            preview: preview() ? words(said ?? "", repoAt(p && entryOf(p, o).data?.url)) : undefined,
        };
    };
});

/** Who's asked, its labels, who has it: each tap is one change. `new`: for an issue not made yet. */
page<One & { what: "reviewers" | "labels" | "people"; new?: boolean }>("gh-pick", (o) => {
    const { place } = placed(() => o);
    const [q, setQ] = createSignal("");
    const of = () => (o.new || !place() ? undefined : (entryOf(place()!, o).data as GhPull | GhIssue | undefined));
    createEffect(() => { const p = place(); if (!p) return; const d = of(); if (d) gh.needChoices(p, d.about.repo); else if (o.new && !gh.choicesEntry(p).data) void gh.choicesEntry(p).load(); });
    const choices = () => { const p = place(); if (!p) return undefined; const d = of(); return d ? gh.choicesOf(p, d.about.repo) : o.new ? gh.choicesEntry(p).data : undefined; };
    act({
        "gh.pick.find": (p) => void setQ(p.text ?? ""),
        "gh.pick"(p) {
            const at = place();
            if (!at) return;
            if (o.new) return o.what === "labels" ? void setNewLabels((all) => (p.on ? [...all, p.label] : all.filter((x: GhLabel) => x.name !== p.label.name))) : void setNewPeople((all) => (p.on ? [...all, p.login] : all.filter((x) => x !== p.login)));
            if (o.what === "labels") gh.setLabel(at, o.number, p.label, p.on, o.kind === "issue");
            else if (o.what === "people") gh.setAssignee(at, o.number, p.login, p.on, o.kind === "issue");
            else gh.askReview(at, o.number, p.login, p.on, p.team);
        },
    });
    return () => {
        const at = place();
        const d = of();
        const c = choices();
        const w = q().trim().toLowerCase();
        const has = (s: string) => !w || s.toLowerCase().includes(w);
        const failed = at && gh.choicesEntry(at).error?.text;
        const pull = isPull(d) ? d : undefined;
        const asked_ = (login: string) => Boolean(pull?.reviewers.some((r) => gh.same(r.login, login) && r.asked));
        // Teams and those who answered are only among the pull request's own.
        const others = pull?.reviewers.filter((r) => (r.team || !c?.people.some((x) => gh.same(x, r.login))) && !r.bot && r.state !== "pending") ?? [];
        const rows: PageRow[] = !c ? [] : o.what === "labels"
            ? c.labels.filter((l) => has(l.name)).slice(0, 200).map((l) => { const on = (o.new ? newLabels() : (d?.labels ?? [])).some((x) => gh.same(x.name, l.name)); return { k: "row", id: l.name, dot: l.color, label: l.name, on, do: ["gh.pick", { label: { ...l }, on: !on }] }; })
            : [...(o.what === "reviewers" ? others.map((r) => ({ login: r.login, team: r.team })) : []), ...c.people.filter((x) => o.what !== "reviewers" || !gh.same(x, pull?.author.login ?? "")).map((login) => ({ login, team: undefined }))].filter((x) => has(x.login)).slice(0, 200).map(({ login, team }) => {
                const on = o.what === "reviewers" ? asked_(login) : o.new ? newPeople().includes(login) : (d?.assignees ?? []).some((a) => gh.same(a.login, login));
                const r = o.what === "reviewers" ? pull?.reviewers.find((x) => gh.same(x.login, login)) : undefined;
                return { k: "row", id: login, face: { login, on: o.on, team }, label: login, detail: r?.state && !r.asked ? REVIEW_WORDS[r.state] : undefined, on, do: ["gh.pick", { login, team, on: !on }] };
            });
        return {
            title: o.what === "reviewers" ? "Reviewers" : o.what === "labels" ? "Labels" : "Assignees", loading: !c && !failed, error: c ? undefined : failed,
            search: { text: q(), placeholder: o.what === "labels" ? "Find a label" : "Find someone", do: ["gh.pick.find"] }, empty: w ? "No match" : o.what === "labels" ? "No labels" : "No one to ask", sections: [{ rows }],
        };
    };
});

page<One>("gh-edit", (o) => {
    const { place } = placed(() => o);
    const v = () => (place() ? (entryOf(place()!, o).data as GhPull | GhIssue | undefined) : undefined);
    const [title, setTitle] = createSignal(untrack(() => ""));
    const [base, setBase] = createSignal<string>();
    const [busy, setBusy] = createSignal(false);
    /** As it was when this opened: only what's changed here is sent, whatever it became meanwhile. */
    const [was, setWas] = createSignal<{ title: string; base?: string; repo: string }>();
    createEffect(() => { const d = v(); if (d && !untrack(was)) { const w = { title: d.title, base: isPull(d) ? d.base : undefined, repo: d.about.repo }; setTitle(w.title), setBase(w.base), setWas(w); } });
    const change = () => { const w = was(); if (!w) return undefined; const [t, b] = [title().trim(), base()?.trim()]; const next = { ...(t && t !== w.title ? { title: t } : {}), ...(w.base !== undefined && b && b !== w.base ? { base: b } : {}) }; return t && Object.keys(next).length ? next : undefined; };
    act({
        "gh.edit.title": (p) => void setTitle(p.text), "gh.edit.base": (p) => void setBase(p.text),
        async "gh.edit.save"() {
            const next = change();
            if (!next || busy()) return;
            setBusy(true);
            try {
                await gh.act(place()!, o.number, { do: "edit", ...next }, { issue: o.kind === "issue", repo: was()!.repo });
                return { close: 1 };
            } catch {
                // Said already.
            } finally {
                setBusy(false);
            }
        },
    });
    return () => ({
        title: `Edit #${o.number}`, loading: !v(),
        sections: v() && [{ rows: [{ k: "field" as const, id: "title", label: "Title", value: title(), lines: 2, draft: true, do: ["gh.edit.title"] as [string] }, base() !== undefined && { k: "field" as const, id: "base", label: "Merge into", value: base(), mono: true, draft: true, do: ["gh.edit.base"] as [string] }] }] || [],
        buttons: [{ k: "button", id: "save", label: "Save", tone: "accent", off: !change(), busy: busy(), do: ["gh.edit.save"] }],
    });
});

// ---- a new issue

const [newLabels, setNewLabels] = createSignal<GhLabel[]>([]);
const [newPeople, setNewPeople] = createSignal<string[]>([]);
let newFor: string | undefined;
page<At>("gh-new", (o) => {
    const { place } = placed(() => o);
    const [busy, setBusy] = createSignal(false);
    const [failed, setFailed] = createSignal<string>();
    // What's picked for one repository isn't there in another.
    if (newFor !== `${o.on}\n${o.cwd}`) (newFor = `${o.on}\n${o.cwd}`), setNewLabels([]), setNewPeople([]);
    createEffect(on(place, (p) => void (p && gh.choicesEntry(p).load())));
    const get = (k: string) => (place() ? gh.typed(place()!, `new:${k}`) : "");
    act({
        "gh.new.title": (p) => place() && gh.setTyped(place()!, "new:title", p.text), "gh.new.body": (p) => place() && gh.setTyped(place()!, "new:body", p.text),
        async "gh.new.make"() {
            const p = place();
            if (!p || busy() || !get("title").trim()) return;
            setBusy(true);
            setFailed(undefined);
            const [title, body] = [get("title"), get("body")];
            const c = gh.choicesEntry(p);
            try {
                if (c.loading || !c.data) await c.load();
                if (!c.data) throw new Error(c.error?.text ?? "Can't reach GitHub.");
                const n = await gh.newIssue(p, { repo: c.data.repo, title: title.trim(), body: body.trim(), labels: newLabels().map((l) => l.name), assignees: newPeople() });
                gh.sentText(p, "new:title", title);
                gh.sentText(p, "new:body", body);
                setNewLabels([]), setNewPeople([]);
                void gh.listEntry(p, "issue", OPEN).load();
                return { made: n.number, on: o.on, cwd: o.cwd };
            } catch (e) {
                setFailed(gh.failureOf(e).text);
            } finally {
                setBusy(false);
            }
        },
    });
    const pick = (what: string) => ["gh-pick", { on: o.on, cwd: o.cwd, kind: "issue", number: 0, what, new: true }] as [string, Record<string, unknown>];
    return () => ({
        title: "New issue", sub: basename(o.cwd), loading: !place(),
        sections: place() ? [
            { rows: [{ k: "field", id: "title", value: get("title"), placeholder: "Title", draft: true, do: ["gh.new.title"] }, { k: "field", id: "body", value: get("body"), placeholder: "Describe it", lines: 6, draft: true, do: ["gh.new.body"] }, failed() ? { k: "note", id: "failed", label: failed(), tone: "danger" } : undefined] },
            { rows: [{ k: "row", id: "labels", label: "Labels", value: newLabels().map((l) => l.name).join(", ") || undefined, go: pick("labels") }, { k: "row", id: "people", label: "Assignees", value: newPeople().join(", ") || undefined, go: pick("people") }] },
        ] : [],
        buttons: [{ k: "button", id: "make", label: "Create issue", tone: "accent", off: !get("title").trim(), busy: busy(), do: ["gh.new.make"] }],
    });
});

// ---- its files

const nameOf = (path: string) => path.slice(path.lastIndexOf("/") + 1);
const fileTag = (f: { from?: string; status?: string }) => (f.from ? `from ${f.from}` : f.status === "added" ? "New" : f.status === "deleted" ? "Deleted" : undefined);
/** Its files, read when first needed and again when it has new commits or another base (Files.tsx useFiles). */
function filesOf(o: One, more?: () => Shown) {
    const { place, away } = placed(() => o, () => [files(), more?.()]);
    const pull = () => (place() ? gh.pullEntry(place()!, o.number).data : undefined);
    const files = createMemo(() => (place() ? gh.filesEntry(place()!, o.number) : undefined));
    const marks = () => { const p = untrack(place); if (p) void gh.freshMarks(p, o.number); };
    createEffect(on(files, (f) => { if (!f) return; const v = untrack(pull); if (!f.data || (v && gh.moved(f.data, v))) void f.load(); else marks(); }));
    const back = () => { if (!document.hidden) marks(); };
    document.addEventListener("visibilitychange", back);
    onCleanup(() => document.removeEventListener("visibilitychange", back));
    return { place, away, pull, files };
}
view<One>("gh-files", (o) => {
    const { place, away, pull, files } = filesOf(o);
    return () => {
        const f = files();
        const v = pull();
        const d = f?.data;
        const error = away() ?? f?.error;
        const drafts = v && place() ? gh.reviewDrafts(place()!, v) : [];
        return {
            loading: (!d && !error) || undefined, trouble: d ? undefined : trouble(error, o), old: d && error ? error.text : undefined,
            stale: d && v && !f!.loading && gh.moved(d, v) ? (d.headOid !== v.headOid ? "New commits were pushed" : `It merges into ${v.base} now`) : undefined,
            viewed: d?.files.filter((x) => x.viewed).length, more: d?.more ? plural(d.more, "more file") : undefined, url: v && `${v.url}/files`,
            files: d?.files.map((x) => ({ path: x.path, dir: x.path.slice(0, x.path.lastIndexOf("/") + 1) || undefined, name: nameOf(x.path), add: x.added, del: x.removed, tag: fileTag(x), viewed: x.viewed, changed: x.changed, comments: (v?.threads.filter((t) => t.path === x.path && !t.resolved).length ?? 0) + drafts.filter((c) => c.path === x.path).length || undefined })),
        };
    };
});
/** One file's changes with what's said on its lines. `hunks`: only those (a guide's step). */
view<One & { path: string; hunks?: number[] }>("gh-file", (o) => {
    const { place } = placed(() => o);
    const pull = () => (place() ? gh.pullEntry(place()!, o.number).data : undefined);
    const all = () => (place() ? gh.filesEntry(place()!, o.number).data : undefined);
    const diff = createMemo(() => { const f = all()?.files.find((x) => x.path === o.path); return f && (o.hunks ? { ...f, hunks: o.hunks.map((i) => f.hunks[i]).filter((h) => h !== undefined) } : f); });
    const flat = createMemo(() => (diff()?.hunks ?? []).flatMap((h, hunk) => h.lines.map((l) => ({ l, hunk }))));
    /** Which lines are drawn: the commit's, by where each is in it, and the base's by what they say: it can move without a new name or commit. */
    const of = createMemo(() => all() && `${all()!.headOid} ${flat().length} ${flat().reduce((n, { l }) => { n = (Math.imul(Math.imul(n, 31) + (l.a ?? -1), 31) + (l.b ?? -1)) | 0; if (l.t === "del") for (let i = 0; i < l.text.length; i++) n = (Math.imul(n, 31) + l.text.charCodeAt(i)) | 0; return n; }, 7)}`);
    act({
        /** On the lines from `from` to `to`, counted over all that was drawn (`of`). Whether it's taken. */
        [`gh.comment:${o.hunks ?? ""}:${o.path}:${oneKey(o)}`](p) {
            const [d, v, lines] = [diff(), pull(), flat()];
            const at = Math.min(p.from, p.to), end = Math.max(p.from, p.to);
            const hunk = lines[at]?.hunk;
            if (!d || !v || hunk === undefined || !p.text.trim()) return false;
            if (p.of !== of()) return toast("These lines changed. Pick them again.", "error"), false;
            const some = (from: number, to: number) => lines.slice(Math.max(0, from), to).filter((x) => x.hunk === hunk).map((x) => x.l);
            gh.comment(place()!, v, d, all()!.headOid, { lines: some(at, end + 1), before: some(at - 2, at), after: some(end + 1, end + 3), text: p.text }, p.now);
            return true;
        },
    });
    return () => {
        const [d, v, p] = [diff(), pull(), place()];
        if (!d || !v || !p) return all() ? { gone: true } : { loading: true };
        const lines = flat().map((x) => x.l);
        const repo = repoAt(v.url);
        const on_ = (c: ReviewComment) => { const i = lines.findIndex((l) => { const r = lineRef(l); return r?.side === c.end.side && r.line === c.end.line; }); return i < 0 ? undefined : i; };
        const threads = v.threads.filter((t) => t.path === d.path).flatMap((t) => { const c = threadComment(t, d); const i = c && on_(c); return i === undefined ? [] : [{ i, thread: threadOf(t, repo) }]; });
        const drafts = gh.reviewDrafts(p, v).filter((c) => c.path === d.path).map((c) => ({ i: locate(c, lines), draft: { id: c.id, at: linesLabel(c), md: words(c.text, repo), going: gh.isGoing(c.id) || undefined } }));
        return {
            of: of(), note: d.note ?? (d.hunks.length ? undefined : "No lines to show"), cut: d.truncated || undefined, hunks: d.hunks.map((h) => ({ lines: diffRows({ ...d, hunks: [h] }).lines })), waiting: gh.waitingFor(p, v).length || undefined,
            on: [...threads, ...drafts.filter((x) => x.i !== undefined)], lost: o.hunks ? undefined : drafts.filter((x) => x.i === undefined).map((x) => x.draft),
        };
    };
});
act({
    "gh.viewed": async (p) => gh.setViewed(await placeOf(p as One), p.number, p.path, p.viewed),
    async "gh.draft.remove"(p) {
        const { p: at, v } = await pullOf(p as One);
        gh.setReviewDrafts(at, v, (all) => all.filter((c) => c.id !== p.draft));
    },
});

const VERDICTS: { id: Verdict; label: string; send: string }[] = [{ id: "comment", label: "Comment", send: "Send review" }, { id: "approve", label: "Approve", send: "Approve" }, { id: "changes", label: "Ask for changes", send: "Ask for changes" }];
page<One>("gh-review", (o) => {
    const { place } = placed(() => o);
    const v = () => (place() ? gh.pullEntry(place()!, o.number).data : undefined);
    const [verdict, setVerdict] = createSignal<Verdict>("comment");
    /** The commit it was begun on. */
    let seen: string | undefined;
    createEffect(() => { seen ??= v()?.headOid; });
    const [busy, setBusy] = createSignal(false);
    act({
        "gh.review.as": (p) => void setVerdict(p.verdict),
        "gh.review.body": (p) => v() && gh.setReviewBody(place()!, v()!, p.text),
        async "gh.review.send"() {
            if (busy() || !v()) return;
            setBusy(true);
            try {
                const sent = await gh.sendReview(place()!, v()!, verdict(), seen);
                if (sent === "moved") seen = v()?.headOid;
                return sent === true ? { close: 1 } : undefined;
            } finally {
                setBusy(false);
            }
        },
    });
    return () => {
        const [p, d] = [place(), v()];
        if (!p || !d) return { title: "Review", loading: true, sections: [] };
        const drafts = gh.waitingFor(p, d);
        const files = gh.filesEntry(p, o.number).data;
        const body = gh.reviewBody(p, d);
        const parts = reviewParts(drafts, files?.files ?? [], body);
        return {
            title: "Review", sub: `#${o.number}`,
            sections: [
                !d.mine && { rows: VERDICTS.map((x): PageRow => ({ k: "row", id: x.id, label: x.label, on: verdict() === x.id, do: ["gh.review.as", { verdict: x.id }] })) },
                { foot: drafts.length && files ? reviewWords(parts) : undefined, rows: [{ k: "field", id: "body", value: body, placeholder: drafts.length ? "Say something about it all (optional)" : "What do you think?", lines: 4, draft: true, do: ["gh.review.body"] }] },
            ],
            buttons: [{ k: "button", id: "send", label: VERDICTS.find((x) => x.id === verdict())!.send, tone: "accent", busy: busy(), off: verdict() !== "approve" && !parts.body && !parts.comments.length, do: ["gh.review.send"] }],
        };
    };
});

// ---- its checks

view<One>("gh-checks", (o) => {
    const { place, away } = placed(() => o);
    return () => {
        const e = place() && gh.pullEntry(place()!, o.number);
        const v = e?.data;
        const error = away() ?? e?.error;
        if (!v) return { loading: !error || undefined, trouble: trouble(error, o) };
        const all = v.checkRuns;
        const pending = all.some((c) => c.status === "pending");
        const line = timeline(all, pending ? Date.now() : 0);
        const row = (c: GhCheck) => ({
            id: c.id, name: c.name, status: c.status, note: c.note, required: c.required, url: c.url, job: c.status === "failed" ? c.job : undefined, bar: line?.at(c),
            took: c.startedAt && c.endedAt && c.endedAt > c.startedAt ? duration(c.endedAt - c.startedAt) : undefined, since: c.status === "pending" ? c.startedAt : undefined,
        });
        return {
            title: v.checks ? checkWords(v.checks) : all.length ? plural(all.length, "check") : undefined, counts: v.checks, total: v.checks && checksTotal(v.checks), took: line && !pending ? duration(line.to - line.from) : undefined, since: line && pending ? line.from : undefined,
            fix: Boolean(v.checks?.failed) || undefined, again: (Boolean(v.checks?.failed) && v.about.canWrite && all.some((c) => c.status === "failed" && c.run)) || undefined, busy: doings()[oneKey(o)],
            groups: checkGroups(all).map((g) => ({ name: g.name, rows: g.checks.map(row) })), more: v.moreChecks ? plural(v.moreChecks, "more check") : undefined, url: `${v.url}/checks`,
        };
    };
});

// ---- a guide through it

view<One>("gh-guide", (o) => {
    const { place, away, pull, files } = filesOf(o, () => { const e = entry(); return e && { error: e.error, at: e.at, load: () => read(e) }; });
    const entry = createMemo(() => { const p = place(); const v = pull(); return p && v && gh.guideEntry(p, gh.asOf(v)); });
    // One being written when this was left: waited for again.
    const read = (e: ReturnType<typeof gh.guideEntry>) => e.load().then(() => { if (e.data?.writing) write(); });
    const [failed, setFailed] = createSignal<string>();
    const write = () => {
        const [p, v] = [place(), pull()];
        if (!p || !v) return;
        setFailed(undefined);
        gh.writeGuide(p, gh.asOf(v)).catch((e) => setFailed(gh.failureOf(e).text));
    };
    createEffect(on(entry, (e) => { if (!e) return; if (!e.at) void read(e); else if (e.data?.writing) write(); }));
    act({
        [`gh.guide.write:${oneKey(o)}`]: write,
        [`gh.guide.read:${oneKey(o)}`]: (p) => { const g = entry()?.data?.guide; if (g && place()) gh.markStep(place()!, o.number, g.at, p.i, p.on); },
        [`gh.guide.again:${oneKey(o)}`]: () => { const p = place(); const e = entry(); return e ? read(e) : (p && gh.pullEntry(p, o.number).load()); },
    });
    return () => {
        const [p, v, e] = [place(), pull(), entry()];
        const g = e?.data?.guide;
        const error = away() ?? (v || !p ? e?.error : gh.pullEntry(p, o.number).error);
        if (!p || !v || !e?.data) return { loading: !error || undefined, trouble: trouble(error, o) };
        const writing = Boolean(e.data.writing) || undefined;
        if (!g) return { none: true, writing, files: plural(v.files, "file"), failed: failed() };
        const f = files()?.data;
        const repo = repoAt(v.url);
        const read = gh.stepsRead(p, o.number, g.at);
        // Its hunks are of the commit shown; else whole files are.
        const fresh = g.headOid === f?.headOid && g.base === f.base;
        return {
            writing, failed: failed(), by: modelName(g.model), at: g.at, read: read.length, stale: g.headOid !== v.headOid ? "New commits were pushed since this was written" : g.base !== v.base ? `Written against ${g.base}` : undefined, summary: words(g.summary, repo),
            steps: g.steps.map((s, i) => ({
                title: s.title, md: s.text ? words(s.text, repo) : undefined, check: s.check ? words(s.check, repo) : undefined, read: read.includes(i) || undefined, rest: s.rest,
                parts: s.parts.flatMap((x) => { const y = f?.files.find((z) => z.path === x.path); return y ? [{ path: x.path, dir: x.path.slice(0, x.path.lastIndexOf("/") + 1) || undefined, name: nameOf(x.path), add: y.added, del: y.removed, tag: fileTag(y), hunks: fresh ? x.hunks : undefined }] : []; }),
            })),
            more: f?.more ? plural(f.more, "more file") : undefined, url: `${v.url}/files`,
        };
    };
});
