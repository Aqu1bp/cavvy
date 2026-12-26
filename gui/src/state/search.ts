import { batch, createComputed, createMemo, createSignal, mapArray, on, onCleanup } from "solid-js";
import type { SessionSearchHit, SessionSummary } from "@shared/protocol";
import { plainSnippet, type PlainSnippet } from "../lib/plain-snippet";
import { sessionIndex } from "../lib/palette-order";
import { searchRounds } from "../lib/search";
import { activate, restoredFrom, rpc } from "./app";
import { setJumpTarget } from "./ui";

const MAX_HITS = 50;
type Result = { query: string; hits: { hit: SessionSearchHit; snippet: PlainSnippet }[] };
const empty: Result = { query: "", hits: [] };

/** Keep the previous answer visible with its own query until a new one arrives.
 * The phone waits for a pause in typing and only asks for the full limit on demand. */
export function createMessageSearch(query: () => string, options: {
    delay: number;
    initialLimit?: number;
    presence?: () => number;
    beforeShow?: () => void;
}) {
    const [found, setFound] = createSignal(empty);
    const [busy, setBusy] = createSignal(false);
    const [older, setOlder] = createSignal<"more" | "servers" | "incomplete">();
    const [expansion, setExpansion] = createSignal(0);
    const first = options.initialLimit ?? MAX_HITS;
    createComputed(on([query, options.presence ?? (() => 0)], ([raw, version], prev) => {
        const q = raw.trim();
        setExpansion(0);
        setOlder(undefined);
        // Undo can clear a marker. Don't let results from before deletion reappear.
        if (prev && version !== prev[1]) setFound(empty);
        if (q.length < 2 || q.length > 200) {
            setFound(empty);
            setBusy(false);
            return;
        }
        createComputed(on(expansion, (more) => {
            let active = true;
            const current = () => active && (!options.presence || version === options.presence());
            setBusy(true);
            setOlder(undefined);
            const timer = setTimeout(async () => {
                try {
                    await searchRounds(
                        (rest) => rpc.call("sessions.search", { query: q, limit: more ? MAX_HITS : first, ...(rest ? { rest } : {}) }),
                        current,
                        (r) => {
                            if (more) {
                                if (r.more) return;
                                // An offline machine needn't hide extra hits from another.
                                // But if the bigger request lost a machine that supplied
                                // some of the first page, keep that page and offer a retry.
                                const lost = r.incomplete && found().hits.some(({ hit: h }) =>
                                    !r.hits.some((x) => x.id === h.id && x.seg === h.seg && x.index === h.index && x.role === h.role));
                                if (lost || r.hits.length < first) {
                                    setOlder("incomplete");
                                    return;
                                }
                            }
                            options.beforeShow?.();
                            const hits = r.hits.map((hit) => ({ hit, snippet: plainSnippet(hit.snippet, hit.match) }));
                            batch(() => {
                                setFound({ query: q, hits });
                                if (!r.more) setBusy(false);
                                setOlder(r.servers ? "servers" : r.more ? "more" : r.incomplete ? "incomplete" : undefined);
                            });
                        },
                    );
                } catch {
                    if (current()) {
                        if (!more) setFound(empty);
                        setOlder("incomplete");
                    }
                } finally {
                    if (current()) setBusy(false);
                }
            }, more ? 0 : options.delay);
            onCleanup(() => {
                active = false;
                clearTimeout(timer);
            });
        }));
    }));
    const canExpand = () => first < MAX_HITS && !busy() && (!expansion() || older() === "incomplete") && found().hits.length === first;
    return { found, busy, older, canExpand, expand: () => canExpand() && setExpansion((n) => n + 1) };
}

export function openSearchHit(h: Pick<SessionSearchHit, "id" | "seg" | "index" | "role" | "machine" | "cwd">, query: string) {
    setJumpTarget({ sessionId: h.id, seg: h.seg, index: h.index, role: h.role, query });
    if (h.machine !== undefined) restoredFrom(h.id, h.machine);
    return activate(h.id, h.cwd);
}

/** Build the index on the first query. Keep it until the sheet closes, even
 * when the user clears the field. A changed list refreshes it. */
export function createSessionSearch<T>(query: () => string, sessions: () => readonly SessionSummary[], options: {
    limit: number;
    row: (session: SessionSummary) => T;
    open?: () => boolean;
    nameOn?: (key: string | undefined) => string | undefined;
}) {
    const active = createMemo((started: boolean) => (options.open?.() ?? true) && (started || !!query().trim()), false);
    const index = createMemo(() => active() ? sessionIndex(sessions(), options.nameOn) : undefined);
    const ranked = createMemo(() => {
        const q = query().trim();
        return q ? index()?.(q, options.limit) ?? [] : [];
    });
    // A better match can move a row without changing its contents. Map by
    // session identity so the palette and the phone keep the other rows.
    const views = mapArray(() => ranked().map((r) => r.session), (session) => createMemo(() => options.row(session)));
    const rows = createMemo(() => views().map((read) => read()));
    return { rows, ranked };
}
