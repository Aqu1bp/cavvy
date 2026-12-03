// Submit review…: a summary and a verdict for the comments waiting in your review, and Discard review.

import { createSignal, Show } from "solid-js";
import type { GhReviewEvent } from "@shared/protocol";
import { ConfirmDialog } from "../ui/ConfirmDialog";
import { Dialog } from "../ui/Dialog";
import { Segmented, Spinner } from "../ui/bits";
import { isMod } from "../../lib/platform";
import { plural } from "../../lib/format";
import { toast } from "../../state/app";
import { draftText, failureOf, keyOf, prOf } from "../../state/github";
import { Refused } from "./bits";
import { usePr } from "./context";

const VERDICT: Record<GhReviewEvent, string> = { comment: "Comment", approve: "Approve", request_changes: "Request changes" };

export function ReviewDialog(p: { onClose: () => void }) {
    const view = usePr();
    const pr = view.pr;
    const id = `review:${keyOf(pr().repo, pr().number)}`;
    const [body, setBody] = createSignal(draftText.get(id));
    const [event, setEvent] = createSignal<GhReviewEvent>("comment");
    const [busy, setBusy] = createSignal(false);
    const [failure, setFailure] = createSignal<string>();
    const [discarding, setDiscarding] = createSignal(false);
    const drafts = () => pr().pendingReview?.comments ?? 0;
    // GitHub refuses a verdict on your own pull request.
    const verdicts = (): GhReviewEvent[] => (pr().viewer.isAuthor ? ["comment"] : ["comment", "approve", "request_changes"]);
    const missing = () => {
        const text = body().trim();
        if (event() === "request_changes" && !text && !drafts()) return "Say what to change, in a summary or a comment.";
        if (event() === "comment" && !text && !drafts()) return "Write a summary, or comment on a line first.";
        return undefined;
    };
    /** The head you reviewed: the version the window shows. GitHub records the review against it. */
    const head = () => prOf(pr().number)?.seen?.head ?? pr().head.sha;
    const type = (v: string) => {
        setBody(v);
        draftText.set(id, v);
    };
    const submit = async () => {
        if (busy() || missing()) return;
        setBusy(true);
        setFailure(undefined);
        try {
            await view.act({ kind: "submitReview", event: event(), head: head(), ...(body().trim() ? { body: body().trim() } : {}) });
            draftText.set(id, "");
            toast(event() === "approve" ? "Approved" : event() === "request_changes" ? "Changes requested" : "Review submitted", "success");
            p.onClose();
        } catch (e) {
            setFailure(failureOf(e).message);
        } finally {
            setBusy(false);
        }
    };
    return (
        <>
            <Dialog
                open
                onClose={() => !busy() && p.onClose()}
                title="Submit your review?"
                subtitle={drafts() ? `With ${plural(drafts(), "draft comment")}.` : undefined}
                width={520}
                class="gh-review-dlg"
                footer={
                    <>
                        {/* One begun with no comment left in it is still pending on GitHub, and still in the way. */}
                        <Show when={pr().pendingReview}>
                            <button class="btn btn-ghost" disabled={busy()} onClick={() => setDiscarding(true)}>
                                Discard review
                            </button>
                        </Show>
                        <span class="grow" />
                        <button class="btn" disabled={busy()} onClick={() => p.onClose()}>
                            Cancel
                        </button>
                        <button class="btn btn-primary" disabled={busy() || Boolean(missing())} title={missing()} aria-busy={busy()} onClick={() => void submit()}>
                            <Show when={busy()}>
                                <Spinner size={12} />
                            </Show>
                            {VERDICT[event()]}
                        </button>
                    </>
                }
            >
                <div class="gh-merge-form">
                    <Show when={view.newCommits() !== 0}>
                        <div class="note" role="status">
                            <span class="note-body">{view.newCommits() > 0 ? `${plural(view.newCommits(), "new commit")} since you loaded this` : "New commits since you loaded this"}</span>
                            <button class="link-btn" onClick={() => (p.onClose(), view.showChanges())}>
                                Show changes
                            </button>
                        </div>
                    </Show>
                    <textarea
                        class="textarea gh-review-text"
                        rows={5}
                        autofocus
                        value={body()}
                        placeholder="Summary"
                        aria-label="Summary"
                        disabled={busy()}
                        onInput={(e) => type(e.currentTarget.value)}
                        onKeyDown={(e) => {
                            if (e.key === "Enter" && isMod(e)) (e.preventDefault(), void submit());
                        }}
                    />
                    <Show when={verdicts().length > 1}>
                        <Segmented label="Verdict" value={event()} onChange={setEvent} options={verdicts().map((v) => ({ value: v, label: VERDICT[v] }))} />
                    </Show>
                    <Refused message={failure()} />
                </div>
            </Dialog>
            <ConfirmDialog
                open={discarding()}
                title={drafts() ? `Discard your ${plural(drafts(), "draft comment")}?` : "Discard your review?"}
                confirmLabel="Discard"
                onClose={() => setDiscarding(false)}
                onConfirm={async () => {
                    try {
                        await view.act({ kind: "discardReview" });
                        p.onClose();
                    } catch (e) {
                        toast(failureOf(e).message, "error");
                    }
                }}
            >
                {undefined}
            </ConfirmDialog>
        </>
    );
}
