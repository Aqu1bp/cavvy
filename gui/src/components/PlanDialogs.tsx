// A plan a session presented: read it, save it as Markdown, or carry it out in
// a new worktree with a session of its own. Opened from the plan card and from
// the side panel (once the card is gone). The server resolves the plan itself
// and checks everything again; these collect the choice and show its answer
// next to the field it's about.

import { createSignal, For, Match, Show, Switch } from "solid-js";
import { IMPLEMENT_MODES, type PlanInfo } from "@shared/protocol";
import { createPlanForm } from "../state/plan-form";
import { tildify } from "../lib/format";
import { copyText, revealPath } from "../lib/platform";
import { activate, app, awayMachine, revealsIn, rpcFor, toast } from "../state/app";
import { chooseFolder } from "../state/actions";
import { planDialog, setFolderPickerOpen, setPlanDialog } from "../state/ui";
import type { FormError } from "../lib/worktree-form";
import { Markdown } from "./blocks/Markdown";
import { Dialog } from "./ui/Dialog";
import { MODE_CHOICES } from "../lib/permission-modes";
import { Spinner } from "./ui/bits";
import { tip } from "../lib/tip";
import "../styles/plan-dialogs.css";

const home = (p: string) => tildify(p, app.hello?.homeDir);

/** "Saved …" with what can be done with the file here. */
export function savedToast(path: string, sessionId: string) {
    const actions = [
        ...(revealsIn(sessionId) ? [{ label: "Reveal in Finder", run: () => revealPath(path) }] : []),
        { label: "Copy path", run: () => copyText(path) },
    ];
    toast(`Saved the plan to ${home(path)}`, "success", actions);
}

export function PlanDialogs() {
    return <Show when={planDialog()} keyed>{(req) => <PlanDialog sessionId={req.sessionId} planId={req.planId} kind={req.kind} />}</Show>;
}

function PlanDialog(p: { sessionId: string; planId?: string; kind: "view" | "save" | "worktree" }) {
    const form = createPlanForm(p.sessionId, p.planId);
    const [kind, setKind] = createSignal(p.kind);
    const close = () => !form.busy() && setPlanDialog(undefined);
    return (
        <Show
            when={form.info()}
            fallback={
                <Dialog open onClose={close} title="Plan" width={480}>
                    <Show when={form.loadError()} fallback={<div class="blank">Loading…</div>}>
                        <div class="note" data-tone="red">
                            <span class="note-body">{form.loadError()}</span>
                        </div>
                    </Show>
                </Dialog>
            }
        >
            {(i) => (
                <Switch>
                    <Match when={kind() === "view"}>
                        <ViewPlan info={i()} onClose={close} onSave={() => setKind("save")} onWorktree={() => setKind("worktree")} />
                    </Match>
                    <Match when={kind() === "save"}>
                        <SavePlan sessionId={p.sessionId} info={i()} form={form} onClose={close} />
                    </Match>
                    <Match when={kind() === "worktree" && !i().git}>
                        <ViewPlan info={i()} onClose={close} onSave={() => setKind("save")} onWorktree={() => undefined} />
                    </Match>
                    <Match when={kind() === "worktree"}>
                        <ImplementPlan sessionId={p.sessionId} info={i()} form={form} onClose={close} />
                    </Match>
                </Switch>
            )}
        </Show>
    );
}

