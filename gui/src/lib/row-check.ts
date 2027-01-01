// A session's row in the sidebar and the session open in the window are told how it's doing separately: the row
// with the lists (a server's by this computer's Cavvy, which watches it), the session over its own connection.
// Both carry the same status, so saying different things for long means one was left behind, and nothing fails
// when that happens. It's kept as a problem (lib/problems.ts) with what each hop holds, so the next time it happens
// says which one.
//
// Not part of what the window loads to start: it's loaded once the lists are in (state/app.ts refreshSessions), and
// watches from then on. It costs a timer while the two disagree, and asks the hops only if they still do after it.

import { createEffect, createMemo, createRoot, onCleanup } from "solid-js";
import { machine } from "./platform";
import { reportProblem } from "./problems";
import { far } from "../state/actions";
import { app, awayMachine, handleFor, rowOf, rpc, rpcFor } from "../state/app";

/** Being told takes under a second (a few on a slow link): different for this long, one of them was left behind. */
export const ROW_DISAGREES_MS = 10_000;

export interface RowFacts {
    row: string;
    session: string;
    /** How long they've disagreed, at least. */
    seconds: number;
    /** Where the session is. */
    on: "this computer" | "a server";
    /** Whether the row is that machine's (a row of another machine with the same id isn't updated by it). */
    rowIsThere?: boolean;
    /** What the session's own machine lists it as now; null: not listed there; undefined: it didn't answer. */
    there?: string | null;
    /** A server's session: what this computer's Cavvy holds for it and how its connection to the server stands. */
    held?: { status: string | null; link: string };
}

/** What's kept: what disagrees, then what each hop says. */
export function rowProblem(f: RowFacts): string {
    const lines = [`the row says ${f.row} while its session says ${f.session}`, `for ${f.seconds} s or more, on ${f.on}`];
    if (f.rowIsThere !== undefined) lines.push(`the row is that machine's: ${f.rowIsThere ? "yes" : "no"}`);
    lines.push(`that machine's own list says: ${f.there === undefined ? "no answer" : (f.there ?? "not listed")}`);
    if (f.held) lines.push(`this computer's Cavvy holds: ${f.held.status ?? "not listed"} (server ${f.held.link})`);
    return lines.join("\n");
}

const ASK_MS = 5000;
const asked = <T>(p: Promise<T>): Promise<T | undefined> => Promise.race([p.catch(() => undefined), new Promise<undefined>((r) => setTimeout(r, ASK_MS))]);

/**
 * What the row of the session on screen says and what the session says, while they differ. Not while the session's
 * own connection is down (what it last said isn't how it is), nor while this computer asks the user something for a
 * server's session: its row says "waiting" on purpose then, which the server doesn't know (lib/lent.ts).
 */
function differing(): { id: string; row: string; session: string } | undefined {
    const id = app.activeId;
    const h = handleFor(id);
    const session = h?.ready() ? h.view.state.status : undefined;
    // Nor while its row says its machine is away: its status says idle, not what it last was.
    // Nor while it leads a team at work: its row says running for all of them.
    const team = h?.view.state.orchestrate;
    const row = id && session && !(team?.role === "lead" && team.state === "working") && !far.asks?.(id) && !rowOf(id)?.away ? rowOf(id)?.status : undefined;
    return row && row !== session ? { id: id!, row, session: session! } : undefined;
}

/** Counts each time the session on screen and its row start or stop saying different things: what was found out about one time isn't about the next. */
let turn = 0;

/** The row of session `id` and the session have said different things for ROW_DISAGREES_MS: ask each hop what it holds, and keep it. */
async function rowDisagrees(id: string): Promise<void> {
    const was = differing();
    if (was?.id !== id) return;
    const mine = turn;
    const on = awayMachine(id) || undefined;
    // In a window on this computer, a row and a session say which machine they're on the same way.
    const here = machine === undefined;
    const rowIsThere = rowOf(id)?.machine === on;
    const [lists, overview] = await Promise.all([
        asked(Promise.all([rpcFor(id).call("sessions.list", { limit: 300 }), rpcFor(id).call("sessions.list", { limit: 300, archived: true })])),
        here && on ? asked(rpc.call("servers.overview", {})) : undefined,
    ]);
    // Asking took a moment: if they agreed meanwhile, what came back isn't about a row left behind.
    if (mine !== turn) return;
    const server = overview?.machines.find((m) => m.name === on);
    reportProblem(
        rowProblem({
            row: was.row,
            session: was.session,
            seconds: ROW_DISAGREES_MS / 1000,
            on: on || (!here && awayMachine(id) === undefined) ? "a server" : "this computer",
            ...(here ? { rowIsThere } : {}),
            there: lists && (lists.flat().find((s) => s.id === id)?.status ?? null),
            ...(server ? { held: { status: server.sessions.find((s) => s.id === id)?.status ?? null, link: server.state } } : {}),
        }),
        "Sidebar",
        id,
    );
}

createRoot(() => {
    /** The session on screen, while its row says something else than it does: whatever the two say, as long as it isn't the same. */
    const differs = createMemo(() => differing()?.id);
    createEffect(() => {
        const id = differs();
        turn++;
        if (!id) return;
        const timer = setTimeout(() => void rowDisagrees(id), ROW_DISAGREES_MS);
        onCleanup(() => clearTimeout(timer));
    });
});
