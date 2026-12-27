import { createMemo, createSignal } from "solid-js";
import { comparisonMediaProblem, MAX_MODELS, MIN_MODELS, type ProviderModels } from "@shared/protocol";
import { blockedBy, type Attachment } from "./attachments";
import { composerStorage } from "./drafts";
import { listedModel, modelName } from "./model-catalog";

export const PICK_MODELS = `Pick ${MIN_MODELS}–${MAX_MODELS} models`;
export const enoughModels = (refs: readonly string[]) => refs.length >= MIN_MODELS && refs.length <= MAX_MODELS;
export const compareLabel = (refs: readonly string[]) => enoughModels(refs) ? `${refs.length} models` : PICK_MODELS;

export type CompareOption = { available: true; why?: never } | { available: false; why: string };

export function compareOption(path: string | undefined, git: boolean | undefined, reason?: string): CompareOption {
    if (reason) return { available: false, why: reason };
    if (!path) return { available: false, why: "Choose a project folder first" };
    if (git === undefined) return { available: false, why: "Checking the project…" };
    return git ? { available: true } : { available: false, why: "Needs a Git repository" };
}

type Selection = { refs: string[]; names: string[] };

/** An empty selection is still a comparison. Only turning it off allows a single send.
 * Home's draft key identifies the machine. A session's or suggested task's picker
 * must never filter Home's choices against its own machine's list. */
export function createComparison(key: () => string, catalog: () => ProviderModels[] | undefined, warn: (message: string) => void) {
    const [selections, setSelections] = createSignal(new Map<string, Selection>());
    const current = () => selections().size ? selections().get(key()) : undefined;
    const picks = () => current()?.refs;

    function set(value: Selection | undefined, at = key()) {
        setSelections((all) => {
            const next = new Map(all);
            if (value) next.set(at, value);
            else next.delete(at);
            return next;
        });
    }

    // Providers may be missing temporarily during a refresh. Never send a
    // smaller comparison silently. Keep the names so they can be removed.
    const missing = createMemo(() => {
        const selected = current();
        if (!selected?.refs.length) return [];
        const list = catalog();
        if (!list) return [];
        return selected.refs.flatMap((ref, i) => listedModel(ref, list) ? [] : [{ ref, name: selected.names[i]! }]);
    });

    function enable(on: boolean, ref?: string) {
        if (!on) return set(undefined);
        const m = listedModel(ref, catalog() ?? []);
        set(m ? { refs: [m.ref], names: [modelName(m)] } : { refs: [], names: [] });
    }
    function toggle(ref: string) {
        const selected = current();
        if (!selected) return;
        const { refs, names } = selected;
        const i = refs.indexOf(ref);
        if (i >= 0) return set({ refs: refs.toSpliced(i, 1), names: names.toSpliced(i, 1) });
        if (refs.length >= MAX_MODELS) return warn(`Up to ${MAX_MODELS} models at once`);
        const m = listedModel(ref, catalog() ?? []);
        if (m) set({ refs: [...refs, ref], names: [...names, modelName(m)] });
    }
    function problem(option: CompareOption) {
        const refs = picks();
        if (!refs) return;
        if (!option.available) return option.why;
        if (!catalog()) return "Waiting for the model list…";
        const absent = missing()[0];
        if (absent) return `${absent.name} is unavailable. Check your selection.`;
        if (!enoughModels(refs)) return PICK_MODELS;
    }
    // A different machine or a new selection may be on screen by the time the run starts.
    function sent(at: string, refs: string[], text: string) {
        composerStorage.remember(at, text);
        if (selections().get(at)?.refs === refs) set(undefined, at);
    }

    return { picks, missing, enable, toggle, problem, sent, forget: (at: string) => set(undefined, at) };
}

/** A run creates worktrees and may incur charges. Check all known capabilities
 * before starting any model. The server still handles failures during startup. */
export function comparisonAttachmentProblem(files: readonly Attachment[], refs: string[], list: ProviderModels[]) {
    const invalid = blockedBy(files, true);
    if (invalid) return invalid;
    const images = files.some((f) => f.kind === "image");
    const pdf = files.some((f) => f.kind === "pdf");
    if (!images && !pdf) return;
    for (const ref of refs) {
        const m = listedModel(ref, list);
        if (!m) continue;
        const reason = comparisonMediaProblem({ name: modelName(m), supportsImages: m.supportsImages, supportsPdf: m.supportsPdf }, images, pdf);
        if (reason) return reason;
    }
}
