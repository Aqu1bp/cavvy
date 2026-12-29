// The project scripts' "Add script" and "Edit script" dialog (ProjectScripts).

import { For, Show } from "solid-js";
import { Check } from "lucide-solid";
import { SCRIPT_ICONS, SCRIPT_LIMITS, type ProjectScript } from "@shared/protocol";
import { SCRIPT_LABEL, scriptForm } from "../state/script-form";
import { Dialog } from "./ui/Dialog";
import { ScriptGlyph } from "./ProjectScripts";

/** Adds a script, or edits `script`. */
export default function ScriptDialog(p: { at: Parameters<typeof scriptForm>[0]; script?: ProjectScript; onClose: () => void }) {
    const { draft, edit, busy, ready, save, hint, error } = scriptForm(p.at, p.script);
    const submit = async () => { if (await save()) p.onClose(); };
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
                    <button type="submit" form="script-form" class="btn btn-primary" disabled={!ready()}>
                        {p.script ? "Save" : "Add script"}
                    </button>
                </>
            }
        >
            <form id="script-form" class="script-form" onSubmit={(e) => (e.preventDefault(), void submit())}>
                <label class="field">
                    <span class="field-label">Name</span>
                    <input class="input" value={draft().name} disabled={busy()} maxLength={SCRIPT_LIMITS.name} placeholder="dev" spellcheck={false} autofocus onInput={(e) => edit("name", e.currentTarget.value)} />
                </label>
                <label class="field">
                    <span class="field-label">Command</span>
                    <input class="input mono" value={draft().command} disabled={busy()} maxLength={SCRIPT_LIMITS.command} placeholder="bun run dev" spellcheck={false} autocomplete="off" autocapitalize="off" onInput={(e) => edit("command", e.currentTarget.value)} />
                </label>
                <div class="field">
                    <span class="field-label" id="script-icon-label">Icon</span>
                    <div class="script-icons" role="radiogroup" aria-labelledby="script-icon-label">
                        <For each={SCRIPT_ICONS}>
                            {(id) => (
                                <button type="button" role="radio" class="script-icon" aria-checked={(draft().icon ?? "play") === id} disabled={busy()} onClick={() => edit("icon", id)}>
                                    <ScriptGlyph icon={id} size={14} />
                                    {SCRIPT_LABEL[id]}
                                </button>
                            )}
                        </For>
                    </div>
                </div>
                <div class="field">
                    <label class="check">
                        <input type="checkbox" checked={draft().setup} disabled={busy()} onChange={(e) => edit("setup", e.currentTarget.checked)} />
                        <span class="check-box" aria-hidden="true"><Check size={11} stroke-width={3} /></span>
                        <span class="check-label">Run when a worktree is created</span>
                    </label>
                    <span class="field-hint">{hint()}</span>
                </div>
                <Show when={error()}>
                    <span class="field-hint field-error" role="alert">{error()}</span>
                </Show>
            </form>
        </Dialog>
    );
}
