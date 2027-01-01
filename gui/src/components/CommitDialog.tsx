import { createEffect, For, on, Show } from "solid-js";
import { Check as CheckIcon, Sparkles, TriangleAlert } from "lucide-solid";
import { app } from "../state/app";
import { commitKey as key, createCommitForm } from "../lib/commit-form";
import { commitActions } from "../state/git-commit";
import { commitRequest, setCommitRequest } from "../state/ui";
import { mod, os } from "../lib/platform";
import { plural } from "../lib/format";
import { draftedBy } from "../lib/model-name";
import { Dialog } from "./ui/Dialog";
import { Kbd } from "./ui/bits";
import { Counts } from "./blocks/DiffView";
import { dirOf, nameOf } from "../lib/inspector";
import "../styles/review.css";
import { takeFocus } from "../lib/focus-trap";

export function CommitDialog() {
    const form = createCommitForm(commitActions);
    const { view, files, picked, message, model, before, error, genError, loading, generating, committing,
        toNew, newName, naming, nameNote, blocked, ready, warning, subject, suggestName, branching } = form;
    const close = () => {
        if (!committing()) setCommitRequest(undefined);
    };
    createEffect(on(commitRequest, form.open));
    createEffect(
        on(
            () => app.activeId,
            (id) => {
                if (commitRequest() && commitRequest()!.id !== id) close();
            },
            { defer: true },
        ),
    );

    let messageEl: HTMLTextAreaElement | undefined;
    const generate = async () => {
        const request = commitRequest();
        await form.generate();
        if (commitRequest() !== request || !messageEl) return;
        // Give the keyboard back unless the person moved it elsewhere.
        if (!document.activeElement || document.activeElement === document.body) {
            messageEl.focus();
            messageEl.setSelectionRange(messageEl.value.length, messageEl.value.length);
        }
    };
    const commit = async () => {
        if (await form.commit()) close();
    };

    // ⌘↵ (Ctrl+Enter elsewhere) in the message commits, as the button's key cap says.
    const onMessageKey = (e: KeyboardEvent) => {
        if (e.key !== "Enter" || e.isComposing || !(os === "macos" ? e.metaKey : e.ctrlKey)) return;
        e.preventDefault();
        void commit();
    };

    const footer = (
        <>
            <button class="btn" disabled={committing()} onClick={close}>
                Cancel
            </button>
            <span title={blocked()}>
                <button class="btn btn-primary" disabled={!form.canSubmit()} onClick={commit}>
                    {committing() ? "Committing…" : branching() ? "Commit to new branch" : "Commit"}
                    <Kbd keys={os === "macos" ? "⌘+↵" : `${mod}+↵`} />
                </button>
            </span>
        </>
    );

    return (
        <Dialog
            open={Boolean(commitRequest())}
            onClose={close}
            title={picked().size ? `Commit ${plural(picked().size, "file")}` : "Commit changes"}
            subtitle={view()?.repo ? <>On <code>{view()?.head?.branch ?? `detached HEAD ${view()?.head?.sha?.slice(0, 7) ?? ""}`}</code></> : undefined}
            width={520}
            footer={footer}
        >
            <Show when={!loading()} fallback={<div class="blank">Loading…</div>}>
                <Show when={view()?.repo}>
                    <Show when={warning()}>
                        {/* Ticked, the field below says where the commit goes. */}
                        <Show when={!toNew()}>
                            <div class="note git-note" data-tone="amber" role="status">
                                <TriangleAlert size={13} />
                                <span class="note-body">{warning()}</span>
                            </div>
                        </Show>
                        <div class="commit-branch">
                            <label class="check" data-disabled={committing() || undefined}>
                                <input
                                    type="checkbox"
                                    checked={toNew()}
                                    disabled={committing()}
                                    onChange={(e) => void form.branch(e.currentTarget.checked)}
                                />
                                <span class="check-box" aria-hidden="true">
                                    <CheckIcon size={11} stroke-width={3} />
                                </span>
                                <span class="check-label">Commit to a new branch</span>
                            </label>
                            <Show when={toNew()}>
                                <div class="commit-branch-row">
                                    <input class="input mono" aria-label="New branch name" placeholder={naming() ? "Suggesting…" : "feature/my-change"} spellcheck={false} autocomplete="off" maxLength={200} value={newName()} disabled={committing()} onInput={(e) => form.editName(e.currentTarget.value)} />
                                    <button class="btn btn-sm" disabled={committing() || naming()} title={nameNote()?.model ? `Suggested by ${draftedBy(nameNote()!.model!, commitRequest()?.id)}` : undefined} onClick={() => void suggestName()}>
                                        <Sparkles size={13} />
                                        {naming() ? "Suggesting…" : "Suggest"}
                                    </button>
                                </div>
                                <Show when={nameNote()?.error}>{(m) => <span class="field-hint field-error" role="status">{m()}</span>}</Show>
                            </Show>
                        </div>
                    </Show>
                    <div class="commit-files" role="group" aria-label="Files to commit">
                        <For each={files()}>
                            {(f) => (
                                <div class="commit-file">
                                    <label class="check" data-disabled={committing() || undefined}>
                                        <input
                                            type="checkbox"
                                            checked={picked().has(key(f))}
                                            disabled={committing()}
                                            onChange={(e) => form.choose(key(f), e.currentTarget.checked)}
                                        />
                                        <span class="check-box" aria-hidden="true">
                                            <CheckIcon size={11} stroke-width={3} />
                                        </span>
                                        <span class="check-label">
                                            <span class="path" title={f.from ? `${f.from} → ${f.path}` : f.path}>
                                                <Show when={dirOf(f.path)}>
                                                    <span class="path-dir">{dirOf(f.path)}</span>
                                                </Show>
                                                <span class="path-base">{nameOf(f.path)}</span>
                                            </span>
                                        </span>
                                    </label>
                                    <span class="stat">
                                        <Counts added={f.added} removed={f.removed} />
                                    </span>
                                </div>
                            )}
                        </For>
                        <Show when={!files().length}>
                            <p class="commit-none">No changes left in these files.</p>
                        </Show>
                    </div>
                </Show>
            </Show>
            {/* There at once, while the changes load: what's typed straight away lands in it. */}
            <Show when={loading() || view()?.repo}>
                <div class="commit-message">
                    <textarea
                        class="textarea"
                        rows={5}
                        autofocus
                        aria-label="Commit message"
                        // The message takes the keyboard, unless it has been moved on purpose since the dialog opened.
                        ref={(el) => {
                            messageEl = el;
                            // As soon as it's in the page (a key pressed straight after the click is dispatched after this).
                            queueMicrotask(() => (el.isConnected ? takeFocus(el) : requestAnimationFrame(() => takeFocus(el))));
                        }}
                        placeholder="Commit message"
                        value={message()}
                        disabled={committing()}
                        onKeyDown={onMessageKey}
                        onInput={(e) => form.edit(e.currentTarget.value)}
                    />
                    <div class="commit-draft">
                        <button class="btn btn-sm" disabled={!ready() || generating() || committing()} title={model() ? `Drafted by ${draftedBy(model()!, commitRequest()?.id)}` : undefined} onClick={() => void generate()}>
                            <Sparkles size={13} />
                            {generating() ? "Generating…" : "Generate message"}
                        </button>
                        <Show when={before() !== undefined && !generating()}>
                            <button class="link-btn" disabled={committing()} onClick={() => { form.undo(); messageEl?.focus(); }}>Undo</button>
                        </Show>
                        <Show when={genError()}>{(m) => <span class="field-hint field-error" role="status">{m()}</span>}</Show>
                        <Show when={subject().length > 72}>
                            <span class="commit-drafted commit-long">{subject().length} characters</span>
                        </Show>
                    </div>
                </div>
            </Show>
            <Show when={blocked()}>
                <div class="note git-note" data-tone="amber">
                    <TriangleAlert size={13} />
                    <span class="note-body">{blocked()}</span>
                </div>
            </Show>
            <Show when={error()}>
                <pre class="commit-error" role="alert">{error()}</pre>
            </Show>
        </Dialog>
    );
}
