// The publish preview belongs to one open form. Keep the destination,
// confirmation and the generated draft together on both clients.
import { batch, createSignal } from "solid-js";
import type { GitPublishInfo, GitPublishRequest } from "@shared/protocol";
import type { Rpc } from "./rpc";

/** Where the branch stands with its upstream: "Up to date", else only the counts that aren't zero. */
export const syncWords = (ahead: number, behind: number) => [ahead ? `${ahead} ahead` : "", behind ? `${behind} behind` : ""].filter(Boolean).join(" · ") || "Up to date";

/**
 * How a failed push is shown: a refused push (`push_failed`), or a pull request that wasn't opened (`pr_failed`), leads
 * with what happened, git's or GitHub's output after it; other git failures are only git's output; anything else is
 * Cavvy's own sentence.
 */
export function publishError(message: string, code?: string): { text?: string; raw?: string } {
    if (code === "push_failed" || code === "pr_failed") {
        const at = message.indexOf("\n");
        const raw = at < 0 ? "" : message.slice(at + 1).trim();
        return { text: at < 0 ? message : message.slice(0, at), ...(raw ? { raw } : {}) };
    }
    return code === "git" ? { raw: message } : { text: message };
}

/** Where the remote is, as a person reads it: host and path, without a scheme, a sign-in or ".git". */
export function remoteAt(url?: string): string | undefined {
    if (!url) return undefined;
    try {
        const u = new URL(url);
        if (u.protocol !== "file:") return `${u.host}${u.pathname.replace(/\.git$/, "")}`;
    } catch {
        // scp-like (git@host:org/repo.git) or a path
    }
    return url.replace(/^file:\/\//, "").replace(/^[^@/]*@/, "").replace(/\.git$/, "");
}

type Action = GitPublishRequest["action"];
type Actions = {
    rpc: Pick<Rpc, "call">;
    blocked(id: string): string | undefined;
    refresh(): void;
    openExternal(url: string): unknown;
    toast(message: string, level: "success" | "error", action?: { label: string; run: () => void }): unknown;
};
const reason = (e: unknown) => e instanceof Error ? e.message : String(e);

export function createPublishForm(actions: Actions) {
    const { rpc, toast } = actions;
    const [id, setId] = createSignal<string>();
    const [view, setView] = createSignal<GitPublishInfo>();
    const [title, writeTitle] = createSignal("");
    const [body, writeBody] = createSignal("");
    const [base, writeBase] = createSignal("");
    const [draft, setDraft] = createSignal(false);
    const [confirmed, setConfirmed] = createSignal(false);
    const [pending, setPending] = createSignal<Action>();
    const [loading, setLoading] = createSignal(false);
    /** What went wrong: Cavvy's own sentence (`text`), git's output (`raw`, shown as it printed it), or both. */
    const [error, setError] = createSignal<{ text?: string; raw?: string }>();
    // Generate: the model that drafted the title and description, what they were before (for Undo), or why it couldn't.
    const [generating, setGenerating] = createSignal(false);
    const [drafted, setDrafted] = createSignal<{ model: string; title: string; body: string }>();
    const [genError, setGenError] = createSignal<string>();
    let revision = 0, edits = 0, sent = false;
    const busy = () => !!pending();
    const blocked = () => { const session = id(); return session ? actions.blocked(session) : undefined; };
    const baseOr = () => base().trim() || view()?.base || "";
    // On the default branch, or with an open PR, pushing is the only action.
    const prs = () => {
        const v = view();
        return !!v?.gh && !(v.base && v.base === v.target) && v.pr?.state !== "open" && v.pr?.state !== "draft";
    };
    function canPublish(action: Action) {
        const v = view();
        if (!v || sent || busy() || blocked() || (v.protected && !confirmed())) return false;
        return action === "push" || (action === "pr" && !generating() && prs() && !!title().trim() && !!baseOr());
    }

    /** Calling without a session invalidates even an earlier opening of the same session. */
    async function open(session?: string) {
        const version = ++revision;
        sent = false;
        batch(() => {
            setId(session);
            setView(undefined); setError(undefined); setPending(undefined);
            writeTitle(""); writeBody(""); writeBase(""); setDraft(false); setConfirmed(false);
            setGenerating(false); setDrafted(undefined); setGenError(undefined);
            setLoading(!!session);
        });
        if (!session) return false;
        try {
            const info = await rpc.call("session.gitPublishInfo", { id: session });
            if (version !== revision) return false;
            batch(() => {
                writeTitle(info.title); writeBody(info.body); writeBase(info.base ?? "");
                setView(info);
            });
        } catch (e) {
            if (version !== revision) return false;
            const why = reason(e);
            setError({ text: "Can't push: " + (/^[A-Z][a-z]/.test(why) ? why[0]!.toLowerCase() + why.slice(1) : why) });
        } finally {
            if (version === revision) setLoading(false);
        }
        return version === revision;
    }

    function edit(write: (value: string) => void, value: string) {
        if (busy()) return;
        edits++;
        batch(() => {
            write(value);
            setGenError(undefined);
        });
    }
    function undoDraft() {
        const before = drafted();
        if (!before || busy() || generating()) return;
        batch(() => {
            writeTitle(before.title); writeBody(before.body);
            setDrafted(undefined); setGenError(undefined);
        });
    }
    async function generate() {
        const session = id(), version = revision, at = edits;
        if (!session || !prs() || busy() || generating() || sent) return;
        batch(() => { setGenerating(true); setGenError(undefined); });
        try {
            const r = await rpc.call("session.gitPrText", { id: session, base: baseOr() || undefined });
            if (version !== revision || sent) return;
            if (at !== edits) return void setGenError("Changed while generating. Generate again.");
            batch(() => {
                // A second Generate still undoes to what the user typed.
                const before = drafted() ?? { title: title(), body: body() };
                setDrafted({ ...before, model: r.model });
                writeTitle(r.title); writeBody(r.body);
            });
        } catch (e) {
            if (version === revision && at === edits) setGenError(reason(e).split("\n")[0]!.slice(0, 200));
        } finally {
            if (version === revision) setGenerating(false);
        }
    }
    async function publish(action: Action) {
        const info = view(), session = id(), version = revision;
        if (!session || !info || !canPublish(action)) return;
        const request = { id: session, fingerprint: info.fingerprint, action, confirmProtected: confirmed(), base: baseOr(), title: title(), body: body(), draft: draft() };
        batch(() => { setPending(action); setError(undefined); });
        try {
            const result = await rpc.call("session.gitPublish", request);
            actions.refresh();
            const pr = result.pr;
            toast(pr && result.created ? `Created PR #${pr.number}` : pr ? `Pushed ${info.remote}/${info.target} · PR #${pr.number}` : `Pushed ${info.remote}/${info.target}`,
                "success", pr ? { label: "Open", run: () => void actions.openExternal(pr.url) } : undefined);
            // If the user left, the tab they opened still needs its destination.
            // Only the submitting form can update its session or close the sheet.
            if (version === revision) sent = true;
            return { pr, branch: info.branch, current: () => version === revision };
        } catch (e) {
            if (version !== revision) return void toast(reason(e), "error");
            const code = (e as { code?: string }).code;
            if (code === "sign_in") setView({ ...info, gh: false, ghSignedOut: true });
            else setError(publishError(reason(e), code));
        } finally {
            if (version === revision) setPending(undefined);
        }
    }
    async function signIn() {
        const session = id();
        if (!session || busy() || !view()?.ghSignedOut) return;
        try {
            if (await rpc.call("session.askSignIn", { id: session, target: "gh" }) === "signed-in") toast("Signed in to GitHub", "success");
        } catch (e) { toast(reason(e), "error"); }
    }
    return {
        open, view, loading, error, busy, pending, blocked, prs, canPublish, publish, signIn,
        title, body, base, draft, setDraft, confirmed, setConfirmed, generate, generating, drafted, genError, undoDraft,
        setTitle: (s: string) => edit(writeTitle, s), setBody: (s: string) => edit(writeBody, s), setBase: (s: string) => edit(writeBase, s),
    };
}
