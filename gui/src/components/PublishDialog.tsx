import { createEffect, on, onCleanup, Show } from "solid-js";
import { Check as CheckIcon, CircleAlert, GitPullRequest, Sparkles, TriangleAlert } from "lucide-solid";
import type { GitPrInfo } from "@shared/protocol";
import { createPublishForm, remoteAt, syncWords } from "../lib/publish-form";
import { publishActions } from "../state/git-publish";
import { openExternal } from "../lib/platform";
import { draftedBy } from "../lib/model-name";
import { Dialog } from "./ui/Dialog";
import { ProviderIcon } from "./ui/ProviderIcon";
import { takeFocus } from "../lib/focus-trap";

export function PublishDialog(p: { id?: string; onClose: () => void; onPublished: (pr: GitPrInfo | undefined, branch: string) => void }) {
    const form = createPublishForm(publishActions);
    const {
        view, title, setTitle, body, setBody, base, setBase, draft, setDraft, confirmed, setConfirmed, busy, loading,
        error, blocked, generating, drafted, genError, generate, undoDraft, canPublish, prs,
    } = form;
    const close = () => { if (!busy()) p.onClose(); };
    createEffect(on(() => p.id, async (id) => {
        if (await form.open(id)) takeFocus(firstNeeded(), firstNeeded() === titleEl);
    }));
    onCleanup(() => void form.open());
    let titleEl: HTMLInputElement | undefined, confirmEl: HTMLInputElement | undefined, pushEl: HTMLButtonElement | undefined;
    /** The protected-branch box (Push waits on it), else the pull request's title, else Push. Marked autofocus too, for the dialog's own first pick. */
    const first = () => (view()?.protected ? "confirm" : prs() ? "title" : "push");
    const firstNeeded = () => ({ confirm: confirmEl, title: titleEl, push: pushEl })[first()];
    const publish = async (action: "push" | "pr") => {
        if (!canPublish(action)) return;
        // A browser must open the tab during the click. The desktop opens the
        // link once it's known.
        const tab = action === "pr" ? window.open("", "_blank") : null;
        const result = await form.publish(action);
        const pr = result?.pr;
        if (pr && action === "pr" && /^https:\/\//i.test(pr.url)) {
            if (tab && !tab.closed) {
                tab.opener = null;
                tab.location.href = pr.url;
            } else if (!tab) void openExternal(pr.url);
        } else tab?.close();
        if (!result?.current()) return;
        p.onPublished(pr, result.branch);
        p.onClose();
    };
    const signIn = () => { void form.signIn(); close(); };
    /** The dialog scrolled to its end, where what went wrong is said: the form above may fill it. */
    const reveal = (el: HTMLElement) => requestAnimationFrame(() => el.closest(".dlg-body")?.scrollTo({ top: el.closest(".dlg-body")!.scrollHeight }));
    // In the dialog's footer, so a long error above can't push them out of view. As the other dialogs place them: with
    // two ways to go ahead, Cancel alone on the left; with Push alone, Cancel beside it at the right.
    const cancel = () => <button class="btn" disabled={busy()} onClick={close}>Cancel</button>;
    const actions = () => (
        <>
            {cancel()}
            <button ref={pushEl} autofocus={first() === "push"} class={`btn ${prs() ? "" : "btn-primary"}`} disabled={!canPublish("push")} onClick={() => void publish("push")}>{busy() ? "Pushing…" : "Push"}</button>
            <Show when={prs()}><button class="btn btn-primary" disabled={!canPublish("pr")} onClick={() => void publish("pr")}>Open pull request</button></Show>
        </>
    );
    // Without the GitHub CLI, signed out of it, or on the base branch, it can only push: titled for that.
    const heading = () => (view() && !prs() ? `Push ${view()!.branch}?` : !view() && error() ? "Push?" : "Push and open a pull request?");
    return (
        <Dialog open={Boolean(p.id)} onClose={close} title={heading()} width={500} footer={actions()}>
            <Show when={!loading()} fallback={<div class="blank">Loading…</div>}>
                <Show when={view()}>
                            <dl class="push-facts">
                                <div>
                                    <dt>Push</dt>
                                    <dd class="mono push-remote">{view()?.branch}</dd>
                                </div>
                                {/* Where it goes; its URL on hover. */}
                                <div title={view()?.destination}>
                                    <dt>To</dt>
                                    <dd class="mono push-remote">{view()?.remote}/{view()?.target}</dd>
                                </div>
                                <Show when={remoteAt(view()?.destination)}>
                                    <div>
                                        <dt>Remote</dt>
                                        <dd class="mono push-remote">{remoteAt(view()?.destination)}</dd>
                                    </div>
                                </Show>
                                <Show when={(!view()?.hasUpstream && view()?.ahead == null) || (view()?.ahead != null && view()?.behind != null)}>
                                    <div>
                                        <dt>Commits</dt>
                                        <dd class="num">{!view()?.hasUpstream && view()?.ahead == null ? "New branch" : syncWords(view()?.ahead ?? 0, view()?.behind ?? 0)}</dd>
                                    </div>
                                </Show>
                            </dl>
                            <Show when={view()?.protected}>
                                <div class="note git-note" data-tone="amber">
                                    <TriangleAlert size={13} />
                                    <span class="note-body">
                                        <label class="check" data-disabled={busy() || undefined}>
                                            <input ref={confirmEl} autofocus={first() === "confirm"} type="checkbox" checked={confirmed()} disabled={busy()} onChange={(e) => setConfirmed(e.currentTarget.checked)} />
                                            <span class="check-box" aria-hidden="true">
                                                <CheckIcon size={11} stroke-width={3} />
                                            </span>
                                            <span class="check-label">Push to this protected branch</span>
                                        </label>
                                    </span>
                                </div>
                            </Show>
                            <Show when={view()?.prError}>
                                <div class="note git-note" data-tone="amber">
                                    <GitPullRequest size={13} />
                                    <span class="note-body">PR state unavailable: {view()?.prError}</span>
                                </div>
                            </Show>
                            <Show when={view()?.pr}>
                                <div class="note git-note">
                                    <GitPullRequest size={13} />
                                    <span class="note-body truncate">
                                        <span class="rv-pr-num">#{view()?.pr?.number}</span> {view()?.pr?.title}
                                        <span class="dim"> · {view()?.pr?.state}</span>
                                    </span>
                                    <button class="link-btn" onClick={() => void openExternal(view()!.pr!.url)}>Open</button>
                                </div>
                            </Show>
                            <Show when={prs()} fallback={<Show when={!view()?.gh}>
                                <div class="note git-note">
                                    <ProviderIcon id="github" size={13} />
                                    <span class="note-body">{view()?.ghSignedOut ? "Pull requests need GitHub." : "Pull requests need the GitHub CLI."}</span>
                                    <Show when={view()?.compareUrl}><button class="link-btn" onClick={() => void openExternal(view()?.compareUrl!)}>Compare on GitHub</button></Show>
                                    <Show when={view()?.ghSignedOut}>
                                        <button class="btn btn-sm" disabled={busy()} onClick={() => void signIn()}>Sign in to GitHub</button>
                                    </Show>
                                </div>
                            </Show>}>
                                <div class="push-pr">
                                    <div class="push-pr-row">
                                        <label class="field-label" for="pr-base">Base branch</label>
                                        <input id="pr-base" class="input input-sm mono" placeholder={view()?.base ?? "main"} value={base()} disabled={busy()} onInput={(e) => setBase(e.currentTarget.value)} />
                                    </div>
                                    <label class="field">
                                        <span class="field-label">Pull request title</span>
                                        <input ref={titleEl} autofocus={first() === "title"} id="pr-title" class="input" maxlength={250} value={title()} disabled={busy()} onInput={(e) => setTitle(e.currentTarget.value)} />
                                    </label>
                                    <label class="field">
                                        <span class="field-label">Description</span>
                                        <textarea id="pr-body" class="textarea" rows={4} maxlength={16000} value={body()} disabled={busy()} onInput={(e) => setBody(e.currentTarget.value)} />
                                    </label>
                                    <div class="commit-draft">
                                        <button class="btn btn-sm" disabled={busy() || generating()} title={drafted() ? `Drafted by ${draftedBy(drafted()!.model, p.id)}` : undefined} onClick={() => void generate()}>
                                            <Sparkles size={13} />
                                            {generating() ? "Generating…" : "Generate"}
                                        </button>
                                        <Show when={drafted()}>
                                            <button class="link-btn" disabled={busy() || generating()} onClick={undoDraft}>Undo</button>
                                        </Show>
                                        <Show when={genError()}><span class="field-hint field-error" role="status">{genError()}</span></Show>
                                        {/* The pull request's own option, at the row's end, under the description it goes with. */}
                                        <span class="push-draft">
                                            <label class="check" data-disabled={busy() || undefined}>
                                                <input type="checkbox" checked={draft()} disabled={busy()} onChange={(e) => setDraft(e.currentTarget.checked)} />
                                                <span class="check-box" aria-hidden="true">
                                                    <CheckIcon size={11} stroke-width={3} />
                                                </span>
                                                <span class="check-label">Draft</span>
                                            </label>
                                        </span>
                                    </div>
                                </div>
                            </Show>
                </Show>
            </Show>
            <Show when={blocked()}>
                <div class="note git-note" data-tone="amber">
                    <TriangleAlert size={13} />
                    <span class="note-body">{blocked()}</span>
                </div>
            </Show>
            {/* Cavvy's sentence, then what git printed, as it printed it. */}
            <Show when={error()}>
                {(e) => (
                    <div class="git-error" role="alert" ref={reveal}>
                        <Show when={e().text}>
                            <div class="note" data-tone="red">
                                <CircleAlert size={13} />
                                <span class="note-body">{e().text}</span>
                            </div>
                        </Show>
                        <Show when={e().raw}><pre class="commit-error">{e().raw}</pre></Show>
                    </div>
                )}
            </Show>
        </Dialog>
    );
}
