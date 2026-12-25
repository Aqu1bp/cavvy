// Search: the sessions by what they're called, and what was said in them on every machine, as the window's palette
// asks for it (gui/src/components/CommandPalette.tsx).

import { createEffect, createSignal, on, onCleanup } from "solid-js";
import type { SessionSearchHit } from "@shared/protocol";
import { ago } from "@words/format";
import { fuzzy } from "../../../../gui/src/components/ModelPicker";
import { searchRounds } from "../../../../gui/src/lib/search";
import { activate } from "../../../../gui/src/state/navigation";
import { app, restoredFrom, rpc } from "../../../../gui/src/state/app";
import { wasDeleted } from "../../../../gui/src/state/handles";
import { setJumpTarget } from "../../../../gui/src/state/ui";
import { act } from "../act";
import { view } from "../view";
import { nameOn, sessionRow } from "./sessions";

const [query, setQuery] = createSignal("");

view("find", () => {
    void rpc.call("sessions.searchWarm", {}).catch(() => undefined);
    const [hits, setHits] = createSignal<{ for: string; list: SessionSearchHit[] }>({ for: "", list: [] });
    const [older, setOlder] = createSignal<"more" | "servers" | "incomplete">();
    const [busy, setBusy] = createSignal(false);
    let asked = 0;
    let wait: ReturnType<typeof setTimeout> | undefined;
    createEffect(
        on(query, (raw) => {
            clearTimeout(wait);
            const q = raw.trim();
            const mine = ++asked;
            setOlder(undefined);
            if (q.length < 2 || q.length > 200) return void (setHits({ for: "", list: [] }), setBusy(false));
            setBusy(true);
            // Each asks every machine over the network: a word at a time rather than a letter.
            wait = setTimeout(async () => {
                try {
                    await searchRounds(
                        (rest) => rpc.call("sessions.search", { query: q, limit: 30, ...(rest ? { rest } : {}) }),
                        () => mine === asked,
                        (r) => (setHits({ for: q, list: r.hits }), setOlder(r.servers ? "servers" : r.more ? "more" : r.incomplete ? "incomplete" : undefined)),
                    );
                } catch {
                    if (mine === asked) setHits({ for: "", list: [] });
                } finally {
                    if (mine === asked) setBusy(false);
                }
            }, 180);
        }),
    );
    onCleanup(() => (clearTimeout(wait), asked++, setQuery("")));
    return () => {
        const q = query().trim();
        const named = q ? [...app.sessions, ...app.archived].filter((s) => fuzzy(q, `${s.title} ${s.projectName}`)).slice(0, 12).map(sessionRow) : [];
        return {
            query: q, sessions: named, busy: busy() || undefined, older: older(),
            hits: hits().list.filter((h) => !wasDeleted(h.id)).map((h) => ({ id: h.id, key: `${h.id}:${h.seg}:${h.index}:${h.role}`, title: h.title, project: h.projectName, on: nameOn(h.machine), machine: h.machine, archived: h.archived || undefined, mine: h.role === "user" || undefined, text: h.snippet, match: h.match, at: h.at, ago: ago(h.at), seg: h.seg, index: h.index, role: h.role, cwd: h.cwd })),
        };
    };
});

act({
    find: (p) => void setQuery(p.text),
    async "find.open"(p) {
        setJumpTarget({ sessionId: p.id, seg: p.seg, index: p.index, role: p.role, query: query().trim() });
        if (p.machine !== undefined) restoredFrom(p.id, p.machine);
        await activate(p.id, p.cwd);
    },
});
