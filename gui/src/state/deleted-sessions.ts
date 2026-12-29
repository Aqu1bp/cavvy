// Each opening has its own rows. Even the same machine may have deleted a
// session again by the time a previous Restore finishes.
import { batch, createEffect, createSignal, onCleanup } from "solid-js";
import type { TrashedSessionSummary } from "@shared/protocol";
import { machine } from "../lib/platform";
import { linkedMachine, reportError, restoredFrom, rowOf, rpc } from "./app";

export function deletedSessions(phoneReady?: () => boolean) {
    const [rows, setRows] = createSignal<TrashedSessionSummary[]>([]);
    const [silent, setSilent] = createSignal<string[]>([]);
    const [error, setError] = createSignal<string>();
    const [pending, setPending] = createSignal(phoneReady ? 1 : 2);
    const [busy, setBusy] = createSignal<TrashedSessionSummary>();
    const [restored, setRestored] = createSignal(new Set<TrashedSessionSummary>());
    let closed = false;
    onCleanup(() => { closed = true; });

    async function load(servers: boolean) {
        try {
            const result = await rpc.call("sessions.trash", servers ? { servers: true } : {});
            if (closed) return;
            const list = Array.isArray(result) ? result : result.rows;
            batch(() => {
                if (!Array.isArray(result)) setSilent(result.silent);
                if (list.length) setRows((old) => (servers ? [...old, ...list] : [...list, ...old]).sort((a, b) => b.deletedAt - a.deletedAt));
                setPending((n) => n - 1);
            });
        } catch (e) {
            if (!closed) batch(() => {
                setError((e as Error)?.message ?? String(e));
                setPending((n) => n - 1);
            });
        }
    }

    if (phoneReady) {
        // The phone can open this page before its first machine is connected.
        let started = false;
        createEffect(() => {
            if (started || !phoneReady()) return;
            started = true;
            void load(true);
        });
    } else {
        // A slow server should not hold up this window's own list.
        void load(false);
        void load(true);
    }

    const back = (s: TrashedSessionSummary) => restored().has(s);
    async function restore(s: TrashedSessionSummary | undefined) {
        if (!s || closed || busy() || back(s) || !rows().includes(s)) return;
        setBusy(s);
        try {
            const params = { id: s.id };
            // Undo infers a route from the id. Here we know which trash was shown.
            if (s.machine) await rpc.call("servers.relay", { name: s.machine, method: "session.restore", params });
            else await rpc.call("session.restore", params, "here");
            if (!closed) batch(() => {
                setRestored((old) => new Set(old).add(s));
                setBusy(undefined);
            });
        } catch (e) {
            if (!closed) setBusy(undefined);
            reportError(e);
        }
    }

    function open(s: TrashedSessionSummary | undefined) {
        if (!s || closed || !back(s)) return false;
        const target = s.machine ?? machine;
        // Opening uses the session id. A live connection or a listed row on
        // another machine takes precedence over a hint from this dialog.
        const link = linkedMachine(s.id);
        const row = rowOf(s.id);
        if (link ? link.on !== (target ?? "") : row && row.machine !== target) {
            reportError(new Error("Another machine has a session with the same ID. Open this one on its own machine."));
            return false;
        }
        restoredFrom(s.id, target ?? "");
        return true;
    }

    return { rows, silent, error, loading: () => !!pending() && !rows().length, busy, back, restore, open };
}
