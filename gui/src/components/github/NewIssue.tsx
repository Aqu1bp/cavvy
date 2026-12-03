// New issue. With the repository's templates it first asks which: each by its name and what it's for, a blank issue
// when the repository allows one, and the repository's own links. A Markdown template fills the description; a form
// shows its fields and becomes the description as GitHub writes a form's answers. If GitHub refuses, what was
// written stays, with its reason. What's being written is kept while the window is open: leaving the form (Esc, a
// row of the list) doesn't lose it, and Cancel, which drops it, offers Undo.

import { createEffect, createResource, createSignal, For, Match, on, Show, Switch } from "solid-js";
import { createStore } from "solid-js/store";
import { ArrowLeft, Check, ExternalLink, FileText } from "lucide-solid";
import type { GhActor, GhIssueFormField, GhIssueTemplate, GhLabel, GhMilestone } from "@shared/protocol";
import { Select } from "../ui/Select";
import { Spinner } from "../ui/bits";
import { openExternal } from "../../lib/platform";
import { fieldKey, formBody, formMissing, formStart, type FormAnswers } from "../../lib/github-format";
import { toast } from "../../state/app";
import { createIssue, draftText, failureOf, gh, issueTemplates, milestones as listMilestones, repoRef } from "../../state/github";
import { Body, focusSoon, Refused } from "./bits";
import { back, go } from "./nav";
import { Assignees, Labels, Milestone } from "./Side";

type Chosen = { template?: GhIssueTemplate };

/** An issue being written. */
interface Written {
    title: string;
    body: string;
    answers: FormAnswers;
    labels: GhLabel[];
    assignees: GhActor[];
    milestone?: GhMilestone;
}
/** Where the repository's unfinished issue is kept: which template it's from, and (by template) what's written. */
const fromKey = (repo: string) => `new-issue:${repo}`;
const writtenKey = (repo: string, t: GhIssueTemplate | undefined) => `${fromKey(repo)}:${t ? `t:${t.file}` : "blank"}`;
/** Counts each Undo of a Cancel: the form is drawn again from what it brought back. */
const [undone, setUndone] = createSignal(0);
function writtenAt(key: string): Written | undefined {
    try {
        return JSON.parse(draftText.get(key)) as Written;
    } catch {
        return undefined;
    }
}

