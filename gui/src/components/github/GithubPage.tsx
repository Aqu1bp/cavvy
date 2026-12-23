// Pull requests and issues, over the conversation as Settings is, with the sidebar still beside it (App.tsx): a session
// clicked there, a new one, or Esc takes it away.
import { createEffect, createSignal, on, onCleanup, onMount, Show } from "solid-js";
import { Check, FolderGit2, FolderPlus, Plus } from "lucide-solid";
import type { GhLabel } from "@shared/protocol";
import { app } from "../../state/app";
import { prefs } from "../../state/prefs";
import { focusComposer, github, onGithub, openGithub, setSettingsTab } from "../../state/ui";
import { isDesktop, os } from "../../lib/platform";
import { addPlace, choicesEntry, choosePlace, failureOf, forgetPlace, holdPlace, listEntry, newIssue, place, places, sentText, setTyped, typed, type Place } from "../../state/github";
import { OPEN } from "../../lib/github";
import { Dialog } from "../ui/Dialog";
import { Bar } from "./Bar";
import { Avatar, Caret, Drop, Item, Label, Picker, Writer } from "./bits";
import { List } from "./List";
import { goBack, Issue, Pull } from "./Item";
import "../../styles/github.css";

function PlacePick(p: { place: Place }) {
    return (
        <Drop label="Project" class="gh-place" align="start" width={280} trigger={<><FolderGit2 size={14} /><span class="truncate">{p.place.name}</span><Caret /></>}>
            {(close) => <><div class="menu-scroll">{places().map((x) => <button class="menu-item" role="menuitemradio" aria-checked={x.key === p.place.key} title={x.cwd} onClick={() => (close(), x.key !== p.place.key && choosePlace(x))}><span class="menu-check"><Show when={x.key === p.place.key}><Check size={14} /></Show></span><span class="menu-item-name">{x.name}</span></button>)}</div><div class="menu-sep" role="separator" /><Item icon={<FolderPlus size={14} />} onPick={() => (close(), void addPlace())}>Open project…</Item></>}
        </Drop>
    );
}

function NewIssue(p: { place: Place; onClose: () => void }) {
    const [title, setTitle] = createSignal(typed(p.place, "new:title"));
    const [labels, setLabels] = createSignal<GhLabel[]>([]);
    const [people, setPeople] = createSignal<string[]>([]);
    const [busy, setBusy] = createSignal(false);
    const [failed, setFailed] = createSignal<string>();
    const body = () => typed(p.place, "new:body");
    const c = () => choicesEntry(p.place);
    // Which repository it's for: the folder's as this opens, and it's sent to that one or refused.
    void c().load();
    // Picked from another repository's, when that turned out to have changed: not this one's.
    createEffect(on(() => c().data?.repo, () => (setLabels([]), setPeople([])), { defer: true }));
    const send = async () => {
        if (!title().trim() || busy()) return;
        setBusy(true);
        setFailed(undefined);
        const text = body();
        try {
            if (c().loading || !c().data) await c().load();
            if (!c().data) throw new Error(c().error?.text ?? "Can't reach GitHub.");
            const made = await newIssue(p.place, { repo: c().data!.repo, title: title().trim(), body: body().trim(), labels: labels().map((l) => l.name), assignees: people() });
            sentText(p.place, "new:title", title());
            sentText(p.place, "new:body", text);
            void listEntry(p.place, "issue", OPEN).load();
            p.onClose();
            openGithub({ page: "issues", number: made.number });
        } catch (e) {
            setFailed(failureOf(e).text);
        } finally {
            setBusy(false);
        }
    };
    return (
        <Dialog open onClose={() => !busy() && p.onClose()} width={620} title="New issue">
            <div class="gh-form">
                <input class="input" autofocus aria-label="Title" placeholder="Title" maxLength={256} readOnly={busy()} value={title()} onInput={(e) => (setTitle(e.currentTarget.value), setTyped(p.place, "new:title", e.currentTarget.value))} />
                <div class="gh-form-picks">
                    <Drop label="Labels" class="btn btn-sm" dialog align="start" width={260} trigger={labels().length ? <>{labels().map((l) => <Label label={l} />)}</> : "Labels"}>{() => <Picker failed={c().error?.text} retry={() => void c().load()} items={c().data?.labels} name={(l) => l.name} on={(l) => labels().some((x) => x.name === l.name)} toggle={(l, on) => setLabels((all) => (on ? [...all, l] : all.filter((x) => x.name !== l.name)))} placeholder="Find a label" none="No labels" draw={(l) => <Label label={l} />} />}</Drop>
                    <Drop label="Assignees" class="btn btn-sm" dialog align="start" width={260} trigger={people().length ? <>{people().map((x) => <Avatar who={{ login: x }} size={16} />)}{people().join(", ")}</> : "Assignees"}>{() => <Picker failed={c().error?.text} retry={() => void c().load()} items={c().data?.people} name={(x) => x} on={(x) => people().includes(x)} toggle={(x, on) => setPeople((all) => (on ? [...all, x] : all.filter((y) => y !== x)))} placeholder="Assign someone" none="No one to assign" draw={(x) => <><Avatar who={{ login: x }} size={18} />{x}</>} />}</Drop>
                </div>
                <Writer value={body()} onInput={(v) => setTyped(p.place, "new:body", v)} placeholder="Describe it" submit="Create issue" rows={9} ready={Boolean(title().trim())} busy={busy()} onSubmit={() => void send()} onCancel={() => !busy() && p.onClose()} />
                <Show when={failed()}><p class="field-error" role="alert">{failed()}</p></Show>
            </div>
        </Dialog>
    );
}

