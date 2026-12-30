// A long session read with "Show earlier", opened again: on a reconnect, a reload, and after the window let it go (and
// the server read it in anew: its turn ids numbered anew, an old one another turn's). Each time it comes with its last
// turns, as fit its first screens, not every turn the window had: the place read comes back with them (loadEarlierTo).
import assert from "node:assert/strict";
import { createRoot } from "../../gui/node_modules/solid-js/dist/solid.js";
import { createConversationFind } from "../../gui/src/state/conversation-find";
import { Socket } from "../helpers/gui-socket";

Object.assign(globalThis, {
    window: new EventTarget(),
    document: Object.assign(new EventTarget(), { hidden: false, visibilityState: "visible", documentElement: { dataset: {}, style: { setProperty() {} } } }),
});

/** Each session's turn count on the server. */
const sessions = new Map<string, number>([["long", 130]]);
/**
 * How far the server's turn ids are moved on from each turn's number: live, ids went to notices and prompts in between
 * too; read in anew, those don't take any.
 */
let numbering = 2;
const turnsOf = (id: string) => Array.from({ length: sessions.get(id) ?? 0 }, (_, i) => ({ id: `${id}-${i + numbering}`, status: "done", blocks: [], prompt: { text: `prompt ${i}` }, pos: { seg: 0, index: 2 * i }, startedAt: 1000 + i }));
/** What each session.open, and each session.turns, asked for. */
const opens: { id: string; last?: number; budget?: number; fold?: boolean; historyCounts?: boolean }[] = [];
const pages: Record<string, unknown>[] = [];
let server: ServerSocket | undefined;

class ServerSocket extends Socket {
    send(raw: string) {
        super.send(raw);
        server = this;
        const { id, method, params } = JSON.parse(raw);
        const reply = (result: unknown) => queueMicrotask(() => this.message({ id, result }));
        if (method === "session.open") {
            opens.push({ id: params.id, last: params.last, budget: params.budget, fold: params.fold, historyCounts: params.historyCounts });
            const all = turnsOf(params.id);
            const from = Math.max(0, all.length - (params.last ?? all.length));
            reply({ seq: 0, state: { id: params.id, cwd: "/project", busy: false, interactions: [] }, turns: all.slice(from), agents: [], ...(from ? { earlier: from } : {}) });
        } else if (method === "session.find") {
            const all = turnsOf(params.id);
            const before = all.findIndex((t) => t.id === params.before);
            reply({ matches: params.query === "prompt" ? all.slice(0, before).map((t) => ({ turnId: t.id, part: "prompt", pos: t.pos, n: 0 })) : [] });
        } else if (method === "session.turns") {
            pages.push(params);
            const all = turnsOf(params.id);
            const at = all.findIndex((t) => t.id === params.before);
            // A gap's next page, after the turn `after` (Runtime.turnsBefore).
            if (params.after) {
                const start = all.findIndex((t) => t.id === params.after) + 1;
                const end = Math.min(at, start + (params.count ?? 40));
                return reply({ turns: all.slice(start, end), earlier: start, skipped: at - end, seq: 0 });
            }
            let from = params.all ? 0 : Math.max(0, at - (params.count ?? 40));
            // Back to the turn holding that message, as the server does (Runtime.turnsBefore).
            if (params.through) {
                const holder = all.findLastIndex((t, i) => i < at && !placeBefore(params.through, t.pos));
                if (holder >= 0) from = Math.min(from, holder);
            }
            // A page from there, not every turn down to those it has (upTo): the rest skipped.
            const end = params.upTo && !params.all ? Math.min(at, from + params.upTo) : at;
            reply({ turns: all.slice(from, end), earlier: from, seq: 0, ...(end < at ? { skipped: at - end } : {}) });
        } else if (method === "hello" || method === "settings.get") reply({});
        else if (method === "session.close" || method === "session.shown") reply(null);
        else if (method === "sessions.lists") reply({ sessions: [], archived: [], seq: 0 });
        else reply([]);
    }
}
globalThis.WebSocket = ServerSocket as unknown as typeof WebSocket;
const settle = async () => { for (let i = 0; i < 20; i++) await new Promise<void>((r) => setImmediate(r)); };