function Field(p: { field: GhIssueFormField; value: FormAnswers[string] | undefined; set: (v: FormAnswers[string]) => void; disabled: boolean }) {
    const f = p.field;
    const label = () => (
        <span class="field-label">
            {f.label}
            <Show when={f.required}>
                <span class="gh-required" title="Required" aria-label="required">
                    {" "}
                    *
                </span>
            </Show>
        </span>
    );
    return (
        <Switch>
            <Match when={f.type === "markdown"}>
                <Body text={f.value ?? f.label ?? ""} class="gh-form-note" empty="" />
            </Match>
            <Match when={f.type === "input"}>
                <label class="field">
                    {label()}
                    <Show when={f.description}>
                        <span class="field-hint">{f.description}</span>
                    </Show>
                    <input class="input" value={String(p.value ?? "")} placeholder={f.placeholder} disabled={p.disabled} required={f.required} onInput={(e) => p.set(e.currentTarget.value)} />
                </label>
            </Match>
            <Match when={f.type === "textarea"}>
                <label class="field">
                    {label()}
                    <Show when={f.description}>
                        <span class="field-hint">{f.description}</span>
                    </Show>
                    <textarea class={`textarea ${f.render ? "mono" : ""}`} rows={5} value={String(p.value ?? "")} placeholder={f.placeholder} disabled={p.disabled} required={f.required} onInput={(e) => p.set(e.currentTarget.value)} />
                </label>
            </Match>
            <Match when={f.type === "dropdown"}>
                <fieldset class="field gh-form-set" disabled={p.disabled}>
                    <legend>{label()}</legend>
                    <Show when={f.description}>
                        <span class="field-hint">{f.description}</span>
                    </Show>
                    <Show
                        when={f.multiple}
                        fallback={<Select label={f.label ?? "Choose"} value={((p.value as string[] | undefined) ?? [])[0] ?? ""} placeholder="Choose…" options={(f.options ?? []).map((o) => ({ value: o, label: o }))} onChange={(o) => p.set([o])} width={280} disabled={p.disabled} />}
                    >
                        <div class="gh-form-options">
                            <For each={f.options}>
                                {(o) => {
                                    const on = () => ((p.value as string[] | undefined) ?? []).includes(o);
                                    const toggle = () => {
                                        const was = (p.value as string[] | undefined) ?? [];
                                        p.set(on() ? was.filter((x) => x !== o) : [...was, o]);
                                    };
                                    return (
                                        <button type="button" class="chip gh-form-option" role="checkbox" aria-checked={on()} classList={{ on: on() }} onClick={toggle}>
                                            {o}
                                        </button>
                                    );
                                }}
                            </For>
                        </div>
                    </Show>
                </fieldset>
            </Match>
            <Match when={f.type === "checkboxes"}>
                <fieldset class="field gh-form-set" disabled={p.disabled}>
                    <legend>{label()}</legend>
                    <Show when={f.description}>
                        <span class="field-hint">{f.description}</span>
                    </Show>
                    <For each={f.options}>
                        {(o, i) => (
                            <label class="check">
                                <input
                                    type="checkbox"
                                    checked={Boolean((p.value as boolean[] | undefined)?.[i()])}
                                    onChange={(e) => {
                                        const next = [...((p.value as boolean[] | undefined) ?? (f.options ?? []).map(() => false))];
                                        next[i()] = e.currentTarget.checked;
                                        p.set(next);
                                    }}
                                />
                                <span class="check-box" aria-hidden="true">
                                    <Check size={11} stroke-width={3} />
                                </span>
                                <span class="check-label">{o}</span>
                            </label>
                        )}
                    </For>
                </fieldset>
            </Match>
        </Switch>
    );
}

