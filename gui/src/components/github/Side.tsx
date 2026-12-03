// The side of a pull request's or an issue's conversation: who reviews it and where they stand, who it's assigned
// to, its labels and milestone, and what it's linked to. Each list has its picker when you may change it; without
// that right the list shows, without the controls.

import { createSignal, For, Show, type JSX } from "solid-js";
import { Plus, RotateCw, X } from "lucide-solid";
import type { GhActor, GhIssueRef, GhLabel, GhMilestone, GhPrState, GhReviewer } from "@shared/protocol";
import { PR_STATE, REVIEWED } from "../../lib/github-format";
import { toast } from "../../state/app";
import { candidates, failureOf, labels as searchLabels, milestones as listMilestones } from "../../state/github";
import { Label } from "./bits";
import { openNumber } from "./nav";
import { Picker } from "./Pickers";

/** A block of the side: its name, a button that opens its picker, then what's in it. */
export function SideBlock(p: { title: string; action?: string; onAction?: (anchor: HTMLElement) => void; children: JSX.Element; picker?: (anchor: () => HTMLElement | undefined) => JSX.Element }) {
    let btn: HTMLButtonElement | undefined;
    return (
        <section class="gh-side-block" aria-label={p.title}>
            <header class="gh-side-head">
                <h3>{p.title}</h3>
                <Show when={p.action}>
                    <button ref={btn} class="icon-btn icon-btn-sm" title={p.action} aria-label={p.action} aria-haspopup="dialog" onClick={() => p.onAction?.(btn!)}>
                        <Plus size={14} />
                    </button>
                </Show>
            </header>
            <div class="gh-side-body">{p.children}</div>
            {p.picker?.(() => btn)}
        </section>
    );
}

const None = (p: { children: JSX.Element }) => <p class="gh-side-none">{p.children}</p>;
const refused = (e: unknown) => void toast(failureOf(e).message, "error");

/** Each reviewer with where they stand; Add reviewer, × on a request, ↻ to ask again. */
export function Reviewers(p: { number: number; reviewers: readonly GhReviewer[]; author: string; can: boolean; change: (c: { add?: string[]; remove?: string[]; rerequest?: string[] }) => Promise<unknown> }) {
    const [open, setOpen] = createSignal(false);
    const has = (a: GhActor) => p.reviewers.some((r) => r.actor.login === a.login && r.requested);
    const unask = (r: GhReviewer) =>
        void p.change({ remove: [r.actor.login] }).then(
            () => toast(`Took back the request to ${r.actor.login}`, "info", { label: "Undo", run: () => p.change({ add: [r.actor.login] }).then(() => undefined, refused) }),
            refused,
        );
    const tone = (r: GhReviewer) => (r.state === "approved" ? "green" : r.state === "changes_requested" ? "red" : undefined);
    return (
        <SideBlock
            title="Reviewers"
            action={p.can ? "Add reviewer" : undefined}
            onAction={() => setOpen(true)}
            picker={(anchor) => (
                <Picker<GhActor>
                    label="Add reviewer"
                    placeholder="Search people and teams…"
                    open={open()}
                    anchor={anchor}
                    onClose={() => setOpen(false)}
                    load={async (q) => (await candidates("reviewers", q, p.number)).filter((a) => a.login !== p.author)}
                    id={(a) => a.login}
                    name={(a) => a.login}
                    sub={(a) => (a.kind === "team" ? "Team" : a.suggested ? `${a.name ?? ""}${a.name ? " · " : ""}Suggested` : a.name)}
                    picked={has}
                    onPick={(a) => p.change(has(a) ? { remove: [a.login] } : { add: [a.login] })}
                    none="Nobody matches."
                />
            )}
        >
            <For each={p.reviewers} fallback={<None>No reviewers</None>}>
                {(r) => (
                    <div class="gh-person">
                        <span class="gh-who truncate" title={r.actor.name}>{r.actor.login}</span>
                        <Show when={r.codeOwner}>
                            <span class="gh-person-note">Code owner</span>
                        </Show>
                        <span class="grow" />
                        <span class="tag" data-tone={r.requested ? undefined : tone(r)}>{r.requested ? "Requested" : r.state ? REVIEWED[r.state] : "Requested"}</span>
                        <Show when={p.can && r.requested}>
                            <button class="icon-btn icon-btn-sm" title="Take the request back" aria-label={`Take back the request to ${r.actor.login}`} onClick={() => unask(r)}>
                                <X size={13} />
                            </button>
                        </Show>
                        <Show when={p.can && !r.requested && r.state}>
                            <button class="icon-btn icon-btn-sm" title="Ask again" aria-label={`Ask ${r.actor.login} again`} onClick={() => void p.change({ rerequest: [r.actor.login] }).then(() => toast(`Asked ${r.actor.login} again`, "success"), refused)}>
                                <RotateCw size={13} />
                            </button>
                        </Show>
                    </div>
                )}
            </For>
        </SideBlock>
    );
}

