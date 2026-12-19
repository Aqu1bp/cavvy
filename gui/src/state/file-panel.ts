// Loaded with the file tools. Keep the selection and unfinished edits per project across tab switches.
import { batch, createSignal } from "solid-js";
import { awayMachine } from "./app";
import { setInspectorPane, setReview } from "./ui";
import { setPrefs } from "./prefs";

export const projectKey = (cwd: string, id?: string) => JSON.stringify([awayMachine(id), cwd]);
type Target = { path: string; line?: number };
type Draft = { version: string; original: string; text: string; saving?: boolean; error?: string };

function makeState() {
    const [target, select] = createSignal<Target>();
    const [drafts, setDrafts] = createSignal(new Map<string, Draft>());
    const update = (path: string, draft?: Draft) => setDrafts((prev) => {
        const next = new Map(prev);
        if (draft) next.set(path, draft);
        else next.delete(path);
        return next;
    });
    return { target, select, drafts, update };
}

const projects = new Map<string, ReturnType<typeof makeState>>();
export function filePanel(key: string) {
    if (!projects.has(key)) projects.set(key, makeState());
    return projects.get(key)!;
}

export function openPanelFile(key: string, target: Target) {
    batch(() => {
        filePanel(key).select(target);
        setReview(undefined);
        setInspectorPane("files");
        setPrefs("panel", true);
    });
}
