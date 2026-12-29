import { createEffect, createMemo, createSignal, on, onCleanup } from "solid-js";
import { losesEdits, rewindChoices, rewindWarnings, type RewindChoice } from "../../../src/agent/rewind-options";
import type { RewindPlanInfo, RewindTargetInfo } from "@shared/protocol";
import { plural } from "../lib/format";
import { app, connFor, handleFor, reportError, rpc, toast } from "./app";
import { refreshGitChanges } from "./changes";
import { undoRestore } from "./rewind-undo";
import { rewindTarget } from "./ui";

/** One opening of the dialog or sheet. Keep the opening, session and specific plan together through a restore. */
export function createRewind(openFor: () => string | undefined, close: () => void) {
    const [session, setSession] = createSignal<{ id: string }>();
    const [chosen, setChosen] = createSignal<number>();
    const [list, setList] = createSignal<RewindTargetInfo[]>();
    const [error, setError] = createSignal<string>();
    const [canUndo, setCanUndo] = createSignal(false);
    const [plan, setPlan] = createSignal<RewindPlanInfo>();
    const [busy, setBusy] = createSignal(false);
    const [planning, setPlanning] = createSignal(false);
    let disposed = false;
    onCleanup(() => { disposed = true; });

    createEffect(on(openFor, (id) => {
        setSession(id ? { id } : undefined);
        setChosen(id ? rewindTarget.get() : undefined);
        if (id) rewindTarget.set(undefined);
        setBusy(false);
    }));
    const visible = createMemo(() => {
        const s = session();
        return s && app.activeId === s.id && connFor(s.id) === "open" ? s : undefined;
    });
    // A reconnect opens a different view. A plan for the old view is no longer safe.
    createEffect(() => {
        const s = visible();
        if (!s) {
            if (session()) close();
            return;
        }
        // An idle compaction would change which prompts can be restored.
        const present = (value: boolean) => void rpc.call("session.draft", { id: s.id, present: value, dialog: true }).catch(() => undefined);
        present(true);
        onCleanup(() => present(false));
    });
    const running = createMemo(() => {
        const state = handleFor(visible()?.id)?.view.state;
        return Boolean(state?.busy && !state.activity?.idle);
    });
    const readFor = createMemo(() => running() ? undefined : visible());
    createEffect(on(readFor, (s) => {
        setList(undefined);
        setError(undefined);
        setCanUndo(false);
        if (!s) return;
        let current = true;
        onCleanup(() => { current = false; });
        void rpc.call("session.rewindTargets", { id: s.id }).then(
            (targets) => { if (current) setList(targets); },
            (e) => { if (current) setError(e instanceof Error ? e.message : String(e)); },
        );
        void rpc.call("session.rewindCanUndo", { id: s.id }).then((value) => {
            if (current) setCanUndo(value);
        }).catch(() => undefined);
    }));
    createEffect(on([readFor, chosen], ([s, index]) => {
        setPlan(undefined);
        setPlanning(false);
        if (!s || index === undefined) return;
        let current = true;
        onCleanup(() => { current = false; });
        setPlanning(true);
        void rpc.call("session.rewindPlan", { id: s.id, index }).then(
            (value) => { if (current) setPlan(value); },
            (e) => {
                if (current) {
                    setChosen(undefined);
                    reportError(e);
                }
            },
        ).finally(() => { if (current) setPlanning(false); });
    }));
    const issue = () => {
        const s = session();
        if (s && app.activeId !== s.id) return "This session is no longer open.";
        if (s && !visible()) return "Reconnect to rewind.";
        return error();
    };
    const selected = createMemo(() => {
        const index = chosen();
        return index === undefined ? undefined : list()?.find((t) => t.index === index);
    });
    const warnings = createMemo(() => plan() && rewindWarnings(plan()!));
    const outside = createMemo(() => Boolean(plan()?.restore.some(losesEdits)));
    const pick = (index: number) => {
        if (!busy() && list()?.some((t) => t.index === index)) setChosen(index);
    };
    const allowed = (choice: RewindChoice) => {
        const p = plan();
        return Boolean(!busy() && readFor() && p && p.index === selected()?.index && (!choice.code || p.restore.length));
    };
    const go = async (key: string, planId: string, confirmed = false) => {
        const s = readFor();
        const p = plan();
        const choice = rewindChoices.find((c) => c.value === key);
        if (disposed || !s || !p || p.planId !== planId || !choice || !allowed(choice) || (choice.code && outside() && !confirmed)) return false;
        const { id } = s;
        const { code, conversation } = choice;
        setBusy(true);
        try {
            const r = await rpc.call("session.rewind", { id, index: p.index, planId, code, conversation });
            if (code) refreshGitChanges();
            const rewound = conversation && !r.failed.length;
            if (rewound) handleFor(id)?.addDraft({ text: r.text, images: r.images, files: r.files });
            for (const f of r.failed) toast(`Couldn't restore ${f.path}: ${f.error}`, "error");
            if (rewound || r.restored.length) {
                const message = r.restored.length ? `Restored ${plural(r.restored.length, "file")}${rewound ? " and the conversation" : ""}` : "Rewound the conversation";
                const undo = r.undo;
                toast(message, "success", undo ? { label: rewound ? "Undo files" : "Undo", run: () => undoRestore(id, undo) } : undefined);
            }
            if (disposed || visible() !== s) return false;
            close();
            return true;
        } catch (e) {
            reportError(e);
            return false;
        } finally {
            if (!disposed && session() === s) setBusy(false);
        }
    };
    const undo = () => {
        const s = readFor();
        if (!s || disposed || busy() || !canUndo()) return false;
        setCanUndo(false);
        close();
        void undoRestore(s.id);
        return true;
    };
    return { list, selected, error: issue, running, canUndo, undo, chosen, pick, plan, planning, busy, allowed, outside, warnings, go };
}
