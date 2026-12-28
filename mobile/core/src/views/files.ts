// The project's files: its tree, a file shown or edited, and what's in them searched. The Files tab's own state
// (gui/src/state/file-panel.ts), so an edit begun is kept as the window keeps it.

import { batch, createEffect, createMemo, createSignal, on, onCleanup, untrack } from "solid-js";
import type { FileContent, ProjectSearchResult } from "@shared/protocol";
import { mentionOf } from "../../../../gui/src/lib/file-view";
import { dirOf, nameOf } from "../../../../gui/src/lib/inspector";
import { linePath } from "../../../../gui/src/lib/live-line";
import { app, connFor, handleFor, homeOn, rpcFor, toast, wasDeleted } from "../../../../gui/src/state/app";
import { changedOutside, refreshGitChanges, sessionReadReady } from "../../../../gui/src/state/changes";
import { afterFailure, filePanel, inProject, openOutside, projectKey, sameList, unsaved } from "../../../../gui/src/state/file-panel";
import { act } from "../act";
import { boxFor, typed } from "../composer";
import { copyText } from "../platform";
import { machineOfKey } from "../hub";
import { view } from "../view";
import { createProjectSearch, foundLine } from "../../../../gui/src/state/project-search";
import { words } from "../rows";

const MATCHES = 200;
interface At {
    /** The session whose folder it is; none, the folder a new session would work in. */
    id?: string;
}
const cwdOf = (id?: string) => (id ? handleFor(id)?.view.state.cwd : app.homeCwd);
const text = (e: unknown) => (e instanceof Error ? e.message : String(e));
/** What may have changed the files (FilesPane.tsx); undefined while they can't be read. */
const changed = (id?: string) => {
    const h = handleFor(id);
    if (id ? !h || !sessionReadReady(h) : connFor(undefined) !== "open") return undefined;
    const s = h?.view.state;
    return `${s?.filesChanged} ${s?.edits} ${s?.busy} ${s?.sideChat?.status} ${changedOutside()}`;
};

type List = { q: string; paths: string[]; error?: string };

view<At>("files", ({ id }) => {
    const cwd = createMemo(() => cwdOf(id));
    const panel = createMemo(() => (cwd() ? filePanel(projectKey(cwd()!, id)) : undefined));
    const [filter, setFilter] = createSignal("");
    const [again, setAgain] = createSignal(0);
    const [lists, setLists] = createSignal<Record<string, List>>({});
    const [more, setMore] = createSignal<Record<string, number>>({});
    act({
        "files.filter": (p) => void setFilter(p.text.trim()),
        "files.toggle": (p) =>
            void panel()?.setExpanded((prev) => {
                const next = new Set(prev);
                if (!next.delete(p.dir)) next.add(p.dir);
                return next;
            }),
        /** A folder found by the filter: shown where it is. */
        "files.reveal"(p) {
            batch(() => {
                setFilter("");
                panel()?.setExpanded((prev) => {
                    const next = new Set(prev);
                    for (let d = p.dir as string; d; d = dirOf(d.slice(0, -1))) next.add(d);
                    return next;
                });
            });
        },
        "files.more": (p) => void setMore((m) => ({ ...m, [p.dir]: (m[p.dir] ?? MATCHES) + MATCHES })),
        "files.refresh": () => void setAgain((n) => n + 1),
    });
    /** The folders listed: the top one, and those open whose own are too. Filtering searches across closed ones. */
    const wanted = createMemo(() => {
        if (filter()) return [""];
        const open = panel()?.expanded() ?? new Set<string>();
        return ["", ...[...open].filter((d) => { for (let up = dirOf(d.slice(0, -1)); up; up = dirOf(up.slice(0, -1))) if (!open.has(up)) return false; return true; })];
    });
    const asks = new Map<string, number>();
    let n = 0;
    const read = async (dir: string, q: string) => {
        const c = cwd();
        if (!c) return;
        const mine = ++n;
        asks.set(dir, mine);
        const link = rpcFor(id);
        const had = lists()[dir];
        let got: List;
        try {
            const paths = q ? await link.call("fs.mentions", { cwd: c, query: q, limit: MATCHES }) : await link.call("fs.children", { cwd: c, dir });
            got = had && !had.error && had.q === q && sameList(had.paths, paths) ? had : { q, paths };
        } catch (e) {
            got = afterFailure(had?.q === q ? had : undefined, e, (error) => ({ q, paths: [], error }));
        }
        if (asks.get(dir) === mine && got !== lists()[dir]) setLists((l) => ({ ...l, [dir]: got }));
    };
    let seen = "";
    createEffect(
        on([wanted, () => changed(id), again, filter, cwd], ([dirs, now, times, q, c]) => {
            if (now === undefined) return;
            const at = `${now} ${times} ${c}`;
            const all = at !== seen;
            seen = at;
            const timer = setTimeout(() => { for (const d of dirs) if (all || lists()[d]?.q !== q) void read(d, q); }, q ? 100 : 0);
            onCleanup(() => clearTimeout(timer));
        }),
    );
    return () => {
        const p = panel();
        const q = filter();
        const rows: { path: string; name: string; d: number; folder?: true; open?: true; editing?: true; note?: string }[] = [];
        const branch = (dir: string, d: number) => {
            const l = lists()[dir];
            if (!l || l.q !== q) return void rows.push({ path: `${dir}?`, name: "", d, note: "" });
            if (l.error || !l.paths.length) return void rows.push({ path: `${dir}?`, name: "", d, note: l.error ?? (q ? "No matches" : "Empty folder") });
            const limit = more()[dir] ?? MATCHES;
            for (const e of l.paths.slice(0, limit)) {
                const folder = e.endsWith("/");
                const open = folder && !q && p!.expanded().has(e);
                rows.push({ path: e, name: q ? e : nameOf(folder ? e.slice(0, -1) : e), d, folder: folder || undefined, open: open || undefined, editing: p!.drafts().has(e) || undefined });
                if (open) branch(e, d + 1);
            }
            if (l.paths.length > limit) rows.push({ path: `${dir}+`, name: "Show more", d, note: "more" });
        };
        if (p) branch("", 0);
        return { cwd: cwd(), filter: q, rows, capped: Boolean(q && lists()[""]?.paths.length === MATCHES) || undefined };
    };
});

