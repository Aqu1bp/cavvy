import { onCleanup, Show } from "solid-js";
import type { SessionHandle } from "../state/app";
import { watchPullRequest } from "../state/pull-request";
import { openGithub } from "../state/ui";
import { GitPullRequest } from "lucide-solid";
import { PublishDialog } from "./PublishDialog";

/** Mounted only in the visible Changes pane. Focus and timer share the same 60s budget. */
/** `shown`: its note is drawn (the Branch view); the dialog stays mounted either way. */
export function PublishStatus(p: { handle: SessionHandle; branch?: string; shown?: boolean; request?: string; onClose: () => void }) {
    const { pr, error, refresh, published } = watchPullRequest(() => p.handle, () => p.branch, () => document.visibilityState === "visible");
    const timer = setInterval(() => void refresh(), 60_000);
    const focus = () => void refresh();
    window.addEventListener("focus", focus);
    document.addEventListener("visibilitychange", focus);
    onCleanup(() => { clearInterval(timer); window.removeEventListener("focus", focus); document.removeEventListener("visibilitychange", focus); });
    return <>
        <Show when={p.shown && pr()}>
            {(r) => (
                <div class="note rv-pr selectable">
                    <GitPullRequest size={13} />
                    <span class="note-body truncate">
                        <span class="rv-pr-num">#{r().number}</span> {r().title}
                        <span class="dim"> · {r().state} · {r().checks} checks</span>
                    </span>
                    <button class="link-btn" onClick={() => openGithub({ page: "pulls", number: r().number, url: r().url })}>Open</button>
                </div>
            )}
        </Show>
        <Show when={p.shown && error()}>
            <div class="note" title={error()}>
                <GitPullRequest size={13} />
                <span class="note-body">Couldn't check the pull request</span>
            </div>
        </Show>
        <PublishDialog id={p.request} onClose={p.onClose} onPublished={published} />
    </>;
}
