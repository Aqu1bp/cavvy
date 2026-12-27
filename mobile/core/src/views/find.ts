// The phone includes archived titles and keeps the first search on each machine
// small. Message search and title ranking are shared with the command palette.
import { createMemo, createSignal, onCleanup } from "solid-js";
import { ago } from "../../../../gui/src/lib/format";
import { app, rpc, wasDeleted } from "../../../../gui/src/state/app";
import { createMessageSearch, createSessionSearch, openSearchHit } from "../../../../gui/src/state/search";
import { act } from "../act";
import { view } from "../view";
import { nameOn, sessionRow } from "./sessions";

const [query, setQuery] = createSignal("");

view("find", () => {
    void rpc.call("sessions.searchWarm", {}).catch(() => undefined);
    const { found, busy, older, canExpand, expand } = createMessageSearch(query, { delay: 180, initialLimit: 30 });
    const named = createSessionSearch(query, () => [...app.sessions, ...app.archived], { limit: 12, row: sessionRow, nameOn });
    const hits = createMemo(() => found().hits.filter(({ hit }) => !wasDeleted(hit.id)).map(({ hit: h, snippet }) => ({
        id: h.id, key: `${h.id}:${h.seg}:${h.index}:${h.role}`, title: h.title, project: h.projectName, on: nameOn(h.machine), machine: h.machine,
        archived: h.archived || undefined, mine: h.role === "user" || undefined, ...snippet, at: h.at, ago: ago(h.at), seg: h.seg, index: h.index, role: h.role, cwd: h.cwd,
    })));
    act({ "find:more": () => void expand() });
    onCleanup(() => setQuery(""));
    return () => ({
        query: query().trim(), sessions: named.rows(), busy: busy() || undefined, older: older(),
        hits: hits(), hitQuery: found().query, more: canExpand() || undefined,
    });
});

act({
    find: (p) => void setQuery(p.text),
    "find.open": ({ id, seg, index, role, machine, cwd, query }) => openSearchHit({ id, seg, index, role, machine, cwd }, query),
});