function ViewPlan(p: { info: PlanInfo; onClose: () => void; onSave: () => void; onWorktree: () => void }) {
    return (
        <Dialog
            open
            onClose={p.onClose}
            title={p.info.title || "Plan"}
            subtitle={p.info.pending ? "Waiting for your review" : "Presented earlier in this session"}
            width={680}
            class="plan-view"
            footer={[
                <button class="copy-btn btn dlg-foot-left" onClick={() => void copyText(p.info.plan).then((ok) => ok && toast("Copied the plan", "success"))}>
                    Copy
                </button>,
                <button class="btn" onClick={p.onSave}>
                    Save plan…
                </button>,
                <button class="btn btn-primary" disabled={!p.info.git} {...(p.info.notGit ? tip(p.info.notGit) : {})} onClick={p.onWorktree}>
                    Implement in a new worktree…
                </button>,
            ]}
        >
            <Markdown text={p.info.plan} />
            <Show when={p.info.notGit}>
                <div class="note">
                    <div class="note-body">{p.info.notGit}</div>
                </div>
            </Show>
        </Dialog>
    );
}

type PlanFields = { sessionId: string; info: PlanInfo; form: ReturnType<typeof createPlanForm>; onClose: () => void };

function SavePlan(p: PlanFields) {
    const { path, setPath, replace, busy, error, inHome, inProject } = p.form;
    const choose = async () => {
        const before = path();
        const o = { title: "Choose where to save the plan", action: "Save it here", start: p.info.cwd };
        // Saved on the session's machine: another machine's folders are chosen from its own, not this computer's picker.
        const dir = await (awayMachine(p.sessionId) === undefined ? chooseFolder(o) : new Promise<string | undefined>((then) => setFolderPickerOpen({ then, link: rpcFor(p.sessionId), ...o })));
        if (dir && p.form.current() && path() === before) setPath(p.form.inFolder(dir));
    };
    const save = async () => {
        const file = await p.form.save(replace());
        if (!file || !p.form.current()) return;
        p.onClose();
        savedToast(file, p.sessionId);
    };
    const formId = "plan-save-form";
    return (
        <Dialog
            open
            onClose={p.onClose}
            title="Save plan"
            subtitle="As a Markdown file"
            width={500}
            footer={[
                <button type="button" class="btn" disabled={busy()} onClick={p.onClose}>
                    Cancel
                </button>,
                <button type="submit" form={formId} class={replace() ? "btn btn-danger-solid" : "btn btn-primary"} disabled={busy() || !path().trim()}>
                    {busy() ? "Saving…" : p.form.saveLabel()}
                </button>,
            ]}
        >
            <form
                id={formId}
                class="form-stack"
                onSubmit={(e) => {
                    e.preventDefault();
                    void save();
                }}
            >
                <label class="field">
                    <span class="field-label">File</span>
                    <input class="input mono" autofocus spellcheck={false} autocomplete="off" maxLength={4096} disabled={busy()} value={path()} onInput={(e) => setPath(e.currentTarget.value)} aria-invalid={Boolean(error() || replace())} />
                    <Show
                        when={error() ?? (replace() ? { message: "That file exists." } : undefined)}
                    >
                        {(m) => <span class="field-hint field-error">{m().message}</span>}
                    </Show>
                </label>
                <div class="plan-quick">
                    <button type="button" class="btn btn-sm" disabled={busy()} {...tip("Never touches the repository")} onClick={() => setPath(inHome())}>
                        Cavvy home
                    </button>
                    <button type="button" class="btn btn-sm" disabled={busy()} {...tip("To commit with it")} onClick={() => setPath(inProject())}>
                        This project
                    </button>
                    <button type="button" class="btn btn-sm" disabled={busy()} onClick={() => void choose()}>
                        Choose a folder…
                    </button>
                </div>
            </form>
        </Dialog>
    );
}

