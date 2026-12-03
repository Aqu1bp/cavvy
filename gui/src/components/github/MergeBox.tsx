// The merge box, at the foot of the conversation's side: whether the pull request can merge, then how
// (lib/github-merge.ts works both out). Merge opens the commit as GitHub would write it; its button is the
// confirmation, since a merge can't be undone.

import { createMemo, createSignal, For, Match, Show, Switch, type JSX } from "solid-js";
import { Check, ChevronDown, CircleAlert, CircleCheck, CircleDashed, GitMerge, MoreHorizontal } from "lucide-solid";
import type { GhMergeMethod } from "@shared/protocol";
import { Dialog } from "../ui/Dialog";
import { Menu } from "../ui/Menu";
import { Select } from "../ui/Select";
import { Spinner } from "../ui/bits";
import { openExternal } from "../../lib/platform";
import { deleteBranchChoice, lastMethod, mergeBox, METHOD, pickMethod, rememberMethod, type MergeOffer } from "../../lib/github-merge";
import { checkStatus } from "../../lib/github-format";
import { failureOf, type Failure } from "../../state/github";
import { usePr } from "./context";
import { Refused } from "./bits";
import { openNumber } from "./nav";

/** A line with `code` in it, as the box's lines are written. */
export function Coded(p: { text: string }) {
    return <For each={p.text.split("`")}>{(part, i) => (i() % 2 ? <code>{part}</code> : part)}</For>;
}

type Asking = { mode: "merge" | "auto"; method: GhMergeMethod; admin?: boolean; stack?: boolean };

function MergeDialog(p: { ask: Asking; onClose: () => void; onMerged: (method: GhMergeMethod) => void }) {
    const view = usePr();
    const pr = view.pr;
    const [method, setMethod] = createSignal(p.ask.method);
    const written = () => pr().merge.message[method()];
    const [subject, setSubject] = createSignal<string>();
    const [body, setBody] = createSignal<string>();
    const [email, setEmail] = createSignal(pr().merge.emails?.[0] ?? "");
    const branch = deleteBranchChoice(pr());
    const [deleteBranch, setDeleteBranch] = createSignal(branch.checked);
    const [busy, setBusy] = createSignal(false);
    const [failure, setFailure] = createSignal<Failure>();
    const hasMessage = () => method() !== "rebase";
    const moved = () => view.newCommits() !== 0;
    const label = () => (p.ask.mode === "auto" ? (p.ask.stack ? "Merge stack when ready" : "Merge when ready") : p.ask.admin ? "Merge without waiting" : METHOD[method()].confirm);
    const confirm = async () => {
        if (busy()) return;
        // The window still shows the version before them: nothing is merged that wasn't looked at.
        if (p.ask.mode === "merge" && moved()) return void setFailure({ code: "stale", message: "New commits arrived. Review them before merging." });
        setBusy(true);
        setFailure(undefined);
        const text = hasMessage() ? { subject: (subject() ?? written()?.subject)?.trim() || undefined, body: body() ?? written()?.body } : {};
        try {
            if (p.ask.mode === "auto") await view.act({ kind: "autoMerge", on: true, method: method(), head: pr().head.sha, ...text, ...(p.ask.stack ? { includeStack: true } : {}) });
            else await view.act({ kind: "merge", method: method(), head: pr().head.sha, ...text, ...(branch.shown ? { deleteBranch: deleteBranch() } : {}), ...(p.ask.admin ? { admin: true } : {}), ...(email() && (pr().merge.emails?.length ?? 0) > 1 ? { authorEmail: email() } : {}) });
            rememberMethod(pr().repo, method());
            p.onClose();
            if (p.ask.mode === "merge") p.onMerged(method());
        } catch (e) {
            setFailure(failureOf(e));
        } finally {
            setBusy(false);
        }
    };
    return (
        <Dialog
            open
            onClose={() => !busy() && p.onClose()}
            title={`${p.ask.mode === "auto" ? "Merge when ready" : "Merge"} #${pr().number}`}
            subtitle={p.ask.admin ? "GitHub's administrator merge: it doesn't wait for the reviews or checks the branch requires." : undefined}
            width={520}
            class="gh-merge-dlg"
            footer={
                <>
                    <Show when={branch.shown && p.ask.mode === "merge"}>
                        <label class="check gh-merge-delete" data-disabled={branch.fixed || undefined} title={branch.fixed ? "This repository deletes merged branches." : undefined}>
                            <input type="checkbox" checked={deleteBranch()} disabled={branch.fixed || busy()} onChange={(e) => setDeleteBranch(e.currentTarget.checked)} />
                            <span class="check-box" aria-hidden="true">
                                <Check size={11} stroke-width={3} />
                            </span>
                            <span class="check-label">Delete branch</span>
                        </label>
                    </Show>
                    <span class="grow" />
                    <button class="btn" disabled={busy()} onClick={() => p.onClose()}>
                        Cancel
                    </button>
                    <button class="btn btn-primary" disabled={busy()} aria-busy={busy()} onClick={() => void confirm()}>
                        <Show when={busy()}>
                            <Spinner size={12} />
                        </Show>
                        {label()}
                    </button>
                </>
            }
        >
            <div class="gh-merge-form">
                <Show when={pr().merge.methods.length > 1}>
                    <label class="field">
                        <span class="field-label">Method</span>
                        <Select label="Merge method" value={method()} options={pr().merge.methods.map((m) => ({ value: m, label: METHOD[m].menu }))} onChange={(m) => setMethod(m as GhMergeMethod)} width={220} />
                    </label>
                </Show>
                <Show when={hasMessage()} fallback={<p class="field-hint">The commits are added to <code>{pr().base.ref}</code> as they are.</p>}>
                    <label class="field">
                        <span class="field-label">Commit message</span>
                        <input class="input" value={subject() ?? written()?.subject ?? ""} spellcheck={false} disabled={busy()} onInput={(e) => setSubject(e.currentTarget.value)} />
                    </label>
                    <label class="field">
                        <span class="field-label">Description</span>
                        <textarea class="textarea gh-merge-body" rows={5} value={body() ?? written()?.body ?? ""} disabled={busy()} onInput={(e) => setBody(e.currentTarget.value)} />
                    </label>
                </Show>
                <Show when={p.ask.mode === "merge" && (pr().merge.emails?.length ?? 0) > 1}>
                    <label class="field">
                        <span class="field-label">Commit email</span>
                        <Select label="Commit email" value={email()} options={pr().merge.emails!.map((e) => ({ value: e, label: e }))} onChange={setEmail} width={300} />
                    </label>
                </Show>
                <Refused message={failure()?.message}>
                    <Show when={failure()?.code === "stale"}>
                        <button class="link-btn" onClick={() => (p.onClose(), view.showChanges())}>
                            Show changes
                        </button>
                    </Show>
                </Refused>
            </div>
        </Dialog>
    );
}

