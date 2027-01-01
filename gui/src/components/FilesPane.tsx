// The Files tab: the project's tree beside the one place a file opens in Cavvy (Go to file, Search in project and the
// diff reader's View file all come here). Code is drawn only where it's in view (FileLines), Markdown rendered or as
// its text, images as images; a UTF-8 text file can be edited and saved.

import { createEffect, createMemo, createSignal, For, Match, on, Show, Switch, untrack } from "solid-js";
import { AtSign, ChevronDown, ChevronRight, Copy, File, Folder, Hash, ListTree, Pencil, RefreshCw, Search, SquareArrowOutUpRight, X } from "lucide-solid";
import { app, editorReaches, toast, type SessionHandle } from "../state/app";
import { openOutside, projectKey, unsaved } from "../state/file-panel";
import { FILES_PAGE, fileFilter, projectFiles } from "../state/project-files";
import { addToChat } from "../lib/file-view";
import { copyText, isMod, mod } from "../lib/platform";
import { dirOf, nameOf } from "../lib/inspector";
import { Lines, ImageFile } from "./FileLines";
import { Markdown } from "./blocks/Markdown";
import { ConfirmDialog } from "./ui/ConfirmDialog";
import { Segmented, Spinner } from "./ui/bits";
import "../styles/files-pane.css";

export default function FilesPane(p: { handle?: SessionHandle }) {
    const cwd = () => p.handle?.view.state.cwd ?? app.homeCwd;
    const key = () => cwd() && JSON.stringify([p.handle?.id, projectKey(cwd()!, p.handle?.id)]);
    return (
        <Show when={key()} keyed>
            {(_key) => <ProjectFiles cwd={cwd()!} id={p.handle?.id} />}
        </Show>
    );
}

