import "../styles/project-changes.css";
import { createSignal, For, Match, Show, Switch } from "solid-js";
import { ChevronRight, FileDiff } from "lucide-solid";
import type { GitFileDiff } from "@shared/protocol";
import { dirOf, nameOf, type Change } from "../lib/inspector";
import { projectDiff, type ProjectList } from "../state/project-changes";
import { Counts, DiffView } from "./blocks/DiffView";

const KIND: Partial<Record<Change, string>> = { added: "Added", untracked: "New", deleted: "Deleted", renamed: "Renamed", typechange: "Type changed" };

function Row(p: { list: ProjectList; id: string; file: GitFileDiff }) {
    const [open, setOpen] = createSignal(false);
    const diff = projectDiff(p.list, p.id, open);
    return (
        <>
            <button type="button" class="pc-row" aria-expanded={open()} title={p.file.from ? `${p.file.from} → ${p.file.path}` : p.file.path} onClick={() => setOpen(!open())}>
                <ChevronRight size={14} class="pc-fold" />
                <span class="path">
                    <Show when={dirOf(p.file.path)}><span class="path-dir">{dirOf(p.file.path)}</span></Show>
                    <span class="path-base">{nameOf(p.file.path)}</span>
                </span>
                <Show when={KIND[p.file.change]}><span class="menu-item-note">{KIND[p.file.change]}</span></Show>
                <span class="stat"><Counts added={p.file.added} removed={p.file.removed} /></span>
            </button>
            <Show when={open()}>
                <Switch>
                    <Match when={diff()?.error}>{(e) => <p class="pc-more selectable" role="alert">{e()}</p>}</Match>
                    <Match when={diff()?.file}>
                        {(d) => (
                            <Show when={d().hunks.length} fallback={<p class="pc-more">{d().note || "No lines to show"}</p>}>
                                <div class="pc-diff"><DiffView diff={d()} class="inline" windowed /></div>
                            </Show>
                        )}
                    </Match>
                    <Match when={diff()}>{(d) => <p class="pc-more">{d().note || "No changes left in it."}</p>}</Match>
                </Switch>
            </Show>
        </>
    );
}

/** The chosen folder's uncommitted files before a session is there: which, and by how much; a file's lines open under it. */
export default function ProjectChanges(p: { changes: ProjectList; retry: () => void }) {
    return (
        <Switch fallback={<div class="blank" role="tabpanel" aria-label="Changes" aria-busy="true" />}>
            <Match when={p.changes()?.error}>
                {(error) => (
                    <div class="blank" role="tabpanel" aria-label="Changes">
                        <p class="blank-title selectable" role="alert">{error()}</p>
                        <button class="btn btn-sm" onClick={p.retry}>Try again</button>
                    </div>
                )}
            </Match>
            <Match when={p.changes()?.count === 0 && p.changes()}>
                {(c) => (
                    <div class="blank" role="tabpanel" aria-label="Changes">
                        <FileDiff size={22} /><p class="blank-title">{c().repo ? "No changes" : "Not a Git repository"}</p>
                    </div>
                )}
            </Match>
            <Match when={p.changes()}>
                {(c) => (
                    <div class="inspector-body insp-body pc-list" role="tabpanel" aria-label="Changes">
                        {/* By path: a file's row, and what's open under it, stays when the folder is read again. */}
                        <For each={[...c().files.keys()]}>
                            {(key) => <Show when={c().files.get(key)}>{(f) => <Row list={p.changes} id={key} file={f()} />}</Show>}
                        </For>
                        <Show when={c().more}>
                            <p class="pc-more">{`${c().atLeast ? "At least " : ""}${c().more.toLocaleString()} more`}</p>
                        </Show>
                    </div>
                )}
            </Match>
        </Switch>
    );
}
