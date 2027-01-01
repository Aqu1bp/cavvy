// Archiving a session in a managed worktree. Archive only is always the default.
import { For, Show } from "solid-js";
import { tildify } from "../lib/format";
import { app } from "../state/app";
import { createArchiveForm } from "../state/archive";
import { archiveRequest, type ArchiveRequest } from "../state/ui";
import { Dialog } from "./ui/Dialog";

export function ArchiveDialog() {
    return <Show when={archiveRequest()} keyed>{(r) => <ArchiveWorktree request={r} />}</Show>;
}

function ArchiveWorktree(p: { request: ArchiveRequest }) {
    const r = p.request, w = r.offer.worktree!;
    const { only, busy, error, close, ignored, removal, remove, explanation } = createArchiveForm(r);

    return (
        <Dialog
            open
            onClose={close}
            title="Archive this session?"
            subtitle={`“${r.title}”`}
            width={480}
            footer={[
                <button class="btn btn-ghost dlg-foot-left" disabled={!!busy()} onClick={close}>
                    Cancel
                </button>,
                <Show when={removal()} keyed>
                    {(shown) => (
                        <button class="btn btn-danger" disabled={!!busy()} onClick={() => void remove(shown)}>
                            {busy() === "remove" ? "Removing…" : shown.label}
                        </button>
                    )}
                </Show>,
                <button class="btn btn-primary" autofocus disabled={!!busy()} onClick={() => void only()}>
                    Archive only
                </button>,
            ]}
        >
            <dl class="facts">
                <dt>Worktree</dt>
                {/* From the worktrees' folder on, as the picker names it; the whole path on hover. */}
                <dd class="mono" title={tildify(w.path, app.hello?.homeDir)}>{tildify(w.path, app.hello?.homeDir).replace(/^.*\/\.claude\/worktrees\//, ".claude/worktrees/")}</dd>
                <Show when={w.branch}>
                    <dt>Branch</dt>
                    <dd>
                        <span class="mono">{w.branch}</span>
                        <span class="dim"> · kept</span>
                    </dd>
                </Show>
            </dl>
            <Show when={explanation()}>{(text) => <p class="dlg-text">{text()}</p>}</Show>
            <Show when={ignored()}>
                {(i) => (
                    <div class="note" data-tone="amber">
                        <div class="note-body">
                            Removing the worktree deletes these ignored files
                            <ul class="arc-ignored">
                                <For each={i().names}>{(n) => <li class="mono">{n}</li>}</For>
                                <Show when={i().total > i().names.length}>
                                    <li>and {i().total - i().names.length} more</li>
                                </Show>
                            </ul>
                        </div>
                    </div>
                )}
            </Show>
            <Show when={error()}>{(m) => <div class="note" data-tone="red" role="alert"><div class="note-body">{m().message}</div></div>}</Show>
        </Dialog>
    );
}