/** The issue being written, from a template or blank. */
function Form(p: { template?: GhIssueTemplate; canPick: boolean; onBack?: () => void }) {
    const t = p.template;
    const repo = gh.repo!;
    const key = writtenKey(repo, t);
    /** As the template starts it: only what differs from this is worth keeping. */
    const start: Written = {
        title: t?.title ?? "",
        body: t?.kind === "markdown" ? (t.body ?? "") : "",
        answers: t?.kind === "form" ? formStart(t.fields ?? []) : {},
        labels: (t?.labels ?? []).map((name) => ({ name, color: "" })),
        assignees: (t?.assignees ?? []).map((login) => ({ login, kind: "user" as const })),
    };
    const blank = JSON.stringify(start);
    const was = writtenAt(key) ?? start;
    const [title, setTitle] = createSignal(was.title);
    const [body, setBody] = createSignal(was.body);
    const [answers, setAnswers] = createStore<FormAnswers>({ ...start.answers, ...was.answers });
    const [labels, setLabels] = createSignal<GhLabel[]>(was.labels);
    const [assignees, setAssignees] = createSignal<GhActor[]>(was.assignees);
    const [milestone, setMilestone] = createSignal<GhMilestone | undefined>(was.milestone);
    const written = () => JSON.stringify({ title: title(), body: body(), answers, labels: labels(), assignees: assignees(), milestone: milestone() } satisfies Written);
    const keep = (text: string) => {
        draftText.set(key, text);
        // Which template it's from, so New issue opens on it again.
        if (text) draftText.set(fromKey(repo), key);
        else if (draftText.get(fromKey(repo)) === key) draftText.set(fromKey(repo), "");
    };
    createEffect(() => {
        const now = written();
        keep(now === blank ? "" : now);
    });
    /** Cancel: what's written goes, and can be had back. */
    const cancel = () => {
        const text = draftText.get(key);
        keep("");
        back();
        // (Undo: back, unless this template was begun again meanwhile. What's written since is never replaced.)
        if (text) toast("Issue discarded", "info", { label: "Undo", run: () => (draftText.get(key) || keep(text), setUndone((n) => n + 1), go({ kind: "issue", create: true })) });
    };
    const [busy, setBusy] = createSignal(false);
    const [failure, setFailure] = createSignal<string>();
    const fields = () => (t?.kind === "form" ? (t.fields ?? []) : []);
    const create = async () => {
        if (busy()) return;
        if (!title().trim()) return void setFailure("Give it a title.");
        const missing = formMissing(fields(), answers);
        if (missing.length) return void setFailure(`Still needed: ${missing.join(", ")}.`);
        setBusy(true);
        setFailure(undefined);
        try {
            const made = await createIssue({
                title: title().trim(),
                body: t?.kind === "form" ? formBody(fields(), answers) : body(),
                ...(labels().length ? { labels: labels().map((l) => l.name) } : {}),
                ...(assignees().length ? { assignees: assignees().map((a) => a.login) } : {}),
                ...(milestone() ? { milestone: milestone()!.number } : {}),
            });
            keep("");
            go({ kind: "issue", number: made.number });
        } catch (e) {
            setFailure(failureOf(e).message);
        } finally {
            setBusy(false);
        }
    };
    const change = <T,>(list: () => T[], set: (v: T[]) => void, id: (t: T) => string, make: (name: string) => T) => async (c: { add?: string[]; remove?: string[] }) => {
        set([...list().filter((x) => !c.remove?.includes(id(x))), ...(c.add ?? []).filter((n) => !list().some((x) => id(x) === n)).map(make)]);
    };
    return (
        <div class="gh-one gh-new">
            <header class="gh-head">
                <div class="gh-head-title">
                    <button class="icon-btn gh-back gh-back-always" aria-label={p.onBack ? "Back to the templates" : "Back to the list"} title={p.onBack ? "Back to the templates" : "Back to the list (Esc)"} onClick={() => (p.onBack ? p.onBack() : back())}>
                        <ArrowLeft size={16} />
                    </button>
                    <h2 class="gh-title">{t ? t.name : "New issue"}</h2>
                </div>
            </header>
            <div class="gh-talk gh-scroll">
                <form class="gh-talk-main gh-new-form" onSubmit={(e) => (e.preventDefault(), void create())}>
                    <label class="field">
                        <span class="field-label">Title</span>
                        <input class="input" ref={focusSoon} value={title()} disabled={busy()} onInput={(e) => setTitle(e.currentTarget.value)} />
                    </label>
                    <Show
                        when={t?.kind === "form"}
                        fallback={
                            <label class="field">
                                <span class="field-label">Description</span>
                                <textarea class="textarea gh-new-body" rows={12} value={body()} disabled={busy()} onInput={(e) => setBody(e.currentTarget.value)} />
                            </label>
                        }
                    >
                        <For each={fields()}>{(f, i) => <Field field={f} value={answers[fieldKey(f, i())]} set={(v) => setAnswers(fieldKey(f, i()), v)} disabled={busy()} />}</For>
                    </Show>
                    <Refused message={failure()} />
                    <div class="gh-new-foot">
                        <span class="grow" />
                        <button type="button" class="btn" disabled={busy()} onClick={cancel}>
                            Cancel
                        </button>
                        <button type="submit" class="btn btn-primary" disabled={busy()} aria-busy={busy()}>
                            <Show when={busy()}>
                                <Spinner size={12} />
                            </Show>
                            Create
                        </button>
                    </div>
                </form>
                <aside class="gh-side" aria-label="Details">
                    <Assignees assignees={assignees()} can={p.canPick} change={change(assignees, setAssignees, (a) => a.login, (login) => ({ login, kind: "user" as const }))} />
                    <Labels labels={labels()} can={p.canPick} change={change(labels, setLabels, (l) => l.name, (name) => ({ name, color: "" }))} />
                    <Milestone
                        milestone={milestone()}
                        can={p.canPick}
                        set={async (number) => {
                            setMilestone(number === null ? undefined : (await listMilestones()).find((m) => m.number === number));
                        }}
                    />
                </aside>
            </div>
        </div>
    );
}