export function MergeBox(p: { onMerged: (method: GhMergeMethod) => void }) {
    const view = usePr();
    const pr = view.pr;
    const box = createMemo(() => mergeBox(pr(), { archived: view.readOnly() }));
    const [asking, setAsking] = createSignal<Asking>();
    const [busy, setBusy] = createSignal<string>();
    const [failure, setFailure] = createSignal<Failure & { resolve?: boolean }>();
    const [menu, setMenu] = createSignal<string>();
    const anchors: Record<string, HTMLElement | undefined> = {};
    const method = () => pickMethod(pr().merge.methods, lastMethod(pr().repo), pr().merge.defaultMethod);
    /** Something done at once from the box: its button waits, and a refusal is said under the buttons. */
    const run = async (key: string, action: () => Promise<unknown>, onFail?: (f: Failure) => Failure & { resolve?: boolean }) => {
        if (busy()) return;
        setBusy(key);
        setFailure(undefined);
        try {
            await action();
        } catch (e) {
            const f = failureOf(e);
            setFailure(onFail ? onFail(f) : f);
        } finally {
            setBusy(undefined);
        }
    };
    const update = (how: "merge" | "rebase") =>
        void run("update", () => view.act({ kind: "updateBranch", method: how, head: pr().head.sha }), (f) => (f.code === "conflict" ? { ...f, message: `Can't update: conflicts with \`${pr().base.ref}\`.`, resolve: true } : f));
    const resolve = () => view.workOn(`Merge \`${pr().base.ref}\` into this branch and resolve the conflicts.`);
    const Btn = (b: { k: string; primary?: boolean; onClick: () => void; children: JSX.Element; title?: string }) => (
        <button class={b.primary ? "btn btn-sm btn-primary" : "btn btn-sm"} title={b.title} disabled={Boolean(busy())} aria-busy={busy() === b.k} onClick={b.onClick}>
            <Show when={busy() === b.k}>
                <Spinner size={12} />
            </Show>
            {b.children}
        </button>
    );
    /** A button with a menu beside it. */
    const Split = (s: { k: string; primary?: boolean; label: string; onClick: () => void; menuLabel: string; children: JSX.Element }) => (
        <span class="gh-split">
            <Btn k={s.k} primary={s.primary} onClick={s.onClick}>
                {s.label}
            </Btn>
            <button ref={(el) => (anchors[s.k] = el)} class={s.primary ? "btn btn-sm btn-primary gh-split-more" : "btn btn-sm gh-split-more"} aria-label={s.menuLabel} title={s.menuLabel} aria-haspopup="menu" aria-expanded={menu() === s.k} disabled={Boolean(busy())} onClick={() => setMenu(menu() === s.k ? undefined : s.k)}>
                <ChevronDown size={13} />
            </button>
            <Menu label={s.menuLabel} class="menu" open={menu() === s.k} anchor={() => anchors[s.k]} onClose={() => setMenu(undefined)} align="end" offset={4} width={248}>
                {s.children}
            </Menu>
        </span>
    );
    const Item = (i: { onPick: () => void; name: string; sub?: string; checked?: boolean }) => (
        <button role="menuitem" class={i.sub ? "menu-item menu-item-two" : "menu-item"} onClick={() => (setMenu(undefined), i.onPick())}>
            <Show when={i.checked !== undefined}>
                <span class="menu-check">
                    <Show when={i.checked}>
                        <Check size={14} />
                    </Show>
                </span>
            </Show>
            <Show when={i.sub} fallback={<span class="menu-item-name">{i.name}</span>}>
                <span class="menu-item-text">
                    <span class="menu-item-name">{i.name}</span>
                    <span class="menu-item-sub">{i.sub}</span>
                </span>
            </Show>
        </button>
    );
    const offer = (o: MergeOffer): JSX.Element => (
        <Switch>
            <Match when={o.kind === "merge" && o}>
                {(m) => (
                    <Show
                        when={!m().queue}
                        fallback={
                            <Btn k="queue" primary title="Joins the merge queue" onClick={() => void run("queue", () => view.act({ kind: "queue", on: true, head: pr().head.sha }))}>
                                Merge when ready
                            </Btn>
                        }
                    >
                        <Split k="merge" primary label={METHOD[method() ?? m().methods[0]!].confirm} onClick={() => setAsking({ mode: "merge", method: method() ?? m().methods[0]! })} menuLabel="Merge another way">
                            <For each={m().methods}>{(x) => <Item name={METHOD[x].menu} checked={x === method()} onPick={() => setAsking({ mode: "merge", method: x })} />}</For>
                        </Split>
                    </Show>
                )}
            </Match>
            <Match when={o.kind === "admin" && o}>
                {(m) => (
                    <>
                        <button ref={(el) => (anchors.admin = el)} class="icon-btn icon-btn-sm" aria-label="More ways to merge" title="More ways to merge" aria-haspopup="menu" aria-expanded={menu() === "admin"} onClick={() => setMenu(menu() === "admin" ? undefined : "admin")}>
                            <MoreHorizontal size={14} />
                        </button>
                        <Menu label="More ways to merge" class="menu" open={menu() === "admin"} anchor={() => anchors.admin} onClose={() => setMenu(undefined)} align="end" offset={4} width={264}>
                            <Item name="Merge without waiting" sub="GitHub's administrator merge" onPick={() => setAsking({ mode: "merge", method: method() ?? m().methods[0]!, admin: true })} />
                        </Menu>
                    </>
                )}
            </Match>
            <Match when={o.kind === "auto" && o}>
                {(m) => (
                    <Show
                        when={!m().queue}
                        fallback={
                            <Btn k="queue" primary title="Joins the merge queue" onClick={() => void run("queue", () => view.act({ kind: "queue", on: true, head: pr().head.sha }))}>
                                Merge when ready
                            </Btn>
                        }
                    >
                        <Split k="auto" primary label="Merge when ready" onClick={() => setAsking({ mode: "auto", method: method() ?? m().methods[0]! })} menuLabel="Merge when ready, another way">
                            <For each={m().methods}>{(x) => <Item name={METHOD[x].menu} checked={x === method()} onPick={() => setAsking({ mode: "auto", method: x })} />}</For>
                            <Show when={m().stack}>
                                <div class="menu-sep" />
                                <Item name="Merge stack when ready" sub="Turns auto-merge on for each" onPick={() => setAsking({ mode: "auto", method: method() ?? m().methods[0]!, stack: true })} />
                            </Show>
                        </Split>
                    </Show>
                )}
            </Match>
            <Match when={o.kind === "ready"}>
                <Btn k="ready" primary onClick={() => void run("ready", () => view.act({ kind: "draftState", draft: false }))}>
                    Ready for review
                </Btn>
            </Match>
            <Match when={o.kind === "resolve"}>
                <Btn k="resolve" primary onClick={resolve}>
                    Resolve in a session
                </Btn>
            </Match>
            <Match when={o.kind === "github"}>
                <Btn k="github" onClick={() => void openExternal(pr().url)}>
                    Open on GitHub
                </Btn>
            </Match>
            <Match when={o.kind === "update" && o}>
                {(u) => (
                    <Show
                        when={u().rebase}
                        fallback={
                            <Btn k="update" primary onClick={() => update("merge")}>
                                Update branch
                            </Btn>
                        }
                    >
                        <Split k="update" primary label="Update branch" onClick={() => update("merge")} menuLabel="Update another way">
                            <Item name="Update with rebase" onPick={() => update("rebase")} />
                        </Split>
                    </Show>
                )}
            </Match>
            <Match when={o.kind === "autoOff"}>
                <Btn k="autoOff" onClick={() => void run("autoOff", () => view.act({ kind: "autoMerge", on: false }))}>
                    Turn off
                </Btn>
            </Match>
            <Match when={o.kind === "dequeue"}>
                <Btn k="dequeue" onClick={() => void run("dequeue", () => view.act({ kind: "queue", on: false }))}>
                    Remove from queue
                </Btn>
            </Match>
            <Match when={o.kind === "retarget" && o}>
                {(r) => (
                    <Btn k="retarget" primary onClick={() => void run("retarget", () => view.act({ kind: "edit", base: r().to }))}>
                        Retarget to <code>{r().to}</code>
                    </Btn>
                )}
            </Match>
            <Match when={o.kind === "open" && o}>
                {(n) => (
                    <Btn k="open" onClick={() => openNumber(n().number, "pr")}>
                        Open #{n().number}
                    </Btn>
                )}
            </Match>
        </Switch>
    );
    return (
        <section class="gh-merge" data-tone={box().tone} aria-label="Merging">
            <h3 class="gh-merge-head">
                <Switch fallback={<CircleDashed size={15} />}>
                    <Match when={box().tone === "ok"}>
                        <CircleCheck size={15} />
                    </Match>
                    <Match when={box().tone === "bad"}>
                        <CircleAlert size={15} />
                    </Match>
                    <Match when={box().tone === "done"}>
                        <GitMerge size={15} />
                    </Match>
                    <Match when={box().headline === "Checking…"}>
                        <Spinner size={13} />
                    </Match>
                </Switch>
                <span class="selectable">
                    <Coded text={box().headline} />
                </span>
            </h3>
            <For each={box().lines}>
                {(l) => (
                    <p class="gh-merge-line selectable">
                        <Coded text={l} />
                    </p>
                )}
            </For>
            <Show when={box().checks.length}>
                <ul class="gh-merge-checks">
                    <For each={box().checks}>
                        {(c) => (
                            <li>
                                <button class="link-btn truncate" title={`${c.name}: ${checkStatus(c)}`} onClick={() => view.openTab("checks")}>
                                    {c.name}
                                </button>
                            </li>
                        )}
                    </For>
                </ul>
            </Show>
            <Show when={box().offers.length}>
                <div class="gh-merge-offers">
                    <For each={box().offers}>{offer}</For>
                </div>
            </Show>
            <Refused message={failure()?.message.includes("`") ? undefined : failure()?.message}>
                <Show when={failure()?.code === "stale"}>
                    <button class="link-btn" onClick={() => view.showChanges()}>
                        Show changes
                    </button>
                </Show>
            </Refused>
            <Show when={failure()?.message.includes("`") && failure()}>
                {(f) => (
                    <p class="gh-refused selectable" role="alert">
                        <Coded text={f().message} />{" "}
                        <Show when={f().resolve}>
                            <button class="link-btn" onClick={resolve}>
                                Resolve in a session
                            </button>
                        </Show>
                    </p>
                )}
            </Show>
            <Show when={asking()} keyed>
                {(ask) => <MergeDialog ask={ask} onClose={() => setAsking(undefined)} onMerged={p.onMerged} />}
            </Show>
        </section>
    );
}