export function Assignees(p: { number?: number; assignees: readonly GhActor[]; can: boolean; change: (c: { add?: string[]; remove?: string[] }) => Promise<unknown> }) {
    const [open, setOpen] = createSignal(false);
    const has = (a: GhActor) => p.assignees.some((x) => x.login === a.login);
    return (
        <SideBlock
            title="Assignees"
            action={p.can ? "Assign" : undefined}
            onAction={() => setOpen(true)}
            picker={(anchor) => (
                <Picker<GhActor>
                    label="Assign"
                    placeholder="Search people…"
                    open={open()}
                    anchor={anchor}
                    onClose={() => setOpen(false)}
                    load={(q) => candidates("assignees", q, p.number)}
                    id={(a) => a.login}
                    name={(a) => a.login}
                    sub={(a) => a.name}
                    picked={has}
                    onPick={(a) => p.change(has(a) ? { remove: [a.login] } : { add: [a.login] })}
                    none="Nobody matches."
                />
            )}
        >
            <For each={p.assignees} fallback={<None>No one assigned</None>}>
                {(a) => (
                    <div class="gh-person">
                        <span class="gh-who truncate" title={a.name}>{a.login}</span>
                        <span class="grow" />
                        <Show when={p.can}>
                            <button class="icon-btn icon-btn-sm" title="Unassign" aria-label={`Unassign ${a.login}`} onClick={() => void p.change({ remove: [a.login] }).catch(refused)}>
                                <X size={13} />
                            </button>
                        </Show>
                    </div>
                )}
            </For>
        </SideBlock>
    );
}

export function Labels(p: { labels: readonly GhLabel[]; can: boolean; change: (c: { add?: string[]; remove?: string[] }) => Promise<unknown> }) {
    const [open, setOpen] = createSignal(false);
    const has = (l: GhLabel) => p.labels.some((x) => x.name === l.name);
    return (
        <SideBlock
            title="Labels"
            action={p.can ? "Label" : undefined}
            onAction={() => setOpen(true)}
            picker={(anchor) => (
                <Picker<GhLabel>
                    label="Label"
                    placeholder="Search labels…"
                    open={open()}
                    anchor={anchor}
                    onClose={() => setOpen(false)}
                    load={(q) => searchLabels(q)}
                    id={(l) => l.name}
                    name={(l) => l.name}
                    sub={(l) => l.description}
                    lead={(l) => <span class="gh-swatch" style={{ background: /^[0-9a-f]{6}$/i.test(l.color) ? `#${l.color}` : undefined }} />}
                    picked={has}
                    onPick={(l) => p.change(has(l) ? { remove: [l.name] } : { add: [l.name] })}
                    none="No labels match."
                />
            )}
        >
            <Show when={p.labels.length} fallback={<None>None</None>}>
                <div class="gh-labels">
                    <For each={p.labels}>{(l) => <Label label={l} onRemove={p.can ? () => void p.change({ remove: [l.name] }).catch(refused) : undefined} />}</For>
                </div>
            </Show>
        </SideBlock>
    );
}

export function Milestone(p: { milestone?: GhMilestone; can: boolean; set: (number: number | null) => Promise<unknown> }) {
    const [open, setOpen] = createSignal(false);
    return (
        <SideBlock
            title="Milestone"
            action={p.can ? "Milestone" : undefined}
            onAction={() => setOpen(true)}
            picker={(anchor) => (
                <Picker<GhMilestone>
                    label="Milestone"
                    placeholder="Search milestones…"
                    open={open()}
                    anchor={anchor}
                    onClose={() => setOpen(false)}
                    load={async (q) => (await listMilestones()).filter((m) => m.state === "open" && m.title.toLowerCase().includes(q.toLowerCase()))}
                    id={(m) => String(m.number)}
                    name={(m) => m.title}
                    sub={(m) => (m.dueOn ? `Due ${new Date(m.dueOn).toLocaleDateString()}` : undefined)}
                    picked={(m) => m.number === p.milestone?.number}
                    onPick={(m) => p.set(m.number === p.milestone?.number ? null : m.number)}
                    none="No open milestones."
                    single
                />
            )}
        >
            <Show when={p.milestone} fallback={<None>None</None>}>
                {(m) => (
                    <div class="gh-person">
                        <span class="truncate">{m().title}</span>
                        <span class="grow" />
                        <Show when={p.can}>
                            <button class="icon-btn icon-btn-sm" title="Remove the milestone" aria-label="Remove the milestone" onClick={() => void p.set(null).catch(refused)}>
                                <X size={13} />
                            </button>
                        </Show>
                    </div>
                )}
            </Show>
        </SideBlock>
    );
}

/** What it's linked to: the issues a pull request closes; the pull requests that close or mention an issue. Each opens here. */
export function Linked(p: { title: string; issues?: readonly GhIssueRef[]; prs?: readonly { number: number; title: string; state: GhPrState; closes: boolean }[] }) {
    return (
        <Show when={p.issues?.length || p.prs?.length}>
            <SideBlock title={p.title}>
                <For each={p.issues}>
                    {(i) => (
                        <button class="gh-linked" title={i.title} onClick={() => openNumber(i.number, "issue")}>
                            <span class="gh-num">#{i.number}</span>
                            <span class="truncate">{i.title}</span>
                            <span class="gh-linked-state">{i.state === "open" ? "Open" : "Closed"}</span>
                        </button>
                    )}
                </For>
                <For each={p.prs}>
                    {(i) => (
                        <button class="gh-linked" title={i.title} onClick={() => openNumber(i.number, "pr")}>
                            <span class="gh-num">#{i.number}</span>
                            <span class="truncate">{i.title}</span>
                            <span class="gh-linked-state">{i.closes ? `Closes it · ${PR_STATE[i.state]}` : PR_STATE[i.state]}</span>
                        </button>
                    )}
                </For>
            </SideBlock>
        </Show>
    );
}