export function NewIssue() {
    const [forms, { refetch }] = createResource(
        () => gh.repo,
        async () => {
            try {
                return { forms: await issueTemplates() };
            } catch (e) {
                return { error: failureOf(e).message };
            }
        },
    );
    const [chosen, setChosen] = createSignal<Chosen>();
    // One being written here already: straight to it, on the template it's from.
    createEffect(
        on([forms, undone], ([f], was) => {
            const from = gh.repo && draftText.get(fromKey(gh.repo));
            // (Already on a template: left there, unless an Undo just brought one back.)
            if (!f?.forms || !from || (chosen() && was?.[1] === undone())) return;
            if (from === writtenKey(gh.repo!, undefined)) return void setChosen({});
            const template = f.forms.templates.find((t) => writtenKey(gh.repo!, t) === from);
            if (template) setChosen({ template });
        }),
    );
    const offered = () => forms()?.forms;
    /** Something to choose between: templates, or the repository's links. */
    const asks = () => Boolean(offered() && (offered()!.templates.length || offered()!.links.length));
    /** Labels, assignees and the milestone are for those who may set them: GitHub drops them from anyone else's issue. */
    // On the repository picked, which isn't always the folder's first (a fork's parent).
    const canPick = () => {
        const may = repoRef()?.permission ?? gh.ctx?.permission;
        return may !== "read" && may !== "none";
    };
    return (
        <Show when={forms()} fallback={<div class="blank gh-detail-blank"><Spinner size={16} class="blank-spinner" /></div>}>
            {/* The templates couldn't be read: said, not passed over for a blank issue the repository may not take. */}
            <Show when={forms()!.error}>
                <div class="blank selectable gh-detail-blank" role="alert">
                    <p class="blank-title">{forms()!.error}</p>
                    <button class="btn btn-sm" onClick={() => void refetch()}>
                        Try again
                    </button>
                </div>
            </Show>
            <Show when={!forms()!.error && !chosen() && asks()} fallback={<Show when={!forms()!.error && [chosen()?.template, undone()]} keyed>{([template]) => <Form template={template as GhIssueTemplate | undefined} canPick={canPick()} onBack={asks() ? () => setChosen(undefined) : undefined} />}</Show>}>
                <div class="gh-one gh-new">
                    <header class="gh-head">
                        <div class="gh-head-title">
                            <button class="icon-btn gh-back gh-back-always" aria-label="Back to the list" title="Back to the list (Esc)" onClick={back}>
                                <ArrowLeft size={16} />
                            </button>
                            <h2 class="gh-title">New issue</h2>
                        </div>
                    </header>
                    <div class="gh-talk gh-scroll">
                        <div class="gh-talk-main">
                            <div class="card gh-templates">
                                <For each={offered()!.templates}>
                                    {(t) => (
                                        <button class="row" onClick={() => setChosen({ template: t })}>
                                            <FileText size={15} class="row-icon" />
                                            <span class="row-text">
                                                <span class="row-title">{t.name}</span>
                                                <Show when={t.about}>
                                                    <span class="row-sub">{t.about}</span>
                                                </Show>
                                            </span>
                                        </button>
                                    )}
                                </For>
                                <Show when={offered()!.blank}>
                                    <button class="row" onClick={() => setChosen({})}>
                                        <FileText size={15} class="row-icon" />
                                        <span class="row-text">
                                            <span class="row-title">Blank issue</span>
                                        </span>
                                    </button>
                                </Show>
                                <For each={offered()!.links}>
                                    {(l) => (
                                        <button class="row" onClick={() => void openExternal(l.url)}>
                                            <ExternalLink size={15} class="row-icon" />
                                            <span class="row-text">
                                                <span class="row-title">{l.name}</span>
                                                <Show when={l.about}>
                                                    <span class="row-sub">{l.about}</span>
                                                </Show>
                                            </span>
                                        </button>
                                    )}
                                </For>
                            </div>
                        </div>
                    </div>
                </div>
            </Show>
        </Show>
    );
}
