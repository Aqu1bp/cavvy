// Settings → Phone: the code a phone scans to be let in, and the phones that are. The code is good once, for two
// minutes, and off as soon as the page is left (src/link/link.ts keeps the rules; this only shows them).

import { createMemo, createSignal, For, on, createEffect, onCleanup, onMount, Show } from "solid-js";
import { Smartphone } from "lucide-solid";
import "../styles/phone.css";
import type { PhoneInfo, PhonesState } from "@shared/protocol";
import { app, rpc } from "../state/app";
import { reportError, toast } from "../state/toasts";
import { ago } from "@words/format";
import { qrPath } from "../lib/qr";
import { ConfirmDialog } from "./ui/ConfirmDialog";

export function seen(p: PhoneInfo): string {
    if (p.connected) return "Connected";
    const at = p.seenAt ?? p.addedAt;
    const when = ago(at);
    return `${p.seenAt ? "Last connected" : "Added"} ${when === "now" ? "just now" : /\d[mhd]$/.test(when) ? `${when} ago` : when}`;
}

export function PhoneSettings() {
    const [state, setState] = createSignal<PhonesState>();
    /** Why there's no code. */
    const [failed, setFailed] = createSignal<string>();
    /** The code on this page ran out. */
    const [over, setOver] = createSignal(false);
    const [asking, setAsking] = createSignal(false);
    const [removing, setRemoving] = createSignal<PhoneInfo>();
    const phones = () => state()?.phones ?? [];
    const code = createMemo(() => state()?.code?.url);
    const drawn = createMemo(() => (code() ? qrPath(code()!) : undefined));
    let left = false;

    const show = async () => {
        if (asking()) return;
        setAsking(true);
        setFailed(undefined);
        try {
            const s = await rpc.call("phones.showCode", {});
            // Left while it was made: off again.
            if (left) return void rpc.call("phones.hideCode", {}).catch(() => undefined);
            setOver(false);
            setState(s);
        } catch (e) {
            if (!left) setFailed((e as Error).message);
        } finally {
            setAsking(false);
        }
    };
    const load = async () => {
        try {
            const s = await rpc.call("phones.state", {});
            if (left) return;
            setState(s);
            // The first phone is what the page was opened for.
            if (!s.phones.length && !s.code) void show();
        } catch (e) {
            if (!left) setFailed((e as Error).message);
        }
    };
    onMount(() => {
        const off = rpc.onEvent((ev) => {
            if (ev.type !== "phones.changed") return;
            const before = state();
            // One paired again counts too: it's added anew.
            const added = ev.state.phones.find((p) => !before?.phones.some((b) => b.id === p.id && b.addedAt === p.addedAt));
            // The code went with nobody let in by it.
            if (before?.code && !ev.state.code && !added) setOver(true);
            setState(ev.state);
            if (before && added) {
                setOver(false);
                toast(`${added.name} added`, "success");
            }
        });
        onCleanup(() => {
            left = true;
            off();
            if (code()) void rpc.call("phones.hideCode", {}).catch(() => undefined);
        });
    });
    // Again after the connection comes back: what happened meanwhile wasn't heard.
    createEffect(on(() => app.conn === "open", (open) => open && void load()));

    return (
        <>
            <section class="set-section">
                <header class="set-section-head">
                    <h3 class="set-h">Add a phone</h3>
                    <p class="set-sub">Scan the code with Cavvy on your iPhone.</p>
                </header>
                <div class="set-section-body">
                    <div class="card set-card">
                        <Show
                            when={drawn()}
                            fallback={
                                <Show when={!asking() && (state() || failed())} fallback={<div class="phone-code"><span class="phone-wait">Making a code…</span></div>}>
                                    <div class="set-item">
                                        <div class="set-item-text">
                                            <span class="set-item-title" role="status">
                                                {failed() ?? (over() ? "That code has expired" : phones().length ? "Another phone" : "Your iPhone")}
                                            </span>
                                        </div>
                                        <div class="set-item-control">
                                            <button class="btn btn-sm" onClick={() => void show()}>
                                                {failed() ? "Try again" : over() ? "New code" : "Show code"}
                                            </button>
                                        </div>
                                    </div>
                                </Show>
                            }
                        >
                            {(q) => (
                                <div class="phone-code">
                                    <svg role="img" aria-label="Pairing code for your phone" viewBox={`-4 -4 ${q().size + 8} ${q().size + 8}`} shape-rendering="crispEdges">
                                        <rect x="-4" y="-4" width={q().size + 8} height={q().size + 8} fill="#fff" />
                                        <path d={q().d} fill="#000" />
                                    </svg>
                                </div>
                            )}
                        </Show>
                    </div>
                </div>
            </section>
            <Show when={phones().length}>
                <section class="set-section">
                    <header class="set-section-head">
                        <h3 class="set-h">Your phones</h3>
                        <p class="set-sub">They can do anything here that you can.</p>
                    </header>
                    <div class="set-section-body">
                        <div class="card set-card">
                            <For each={phones()}>
                                {(p) => (
                                    <div class="set-item">
                                        <Smartphone size={16} />
                                        <div class="set-item-text">
                                            <span class="set-item-title">{p.name}</span>
                                            <span class="set-item-sub">{seen(p)}</span>
                                        </div>
                                        <div class="set-item-control">
                                            <button class="btn btn-sm" aria-label={`Remove ${p.name}`} onClick={() => setRemoving(p)}>
                                                Remove
                                            </button>
                                        </div>
                                    </div>
                                )}
                            </For>
                        </div>
                    </div>
                </section>
            </Show>
            <ConfirmDialog
                open={!!removing()}
                title={`Remove ${removing()?.name ?? "this phone"}?`}
                confirmLabel="Remove"
                onClose={() => setRemoving(undefined)}
                onConfirm={() => rpc.call("phones.remove", { id: removing()!.id }).then(() => undefined, reportError)}
            >
                It can't connect again until you add it.
            </ConfirmDialog>
        </>
    );
}