function ProjectFiles(p: { cwd: string; id?: string }) {
    const { panel, directory, reveal, toggle, document, refresh } = projectFiles(p.cwd, p.id);
    const { target, select, drafts, expanded } = panel;
    const path = createMemo(() => target()?.path);
    const { loaded, refresh: refetch, draft, edit, type, discard: drop, markdown, save } = document(path);
    const [tree, setTree] = createSignal(true);
    const { query, setQuery, filter } = fileFilter();
    let filterInput: HTMLInputElement | undefined;
    const [discard, setDiscard] = createSignal<string>();
    createEffect(on(path, (file) => { if (file) reveal(dirOf(file)); }));

    // A branch asks for its children only while expanded. Filtering searches across collapsed folders too.
    function Branch(b: { dir: string; depth: number }) {
        const { list: listed, limit, more } = directory(b.dir, filter);
        const note = () => !listed() ? "Loading…" : listed()!.error ?? (filter() ? "No matches" : "Empty folder");
        return (
            <div class="ft-branch" style={{ "--depth": b.depth }}>
                <For each={listed()?.paths.slice(0, limit())} fallback={<div class="ft-note">{note()}</div>}>
                    {(entry) => {
                        const folder = entry.endsWith("/");
                        const name = nameOf(folder ? entry.slice(0, -1) : entry);
                        const open = () => expanded().has(entry);
                        const choose = () => {
                            if (!folder) return select({ path: entry });
                            if (!filter()) return toggle(entry);
                            setQuery("");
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
                <Show when={(listed()?.paths.length ?? 0) > limit()}>
                    <button class="ft-entry" onClick={more}>Show more</button>
                </Show>
                <Show when={filter() && listed()?.paths.length === FILES_PAGE}>
                    <div class="ft-note">First {FILES_PAGE} matches</div>
                </Show>
            </div>
        );
    }

    const content = () => loaded()?.content;
    const textFile = () => {
        const f = content();
        return f?.kind === "text" ? f : undefined;
    };
    const imageFile = () => {
        const f = content();
        return f?.kind === "image" ? f : undefined;
    };
    // Each time it's asked to go to a line (the same one again included).
    const [jump, setJump] = createSignal(0);
    createEffect(on(target, () => setJump((n) => n + 1)));
    const [raw, setRaw] = createSignal(false);
    // Opened at a line (a search's), Markdown shows its text, where the line is.
    createEffect(on(path, () => setRaw(Boolean(untrack(target)?.line))));
    const [lineOpen, setLineOpen] = createSignal(false);
    let lineInput: HTMLInputElement | undefined;
    const askLine = () => {
        setLineOpen(true);
        queueMicrotask(() => lineInput?.focus());
    };
    const goTo = (v: string) => {
        const n = Number.parseInt(v, 10);
        setLineOpen(false);
        if (n > 0) {
            setRaw(true);
            select({ path: path()!, line: n });
        }
    };
    // An edit under way is where the line is looked for: the caret goes to it.
    let editor: HTMLTextAreaElement | undefined;
    const toLine = (el: HTMLTextAreaElement, line?: number) => {
        if (!line) return;
        let at = 0;
        for (let i = 1; i < line && at >= 0; i++) at = el.value.indexOf("\n", at) + 1 || -1;
        if (at < 0) return;
        el.setSelectionRange(at, at);
        el.scrollTop = Math.max(0, (line - 1) * (parseFloat(getComputedStyle(el).lineHeight) || 20) - el.clientHeight / 3);
    };
    createEffect(on(target, (t) => editor?.isConnected && toLine(editor, t?.line), { defer: true }));
    const inEditor = () => void openOutside(p.cwd, p.id, path()!, target()?.line);
    const cancel = () => {
        const d = draft();
        if (d && unsaved(d)) setDiscard(path());
        else drop(path()!);
    };
    const copy = async () => {
        if (await copyText(content()!.path)) toast("Path copied", "success");
    };
    return (
        <section class="insp-body ft-panel" role="tabpanel" aria-label="Files" onKeyDown={(e) => {
            const field = (e.target as HTMLElement).matches?.("input, textarea");
            if (draft() && isMod(e) && e.key.toLowerCase() === "s") {
                e.preventDefault();
                void save();
            } else if (e.ctrlKey && !e.metaKey && !e.altKey && e.key.toLowerCase() === "g" && textFile() && !draft()) {
                // Ctrl+G, as editors have it: go to a line.
                e.preventDefault();
                askLine();
            } else if (e.key === "Escape" && field && !e.defaultPrevented && !e.metaKey && !e.ctrlKey && !e.altKey) {
                // Typed where a file is edited or looked for, Esc is this tab's: it doesn't stop the session (App.tsx).
                e.preventDefault();
                if (e.target === filterInput) setQuery("");
            }
        }}>
            <header class="ft-bar">
                <span class="truncate selectable" title={path()}><bdi dir="ltr">{path()}</bdi></span>
                <Show when={draft()} fallback={<>
                    <Show when={textFile() && markdown()}>
                        <Segmented size="sm" label="Show Markdown" value={raw() ? "raw" : "rendered"} onChange={(v) => setRaw(v === "raw")} options={[{ value: "rendered", label: <>Rendered</> }, { value: "raw", label: <>Raw</> }]} />
                    </Show>
                    <Show when={textFile()}>
                        <Show when={lineOpen()} fallback={
                            <button class="icon-btn" aria-label="Go to line" data-tip="Go to line (Ctrl+G)" onClick={askLine}><Hash size={15} /></button>
                        }>
                            <input ref={lineInput} class="input input-sm mono fv-line-in" inputmode="numeric" placeholder="Line" aria-label="Line number"
                                onKeyDown={(e) => {
                                    if (e.key === "Enter") goTo(e.currentTarget.value);
                                    else if (e.key === "Escape") {
                                        e.preventDefault();
                                        setLineOpen(false);
                                    }
                                }}
                                onBlur={() => setLineOpen(false)} />
                        </Show>
                    </Show>
                    <Show when={textFile()?.version}>
                        <button class="icon-btn" aria-label="Edit file" data-tip="Edit file" onClick={edit}><Pencil size={15} /></button>
                    </Show>
                    <Show when={content()}>
                        <Show when={editorReaches(p.id)}>
                            <button class="icon-btn" aria-label="Open in editor" data-tip="Open in editor" onClick={inEditor}><SquareArrowOutUpRight size={15} /></button>
                        </Show>
                        <button class="icon-btn" aria-label="Copy path" data-tip="Copy path" onClick={copy}><Copy size={15} /></button>
                        <button class="icon-btn" aria-label="Add to chat" data-tip="Add to chat" onClick={() => addToChat(path()!)}><AtSign size={15} /></button>
                    </Show>
                    <button class="icon-btn" aria-label="Refresh files" data-tip="Refresh files" onClick={refresh}><RefreshCw size={15} /></button>
                </>}>
                    {(d) => <>
                        <button class="btn btn-sm" disabled={d().saving} onClick={cancel}>Cancel</button>
                        <button class="btn btn-sm btn-primary" data-tip={`Save (${mod}S)`} disabled={d().saving || !unsaved(d())} onClick={() => void save()}>Save</button>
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
                                        ref={(el) => {
                                            editor = el;
                                            queueMicrotask(() => {
                                                el.focus();
                                                toLine(el, untrack(target)?.line);
                                            });
                                        }}
                                        value={d().text} onInput={(e) => type(name, e.currentTarget.value)} />
                                )}</Show>
                                <Show when={d().error} fallback={<Show when={unsaved(d())}><div class="ft-note">Unsaved changes</div></Show>}>
                                    <div role="alert" class="ft-note">{d().error}</div>
                                </Show>
                            </>}
                        </Match>
                        <Match when={!loaded()}><div class="blank"><Spinner size={18} /></div></Match>
                        <Match when={loaded()?.error}><div role="alert" class="blank">{loaded()?.error}</div></Match>
                        <Match when={markdown() && !raw() && textFile()}>
                            {(f) => <div class="fv-md"><Markdown text={f().text} sessionId={p.id} /></div>}
                        </Match>
                        <Match when={textFile()}>
                            {(f) => <Lines text={f().text} path={path()!} line={target()?.line} jump={jump()} />}
                        </Match>
                        <Match when={imageFile()}>
                            {(f) => <ImageFile file={f()} />}
                        </Match>
                        <Match when={content()}>
                            <div class="blank">
                                <p>{content()?.kind === "large" ? "File too large to display" : "Binary file"}</p>
                                <Show when={editorReaches(p.id)}>
                                    <button class="btn btn-sm" onClick={inEditor}>Open in editor</button>
                                </Show>
                            </div>
                        </Match>
                    </Switch>
                </div>
                <Show when={tree()}>
                    <aside class="ft-tree" aria-label="Project files">
                        <label><Search size={14} /><input ref={filterInput} placeholder="Filter files" aria-label="Filter files" value={query()} onInput={(e) => setQuery(e.currentTarget.value)} />
                            <Show when={query()}><button aria-label="Clear filter" onClick={() => setQuery("")}><X size={13} /></button></Show>
                        </label>
                        <div class="ft-scroll"><Branch dir="" depth={0} /></div>
                    </aside>
                </Show>
            </div>
            <ConfirmDialog open={!!discard()} title="Discard your edits?" confirmLabel="Discard" onClose={() => setDiscard(undefined)}
                onConfirm={() => { drop(discard()!); refetch(); }}>Your changes to {nameOf(discard() ?? "")} will be lost.</ConfirmDialog>
        </section>
    );
}