const { start, rpc, openSession, loadEarlier, loadEarlierTo, handleFor, fillGap, forgetEarlier, OPEN_TURNS, OPEN_BYTES } = await import("../../gui/src/state/app");
const { keyedTurn, turnKey } = await import("../../gui/src/lib/transcript-scroll");
const { placeBefore } = await import("../../src/transcript/position");
const { sessionFind } = await import("../../gui/src/state/find-session");
Object.assign(rpc, { credentials: async () => ({ url: "ws://test", token: "test" }) });
const lastOpen = () => opens.filter((o) => o.id === "long").at(-1)!;
try {
    start();
    await settle();
    Socket.instances.at(-1)!.open();
    await settle();

    // Opened: its last 100 turns. Read back to its first with "Show earlier".
    const h = await openSession("long");
    assert.equal(lastOpen().last, 100);
    assert.equal(h.view.turns.length, 100);
    assert.equal(h.view.earlier, 30);
    assert.ok(await loadEarlier(h, { count: 40 }));
    assert.equal(h.view.turns.length, 130);
    assert.equal(h.view.earlier, 0);

    // A runtime can reuse the old turn id for another prompt. Find must
    // keep the actual match and move on from it after reconnecting.
    let revealed: string | undefined, end!: () => void;
    const found = createRoot((dispose: () => void) => {
        end = dispose;
        return createConversationFind({
            ...sessionFind(() => h), query: () => "prompt", anchor: () => undefined,
            clearAnchor() {}, reveal(m) { revealed = m?.turnId; },
        });
    });
    found.step(-79);
    const selectedPrompt = () => h.view.turns.find((t) => t.id === found.matches()[found.cur()]?.turnId)?.prompt?.text;
    assert.equal(selectedPrompt(), "prompt 50");
    numbering = 0;

    // The connection drops and comes back: the session comes again with its last turns, as fit its first screens, not
    // the 130 the window had (after Find had them all, that was the whole session again on each reconnect).
    Socket.instances.at(-1)!.close();
    rpc.reconnectNow();
    await settle();
    Socket.instances.at(-1)!.open();
    await settle();
    assert.equal(opens.filter((o) => o.id === "long").length, 2, "opened again on the reconnect");
    assert.deepEqual(lastOpen(), { id: "long", last: OPEN_TURNS, budget: OPEN_BYTES, fold: true, historyCounts: true });
    assert.equal(h.view.turns.length, 100);
    assert.equal(h.view.earlier, 30);

    assert.equal(selectedPrompt(), "prompt 50", "a reused id is a different match");
    assert.equal(revealed, "long-50");
    found.step(1);
    assert.equal(selectedPrompt(), "prompt 51");
    found.step(-36);
    assert.equal(revealed, "long-15");
    numbering = 2;

    // Reloaded by the server (a failed delete closed it): the same.
    server!.message({ event: { type: "session.reload", sessionId: "long" } });
    await settle();
    assert.equal(opens.filter((o) => o.id === "long").length, 3);
    assert.equal(revealed, "long-17", "the earlier match returns under its new id");
    assert.equal(found.cur(), 15);
    end();
    assert.deepEqual(lastOpen(), { id: "long", last: OPEN_TURNS, budget: OPEN_BYTES, fold: true, historyCounts: true });

    // Read back up to its first again ("Show earlier"), and the place read is up there.
    assert.ok(await loadEarlier(h, { count: 40 }));
    assert.equal(h.view.turns.length, 130);
    // Eight other sessions opened since: the window lets it go. Three turns come meanwhile.
    const read = turnKey(h.view.turns, 1);
    h.lastUsed = 0;
    for (let i = 0; i < 8; i++) {
        sessions.set(`other-${i}`, 3);
        await openSession(`other-${i}`);
    }
    await settle();
    assert.equal(handleFor("long"), undefined, "let go of");
    // The server let it go too, and reads it in anew: its turns are numbered from 0.
    sessions.set("long", 133);
    numbering = 0;
    const again = await openSession("long");
    assert.deepEqual(lastOpen(), { id: "long", last: OPEN_TURNS, budget: OPEN_BYTES, fold: true, historyCounts: true });
    assert.equal(again.view.turns.length, 100);
    // The place read was in a turn the new ones pushed out: brought back first, in one request, and no more than it.
    assert.equal(keyedTurn(again.view.turns, read), undefined);
    // Its old id may be another turn's now: one here with it isn't taken for it.
    assert.notEqual(again.view.turns.find((t) => t.id === read.id)?.prompt?.text, "prompt 1");
    pages.length = 0;
    const first = again.view.turns[0]!.id;
    assert.ok(await loadEarlierTo(again, read));
    // (Its work folded, as it opened: what only an opened row shows comes as it's shown.)
    assert.deepEqual(pages, [{ id: "long", before: first, through: { seg: 0, index: 2 }, count: 1, upTo: 40, fold: true }]);
    assert.equal(keyedTurn(again.view.turns, read)?.prompt?.text, "prompt 1");
    assert.equal(again.view.turns[0]!.prompt?.text, "prompt 1");
    // Here already: nothing asked.
    assert.equal(loadEarlierTo(again, read), undefined);
    // One that isn't there at all, from a place among these turns: nothing asked. From further back: one request, no loop.
    assert.equal(loadEarlierTo(again, { ...read, pos: { seg: 0, index: 9 }, near: { seg: 0, index: 9 } }), undefined);
    pages.length = 0;
    assert.equal(await loadEarlierTo(again, { ...read, pos: { seg: 0, index: 1 }, near: { seg: 0, index: 1 } }), true);
    assert.equal(pages.length, 1);
    assert.equal(keyedTurn(again.view.turns, { ...read, pos: { seg: 0, index: 1 } }), undefined);

    // A jump to a turn far up: a page from it, the rest a gap the window fills a page at a time, not every turn down
    // to those it has.
    sessions.set("deep", 1000);
    const deep = await openSession("deep");
    assert.equal(deep.view.turns.length, 100);
    pages.length = 0;
    assert.ok(await loadEarlier(deep, { through: { seg: 0, index: 20 }, upTo: 12 }));
    assert.equal(deep.view.turns.length, 112);
    assert.equal(deep.view.turns[0]!.prompt?.text, "prompt 10");
    assert.equal(deep.view.earlier, 10);
    assert.deepEqual(deep.view.gap, { after: deep.view.turns[11]!.id, count: 878 });
    let put = 0;
    assert.ok(await fillGap(deep, 40, (n) => (put = n)));
    assert.equal(put, 40);
    assert.equal(deep.view.turns.length, 152);
    assert.equal(deep.view.turns[12]!.prompt?.text, "prompt 22");
    assert.deepEqual(deep.view.gap, { after: deep.view.turns[51]!.id, count: 838 });
    // Back at the end, the page and the gap are earlier turns again: what's kept is the end.
    forgetEarlier(deep, 100);
    assert.equal(deep.view.turns.length, 100);
    assert.equal(deep.view.turns[0]!.prompt?.text, "prompt 900");
    assert.equal(deep.view.earlier, 900);
    assert.equal(deep.view.gap, undefined);

    // The fixture server deliberately implements the older default page of
    // 40. A capped request must still include the result just above us.
    const find = sessionFind(() => deep);
    pages.length = 0;
    let shown: string | undefined;
    find.target({ seg: 0, index: 1798 }, (t) => { shown = t?.prompt?.text; });
    await settle();
    assert.equal(shown, "prompt 899");
    assert.equal(pages[0]!.count, 12);
    assert.equal(pages[0]!.upTo, 12);
    const show = (i: number) => find.bring({
        turnId: turnsOf("deep")[i]!.id, part: "prompt", n: 0, pos: { seg: 0, index: i * 2 },
    }, (t) => { shown = t.prompt?.text; });
    show(55);
    await settle();
    assert.equal(shown, "prompt 55");
    assert.ok(find.gap());
    show(750);
    await settle();
    assert.equal(shown, "prompt 750", "a match more than one page into a gap");
    assert.equal(pages.length, 3);
    shown = undefined;
    show(750);
    assert.equal(shown, "prompt 750");
    assert.equal(pages.length, 3, "no request for an already loaded match");

    // An older result can lack a position. Walk the gap until the right
    // page arrives, stopping if the reader selects another result.
    const inGap = { turnId: turnsOf("deep")[855]!.id, part: "prompt", n: 0, gap: true as const };
    let selected = true;
    find.bring(inGap, () => assert.fail("stale navigation"), () => selected);
    selected = false;
    await settle();
    assert.equal(pages.length, 4, "no further pages after cancelling");
    find.bring(inGap, (t) => { shown = t.prompt?.text; });
    await settle();
    assert.equal(shown, "prompt 855");
    assert.equal(pages.length, 6);
} finally {
    rpc.close();
}
process.exit(0);
