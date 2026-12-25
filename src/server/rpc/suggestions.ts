import { text, str } from "./args";
import { suggestionsOnServers } from "../far-search";
import type { SuggestionList, SuggestionsMethods } from "../protocol";
import { RpcError } from "../../util/rpc-error";
import { resolve } from "path";
import { findSessionAnywhere } from "../../agent/session-list";
import { sessionHolder } from "../../agent/session-lock";
import { Runtime } from "../runtime";
import { checkId } from "../session-delete";
import type { HandlersFor } from "./handler";

export const suggestions = {
    async "suggestions.list"(engine, client, p) {
        const here = engine.tasks.waitingSuggestions();
        const sorting = engine.tasks.sorting();
        if (p.servers !== true || engine.o.away || client.machine) return { rows: here, silent: [], sorting } satisfies SuggestionList;
        const there = await suggestionsOnServers(engine.machines.serverLinks?.connectedServers() ?? new Map());
        // A server chooses its sessions' ids: one with the id of a session here, or of another server's, doesn't get to stand in for it.
        const whose = new Map<string, string | undefined>();
        const theirs = (r: { session: string; machine?: string }) => {
            if (!whose.has(r.session)) whose.set(r.session, engine.runtimes.has(r.session) || findSessionAnywhere(r.session) ? undefined : r.machine);
            return whose.get(r.session) === r.machine;
        };
        return { rows: [...here, ...there.rows.filter(theirs)], silent: there.silent, sorting: [...sorting, ...(there.sorting ?? []).filter(theirs)] } satisfies SuggestionList;
    },
    async "suggestions.find"(engine, client, p) {
        return engine.tasks.findSuggestions(resolve(text(p.cwd, "cwd", 4096)), str(p.query ?? "", "query").slice(0, 200));
    },
    async "suggestions.sort"(engine, client, p) {
        return await engine.tasks.sortSuggestions(p);
    },
    async "session.suggestionCard"(engine, client, p) {
        return engine.tasks.suggestionCard(checkId(p.id), text(p.suggestionId, "suggestionId", 300));
    },
    async "session.suggestion"(engine, client, p) {
        const id = str(p.id, "id");
        const sid = text(p.suggestionId, "suggestionId", 300);
        const live = engine.runtimes.get(id);
        if (live) return live.suggestions.act(sid, p);
        // A terminal has it open: its file is that process's while it does.
        const file = findSessionAnywhere(id);
        if (file && sessionHolder(file) !== undefined) throw new RpcError("Close this session in the terminal to start it.", "held");
        // Closed meanwhile (a start outlasting its idle close): opened to take how it went, then let go again.
        while (engine.closing.has(id)) await engine.afterClosing(id);
        let rt: Runtime;
        try {
            rt = engine.openSession(id);
        } catch (e) {
            if (e instanceof RpcError && (e.code === "folder_missing" || e.code === "needs_trust")) return engine.tasks.actOnClosed(id, sid, p);
            throw e;
        }
        try {
            return rt.suggestions.act(sid, p);
        } finally {
            engine.unloadIfUnused(id);
        }
    },
    async "tasks.start"(engine, client, p) {
        return await engine.tasks.startTask(client, p);
    },
} satisfies HandlersFor<keyof SuggestionsMethods>;
