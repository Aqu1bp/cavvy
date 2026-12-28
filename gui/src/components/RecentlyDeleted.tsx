// Recently deleted: the sessions in the trash (kept a week), each with Restore.
// Deleting doesn't ask first (its toast has Undo); this is the way back once
// that toast has gone. A restored session is back in the rail at once, and its
// row here offers to open it.

import { createMemo, For, on, Show } from "solid-js";
import { activate } from "../state/app";
import { deletedSessions } from "../state/deleted-sessions";
import { deletedOpen, setDeletedOpen } from "../state/ui";
import { agoText } from "../lib/format";
import { Dialog } from "./ui/Dialog";

export function RecentlyDeleted() {
    const page = createMemo(on(deletedOpen, (open) => open ? deletedSessions() : undefined));
    const close = () => setDeletedOpen(false);
    const note = () => {
        const list = page();
        if (!list) return;
        const silent = list.silent();
        return [list.error(), silent.length ? `Not shown: ${silent.join(", ")}.` : undefined].filter(Boolean).join(" ");
    };
    return (
        <Dialog
            open={deletedOpen()}
            onClose={close}
            title="Recently deleted"
            subtitle="Deleted sessions are kept for 7 days."
            width={520}
            edge
            footer={[
                <Show when={page()?.rows().length && note()}>
                    <span class="dlg-foot-note">{note()}</span>
                </Show>,
                <button class="btn" onClick={close}>
                    Done
                </button>,
            ]}
        >
            <Show when={page()?.loading() ? undefined : page()?.rows()} fallback={<div class="blank">Loading…</div>}>
                {(items) => (
                    <Show when={items().length} fallback={<div class="blank"><p class="blank-title">{note() || "Nothing deleted in the past week."}</p></div>}>
                        <ul class="dlg-rows">
                            <For each={items()}>
                                {(s) => {
                                    const back = () => page()?.back(s);
                                    return (
                                        <li class={`row ${back() ? "back" : ""}`}>
                                            <span class="row-text">
                                                <span class="row-title">{s.title}</span>
                                                <span class="row-sub">
                                                    {s.machine ? `${s.machine} · ` : ""}{s.projectName ? `${s.projectName} · ` : ""}
                                                    {back() ? "Restored" : `Deleted ${agoText(s.deletedAt)}`}
                                                </span>
                                            </span>
                                            <Show
                                                when={back()}
                                                fallback={
                                                    <button class="btn btn-sm rd-btn" disabled={!!page()?.busy()} onClick={() => void page()?.restore(s)}>
                                                        {page()?.busy() === s ? "Restoring…" : "Restore"}
                                                    </button>
                                                }
                                            >
                                                <button class="btn btn-sm rd-btn" onClick={() => page()?.open(s) && (close(), void activate(s.id))}>
                                                    Open
                                                </button>
                                            </Show>
                                        </li>
                                    );
                                }}
                            </For>
                        </ul>
                    </Show>
                )}
            </Show>
        </Dialog>
    );
}