/** One file: its text, as Markdown or lines, or a picture; and the edit under way. */
view<At & { path: string; line?: number }>("file", ({ id, path: given, line }) => {
    const cwd = cwdOf(id)!;
    // One the model or a call names is whole: in the project, it's the file its list has; elsewhere, it's only read.
    const path = linePath(given, { cwd });
    const away = path.startsWith("/");
    // "Open on <Mac>": a server has no screen to open it on.
    const box = machineOfKey(id === undefined ? homeOn() : (app.sessions.find((s) => s.id === id) ?? app.archived.find((s) => s.id === id))?.machine);
    const mac = box && !box.via && /^(darwin|macos)$/.test(box.platform) ? box.name : undefined;
    const panel = filePanel(projectKey(cwd, id));
    const link = rpcFor(id);
    const scope = { cwd, sessionId: id };
    const [read, setRead] = createSignal<{ content?: FileContent; error?: string }>();
    const [raw, setRaw] = createSignal(Boolean(line));
    const draft = () => panel.drafts().get(path);
    let n = 0;
    const load = async () => {
        const mine = ++n;
        const had = untrack(read);
        const have = had?.content && "rev" in had.content ? had.content.rev : undefined;
        let got: { content?: FileContent; error?: string };
        try {
            const r = await inProject(link, cwd, id, async () => {
                const outside = async () => ({ ...(await link.call("fs.read", { ...scope, path: given })), version: undefined });
                if (away) return outside();
                return link.call("fs.document", { ...scope, path, ...(have && { have }) }).catch((e) => {
                    // In the folder by its name, but a link to one of the session's other folders.
                    if ((e as { code?: string }).code === "outside") return outside();
                    throw e;
                });
            });
            got = r.kind === "same" ? had! : { content: r };
        } catch (e) {
            got = afterFailure(had, e, (error) => ({ error }));
        }
        if (mine === n) setRead(got);
    };
    createEffect(on(() => changed(id), (now) => now !== undefined && void load()));
    const isMd = /\.(md|markdown|mdx)$/i.test(path);
    act({
        [`file.raw:${given}`]: (p) => void setRaw(p.on),
        [`file.refresh:${given}`]: load,
        [`file.edit:${given}`]() {
            const f = read()?.content;
            if (f?.kind !== "text" || !f.version) return;
            const original = f.text.replace(/\r\n/g, "\n");
            panel.update(path, { version: f.version, original, text: original });
        },
        [`file.typed:${given}`](p) {
            const d = draft();
            if (d && !d.saving) panel.update(path, { ...d, text: p.text });
        },
        [`file.discard:${given}`]: () => panel.update(path),
        async [`file.save:${given}`](p) {
            const d = draft() && { ...draft()!, ...(p.text !== undefined && { text: p.text as string }) };
            if (!d || d.saving) return false;
            if (!unsaved(d)) return void panel.update(path);
            panel.update(path, { ...d, saving: true, error: undefined });
            try {
                await inProject(link, cwd, id, () => link.call("fs.save", { ...scope, path, version: d.version, text: d.text }));
            } catch (e) {
                panel.update(path, { ...d, saving: undefined, error: text(e) });
                return false;
            }
            batch(() => {
                const f = read()?.content;
                if (f?.kind === "text") {
                    const { version: _version, rev: _rev, ...rest } = f;
                    n++;
                    setRead({ content: { ...rest, text: d.text } });
                }
                panel.update(path);
            });
            refreshGitChanges();
            void load();
            toast("File saved", "success");
            return true;
        },
        /** In the editor of the Mac it's on. */
        [`file.editor:${given}`]: async () => {
            if (await openOutside(cwd, id, path, line)) toast(`Opened on ${mac}`, "success");
        },
        async [`file.copyPath:${given}`]() {
            if (await copyText(read()?.content?.path ?? path)) toast("Path copied", "success");
        },
    });
    return () => {
        const r = read();
        const f = r?.content;
        const d = draft();
        const base = { path, name: nameOf(path), dir: dirOf(path).replace(/\/$/, ""), md: isMd || undefined, raw: raw() || undefined, loading: !r || undefined, error: r?.error, mac, editable: (f?.kind === "text" && Boolean(f.version)) || undefined };
        // An edit's text is Swift's once it has begun: what's typed there isn't sent back.
        if (d) return { ...base, editing: { original: untrack(() => draft()!.text), saving: d.saving || undefined, error: d.error, unsaved: unsaved(d) || undefined } };
        if (!f) return base;
        if (f.kind === "text") return { ...base, kind: "text", ...(isMd && !raw() ? { blocks: words({ session: id ?? "" }, f.text, { flow: true }) } : { text: f.text }) };
        if (f.kind === "image") return { ...base, kind: "image", type: f.mediaType, data: f.data };
        return { ...base, kind: f.kind, note: f.kind === "large" ? "File too large to display" : "Binary file" };
    };
});

