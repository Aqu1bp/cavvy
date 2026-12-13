import { Show, type JSX } from "solid-js";
import { CircleAlert, TriangleAlert } from "lucide-solid";

/** A problem owned by this view. Keep the reason and the way to recover together. */
export function Problem(p: { title?: string; warning?: boolean; children?: JSX.Element; actions?: JSX.Element; class?: string }) {
    return (
        <div class={`note problem selectable ${p.class ?? ""}`} data-tone={p.warning ? "amber" : "red"} role={p.warning ? "status" : "alert"}>
            <Show when={p.warning} fallback={<CircleAlert size={15} aria-hidden="true" />}>
                <TriangleAlert size={15} aria-hidden="true" />
            </Show>
            <div class="note-body">
                <Show when={p.title}>{(title) => <div class="problem-title">{title()}</div>}</Show>
                {p.children}
                {p.actions}
            </div>
        </div>
    );
}
