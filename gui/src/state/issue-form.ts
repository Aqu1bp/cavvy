// Both apps keep the editor open while the repository and its people are
// being read. A folder can change remotes without changing its path.
import { batch, createEffect, createMemo, createSignal, on, onCleanup } from "solid-js";
import { createStore } from "solid-js/store";
import type { GhLabel } from "@shared/protocol";
import { titleProblem } from "../../../src/server/github/edits";
import { OPEN } from "../lib/github";
import { toast } from "./app";
import { choicesEntry, failureOf, listEntry, newIssue, same, sentText, setTyped, typed, type Place } from "./github";

// Another sheet can open before the first one hears back from GitHub.
const [sending, setSending] = createStore<Record<string, boolean | undefined>>({});
export type IssueSelection = { picks?: { key: string; labels: GhLabel[]; people: string[] } };

export function issueForm(place: () => Place | undefined, query: string, resume?: IssueSelection) {
    const [busy, setBusy] = createSignal(false);
    const [failed, setFailed] = createSignal<string>();
    const [labels, setLabels] = createSignal<GhLabel[]>([]);
    const [people, setPeople] = createSignal<string[]>([]);
    let closed = false;
    const list = createMemo(() => { const p = place(); return p && listEntry(p, "issue", query); });
    const choices = createMemo(() => { const p = place(); return p && choicesEntry(p); });
    const scope = createMemo<{ place: Place; repo: string; key: string } | undefined>((was) => {
        if (was) return was;
        const p = place(), repo = list()?.data?.repo ?? choices()?.data?.repo;
        if (p && repo) return { place: p, repo, key: `${p.key}\n${repo}` };
    });
    const field = (repo: string, k: string) => `new:${repo}:${k}`;
    const read = (k: string) => {
        const s = scope();
        return s ? typed(s.place, field(s.repo, k)) : "";
    };
    const title = () => read("title"), body = () => read("body");
    createEffect(on(scope, (s) => {
        if (!s) return;
        // An older app saved one draft per folder. Move the pair together.
        if (!title() && !body()) for (const k of ["title", "body"]) {
            const old = typed(s.place, `new:${k}`);
            if (old) {
                setTyped(s.place, field(s.repo, k), old);
                setTyped(s.place, `new:${k}`, "");
            }
        }
        if (resume?.picks?.key === s.key) {
            setLabels(resume.picks.labels);
            setPeople(resume.picks.people);
            resume.picks = undefined;
        }
    }));
    onCleanup(() => {
        closed = true;
        const s = scope();
        if (resume && s && !busy()) resume.picks = { key: s.key, labels: labels(), people: people() };
    });
    const refresh = () => void choices()?.load();
    createEffect(on(place, refresh));
    const changed = createMemo(() => {
        const s = scope(), repo = list()?.data?.repo, c = choices();
        return !!s && (place()?.key !== s.place.key || (!!repo && repo !== s.repo) || (!c?.loading && !!c?.data && c.data.repo !== s.repo));
    });
    createEffect(on(changed, (moved) => { if (moved) void list()?.load(); }));
    const problem = () => changed() ? "Repository changed. Reopen the issue." : titleProblem(title().trim());
    const editable = () => !!scope() && !closed && !busy() && !changed();
    const edit = (k: "title" | "body", text: string) => {
        const s = scope();
        if (s && editable()) setTyped(s.place, field(s.repo, k), text);
    };
    const options = () => {
        const c = choices();
        if (c?.data && !c.error && !changed() && c.data.repo === scope()?.repo) return c.data;
    };
    function pickLabel(label: GhLabel, add: boolean) {
        if (!editable()) return;
        const current = options()?.labels.find((l) => same(l.name, label.name));
        const rest = labels().filter((l) => !same(l.name, label.name));
        if (!add) setLabels(rest);
        else if (current && rest.length === labels().length) setLabels([...rest, { ...current }]);
    }
    function pickPerson(login: string, add: boolean) {
        if (!editable()) return;
        const current = options()?.people.find((x) => same(x, login));
        const rest = people().filter((x) => !same(x, login));
        if (!add) setPeople(rest);
        else if (current && rest.length === people().length) setPeople([...rest, current]);
    }
    const ready = () => {
        const s = scope();
        return !!s && editable() && !sending[s.key] && !problem() && !!title().trim();
    };
    async function save() {
        const s = scope(), c = choices();
        if (!s || !c || !ready()) return;
        const t = title(), b = body();
        const issue = { repo: s.repo, title: t.trim(), body: b.trim(), labels: labels().map((l) => l.name), assignees: people() };
        batch(() => { setBusy(true); setSending(s.key, true); setFailed(undefined); });
        try {
            if (c.loading || c.error || !c.data) await c.load();
            if (closed || changed()) return;
            const p = place();
            if (!p || !options()) throw new Error(c.error?.text ?? "Can't reach GitHub.");
            const made = await newIssue(p, issue);
            batch(() => {
                sentText(s.place, field(s.repo, "title"), t);
                sentText(s.place, field(s.repo, "body"), b);
                setLabels([]);
                setPeople([]);
            });
            void listEntry(s.place, "issue", OPEN).load();
            if (!closed && !changed()) return made;
            toast(`Created ${s.repo}#${made.number}`, "success");
        } catch (e) {
            const text = failureOf(e).text;
            if (closed || changed()) toast(text, "error");
            else setFailed(text);
        } finally {
            batch(() => { setSending(s.key, undefined); setBusy(false); });
        }
    }
    return { title, body, edit, labels, people, pickLabel, pickPerson, options, choices, refresh, busy, editable, problem, failed, ready, save };
}
