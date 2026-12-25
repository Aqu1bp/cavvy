// The Suggested page: every task agents have suggested that waits for the user, from every machine, and one of them,
// explained. The list, its order and what's done with it are the window's (gui/src/state/suggested.ts); this says it
// as rows for the phone. A task's own card is suggest.ts's.

import { createEffect, createMemo, createRoot, createSignal, on, onCleanup } from "solid-js";
import type { SuggestionNote, SuggestionRow } from "@shared/protocol";
import { modelName } from "../../../../gui/src/components/ModelPicker";
import { effortLevels, effortOf, takesEffort } from "../../../../gui/src/lib/effort";
import { plural } from "@words/format";
import { app } from "../../../../gui/src/state/app";
import { reportError } from "../../../../gui/src/state/toasts";
import { prefs, setPrefs } from "../../../../gui/src/state/prefs";
import { asks, dismiss, failed, FOLDED, follow, isNew, keyOf, loadSuggested, plainTitle, projectKey, projectName, sawSuggested, sectioned, sessionTitle, silent, sorting, sortTasks, waiting, waitingSignature, type Section } from "../../../../gui/src/state/suggested";
import { awayKey, chooseEffort, defaultsOf, listsOn, loadMachine, modelsKnownOn, modelsOf } from "../../../../gui/src/state/suggestions";
import { act } from "../act";
import { machineList } from "../hub";
import { readCard, readTogether, setFresh } from "../suggest";
import { view } from "../view";
import { isAway, nameOn, reachable, sessionRow } from "./sessions";

/** What a task is about, in the window's words (gui/src/components/SuggestedPage.tsx), with its symbol here. */
const KINDS: Record<SuggestionNote["kind"], { label: string; icon: string; tone?: "danger" | "warning" }> = {
    lost: { label: "Lost content", icon: "tray", tone: "danger" },
    security: { label: "Security", icon: "shield", tone: "danger" },
    asks: { label: "Permissions", icon: "hand.raised", tone: "warning" },
    broken: { label: "Broken", icon: "ladybug" },
    misleading: { label: "Misleading", icon: "exclamationmark.bubble" },
    speed: { label: "Speed", icon: "gauge.with.needle" },
    visual: { label: "Visual", icon: "eye" },
    tests: { label: "Tests", icon: "flask" },
};

const [query, setQuery] = createSignal("");
/** The project it was left on, so coming back finds it. */
const [project, setProject] = createSignal<string>();
/** A sort was asked for: as long after as machines have to say what they have, its session among it. */
const [sortOn, setSortOn] = createSignal(false);

const rowOf = (key: string) => waiting()?.find((r) => keyOf(r) === key);
const rowsOf = (keys: string[]) => keys.flatMap((k) => rowOf(k) ?? []);

/** Changes when what waits may have: a session's count did, or a machine has come or gone (its sessions are listed from last time before that). */
const heardOf = () => `${waitingSignature()} ${machineList().filter((m) => reachable(m.key) || isAway(m.key)).map((m) => `${m.key}:${reachable(m.key)}`).join()}`;

createRoot(() => {
    // A phone's first look: what agents suggested before it was there isn't news.
    if (prefs.suggestedSeen === undefined) sawSuggested();
    let soon: ReturnType<typeof setTimeout> | undefined;
    // Every session that comes with a machine's list is a change: asked once they're in.
    createEffect(on(createMemo(heardOf), () => {
        clearTimeout(soon);
        if (waitingSignature() || waiting()?.length) soon = setTimeout(() => void loadSuggested(), 400);
    }));
    createEffect(() => setFresh(waiting()?.filter((r) => isNew(r)).length ?? 0));
});

