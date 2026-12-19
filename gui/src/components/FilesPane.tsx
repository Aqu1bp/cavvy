import { createEffect, createMemo, createResource, createSignal, For, Match, on, onCleanup, Show, Switch } from "solid-js";
import { AtSign, ChevronDown, ChevronRight, Copy, File, Folder, ListTree, Pencil, RefreshCw, Search, X } from "lucide-solid";
import { app, rpcFor, toast, type SessionHandle } from "../state/app";
import { filePanel, projectKey } from "../state/file-panel";
import { refreshGitChanges } from "../state/changes";
import { addToChat } from "../lib/file-view";
import { copyText, isMod, mod } from "../lib/platform";
import { dirOf, nameOf } from "../lib/inspector";
import { Lines, ImageFile } from "./FileViewer";
import { ConfirmDialog } from "./ui/ConfirmDialog";
import { Spinner } from "./ui/bits";
import "../styles/files-pane.css";

const message = (e: unknown) => e instanceof Error ? e.message : String(e);

export default function FilesPane(p: { handle?: SessionHandle }) {
    const cwd = () => p.handle?.view.state.cwd ?? app.homeCwd;
    const key = () => cwd() && projectKey(cwd()!, p.handle?.id);
    return (
        <Show when={key()} keyed>
            {(key) => <ProjectFiles project={key} cwd={cwd()!} id={p.handle?.id} />}
        </Show>
    );
}

