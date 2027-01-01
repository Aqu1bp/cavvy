// Clone a repository (docs/starting-sessions.md, "From a Git URL"): its URL, where it goes, and how far it is. Loaded
// when it's first asked for.

import { createEffect, on, Show } from "solid-js";
import { render } from "solid-js/web";
import { app } from "../state/app";
import { askClone, cloneRequest, createClone, type CloneRequest } from "../state/clone";
import { tildify } from "../lib/format";
import { Dialog } from "./ui/Dialog";
import { Spinner } from "./ui/bits";
import "../styles/clone-dialog.css";

let mounted = false;
/** `open`: what opens the new folder, when it isn't Home as it is (setting up). Put in the window the first time, and kept. */
export function openClone(open?: (path: string) => unknown) {
    if (!mounted) {
        mounted = true;
        render(() => <Show when={cloneRequest()} keyed>{(r) => <CloneDialog request={r} />}</Show>, document.body.appendChild(document.createElement("div")));
    }
    askClone(open);
}

export function CloneDialog(p: { request: CloneRequest }) {
    let field: HTMLInputElement | undefined;
    let progress: HTMLDivElement | undefined;
    const c = createClone(p.request);
    const formId = "clone-form";
    const there = () => (c.error()?.code === "cloned" ? c.error()!.folder : undefined);
    // The field can't keep the keyboard while it's off: on the progress, a second Enter does nothing (on Cancel it would cancel).
    createEffect(on(() => Boolean(c.step()), (busy) => (busy ? progress : field)?.focus(), { defer: true }));
    const change = async () => {
        await c.change();
        // Enter clones from here.
        field?.focus();
    };
    const submit = (e: Event) => {
        e.preventDefault();
        const folder = there();
        if (folder) c.open(folder);
        else void c.clone();
    };
    return (
        <Dialog
            open
            onClose={c.leave}
            title="Clone a repository"
            width={480}
            footer={
                <>
                    <button type="button" class="btn" disabled={c.cancelling()} onClick={c.leave}>
                        Cancel
                    </button>
                    <Show when={!c.step()}>
                        <button type="submit" form={formId} class="btn btn-primary" disabled={!c.url().trim()}>
                            {there() ? "Open it" : "Clone"}
                        </button>
                    </Show>
                </>
            }
        >
            <form id={formId} class="form-stack" onSubmit={submit}>
                <div class="field">
                    <label class="field-label" for="clone-url">Git URL</label>
                    <input ref={field} id="clone-url" class="input mono" autofocus placeholder="https://github.com/owner/repo" spellcheck={false} autocomplete="off" autocapitalize="off" disabled={Boolean(c.step())} value={c.url()} onInput={(e) => c.setUrl(e.currentTarget.value)} aria-invalid={Boolean(c.error()) || undefined} aria-describedby={c.error() ? "clone-error" : undefined} />
                    <Show when={c.error()}>{(e) => <span id="clone-error" class="field-hint field-error clone-error" role="alert">{e().message}</span>}</Show>
                    {/* Its line is there before it's known: nothing moves as it comes. */}
                    <Show when={c.target() || !c.error()}>
                        <div class="clone-to">
                            <Show when={c.target()}>
                                {(t) => (
                                    <>
                                        <span class="field-hint clone-path truncate path-end" title={t().path}>
                                            <bdi dir="ltr">{t().shown ?? tildify(t().path, app.hello?.homeDir)}</bdi>
                                        </span>
                                        <button type="button" class="link-btn" disabled={Boolean(c.step())} onClick={() => void change()}>
                                            Change…
                                        </button>
                                    </>
                                )}
                            </Show>
                        </div>
                    </Show>
                </div>
                <Show when={c.step()}>
                    {(s) => {
                        const words = () => (c.cancelling() ? "Cancelling…" : `${s().step ?? "Cloning"}…`);
                        const percent = () => (c.cancelling() ? undefined : s().percent);
                        return (
                            <div ref={progress} class="clone-progress" role="progressbar" tabIndex={-1} aria-label="Cloning" aria-valuemin={0} aria-valuemax={100} aria-valuenow={percent()} aria-valuetext={percent() === undefined ? words() : `${words()} ${percent()}%`}>
                                <div class="clone-step">
                                    <Spinner size={13} />
                                    <span>{words()}</span>
                                    <Show when={percent() !== undefined}>
                                        <span class="clone-percent">{percent()}%</span>
                                    </Show>
                                </div>
                                <div class="clone-bar">
                                    <i style={{ width: `${percent() ?? 0}%` }} />
                                </div>
                            </div>
                        );
                    }}
                </Show>
            </form>
        </Dialog>
    );
}
