// Both Changes and the branch picker show the session's own pull request.
// A terminal checkout can reach the file listing before the session header.
import { createEffect, createMemo, createSignal, onCleanup } from "solid-js";
import type { GitPrInfo } from "@shared/protocol";
import { rpc, type SessionHandle } from "./app";
import { sessionReadReady } from "./changes";

export function watchPullRequest(
    handle: () => SessionHandle | undefined,
    branch: () => string | undefined,
    enabled: () => boolean = () => true,
) {
    type Source = { h: SessionHandle; cwd: string; branch?: string };
    type Seen = { at: Source; header?: string; listed?: string };
    const seen = createMemo((previous: Seen | undefined): Seen | undefined => {
        const h = handle();
        if (!h || !h.view.state.trusted || !sessionReadReady(h)) return;
        const { cwd, branch: header } = h.view.state;
        const listed = branch();
        // Either can tell us first. Keep the same read when the other catches up.
        const prev = previous?.at.h === h && previous.at.cwd === cwd ? previous : undefined;
        let name = listed ?? header;
        if (prev && prev.listed === listed) name = header !== prev.header ? header : prev.at.branch;
        const at = prev && prev.at.branch === name ? prev.at : { h, cwd, branch: name };
        return { at, header, listed };
    });
    const source = createMemo(() => seen()?.at);
    const [answer, setAnswer] = createSignal<{ at: Source; pr?: GitPrInfo; error?: string }>();
    let last: { at: Source; time: number; pending: boolean } | undefined;
    const refresh = async () => {
        if (!enabled()) return;
        const at = source();
        if (!at || (last?.at === at && (last.pending || Date.now() - last.time < 60_000))) return;
        const reading = { at, time: Date.now(), pending: true };
        last = reading;
        try {
            const result = await rpc.call("session.gitPrState", { id: at.h.id });
            if (last === reading) setAnswer({ at, pr: result.pr });
        } catch (e) {
            if (last === reading) setAnswer({ at, error: e instanceof Error ? e.message : String(e) });
        } finally {
            reading.pending = false;
        }
    };
    createEffect(() => void refresh());
    onCleanup(() => { last = undefined; });
    const published = (pr: GitPrInfo | undefined, from: string) => {
        const at = source();
        if (!at || (at.branch && from !== at.branch)) return;
        last = { at, time: Date.now(), pending: false };
        setAnswer({ at, pr });
    };
    const current = () => answer()?.at === source() ? answer() : undefined;
    return { pr: () => current()?.pr, error: () => current()?.error, refresh, published };
}
