import "../styles/project-changes.css";
import { For, Match, Show, Switch } from "solid-js";
import { FileDiff } from "lucide-solid";
import { dirOf, nameOf, type Change } from "../lib/inspector";
import { Counts } from "./blocks/DiffView";

export type FolderFile = { path: string; change: Change; added: number; removed: number; from?: string };
export type FolderChanges = { repo: boolean; files: FolderFile[]; count: number; more: number; atLeast: boolean; added: number; removed: number; error?: string };

const KIND: Partial<Record<Change, string>> = { added: "Added", untracked: "New", deleted: "Deleted", renamed: "Renamed", typechange: "Type changed" };

/** The chosen folder's uncommitted files before a session is there: which, and by how much. Their lines open with the session. */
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
                        <For each={c().files}>
                            {(f) => (
                                <div class="pc-row" title={f.from ? `${f.from} → ${f.path}` : f.path}>
                                    <span class="path">
                                        <Show when={dirOf(f.path)}><span class="path-dir">{dirOf(f.path)}</span></Show>
                                        <span class="path-base">{nameOf(f.path)}</span>
                                    </span>
                                    <Show when={KIND[f.change]}><span class="menu-item-note">{KIND[f.change]}</span></Show>
                                    <span class="stat"><Counts added={f.added} removed={f.removed} /></span>
                                </div>
                            )}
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
