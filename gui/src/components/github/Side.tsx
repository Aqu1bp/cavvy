// Beside a pull request or an issue: who reviews it, who has it, its labels, what it's stacked with and what it closes.
import { For, Show, type JSX } from "solid-js";
import { Plus, RotateCcw, X } from "lucide-solid";
import type { GhActor, GhIssue, GhLabel, GhPull } from "@shared/protocol";
import { openGithub } from "../../state/ui";
import { askReview, choicesEntry, choicesOf, needChoices, same, setAssignee, setLabel, type Place } from "../../state/github";
import { Avatar, CheckRing, Drop, IssueIcon, Label, Picker, PullIcon, ReviewIcon } from "./bits";

export function Part(p: { title: string; add?: JSX.Element; children: JSX.Element }) {
    return <section class="gh-part"><header><h3>{p.title}</h3>{p.add}</header>{p.children}</section>;
}
const add = (label: string) => ({ label, class: "icon-btn icon-btn-sm", trigger: <Plus size={14} />, dialog: true, width: 260 });
export const canTriage = (of: GhPull | GhIssue) => of.about.canWrite;

export function Reviewers(p: { place: Place; pull: GhPull }) {
    const c = () => choicesEntry(p.place);
    const live = () => p.pull.state === "open" || p.pull.state === "draft";
    const may = () => live() && (canTriage(p.pull) || p.pull.mine);
    const asked = (login: string) => p.pull.reviewers.some((r) => same(r.login, login) && r.asked);
    const ask = (login: string, on: boolean, team?: boolean) => askReview(p.place, p.pull.number, login, on, team);
    return (
        <Part title="Reviewers" add={<Show when={may()}><Drop {...add("Ask for a review")} >{() => (needChoices(p.place, p.pull.about.repo), <Picker failed={c().error?.text} retry={() => void c().load()} items={choicesOf(p.place, p.pull.about.repo)?.people.filter((x) => !same(x, p.pull.author.login))} name={(x) => x} on={asked} toggle={(x, on) => ask(x, on)} placeholder="Ask for a review" none="No one to ask" draw={(x) => <><Avatar who={{ login: x }} size={18} />{x}</>} />)}</Drop></Show>}>
            <ul class="gh-people">
                <For each={p.pull.reviewers} fallback={<li class="gh-dim">No one yet</li>}>{(r) => (
                    <li>
                        <Avatar who={r} size={20} /><span class="truncate">{r.login}</span><span class="grow" />
                        <Show when={may() && !r.asked && !r.bot && r.state !== "pending"}><button class="icon-btn icon-btn-sm gh-on-hover" title="Ask again" aria-label={`Ask ${r.login} again`} onClick={() => ask(r.login, true, r.team)}><RotateCcw size={12} /></button></Show>
                        <Show when={may() && r.asked}><button class="icon-btn icon-btn-sm gh-on-hover" title="Stop asking" aria-label={`Stop asking ${r.login}`} onClick={() => ask(r.login, false, r.team)}><X size={12} /></button></Show>
                        <ReviewIcon state={r.asked ? undefined : r.state} />
                    </li>
                )}</For>
            </ul>
        </Part>
    );
}

export function Labels(p: { place: Place; of: GhPull | GhIssue; issue?: boolean }) {
    const c = () => choicesEntry(p.place);
    const on = (l: GhLabel) => p.of.labels.some((x) => same(x.name, l.name));
    const toggle = (l: GhLabel, add: boolean) => setLabel(p.place, p.of.number, l, add, p.issue);
    return (
        <Show when={canTriage(p.of) || p.of.labels.length}>
            <Part title="Labels" add={<Show when={canTriage(p.of)}><Drop {...add("Labels")}>{() => (needChoices(p.place, p.of.about.repo), <Picker failed={c().error?.text} retry={() => void c().load()} items={choicesOf(p.place, p.of.about.repo)?.labels} name={(l) => l.name} on={on} toggle={toggle} placeholder="Find a label" none="No labels" draw={(l) => <Label label={l} />} />)}</Drop></Show>}>
                <div class="gh-labels"><For each={p.of.labels} fallback={<span class="gh-dim">None</span>}>{(l) => <Label label={l} />}</For></div>
            </Part>
        </Show>
    );
}

export function Assignees(p: { place: Place; of: GhPull | GhIssue; issue?: boolean }) {
    const c = () => choicesEntry(p.place);
    const people = (): GhActor[] => p.of.assignees;
    const toggle = (login: string, add: boolean) => setAssignee(p.place, p.of.number, login, add, p.issue);
    return (
        <Show when={canTriage(p.of) || people().length}>
            <Part title="Assignees" add={<Show when={canTriage(p.of)}><Drop {...add("Assignees")}>{() => (needChoices(p.place, p.of.about.repo), <Picker failed={c().error?.text} retry={() => void c().load()} items={choicesOf(p.place, p.of.about.repo)?.people} name={(x) => x} on={(x) => people().some((a) => same(a.login, x))} toggle={toggle} placeholder="Assign someone" none="No one to assign" draw={(x) => <><Avatar who={{ login: x }} size={18} />{x}</>} />)}</Drop></Show>}>
                <ul class="gh-people"><For each={people()} fallback={<li class="gh-dim">No one</li>}>{(a) => <li><Avatar who={a} size={20} /><span class="truncate">{a.login}</span></li>}</For></ul>
            </Part>
        </Show>
    );
}

/** What it's stacked with: the top first, down to the branch they all end up on. */
export function Stack(p: { pull: GhPull }) {
    const rows = () => [...p.pull.stack].reverse();
    return (
        <Show when={p.pull.stack.length}>
            <Part title="Stack">
                <ol class="gh-stack">
                    <For each={rows()}>{(s) => (
                        <li data-here={s.number === p.pull.number || undefined}>
                            <button aria-current={s.number === p.pull.number ? "true" : undefined} onClick={() => s.number !== p.pull.number && openGithub({ page: "pulls", number: s.number })}>
                                <PullIcon state={s.state} size={14} /><span class="gh-stack-name"><span class="truncate">{s.title}</span><span class="gh-num">#{s.number}</span></span><CheckRing counts={s.checks} size={14} />
                            </button>
                        </li>
                    )}</For>
                    <li class="gh-stack-base"><span class="gh-stack-dot" /><span class="mono truncate">{p.pull.stack[0]!.base}</span></li>
                </ol>
            </Part>
        </Show>
    );
}
export function Closes(p: { pull: GhPull }) {
    return (
        <Show when={p.pull.issues.length}>
            <Part title="Closes">
                <ul class="gh-people"><For each={p.pull.issues}>{(i) => <li><button class="gh-ref" disabled={Boolean(i.repo)} onClick={() => openGithub({ page: "issues", number: i.number })}><IssueIcon state={i.state} size={14} /><span class="truncate">{i.title}</span><span class="gh-num">{i.repo ?? ""}#{i.number}</span></button></li>}</For></ul>
            </Part>
        </Show>
    );
}