view("suggested", () => {
    // Marked as new while the page is up, though they count as seen from now on.
    const seen = prefs.suggestedSeen ?? 0;
    setQuery("");
    const load = () => loadSuggested().then(() => failed() ?? sawSuggested());
    createEffect(on(createMemo(heardOf), () => void load()));
    onCleanup(follow());
    const projects = createMemo(() => {
        const by = new Map<string, { key: string; name: string; on?: string; n: number }>();
        for (const r of waiting() ?? []) {
            const key = projectKey(r);
            const had = by.get(key);
            if (had) had.n++;
            else by.set(key, { key, name: projectName(r.project), on: nameOn(r.machine), n: 1 });
        }
        return [...by.values()].sort((a, b) => b.n - a.n);
    });
    // One whose last task has gone: all of them again.
    const at = createMemo(() => projects().find((x) => x.key === project()));
    const here = createMemo(() => (waiting() ?? []).filter((r) => !at() || projectKey(r) === at()!.key));
    const places = createMemo(() => new Map(sectioned(here().filter((r) => r.note && r.note.level !== "done")).flatMap((g) => g.items).map((r, i) => [keyOf(r), i + 1])));
    return () => {
        const words = query().toLowerCase().split(/\s+/).filter(Boolean);
        const rows = here().filter((r) => words.every((w) => `${r.note?.title ?? ""} ${r.note?.text ?? ""} ${r.title} ${sessionTitle(r)}`.toLowerCase().includes(w)));
        const now = sorting().filter((s) => !at() || projectKey(s) === at()!.key);
        const several = projects().length > 1, spread = new Set(projects().map((x) => x.on)).size > 1;
        return {
            searching: words.length > 0 || undefined, loaded: waiting() !== undefined || undefined, error: failed(), silent: silent().length && !(at() && several) ? `${silent().map((k) => nameOn(k)).join(", ")} didn't answer.` : undefined,
            projects: several ? projects().map((x) => ({ key: x.key, name: x.name, on: spread ? x.on : undefined, n: x.n })) : [], project: at() && { key: at()!.key, name: at()!.name }, total: waiting()?.length,
            groups: sectioned(rows).map((g) => ({
                name: g.name, folds: FOLDED.has(g.name as Section) || undefined, done: g.name === "Nothing left to do" || undefined,
                rows: g.items.map((r) => {
                    const kind = r.note && r.note.level !== "done" ? KINDS[r.note.kind] : undefined;
                    return {
                        key: keyOf(r), title: plainTitle(r), n: places().get(keyOf(r)), fresh: isNew(r, seen) || undefined, done: r.note?.level === "done" || undefined, project: projectKey(r),
                        kind, sub: r.note?.done ?? (at() || !several ? undefined : projectName(r.project)), at: r.at,
                    };
                }),
            })),
            sort: here().length && !now.length && !sortOn() ? true : undefined,
            // The sessions doing it, as the sessions list says them: those that wait for the user first.
            sorting: now.map((s) => app.sessions.find((x) => x.id === s.session)).filter((x) => x !== undefined).sort((a, b) => Number(asks(b.id)) - Number(asks(a.id))).map(sessionRow),
            empty: waiting() === undefined || rows.length ? undefined : waiting()!.length ? "Nothing matches" : "No suggested tasks",
        };
    };
});

