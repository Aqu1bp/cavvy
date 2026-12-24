// "3" on the sidebar's Suggested row: what's been suggested since the page was last looked at. Loaded with the first one.
import { createEffect, createMemo, on, Show } from "solid-js";
import { isNew, loadSuggested, waiting, waitingSignature } from "../state/suggested";

export default function SuggestedCount() {
    createEffect(on(createMemo(waitingSignature), () => void loadSuggested()));
    const fresh = createMemo(() => waiting()?.filter((r) => isNew(r)).length ?? 0);
    return (
        <Show when={fresh()}>
            <span class="nav-row-new" title={`${fresh()} new`}>{fresh()}</span>
        </Show>
    );
}
