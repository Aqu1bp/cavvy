// Settings → Phone (docs/mobile.md): the phones paired with this computer, and
// a code for another to scan. Loaded when the tab first opens.

import { createMemo, createSignal, For, onCleanup, onMount, Show } from "solid-js";
import { Plus } from "lucide-solid";
import type { PhoneInfo } from "@shared/protocol";
import { qrEncode, qrPath } from "../../../src/util/qr";
import { reportError, rpc, toast } from "../state/app";
import { ago } from "../lib/format";
import { ConfirmDialog } from "./ui/ConfirmDialog";
import { Row, Section } from "./Settings";
import "../styles/phones.css";

function seen(p: PhoneInfo): string {
    if (p.connected) return "Connected";
    if (!p.lastSeen) return "Not connected yet";
    const a = ago(p.lastSeen);
    return a === "now" ? "Seen just now" : /^\d+[mhd]$/.test(a) ? `Seen ${a} ago` : `Seen ${a}`;
}

export function PhoneSettings() {
    const [phones, setPhones] = createSignal<PhoneInfo[]>([]);
    const [code, setCode] = createSignal<{ url: string; shownAt: number }>();
    const [expired, setExpired] = createSignal(false);
    const [asking, setAsking] = createSignal(false);
    const [removing, setRemoving] = createSignal<PhoneInfo>();
    let expiry: ReturnType<typeof setTimeout> | undefined;

    const qr = createMemo(() => {
        const c = code();
        if (!c) return undefined;
        const m = qrEncode(c.url);
        return { path: qrPath(m), size: m.length + 8 };
    });

    const close = () => {
        if (expiry) clearTimeout(expiry);
        expiry = undefined;
        setCode(undefined);
        setExpired(false);
    };

    const refresh = async () => {
        try {
            const { phones: list } = await rpc.call("phones.list", {});
            setPhones(list);
            // A phone paired with the code on screen (a new one, or one paired before and now again).
            const c = code();
            if (c && list.some((p) => Math.max(p.addedAt, p.lastSeen ?? 0) >= c.shownAt)) {
                close();
                toast("Phone added");
            }
        } catch (e) {
            reportError(e);
        }
    };

    const add = async () => {
        if (asking()) return;
        setAsking(true);
        try {
            const r = await rpc.call("phones.pair", {});
            if (expiry) clearTimeout(expiry);
            setExpired(false);
            setCode({ url: r.url, shownAt: Date.now() });
            expiry = setTimeout(() => setExpired(true), Math.max(0, r.expiresAt - Date.now()));
        } catch (e) {
            reportError(e);
        } finally {
            setAsking(false);
        }
    };

    const remove = async (p: PhoneInfo) => {
        try {
            await rpc.call("phones.remove", { id: p.id });
            await refresh();
        } catch (e) {
            reportError(e);
        }
    };

    onMount(() => {
        void refresh();
        const off = rpc.onEvent((e) => {
            if (e.type === "phones.changed") void refresh();
        });
        onCleanup(off);
    });
    onCleanup(() => {
        if (expiry) clearTimeout(expiry);
    });

    return (
        <>
            <Section title="Phones">
                <For each={phones()}>
                    {(p) => (
                        <Row title={p.name} desc={seen(p)}>
                            <button class="btn sm" onClick={() => setRemoving(p)}>
                                Remove
                            </button>
                        </Row>
                    )}
                </For>
                <Show
                    when={qr()}
                    fallback={
                        <Row title="Add a phone">
                            <button class="btn primary sm" disabled={asking()} onClick={() => void add()}>
                                <Plus size={14} /> Add phone
                            </button>
                        </Row>
                    }
                >
                    {(q) => (
                        <div class="set-row ph-pair">
                            <div class={`ph-code ${expired() ? "expired" : ""}`}>
                                <svg viewBox={`0 0 ${q().size} ${q().size}`} role="img" aria-label="Pairing code" shape-rendering="crispEdges">
                                    <rect width={q().size} height={q().size} fill="#fff" />
                                    <path d={q().path} fill="#000" />
                                </svg>
                            </div>
                            <div class="ph-side">
                                <Show when={!expired()} fallback={<div class="set-title">Code expired</div>}>
                                    <div class="set-title">Scan with your phone's camera.</div>
                                </Show>
                                <div class="ph-actions">
                                    <Show when={expired()}>
                                        <button class="btn primary sm" disabled={asking()} onClick={() => void add()}>
                                            New code
                                        </button>
                                    </Show>
                                    <button class="btn ghost sm" onClick={close}>
                                        Cancel
                                    </button>
                                </div>
                            </div>
                        </div>
                    )}
                </Show>
            </Section>
            <ConfirmDialog
                open={removing() !== undefined}
                title={`Remove ${removing()?.name ?? "this phone"}?`}
                confirmLabel="Remove"
                onClose={() => setRemoving(undefined)}
                onConfirm={() => remove(removing()!)}
            >
                It loses access to this computer and your servers.
            </ConfirmDialog>
        </>
    );
}
