import type { SessionFindMatch, Turn } from "@shared/protocol";
import { turnAt } from "../../../src/transcript/position";
import { fillGap, handleVersion, loadEarlier, loadTurn, rpc, type SessionHandle } from "./app";
import type { FindSource } from "./conversation-find";

// A screenful from the match. Also pass count so older servers do not start
// 40 turns back and cut off a match near the start of the loaded window.
const PAGE = 12;
type Position = { seg: number; index: number };
const page = (h: SessionHandle, { seg, index }: Position) => loadEarlier(h, { through: { seg, index }, count: PAGE, upTo: PAGE });

/** Find and a message picked in Search use the same pages on both clients.
 * Loading those pages can leave a gap between the match and the latest turns. */
export function sessionFind(handle: () => SessionHandle | undefined) {
    const turns = () => handle()?.view.turns ?? [];
    const generation = () => { handleVersion(); return handle()?.turnGeneration ?? 0; };
    const earlier = () => handle()?.view.earlier ?? 0;
    const gap = () => {
        const after = handle()?.view.gap?.after;
        if (!after) return;
        const list = turns(), i = list.findIndex((t) => t.id === after);
        const before = i >= 0 ? list[i + 1]?.id : undefined;
        return before ? { after, before } : undefined;
    };
    const elsewhere: FindSource["elsewhere"] = async (query, before, folded, gap) => {
        const h = handle();
        if (!h) return [];
        const r = await rpc.call("session.find", { id: h.id, query, before, ...(folded.length ? { turns: folded } : {}), ...(gap ? { gap } : {}) });
        return r.matches;
    };

    let jump = 0;
    function target(pos: Position, land: (turn?: Turn) => void) {
        const h = handle();
        if (!h) return;
        const mine = ++jump;
        const locate = () => turnAt(turns(), pos);
        const found = locate();
        // The last one before a gap might be the target, or it might be in the gap.
        if (h.view.gap ? found && found.id !== h.view.gap.after : found || !earlier()) return land(found);
        void page(h, pos).then((ok) => {
            if (jump === mine && handle() === h) land(ok ? locate() : undefined);
        });
    }

    function bring(m: SessionFindMatch, show: (turn: Turn) => void, selected: () => boolean = () => true) {
        const h = handle();
        if (!h) return;
        const get = () => h.view.turns.find((t) => t.id === m.turnId);
        const current = get();
        if (current && !current.folded) return show(current);
        void (async () => {
            if (!current) {
                if (m.pos) await page(h, m.pos);
                else if (m.gap) {
                    // Without a position, follow the gap a page at a time.
                    while (!get() && h.view.gap && handle() === h && selected()) {
                        const after = h.view.gap.after;
                        if (await fillGap(h) !== true || h.view.gap?.after === after) return;
                    }
                } else await loadEarlier(h, { all: true });
            }
            if (handle() !== h || !selected()) return;
            // An earlier page may itself have arrived folded.
            if (get()?.folded) await loadTurn(h, m.turnId);
            const t = get();
            if (t && handle() === h && selected()) show(t);
        })();
    }
    const ready = () => !!handle()?.ready();
    return { turns, generation, ready, earlier, gap, elsewhere, target, bring };
}
