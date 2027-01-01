// State that lives while the Suggested page is open. The sidebar only needs the count.
import { createEffect, createMemo, createSignal, on, onCleanup } from "solid-js";
import type { SuggestionNote, SuggestionRow } from "@shared/protocol";
import { plural } from "../lib/format";
import { machine } from "../lib/platform";
import { app, projectLabel } from "./app";
import { prefs } from "./prefs";
import { failed, follow, keyOf, loadSuggested, projectKey, sawSuggested, sectioned, sessionTitle, sorting, waiting, waitingSignature } from "./suggested";
import { chooseEffort, defaultsOf, modelsOf } from "./suggestions";

// Keep the project when the page closes. Losing its last task shows all projects again.
const [project, setSuggestedProject] = createSignal<string>();
export { setSuggestedProject };

function projectRows() {
    const all = waiting() ?? [];
    const key = project();
    if (!key) return all;
    const selected = all.filter((r) => projectKey(r) === key);
    return selected.length ? selected : all;
}

/** Sort the unsorted tasks first, then check them all again. Searching never narrows the sort. */
export function sortableTasks() {
    const all = projectRows();
    const fresh = all.filter((r) => !r.note);
    return fresh.length ? fresh : all;
}

export function createSuggestedList(query: () => string, signature = waitingSignature) {
    const seen = prefs.suggestedSeen ?? 0;
    const load = () => loadSuggested().then(() => failed() ?? sawSuggested());
    createEffect(on(createMemo(signature), () => void load()));
    onCleanup(follow());

    const projects = createMemo(() => {
        const by = new Map<string, { key: string; name: string; machine?: string; n: number }>();
        for (const r of waiting() ?? []) {
            const key = projectKey(r);
            const had = by.get(key);
            if (had) had.n++;
            else by.set(key, { key, name: projectLabel(r.project), machine: r.machine, n: 1 });
        }
        return [...by.values()].sort((a, b) => b.n - a.n);
    });
    const at = createMemo(() => projects().find((x) => x.key === project()));
    const here = createMemo(projectRows);
    const working = createMemo(() => sorting().filter((s) => !at() || projectKey(s) === at()!.key));
    // Rank within the whole project, even when a search shows only one task.
    const places = createMemo(() => new Map(sectioned(here().filter((r) => r.note && r.note.level !== "done")).flatMap((g) => g.items).map((r, i) => [keyOf(r), i + 1])));

    const words = createMemo(() => query().toLowerCase().split(/\s+/).filter(Boolean));
    const searching = createMemo(() => words().length > 0);
    // Build the text only while searching. A rename updates it, another letter just filters it.
    const index = createMemo(() => {
        if (!searching() || !here().length) return;
        const sessions = new Map([...app.archived, ...app.sessions].map((s) => [s.id, s]));
        return here().map((r) => {
            const title = sessionTitle(r, sessions);
            return `${r.note?.title ?? ""} ${r.note?.text ?? ""} ${r.title} ${title}`.toLowerCase();
        });
    });
    const rows = createMemo(() => {
        const text = index();
        return text ? here().filter((_, i) => words().every((word) => text[i]!.includes(word))) : here();
    });
    const groups = createMemo(() => sectioned(rows()));
    return { seen, load, projects, at, here, working, places, searching, rows, groups };
}

/** The first project's machine supplies the model choices for the whole sort. */
export function sortChoice(rows: readonly SuggestionRow[]) {
    const on = rows[0]?.machine ?? machine;
    const models = modelsOf(on);
    const defaults = defaultsOf(on);
    const model = models.find((m) => m.ref === prefs.sortModel) ?? models.find((m) => m.ref === defaults?.model);
    const effort = chooseEffort(model, { picked: prefs.sortEffort, targetDefault: defaults?.effort });
    const fresh = rows.some((r) => !r.note);
    const title = fresh ? `Sort ${plural(rows.length, "task")}?` : `Check ${plural(rows.length, "task")} again?`;
    return { on, model, effort, title, yes: fresh ? "Sort" : "Check" };
}

type Kind = SuggestionNote["kind"];
export function taskKinds<Icon, Tone extends string>(icons: Record<Kind, Icon>, danger: Tone, warning: Tone): Record<Kind, { label: string; icon: Icon; tone?: Tone }> {
    return {
        lost: { label: "Lost content", icon: icons.lost, tone: danger },
        security: { label: "Security", icon: icons.security, tone: danger },
        asks: { label: "Permissions", icon: icons.asks, tone: warning },
        broken: { label: "Broken", icon: icons.broken },
        misleading: { label: "Misleading", icon: icons.misleading },
        speed: { label: "Speed", icon: icons.speed },
        visual: { label: "Visual", icon: icons.visual },
        tests: { label: "Tests", icon: icons.tests },
    };
}
