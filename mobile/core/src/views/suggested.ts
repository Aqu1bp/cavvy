// The Suggested page: every task agents have suggested that waits for the user, from every machine, and one of them,
// explained. The list, its order and what's done with it are the window's (gui/src/state/suggested.ts); this says it
// as rows for the phone. A task's own card is suggest.ts's.

import { createEffect, createMemo, createRoot, createSignal, on, onCleanup } from "solid-js";
import type { SuggestionRow } from "@shared/protocol";
import { modelName } from "../../../../gui/src/lib/model-catalog";
import { effortLevels, effortOf, takesEffort } from "../../../../gui/src/lib/effort";
import { createSuggestedList, setSuggestedProject, sortableTasks, sortChoice, taskKinds } from "../../../../gui/src/state/suggested-list";
import { app, reportError } from "../../../../gui/src/state/app";
import { prefs, setPrefs } from "../../../../gui/src/state/prefs";
import { asks, dismiss, failed, FOLDED, isNew, keyOf, loadSuggested, pickedTasks, plainTitle, projectKey, sawSuggested, sessionTitle, silent, sortTasks, waiting, waitingSignature, type Section } from "../../../../gui/src/state/suggested";
import { awayKey, listsOn, loadMachine, modelsKnownOn } from "../../../../gui/src/state/suggestions";
import { act } from "../act";
import { machineList } from "../hub";
import { placeName } from "../places";
import { readCard, readTogether, setFresh } from "../suggest";
import { view } from "../view";
import { isAway, nameOn, reachable, sessionRow } from "./sessions";

const KINDS = taskKinds({
    lost: "tray", security: "shield", asks: "hand.raised", broken: "ladybug",
    misleading: "exclamationmark.bubble", speed: "gauge.with.needle", visual: "eye", tests: "flask",
}, "danger", "warning");

const [query, setQuery] = createSignal("");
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
    setQuery("");
    const { seen, projects: all, at, here, working, places, searching, rows, groups } = createSuggestedList(query, heardOf);
    const projects = createMemo(() => all().map(({ key, name, n, machine }) => ({ key, name, n, on: nameOn(machine) })));
    return () => {
        const now = working();
        const several = projects().length > 1, spread = new Set(projects().map((x) => x.on)).size > 1;
        return {
            searching: searching() || undefined, loaded: waiting() !== undefined || undefined, error: failed(), silent: silent().length && !(at() && several) ? `${silent().map((k) => nameOn(k)).join(", ")} didn't answer.` : undefined,
            projects: several ? projects().map((x) => ({ key: x.key, name: x.name, on: spread ? x.on : undefined, n: x.n })) : [], project: at() && { key: at()!.key, name: at()!.name }, total: waiting()?.length,
            groups: groups().map((g) => ({
                name: g.name, folds: FOLDED.has(g.name as Section) || undefined, done: g.name === "Nothing left to do" || undefined,
                rows: g.items.map((r) => {
                    const kind = r.note && r.note.level !== "done" ? KINDS[r.note.kind] : undefined;
                    return {
                        key: keyOf(r), title: plainTitle(r), n: places().get(keyOf(r)), fresh: isNew(r, seen) || undefined, done: r.note?.level === "done" || undefined, project: projectKey(r),
                        kind, sub: r.note?.done ?? (at() || !several ? undefined : placeName(r.machine, r.project)), at: r.at,
                    };
                }),
            })),
            sort: here().length && !now.length && !sortOn() ? true : undefined,
            // The sessions doing it, as the sessions list says them: those that wait for the user first.
            sorting: now.map((s) => app.sessions.find((x) => x.id === s.session)).filter((x) => x !== undefined).sort((a, b) => Number(asks(b.id)) - Number(asks(a.id))).map(sessionRow),
            empty: waiting() === undefined || rows().length ? undefined : waiting()!.length ? "Nothing matches" : "No suggested tasks",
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
            session: r.session, task: r.id, project: projectKey(r), off: off() || !there() || undefined, title: plainTitle(r), kind: n && n.level !== "done" ? KINDS[n.kind] : undefined, done: n?.done && `${n.done}.`,
            // Not sorted yet: what its own agent said it saw.
            text: n ? n.text : why(), when: n?.when, sure: n?.sure, from: sessionTitle(r) || "Session", at: r.at, problem: problem(),
        };
    };
});

view("suggested-sort", () => {
    const rows = sortableTasks();
    const k = awayKey(rows[0]?.machine);
    if (k !== undefined && !modelsKnownOn(k)) void loadMachine(k).catch(reportError);
    return () => {
        const { model, effort, title, yes } = sortChoice(rows);
        return {
            title, yes, keys: rows.map(keyOf),
            model: model && modelName(model), ref: model?.ref, effort, effortName: effortOf(effort)?.label,
            groups: listsOn(k).models().map((g) => ({ provider: g.provider, name: g.providerName, models: g.models.filter((m) => !m.deprecated).map((m) => ({ ref: m.ref, name: modelName(m), on: m.ref === model?.ref || undefined })) })).filter((g) => g.models.length),
            efforts: model && takesEffort(model) ? effortLevels(model).map((e) => ({ id: e.id, name: e.label, on: e.id === effort || undefined })) : [],
        };
    };
});

act({
    "suggested.find": (p) => void setQuery(p.text),
    "suggested.project": (p) => void setSuggestedProject(p.key),
    "suggested.again": () => loadSuggested(),
    "suggested.dismiss": (p) => dismiss(rowsOf(p.keys)),
    "suggested.together": (p) => readTogether(pickedTasks(p.keys, p.project)),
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
