import "../styles/project-changes.css";
import { createResource, createSignal, For, Match, Show, Switch } from "solid-js";
import { ChevronRight, FileDiff } from "lucide-solid";
import type { FileDiff as Lines } from "@shared/protocol";
import { dirOf, nameOf, type Change } from "../lib/inspector";
import { rpcFor } from "../state/app";
import { Counts, DiffView } from "./blocks/DiffView";

export type FolderFile = { path: string; change: Change; added: number; removed: number; from?: string };
export type FolderChanges = { cwd: string; repo: boolean; files: FolderFile[]; count: number; more: number; atLeast: boolean; added: number; removed: number; error?: string };

const KIND: Partial<Record<Change, string>> = { added: "Added", untracked: "New", deleted: "Deleted", renamed: "Renamed", typechange: "Type changed" };

/**
 * One file's row, and its lines under it once it's opened: read then, and again each time the folder is (`file` is a
 * new object then), the lines shown staying until the new ones are in.
 */
function Row(p: { cwd: string; file: FolderFile }) {
    const [open, setOpen] = createSignal(false);
    const [diff] = createResource(
        () => open() && p.file,
        (f) => rpcFor(undefined).call("git.changes", { cwd: p.cwd, path: f.path }).then((g): Lines => g.files.find((x) => x.path === f.path) ?? { path: f.path, status: "modified", added: 0, removed: 0, hunks: [] }),
    );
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
                <Show when={!diff.error} fallback={<p class="pc-more selectable" role="alert">{(diff.error as Error)?.message || "Couldn't read the file's changes"}</p>}>
                    <Show when={diff.latest}>
                        {(d) => (
                            <Show when={d().hunks.length} fallback={<p class="pc-more">{d().note || "No lines to show"}</p>}>
                                <div class="pc-diff"><DiffView diff={d()} class="inline" windowed /></div>
                            </Show>
                        )}
                    </Show>
                </Show>
            </Show>
        </>
    );
}

/** The chosen folder's uncommitted files before a session is there: which, and by how much; a file's lines open under it. */
export default function ProjectChanges(p: { changes: FolderChanges | undefined; retry: () => void }) {
    return (
        <Switch fallback={<div class="blank" role="tabpanel" aria-label="Changes" aria-busy="true" />}>
            <Match when={p.changes?.error}>
                {(error) => (
                    <div class="blank" role="tabpanel" aria-label="Changes">
                        <p class="blank-title selectable" role="alert">{error()}</p>
                        <button class="btn btn-sm" onClick={p.retry}>Try again</button>
                    </div>
                )}
            </Match>
            <Match when={p.changes && !p.changes.count && p.changes}>
                {(c) => (
                    <div class="blank" role="tabpanel" aria-label="Changes">
                        <FileDiff size={22} /><p class="blank-title">{c().repo ? "No changes" : "Not a Git repository"}</p>
                    </div>
                )}
            </Match>
            <Match when={p.changes}>
                {(c) => (
                    <div class="inspector-body insp-body pc-list" role="tabpanel" aria-label="Changes">
                        {/* By path: a file's row, and what's open under it, stays when the folder is read again. */}
                        <For each={c().files.map((f) => f.path)}>
                            {(path) => <Show when={c().files.find((f) => f.path === path)}>{(f) => <Row cwd={c().cwd} file={f()} />}</Show>}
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
