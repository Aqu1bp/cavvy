// The work of a turn, opened in a panel over the conversation: its steps, and one of them with what came of it (a command
// and its output, an edit, a thought).

import { createEffect, createMemo, createSignal, on, untrack } from "solid-js";
import type { AgentRun, Block, Turn } from "@shared/protocol";
import { groupBlocks } from "../../../../gui/src/lib/activity";
import { turnItems, workLog } from "../../../../gui/src/lib/turn-layout";
import { unfinishedThought, workedLabel, workSegments } from "../../../../gui/src/lib/live-line";
import { handleFor, loadTurn } from "../../../../gui/src/state/app";
import { itemRows, opened, runRows, workRows, type Where } from "../rows";
import { view } from "../view";

function where(session: string, blocks: readonly Block[], agent?: AgentRun): Where | undefined {
    const v = handleFor(session)?.view;
    if (!v) return undefined;
    const end = agent ? agent.status === "running" && unfinishedThought(agent.blocks?.at(-1))
        : v.state.busy && unfinishedThought(v.turns.at(-1)?.blocks.at(-1));
    const thinking = end && blocks.some((b) => b.id === end.id) ? end.id : undefined;
    return { session, state: v.state, agents: v.agents, thinking, flat: true };
}

/** A turn long past comes with what its steps show left out: asked for. Whether it's still waited for. */
function whole(session: string, folded: () => string | undefined): { loading: () => boolean; failed: () => boolean } {
    const [failed, setFailed] = createSignal(false);
    createEffect(on(folded, (id) => id && void loadTurn(handleFor(session), id).then(() => setFailed(untrack(folded) === id))));
    return { loading: () => Boolean(folded()) && !failed(), failed: () => Boolean(folded()) && failed() };
}

view<{ session: string; ids: string[] }>("step", ({ session, ids }) => {
    // A turn put away while it's read (a compaction, a long session) leaves what was there.
    const selected = createMemo<{ blocks: Block[]; agent?: AgentRun; folded?: string }>((had) => {
        const v = handleFor(session)?.view;
        const turn = v?.turns.find((t) => t.blocks.some((b) => b.id === ids[0]));
        const agent = turn ? undefined : v?.agents.find((a) => a.blocks?.some((b) => b.id === ids[0]));
        const list = turn?.blocks ?? agent?.blocks;
        if (!list) return { blocks: had.blocks };
        return { agent, blocks: ids.flatMap((id) => list.find((b) => b.id === id) ?? []), folded: turn?.folded ? turn.id : undefined };
    }, { blocks: [] });
    const folded = createMemo(() => selected().folded);
    const { loading } = whole(session, folded);
    return () => {
        const { blocks, agent } = selected();
        const [first, ...also] = blocks;
        const w = where(session, blocks, agent);
        const row = w && first && opened(w, first, also);
        if (!row || !folded()) return row ?? null;
        return { ...row, parts: loading() ? [] : [{ k: "part", id: "failed", p: "note", text: "Couldn't load this step." }], loading: loading() || undefined };
    };
});

/** A turn's whole work, or one run of it (`run`, its row's id); a sub-agent's run, by `agent`. */
view<{ session: string; turn?: string; agent?: string; run?: string }>("worked", ({ session, turn: id, agent, run }) => {
    const turn = createMemo<Turn | undefined>((had) => handleFor(session)?.view.turns.find((t) => t.id === id) ?? had);
    const runAgent = createMemo(() => agent ? handleFor(session)?.view.agents.find((a) => a.id === agent) : undefined);
    const blocks = createMemo<Block[]>((had) => (agent ? runAgent()?.blocks : turn()?.blocks) ?? had, []);
    const { loading, failed } = whole(session, () => (turn()?.folded ? id : undefined));
    const segs = createMemo(() => {
        const t = turn();
        return workSegments(agent || !t ? groupBlocks(blocks()) : turnItems(t, t.id === handleFor(session)?.view.turns.at(-1)?.id));
    });
    return () => {
        const w = where(session, blocks(), runAgent());
        if (!w) return null;
        const all = segs();
        if (run) {
            for (const s of all) {
                if (s.kind !== "work") continue;
                const head = runRows(w, s.items)[0];
                if (head?.id === run) return { title: head.title, rows: workRows(w, s.items) };
            }
            return null;
        }
        const t = turn();
        if (!t) return null;
        return { title: workedLabel(t.startedAt, t.endedAt) ?? "Work log", loading: loading() || undefined, failed: failed() ? "Couldn't load all of it." : undefined, rows: workLog(all).inside.flatMap((i) => {
            const s = all[i]!;
            return s.kind === "work" ? workRows(w, s.items) : itemRows(w, s.item);
        }) };
    };
});