view<{ key: string }>("suggested-task", (p) => {
    // As it was, once it's off the list: it's being left. Else it went elsewhere, which is said.
    const row = createMemo<SuggestionRow | undefined>((had) => rowOf(p.key) ?? had);
    const [problem, setProblem] = createSignal<string>();
    const [why, setWhy] = createSignal<string>();
    const [left, setLeft] = createSignal(false);
    // Its machine has to be there to say so, and to have had the time to since it came back.
    const there = createMemo(() => { const m = row()?.machine; return reachable(m) && !silent().includes(m ?? ""); });
    const off = createMemo(() => Boolean(waiting()) && !rowOf(p.key));
    let back = 0;
    createEffect(on(there, (is) => void (is && (back = Date.now())), { defer: true }));
    createEffect(() => {
        if (!off() || !there()) return void setLeft(false);
        const t = setTimeout(() => setLeft(true), Math.max(1000, back + 4000 - Date.now()));
        onCleanup(() => clearTimeout(t));
    });
    let asked = false;
    createEffect(() => {
        const r = row();
        if (!r || asked) return;
        asked = true;
        void readCard(r).then((c) => setWhy(c.suggestion.why), (e) => setProblem((e as Error).message));
    });
    return () => {
        const r = row();
        if (!r || left()) return waiting() ? { gone: true } : null;
        const n = r.note;
        return {
            session: r.session, task: r.id, off: off() || !there() || undefined, title: plainTitle(r), kind: n && n.level !== "done" ? KINDS[n.kind] : undefined, done: n?.done && `${n.done}.`,
            // Not sorted yet: what its own agent said it saw.
            text: n ? n.text : why(), when: n?.when, sure: n?.sure, from: sessionTitle(r) || "Session", at: r.at, problem: problem(),
        };
    };
});

/** What Sort goes over: those not sorted yet, else all of them again; not a search's few. */
function sortable() {
    const known = (waiting() ?? []).some((r) => projectKey(r) === project());
    const all = (waiting() ?? []).filter((r) => !known || projectKey(r) === project());
    const unsorted = all.filter((r) => !r.note);
    return unsorted.length ? unsorted : all;
}
/** One machine's models are listed: the first's, as any other project of its is sorted on them too. */
function sortsOn(rows: readonly SuggestionRow[]) {
    const machine = rows[0]?.machine;
    const models = modelsOf(machine);
    // The last one picked here, else what new sessions start on.
    const model = models.find((m) => m.ref === prefs.sortModel) ?? models.find((m) => m.ref === defaultsOf(machine)?.model);
    return { machine, model, effort: chooseEffort(model, { picked: prefs.sortEffort, targetDefault: defaultsOf(machine)?.effort }) };
}
view("suggested-sort", () => {
    const rows = sortable();
    const k = awayKey(rows[0]?.machine);
    if (k !== undefined && !modelsKnownOn(k)) void loadMachine(k).catch(reportError);
    const unsorted = rows.some((r) => !r.note);
    return () => {
        const { model, effort } = sortsOn(rows);
        return {
            title: unsorted ? `Sort ${plural(rows.length, "task")}?` : `Check ${plural(rows.length, "task")} again?`, yes: unsorted ? "Sort" : "Check", keys: rows.map(keyOf),
            model: model && modelName(model), ref: model?.ref, effort, effortName: effortOf(effort)?.label,
            groups: listsOn(k).models().map((g) => ({ provider: g.provider, name: g.providerName, models: g.models.filter((m) => !m.deprecated).map((m) => ({ ref: m.ref, name: modelName(m), on: m.ref === model?.ref || undefined })) })).filter((g) => g.models.length),
            efforts: model && takesEffort(model) ? effortLevels(model).map((e) => ({ id: e.id, name: e.label, on: e.id === effort || undefined })) : [],
        };
    };
});

act({
    "suggested.find": (p) => void setQuery(p.text),
    "suggested.project": (p) => void setProject(p.key),
    "suggested.again": () => loadSuggested(),
    "suggested.dismiss": (p) => dismiss(rowsOf(p.keys)),
    "suggested.together": (p) => readTogether(rowsOf(p.keys)),
    "suggested.sortOn": (p) => void (p.model && setPrefs("sortModel", p.model), p.effort && setPrefs("sortEffort", p.effort)),
    /** Its sheet goes first: a folder it asks about is asked over the list. */
    "suggested.sort"(p) {
        const rows = rowsOf(p.keys);
        if (!rows.length || sortOn()) return;
        setSortOn(true);
        setTimeout(() => void sortTasks(rows, p.model, p.effort).then(
            () => setTimeout(() => setSortOn(false), 4000),
            (e) => (setSortOn(false), reportError(e)),
        ), 400);
    },
});
