// What was said in sessions, searched on every machine the phone reaches
// (sessions.search), as the desktop's search does on its own machine (gui/src/
// components/CommandPalette.tsx): once typing pauses, only the latest answer
// kept, asked again while a machine says it read only part. Each machine is
// asked for its own sessions: the phone asks your servers itself, so what your
// Mac finds on them is left out. A machine that isn't connected is named.

import { useEffect, useRef, useState } from "react";
import type { SessionSearchHit } from "@shared/protocol";
import { SEARCH_ROUNDS } from "../../../gui/src/lib/search";
import { keyOf, machines } from "../state/app";
import type { Machine } from "../state/machine";

/** Message search starts at this many characters (the server's: 2–200). */
const MIN_SEARCH = 2;
const MAX_SEARCH = 200;
const MAX_HITS = 50;
/** Typed slowly enough: each search asked stops the one before it on the machine, but it's a round trip each. */
const TYPING_MS = 180;
/** Nothing yet after this long: "Searching messages…". */
const SLOW_MS = 600;

/** A message found, as Home lists it. */
export interface Hit extends SessionSearchHit {
    hit: true;
    /** Its row's key in the list. */
    key: string;
    sessionKey: string;
    machineId: string;
    /** What it was found for. */
    query: string;
}

export interface MessageSearch {
    hits: Hit[];
    /** waiting: asked, nothing to say yet; slow: still asking after a while; done: every machine answered. */
    state: "idle" | "waiting" | "slow" | "done";
    /** Machines that weren't searched (not connected, or they failed). */
    missed: string[];
    /** A machine stopped before every session was read. */
    partial: boolean;
}

const IDLE: MessageSearch = { hits: [], state: "idle", missed: [], partial: false };

/** Asks until an answer is whole or the rounds run out (gui/src/lib/search.ts searchRounds, without waiting on a Mac's servers). */
async function rounds(m: Machine, query: string, current: () => boolean, show: (hits: SessionSearchHit[], partial: boolean) => void) {
    for (let i = 1; i <= SEARCH_ROUNDS; i++) {
        const r = await m.call("sessions.search", { query, limit: MAX_HITS });
        if (!current() || r.stale) return;
        const again = r.partial && i < SEARCH_ROUNDS;
        // Its own sessions only: hits from a Mac's servers (`machine`) come from those servers.
        show(
            r.hits.filter((h) => h.machine === undefined),
            r.partial && !again,
        );
        if (!again) return;
    }
}

/** `active`: the search is open (the machines start reading what they search through). */
export function useMessageSearch(query: string, active: boolean): MessageSearch {
    const [result, setResult] = useState<MessageSearch>(IDLE);
    const asked = useRef(0);

    useEffect(() => {
        if (!active) return;
        for (const { machine } of machines.get()) if (machine.open) void machine.call("sessions.searchWarm", {}).catch(() => undefined);
    }, [active]);

    useEffect(() => {
        const q = query.trim();
        const mine = ++asked.current;
        const current = () => mine === asked.current;
        if (q.length < MIN_SEARCH || q.length > MAX_SEARCH) {
            setResult(IDLE);
            return;
        }
        // What was found for the last query stays until this one's answers come.
        setResult((now) => ({ ...now, state: "waiting" }));
        let slow = false;
        const slowTimer = setTimeout(() => {
            slow = true;
            if (current()) setResult((now) => (now.state === "waiting" ? { ...now, state: "slow" } : now));
        }, SLOW_MS);
        const wait = setTimeout(() => {
            const all = machines.get();
            const missed = all.filter((e) => !e.machine.open).map((e) => e.machine.name);
            const open = all.filter((e) => e.machine.open).map((e) => e.machine);
            const found = new Map<string, SessionSearchHit[]>();
            const partial = new Set<string>();
            let left = open.length;
            const show = () => {
                if (!current()) return;
                const hits = [...found]
                    .flatMap(([machineId, hs]) => hs.map((h) => ({ h, machineId })))
                    .sort((a, b) => b.h.at - a.h.at)
                    .slice(0, MAX_HITS);
                const seen = new Map<string, number>();
                setResult({
                    hits: hits.map(({ h, machineId }) => {
                        const at = `${machineId}\n${h.id}\n${h.seg}\n${h.index}`;
                        const nth = seen.get(at) ?? 0;
                        seen.set(at, nth + 1);
                        return { ...h, hit: true, key: `hit:${at}:${nth}`, sessionKey: keyOf(machineId, h.id), machineId, query: q };
                    }),
                    state: left === 0 ? "done" : slow ? "slow" : "waiting",
                    missed: [...missed],
                    partial: partial.size > 0,
                });
            };
            if (!open.length) return show();
            for (const m of open) {
                void rounds(m, q, current, (hits, part) => {
                    found.set(m.id, hits);
                    if (part) partial.add(m.id);
                    else partial.delete(m.id);
                    show();
                })
                    .catch(() => {
                        found.delete(m.id);
                        missed.push(m.name);
                    })
                    .finally(() => {
                        left--;
                        show();
                    });
            }
        }, TYPING_MS);
        return () => {
            clearTimeout(wait);
            clearTimeout(slowTimer);
        };
    }, [query]);

    return result;
}
