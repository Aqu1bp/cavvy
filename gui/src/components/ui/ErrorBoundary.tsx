import { createEffect, createSignal, ErrorBoundary as SolidErrorBoundary, on, Show, type JSX } from "solid-js";
import { Problem } from "./Problem";
import { copyText } from "../../lib/platform";
import { reportProblem } from "../../lib/problems";
import { rawRenderText, renderDetails } from "../../lib/render-error";

type Props = {
    children: JSX.Element;
    raw?: () => unknown;
    resetKey?: () => unknown;
    app?: boolean;
};

function RenderFallback(p: Omit<Props, "children"> & { error: unknown; reset: () => void }) {
    const details = renderDetails(p.error);
    reportProblem(p.error, "Render");
    const [copied, setCopied] = createSignal("");
    const raw = () => rawRenderText(p.raw);
    // Only a changed input or an explicit Retry remounts a failed renderer.
    createEffect(on(() => p.resetKey?.() ?? raw(), () => p.reset(), { defer: true }));
    const copy = async (value: string) => {
        try { setCopied(await copyText(value) ? "Copied" : "Couldn't copy"); }
        catch { setCopied("Couldn't copy"); }
    };
    return (
        <Problem class={p.app ? "render-error-app" : "render-error"} title={p.app ? "Couldn't render Cavvy" : "Couldn't render this part"}>
            <Show when={p.raw}>
                <details>
                    <summary>Original content</summary>
                    <pre>{raw()}</pre>
                </details>
            </Show>
            <div class="render-error-actions">
                <button class="btn btn-sm" onClick={() => p.app ? location.reload() : p.reset()}>{p.app ? "Reload" : "Retry"}</button>
                <button class="btn btn-sm btn-ghost" onClick={() => void copy(details)}>Copy details</button>
                <Show when={p.raw}><button class="btn btn-sm btn-ghost" onClick={() => void copy(raw())}>Copy text</button></Show>
                <span role="status">{copied()}</span>
            </div>
        </Problem>
    );
}

export function RenderBoundary(p: Props) {
    return <SolidErrorBoundary fallback={(error, reset) => <RenderFallback raw={p.raw} resetKey={p.resetKey} app={p.app} error={error} reset={reset} />}>{p.children}</SolidErrorBoundary>;
}
