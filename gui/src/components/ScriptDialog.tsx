// The project scripts' "Add script" and "Edit script" dialog (ProjectScripts).

import { createSignal, For, Show } from "solid-js";
import { Check } from "lucide-solid";
import { SCRIPT_ICONS, SCRIPT_LIMITS, type ProjectScript, type ScriptIcon } from "@shared/protocol";
import type { Rpc } from "../lib/rpc";
import { Dialog } from "./ui/Dialog";
import { ICONS, message, ScriptGlyph } from "./ProjectScripts";

/** Adds a script, or edits `script`. */
export default function ScriptDialog(p: { cwd: string; link: Rpc; online: boolean; scripts: ProjectScript[]; script?: ProjectScript; onClose: () => void; onSaved: () => void }) {
    const [name, setName] = createSignal(p.script?.name ?? "");
    const [command, setCommand] = createSignal(p.script?.command ?? "");
    const [icon, setIcon] = createSignal<ScriptIcon | undefined>(p.script?.icon);
    const [setup, setSetup] = createSignal(Boolean(p.script?.runOnWorktreeCreate));
    /** The project's setup script now, which this one would take over from. */
    const replaced = () => p.scripts.find((s) => s.runOnWorktreeCreate && s.id !== p.script?.id);
    const [error, setError] = createSignal<string>();
    const [busy, setBusy] = createSignal(false);
    const ready = () => !busy() && !!name().trim() && !!command().trim();
    const save = async () => {
        if (!ready()) return;
        setBusy(true);
        setError(undefined);
        try {
            await p.link.call("scripts.save", { cwd: p.cwd, id: p.script?.id, name: name(), command: command(), icon: icon() ?? null, runOnWorktreeCreate: setup() });
            p.onSaved();
            p.onClose();
        } catch (e) {
            // The server checks everything; what it says is wrong is shown here, by the fields.
            setError(message(e));
        } finally {
            setBusy(false);
        }
    };
    return (
        <Dialog
            open
            onClose={p.onClose}
            width={420}
            title={p.script ? "Edit script" : "Add script"}
            subtitle="Runs in the session’s folder when you click it."
            footer={
                <>
                    <button class="btn" onClick={p.onClose}>Cancel</button>
                    <button type="submit" form="script-form" class="btn btn-primary" disabled={!ready() || !p.online}>
                        {p.script ? "Save" : "Add script"}
                    </button>
                </>
            }
        >
            <form id="script-form" class="script-form" onSubmit={(e) => (e.preventDefault(), void save())}>
                <label class="field">
                    <span class="field-label">Name</span>
                    <input class="input" value={name()} maxLength={SCRIPT_LIMITS.name} placeholder="dev" spellcheck={false} autofocus onInput={(e) => setName(e.currentTarget.value)} />
                </label>
                <label class="field">
                    <span class="field-label">Command</span>
                    <input class="input mono" value={command()} maxLength={SCRIPT_LIMITS.command} placeholder="bun run dev" spellcheck={false} autocomplete="off" autocapitalize="off" onInput={(e) => setCommand(e.currentTarget.value)} />
                </label>
                <div class="field">
                    <span class="field-label" id="script-icon-label">Icon</span>
                    <div class="script-icons" role="radiogroup" aria-labelledby="script-icon-label">
                        <For each={SCRIPT_ICONS}>
                            {(id) => (
                                <button type="button" role="radio" class="script-icon" aria-checked={(icon() ?? "play") === id} onClick={() => setIcon(id)}>
                                    <ScriptGlyph icon={id} size={14} />
                                    {ICONS[id].label}
                                </button>
                            )}
                        </For>
                    </div>
                </div>
                <div class="field">
                    <label class="check">
                        <input type="checkbox" checked={setup()} onChange={(e) => setSetup(e.currentTarget.checked)} />
                        <span class="check-box" aria-hidden="true"><Check size={11} stroke-width={3} /></span>
                        <span class="check-label">Run when a worktree is created</span>
                    </label>
                    <span class="field-hint">{setup() && replaced() ? `Replaces “${replaced()!.name}”. Only in projects you trust.` : "Only in projects you trust."}</span>
                </div>
                <Show when={error()}>
                    <span class="field-hint field-error" role="alert">{error()}</span>
                </Show>
            </form>
        </Dialog>
    );
}
