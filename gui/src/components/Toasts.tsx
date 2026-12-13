// A toast: a small ink pill for a confirmation or an Undo, at the window's top centre
// (ErrorCards.tsx puts the region there), and gone on its own. Warnings have their own icon and tone. At most
// two show (state/app.ts queues the rest); pointing at one, or focusing it, holds
// its timer, so an Undo can't slip away under the cursor. Errors are cards instead.

import { For, onCleanup, Show } from "solid-js";
import { AlertTriangle, X } from "lucide-solid";
import { dismissToast, pauseToast, runToastChoice, type Toast } from "../state/app";

export function ToastItem(p: { toast: Toast }) {
    const t = () => p.toast;
    onCleanup(() => {
        // A failed action makes its toast an error card, which replaces this one.
        pauseToast(t().id, "hover", false);
        pauseToast(t().id, "focus", false);
    });
    return (
        <div
            class={`toast ${t().level}`}
            onPointerEnter={() => pauseToast(t().id, "hover", true)}
            onPointerLeave={() => pauseToast(t().id, "hover", false)}
            onFocusIn={() => pauseToast(t().id, "focus", true)}
            onFocusOut={(e) => {
                if (!e.currentTarget.contains(e.relatedTarget as Node | null)) pauseToast(t().id, "focus", false);
            }}
        >
            <Show when={t().level === "warn"}>
                <AlertTriangle class="toast-warning" size={16} role="img" aria-label="Warning" />
            </Show>
            <div class="toast-body">
                <span class="toast-msg">
                    {t().message}
                    <Show when={t().count > 1}>
                        <span class="toast-count"> ×{t().count}</span>
                    </Show>
                </span>
                <For each={[...(t().action ? [t().action!] : []), ...(t().additionalActions ?? [])]}>
                    {(action, index) => (
                        <button class="toast-action" disabled={t().running} onClick={() => void runToastChoice(t().id, index())}>
                            {action.label}
                        </button>
                    )}
                </For>
            </div>
            <button class="toast-close" onClick={() => dismissToast(t().id)} aria-label="Dismiss">
                <X size={13} />
            </button>
        </div>
    );
}