function ProjectFiles(p: { project: string; cwd: string; id?: string }) {
    const { target, select, drafts, update } = filePanel(p.project);
    const link = rpcFor(p.id);
    const scope = { cwd: p.cwd, sessionId: p.id };
    const path = createMemo(() => target()?.path);
    const draft = () => drafts().get(path() ?? "");
    const [tree, setTree] = createSignal(true);
    const [reload, setReload] = createSignal(0);
    const [query, setQuery] = createSignal("");
    const [filter, setFilter] = createSignal("");
    const [discard, setDiscard] = createSignal<string>();
    const [expanded, setExpanded] = createSignal(new Set<string>());
    createEffect(on(query, (q) => {
        const timer = setTimeout(() => setFilter(q.trim()), q ? 100 : 0);
        onCleanup(() => clearTimeout(timer));
    }));
    const reveal = (dir: string) => setExpanded((prev) => {
        const next = new Set(prev);
        for (let parent = dir; parent; parent = dirOf(parent.slice(0, -1))) next.add(parent);
        return next;
    });
    createEffect(on(path, (file) => { if (file) reveal(dirOf(file)); }));
    const toggle = (dir: string) => setExpanded((prev) => {
        const next = new Set(prev);
        if (next.has(dir)) next.delete(dir);
        else next.add(dir);
        return next;
    });

    // A branch asks for its children only while expanded. Filtering searches across collapsed folders too.
    function Branch(b: { dir: string; depth: number }) {
        const [limit, setLimit] = createSignal(200);
        const [entries] = createResource(() => ({ q: b.dir ? "" : filter(), refresh: reload() }), async ({ q }) => {
            try {
                const paths = q ? await link.call("fs.mentions", { cwd: p.cwd, query: q })
                    : await link.call("fs.children", { cwd: p.cwd, dir: b.dir });
                return { paths };
            } catch (e) {
                return { paths: [], error: message(e) };
            }
        });
        const note = () => entries.loading ? "Loading…" : entries()?.error ?? (filter() ? "No matches" : "Empty folder");
        return (
            <div class="ft-branch" style={{ "--depth": b.depth }}>
                <For each={entries.loading ? [] : entries()?.paths.slice(0, limit())} fallback={<div class="ft-note">{note()}</div>}>
                    {(entry) => {
                        const folder = entry.endsWith("/");
                        const name = nameOf(folder ? entry.slice(0, -1) : entry);
                        const open = () => expanded().has(entry);
                        const choose = () => {
                            if (!folder) return select({ path: entry });
                            if (!filter()) return toggle(entry);
                            setQuery("");
                            setFilter("");
                            reveal(entry);
                        };
                        return <>
                            <button class="ft-entry" title={entry} aria-expanded={folder ? open() : undefined}
                                aria-current={path() === entry ? "true" : undefined} onClick={choose}>
                                <Show when={folder} fallback={<File size={14} />}>
                                    <Show when={open() && !filter()} fallback={<ChevronRight size={14} />}><ChevronDown size={14} /></Show>
                                </Show>
                                <span class="truncate">{filter() ? entry : name}</span>
                                <Show when={drafts().has(entry)}><span aria-label="Editing">•</span></Show>
                            </button>
                            <Show when={folder && !filter() && open()}>
                                <Branch dir={entry} depth={b.depth + 1} />
                            </Show>
                        </>;
                    }}
                </For>
                <Show when={(entries()?.paths.length ?? 0) > limit()}>
                    <button class="ft-entry" onClick={() => setLimit((n) => n + 200)}>Show more</button>
                </Show>
            </div>
        );
    }

    const [file, { refetch }] = createResource(() => {
        const selected = path();
        return selected ? { path: selected, refresh: reload() } : undefined;
    }, async ({ path }) => {
        try {
            return { content: await link.call("fs.document", { ...scope, path }) };
        } catch (e) {
            return { error: message(e) };
        }
    });
    const content = () => file.loading ? undefined : file()?.content;
    const textFile = () => {
        const f = content();
        return f?.kind === "text" ? f : undefined;
    };
    const imageFile = () => {
        const f = content();
        return f?.kind === "image" ? f : undefined;
    };
    const edit = () => {
        const f = content();
        if (f?.kind !== "text" || !f.version) return;
        const original = f.text.replace(/\r\n?/g, "\n");
        update(path()!, { version: f.version, original, text: original });
    };
    const save = async () => {
        const d = draft();
        const name = path();
        if (!name || !d || d.saving || d.text === d.original) return;
        update(name, { ...d, saving: true, error: undefined });
        try {
            await link.call("fs.save", { ...scope, path: name, version: d.version, text: d.text });
        } catch (e) {
            update(name, { ...d, error: message(e) });
            return;
        }
        update(name);
        if (name === path()) void refetch();
        refreshGitChanges();
        toast("File saved", "success");
    };
    const cancel = () => {
        const d = draft();
        if (d && d.text !== d.original) setDiscard(path());
        else update(path()!);
    };
    const copy = async () => {
        if (await copyText(content()!.path)) toast("Path copied", "success");
    };
    return (
        <section class="insp-body ft-panel" role="tabpanel" aria-label="Files" onKeyDown={(e) => {
            if (draft() && isMod(e) && e.key.toLowerCase() === "s") {
                e.preventDefault();
                void save();
            }
        }}>
            <header class="ft-bar">
                <span class="truncate selectable" title={path()}><bdi dir="ltr">{path()}</bdi></span>
                <Show when={draft()} fallback={<>
                    <Show when={textFile()?.version}>
                        <button class="icon-btn" aria-label="Edit file" data-tip="Edit file" onClick={edit}><Pencil size={15} /></button>
                    </Show>
                    <Show when={content()}>
                        <button class="icon-btn" aria-label="Copy path" data-tip="Copy path" onClick={copy}><Copy size={15} /></button>
                        <button class="icon-btn" aria-label="Add to chat" data-tip="Add to chat" onClick={() => addToChat(path()!)}><AtSign size={15} /></button>
                    </Show>
                    <button class="icon-btn" aria-label="Refresh files" data-tip="Refresh files" onClick={() => setReload((n) => n + 1)}><RefreshCw size={15} /></button>
                </>}>
                    {(d) => <>
                        <button class="btn btn-sm" disabled={d().saving} onClick={cancel}>Cancel</button>
                        <button class="btn btn-sm btn-primary" data-tip={`Save (${mod}S)`} disabled={d().saving || d().text === d().original} onClick={save}>Save</button>
                    </>}
                </Show>
                <button class="icon-btn" aria-label="File tree" data-tip="File tree" aria-pressed={tree()} onClick={() => setTree(!tree())}><ListTree size={16} /></button>
            </header>
            <div class="ft-main">
                <div class="fv-body">
                    <Switch>
                        <Match when={!path()}>
                            <div class="blank"><Folder size={23} /><p class="blank-title">Open files appear here</p>
                                <Show when={tree()} fallback={<button class="btn btn-sm" onClick={() => setTree(true)}>Show files</button>}>
                                    <p>Pick a file in the tree.</p>
                                </Show>
                            </div>
                        </Match>
                        <Match when={draft()}>
                            {(d) => <>
                                <Show when={path()} keyed>{(name) => (
                                    <textarea class="ft-editor" aria-label="Edit file contents" spellcheck={false} wrap="off" readOnly={d().saving}
                                        ref={(el) => queueMicrotask(() => el.focus())}
                                        value={d().text} onInput={(e) => update(name, { ...d(), text: e.currentTarget.value })} />
                                )}</Show>
                                <Show when={d().error} fallback={<Show when={d().text !== d().original}><div class="ft-note">Unsaved changes</div></Show>}>
                                    <div role="alert" class="ft-note">{d().error}</div>
                                </Show>
                            </>}
                        </Match>
                        <Match when={file.loading}><div class="blank"><Spinner size={18} /></div></Match>
                        <Match when={file()?.error}><div role="alert" class="blank">{file()?.error}</div></Match>
                        <Match when={textFile()}>
                            {(f) => <Lines text={f().text} path={path()!} line={target()?.line} jump={reload()} />}
                        </Match>
                        <Match when={imageFile()}>
                            {(f) => <ImageFile file={f()} />}
                        </Match>
                        <Match when={content()}><div class="blank">{content()?.kind === "large" ? "File too large to display" : "Binary file"}</div></Match>
                    </Switch>
                </div>
                <Show when={tree()}>
                    <aside class="ft-tree" aria-label="Project files">
                        <label><Search size={14} /><input placeholder="Filter files" aria-label="Filter files" value={query()} onInput={(e) => setQuery(e.currentTarget.value)} />
                            <Show when={query()}><button aria-label="Clear filter" onClick={() => setQuery("")}><X size={13} /></button></Show>
                        </label>
                        <div class="ft-scroll"><Branch dir="" depth={0} /></div>
                    </aside>
                </Show>
            </div>
            <ConfirmDialog open={!!discard()} title="Discard your edits?" confirmLabel="Discard" onClose={() => setDiscard(undefined)}
                onConfirm={() => { update(discard()!); void refetch(); }}>Your changes to {nameOf(discard() ?? "")} will be lost.</ConfirmDialog>
        </section>
    );
}