function ImplementPlan(p: PlanFields) {
    const { made, mode, setMode, branch, setBranch, base, setBase, busy, error, target } = p.form;
    const errorFor = (f: FormError["field"]) => (error()?.field === f ? error()!.message : undefined);
    const enter = (id?: string) => {
        if (!id || !p.form.current()) return;
        p.onClose();
        void activate(id);
    };
    const start = async () => enter(await p.form.start(p.form.trust(), made()?.path));
    const formId = "plan-implement-form";
    return (
        <Dialog
            open
            onClose={p.onClose}
            title="Implement in a new worktree"
            subtitle={p.info.pending ? "This session stops here, still in plan mode." : "A new branch, folder and session for the plan."}
            width={480}
            footer={[
                <Show when={busy()}>
                    <span class="dlg-foot-note plan-busy">
                        <Spinner size={12} />
                        Checking out files…
                    </span>
                </Show>,
                <button type="button" class="btn" disabled={busy()} onClick={p.onClose}>
                    {made() ? "Close" : "Cancel"}
                </button>,
                <Show
                    when={made()?.sessionId}
                    fallback={
                        <button type="submit" form={formId} class="btn btn-primary" disabled={busy() || !branch().trim()}>
                            {p.form.startLabel()}
                        </button>
                    }
                >
                    <button type="button" class="btn btn-primary" onClick={() => enter(p.form.session())}>
                        Open the session
                    </button>
                </Show>,
            ]}
        >
            <form
                id={formId}
                class="form-stack"
                onSubmit={(e) => {
                    e.preventDefault();
                    void start();
                }}
            >
                <label class="field">
                    <span class="field-label">Branch name</span>
                    <input class="input mono" autofocus spellcheck={false} autocomplete="off" placeholder="feature/my-change" maxLength={200} disabled={busy() || Boolean(made())} value={branch()} onInput={(e) => setBranch(e.currentTarget.value)} aria-invalid={Boolean(errorFor("branch"))} />
                    <Show when={errorFor("branch") ?? errorFor("location")} fallback={<span class="field-hint"><span class="mono" title={target()}>{target()}</span></span>}>
                        {(m) => <span class="field-hint field-error">{m()}</span>}
                    </Show>
                </label>
                <label class="field">
                    <span class="field-label">Base</span>
                    <input class="input mono" spellcheck={false} autocomplete="off" placeholder="HEAD" maxLength={200} disabled={busy() || Boolean(made())} value={base()} onInput={(e) => setBase(e.currentTarget.value)} aria-invalid={Boolean(errorFor("base"))} />
                    <Show when={errorFor("base")} fallback={<span class="field-hint">Uncommitted changes in {home(p.info.cwd)} don't come along.</span>}>
                        {(m) => <span class="field-hint field-error">{m()}</span>}
                    </Show>
                </label>
                <div class="field">
                    <span class="field-label" id="plan-mode-label">
                        The new session
                    </span>
                    <div class="option-list" role="radiogroup" aria-labelledby="plan-mode-label">
                        <For each={[...IMPLEMENT_MODES]}>
                            {(m) => (
                                <button type="button" role="radio" aria-checked={mode() === m} class="option plan-option" disabled={busy() || Boolean(made()?.sessionId)} data-tip={MODE_CHOICES[m].hint} onClick={() => setMode(m)}>
                                    <span class="radio-dot" />
                                    <span class="option-title">{MODE_CHOICES[m].label}</span>
                                </button>
                            )}
                        </For>
                    </div>
                </div>
                <Show when={made()?.failed}>
                    {(f) => (
                        <div class="note" data-tone="red" role="alert">
                            <div class="note-body">
                                Created worktree <span class="mono">{home(made()!.path)}</span> on branch <span class="mono">{made()!.branch}</span>, but {made()!.sessionId ? "its session didn't get the plan" : "the session couldn't start"}: {f().message}{" "}
                                The worktree is kept. {made()!.sessionId ? "Open its session and send the plan again." : "Start again to use it, or remove it from the worktree picker."}
                            </div>
                        </div>
                    )}
                </Show>
                <Show when={p.form.trustNote()}>{(t) => <div class="note">{t()}</div>}</Show>
                <Show when={errorFor("general")}>
                    {(m) => (
                        <div class="note" data-tone="red" role="alert">
                            <div class="note-body">{m()}</div>
                        </div>
                    )}
                </Show>
            </form>
        </Dialog>
    );
}
