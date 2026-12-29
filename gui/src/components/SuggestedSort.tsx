// Sort, on the Suggested page: an agent goes over the tasks there, on a model picked here (engine.ts suggestions.sort).
import { createMemo, createSignal } from "solid-js";
import type { EffortLevel, SuggestionRow } from "@shared/protocol";
import { sortChoice } from "../state/suggested-list";
import { pickerSlot } from "../lib/picker-slot";
import { reportError } from "../state/app";
import { setPrefs } from "../state/prefs";
import { awayKey, listsOn } from "../state/suggestions";
import { sortTasks } from "../state/suggested";
import { Dialog } from "./ui/Dialog";

/** `rows`: those to go over, of one project or several (a session each). */
export function SortDialog(p: { rows: readonly SuggestionRow[]; onClose: () => void }) {
    const ModelPicker = pickerSlot.ModelPicker!;
    const choice = createMemo(() => sortChoice(p.rows));
    const target = awayKey(choice().on);
    const [open, setOpen] = createSignal(false);
    const [busy, setBusy] = createSignal(false);
    const start = async () => {
        const { model, effort } = choice();
        if (!model || busy()) return;
        setBusy(true);
        try {
            await sortTasks(p.rows, model.ref, effort);
            p.onClose();
        } catch (e) {
            reportError(e);
            setBusy(false);
        }
    };
    // Made once: the dialog reads its footer more than once, and a second picker's menu would open beside the first's.
    const foot = (
        <>
            <ModelPicker open={open()} setOpen={setOpen} placement="top" currentRef={choice().model?.ref} effort={choice().effort} pickTarget={{ ...listsOn(target), machine: target, model: (ref) => setPrefs("sortModel", ref), effort: (level?: EffortLevel) => setPrefs("sortEffort", level) }} />
            <span style={{ flex: 1 }} />
            <button class="btn btn-sm btn-ghost" onClick={p.onClose}>Cancel</button>
            <button class="btn btn-sm btn-primary" disabled={busy() || !choice().model} onClick={() => void start()}>{choice().yes}</button>
        </>
    );
    return <Dialog open onClose={p.onClose} width={440} title={choice().title} subtitle="An agent checks each one in the code and puts the most important first." footer={foot} />;
}