// Swift holds the edits and the last reply. Sending the old files on every keystroke can cost more than the search.
view<At>("project-search", ({ id }, key) => {
    const project = createProjectSearch(200);
    onCleanup(project.cancel);
    const action = `search.ask:${key}`;
    const [answer, setAnswer] = createSignal<{ rev: number; result?: ProjectSearchResult; error?: string }>({ rev: 0 });
    type Ask = { rev: number; query: string; caseSensitive?: boolean; wholeWord?: boolean; regex?: boolean };
    const [ask, setAsk] = createSignal<Ask>();
    act({ [action]: ({ rev, query, caseSensitive, wholeWord, regex }) => void setAsk({ rev, query, caseSensitive, wholeWord, regex }) });
    // Panels can be opened before the chat. Hold the latest edit until its folder and connection are known.
    const folder = createMemo(() => {
        const cwd = cwdOf(id);
        return cwd && projectKey(cwd, id);
    });
    const problem = createMemo(() => {
        if (!id || folder()) return;
        if (wasDeleted(id)) return "That session was deleted.";
        return app.opening?.id === id ? app.opening.error : undefined;
    });
    createEffect(on([ask, folder, problem], ([a, at, error], before) => {
        if (!a) return;
        const { rev, query, caseSensitive, wholeWord, regex } = a;
        if (!query.trim() || error) {
            project.cancel();
            setAnswer({ rev, error: query.trim() ? error : undefined });
            return;
        }
        if (before && (at !== before[1] || before[2])) {
            project.cancel();
            // The edit is still pending. Do not leave the previous folder's matches on screen.
            setAnswer({ rev: rev - 1 });
        }
        if (!at) return;
        const scope = id ? { sessionId: id } : { cwd: cwdOf(id) };
        project.search(rpcFor(id), { ...scope, query, caseSensitive, wholeWord, regex },
            (result, error) => setAnswer({ rev, result, error }));
    }));
    return () => {
        const { rev, result, error } = answer();
        return { action, rev, error, files: result?.files, matches: result?.matches, line: foundLine(result) };
    };
});

act({
    /** The file as an @-mention at the end of what's in the message box. */
    mention(p) {
        const b = boxFor(p.id);
        const had = b.draft.text();
        const next = `${had}${/\S$/.test(had) ? " " : ""}${mentionOf(p.path)} `;
        typed(p.id, next);
        b.setRev((n) => n + 1);
    },
});
