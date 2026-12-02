// A provider's mark (lib/provider-marks.ts), or its initial where there's none.

import { createUniqueId, Show } from "solid-js";
import { MARKS, markId } from "../../lib/provider-marks";

export { hasProviderIcon } from "../../lib/provider-marks";

/** `label`: what a screen reader says it is (the provider's name); without one it's decoration. */
export function ProviderIcon(p: { id: string; name?: string; size?: number; class?: string; label?: string }) {
    const size = () => p.size ?? 16;
    const mark = () => MARKS[markId(p.id)];
    const uid = createUniqueId();
    return (
        <Show
            when={mark()}
            fallback={
                // Its initial, at a size that reads: two letters in a mark this small never did.
                <span class={`provider-mono ${p.class ?? ""}`} style={{ width: `calc(${size()} * var(--sp))`, height: `calc(${size()} * var(--sp))`, "font-size": `calc(${Math.round(size() * 0.68)} * var(--sp))` }} role={p.label ? "img" : undefined} aria-label={p.label} aria-hidden={p.label ? undefined : "true"}>
                    {(p.name ?? p.id).replace(/[^A-Za-z0-9]/g, "").slice(0, 1).toUpperCase()}
                </span>
            }
        >
            {(m) => (
                <svg
                    class={`provider-icon ${p.class ?? ""}`}
                    width={size()}
                    height={size()}
                    viewBox={m().viewBox}
                    fill={m().mono ? "currentColor" : undefined}
                    fill-rule={m().evenodd ? "evenodd" : undefined}
                    role={p.label ? "img" : undefined}
                    aria-label={p.label}
                    aria-hidden={p.label ? undefined : "true"}
                    innerHTML={m().body.replaceAll("$ID", `pi${uid}-`)}
                />
            )}
        </Show>
    );
}
