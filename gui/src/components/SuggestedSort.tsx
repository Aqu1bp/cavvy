// Sort, on the Suggested page: an agent goes over the tasks there, on a model picked here (engine.ts suggestions.sort).
import { createMemo, createSignal } from "solid-js";
import type { EffortLevel, SuggestionRow } from "@shared/protocol";
import { plural } from "@words/format";
import { machine } from "../lib/platform";
import { pickerSlot } from "../lib/picker-slot";
import { reportError } from "../state/toasts";
import { prefs, setPrefs } from "../state/prefs";
import { awayKey, chooseEffort, defaultsOf, listsOn, modelsOf } from "../state/suggestions";
import { sortTasks } from "../state/suggested";
import { Dialog } from "./ui/Dialog";

/** `rows`: those to go over, of one project or several (a session each). */
export function SortDialog(p: { rows: readonly SuggestionRow[]; onClose: () => void }) {
    const ModelPicker = pickerSlot.ModelPicker!;
    // One machine's models are listed: the first's, as any other project of its is sorted on them too.
    const on = p.rows[0]?.machine ?? machine;
    const models = () => modelsOf(on);
    const [open, setOpen] = createSignal(false);
    const [busy, setBusy] = createSignal(false);
    // The last one picked here, else what new sessions start on.
    const model = createMemo(() => [prefs.sortModel, defaultsOf(on)?.model].find((ref) => ref && models().some((m) => m.ref === ref)));
    const info = () => models().find((m) => m.ref === model());
    const effort = createMemo(() => chooseEffort(info(), { picked: prefs.sortEffort, targetDefault: defaultsOf(on)?.effort }));
    const fresh = p.rows.some((r) => !r.note);
    const start = async () => {
        setBusy(true);
        try {
            await sortTasks(p.rows, model()!, effort());
            p.onClose();
        } catch (e) {
            reportError(e);
            setBusy(false);
        }
    };
    // Made once: the dialog reads its footer more than once, and a second picker's menu would open beside the first's.
    const foot = (
        <>
            <ModelPicker open={open()} setOpen={setOpen} placement="top" currentRef={model()} effort={effort()} pickTarget={{ ...listsOn(awayKey(on)), machine: awayKey(on), model: (ref) => setPrefs("sortModel", ref), effort: (level?: EffortLevel) => setPrefs("sortEffort", level) }} />
            <span style={{ flex: 1 }} />
            <button class="btn btn-sm btn-ghost" onClick={p.onClose}>Cancel</button>
            <button class="btn btn-sm btn-primary" disabled={busy() || !model()} onClick={() => void start()}>{fresh ? "Sort" : "Check"}</button>
        </>
    );
    return <Dialog open onClose={p.onClose} width={440} title={fresh ? `Sort ${plural(p.rows.length, "task")}?` : `Check ${plural(p.rows.length, "task")} again?`} subtitle="An agent checks each one in the code and puts the most important first." footer={foot} />;
}