export default function GithubPage() {
    const close = () => setSettingsTab(undefined);
    const [creating, setCreating] = createSignal(false);
    let el: HTMLDivElement | undefined;
    // A session picked in the sidebar (the one already open too) or a new one: that's what's wanted now.
    createEffect(on([() => app.activeId, () => app.opening?.id, focusComposer], close, { defer: true }));
    createEffect(holdPlace);
    onMount(() => {
        const root = el!.closest<HTMLElement>(".app");
        root?.setAttribute("data-github", "");
        const esc = (e: KeyboardEvent) => {
            if (e.key !== "Escape" || e.defaultPrevented || !onGithub() || !github().number || document.querySelector(".dialog-backdrop, .menu, .popover")) return;
            if ((e.target as HTMLElement | null)?.closest?.("input, textarea, [contenteditable]")) return;
            e.preventDefault();
            goBack();
        };
        document.addEventListener("keydown", esc);
        onCleanup(() => {
            document.removeEventListener("keydown", esc);
            root?.removeAttribute("data-github");
            forgetPlace();
        });
    });
    const number = () => github().number;
    const pulls = () => github().page === "pulls";
    return (
        <div ref={el} class={`gh ${prefs.sidebar ? "" : "rail-off"} ${isDesktop && os === "macos" ? "traffic" : ""}`}>
            <Show when={place()} keyed fallback={<><Bar title={pulls() ? "Pull requests" : "Issues"} /><div class="gh-main"><div class="gh-empty"><button class="btn" onClick={() => void addPlace()}>Open project…</button></div></div></>}>
                {(at) => (
                    <Show when={number()} keyed fallback={
                        <>
                            <Bar title={<><h2>{pulls() ? "Pull requests" : "Issues"}</h2><PlacePick place={at} /></>}><Show when={!pulls()}><button class="btn btn-sm" onClick={() => setCreating(true)}><Plus size={14} />New issue</button></Show></Bar>
                            <div class="gh-main"><Show when={pulls()} fallback={<List place={at} kind="issue" />}><List place={at} kind="pr" /></Show></div>
                        </>
                    }>
                        {(n) => <Show when={pulls()} fallback={<Issue place={at} number={n} />}><Pull place={at} number={n} /></Show>}
                    </Show>
                )}
            </Show>
            <Show when={creating() && place()}>{(at) => <NewIssue place={at()} onClose={() => setCreating(false)} />}</Show>
        </div>
    );
}
