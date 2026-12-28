import { createMemo, createSignal, onCleanup } from "solid-js";
import type { ProjectScript, ScriptIcon } from "@shared/protocol";
import { validateScript } from "@shared/script-input";
import type { projectScripts } from "./project-scripts";
import { reportError } from "./app";

export const SCRIPT_LABEL: Record<ScriptIcon, string> = {
    play: "Run", test: "Test", lint: "Lint", build: "Build", setup: "Setup", debug: "Debug",
};

type Fields = { name: string; command: string; icon?: ScriptIcon; setup: boolean };
const message = (e: unknown) => e instanceof Error ? e.message : String(e);

export function scriptForm(at: ReturnType<typeof projectScripts>, script?: ProjectScript) {
    const [draft, setDraft] = createSignal<Fields>({
        name: script?.name ?? "", command: script?.command ?? "", icon: script?.icon, setup: !!script?.runOnWorktreeCreate,
    });
    const [busy, setBusy] = createSignal(false);
    const [failure, setFailure] = createSignal<string>();
    let closed = false;
    onCleanup(() => { closed = true; });

    const edit = <K extends keyof Fields>(field: K, value: Fields[K]) => {
        if (closed || busy()) return;
        setFailure(undefined);
        setDraft((d) => ({ ...d, [field]: value }));
    };
    const checked = createMemo(() => {
        const d = draft();
        if (!d.name.trim() || !d.command.trim()) return {};
        try {
            return { fields: validateScript(d) };
        } catch (e) {
            return { problem: message(e) };
        }
    });
    const ready = () => !closed && !busy() && at.online() && !!checked().fields;
    const hint = () => {
        const other = draft().setup && at.scripts().find((s) => s.runOnWorktreeCreate && s.id !== script?.id)?.name;
        return other ? `Replaces “${other}”. Only in projects you trust.` : "Only in projects you trust.";
    };
    const save = async () => {
        const fields = checked().fields;
        if (!fields || !ready()) return false;
        setBusy(true);
        setFailure(undefined);
        try {
            await at.link.call("scripts.save", {
                cwd: at.cwd, id: script?.id, ...fields, icon: fields.icon ?? null, runOnWorktreeCreate: draft().setup,
            });
            // A saved form is done even if the sheet is still sliding away.
            return !closed && !at.closed();
        } catch (e) {
            if (closed || at.closed()) reportError(e);
            else { setFailure(message(e)); setBusy(false); }
            return false;
        }
    };
    return { draft, edit, ready, hint, save, busy, error: () => failure() ?? checked().problem };
}
