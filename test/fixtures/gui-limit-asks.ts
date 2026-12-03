// A plan limit's card (gui/src/components/blocks/Notices.tsx LimitActions), drawn by the real component under a clock
// that ticks: how often it asks which accounts are signed in, and that what it offers stays as it was.
import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import * as solid from "../../gui/node_modules/solid-js/dist/solid.js";
import { all, component, node, renderer, text } from "../helpers/gui-render";
import { limitAlternatives } from "../../gui/src/lib/limits";

const source = readFileSync(new URL("../../gui/src/components/blocks/Notices.tsx", import.meta.url), "utf8").replace(/^import [\s\S]*?;\n/gm, "");
const NOW = 1_800_000_000_000;
const HOUR = 3_600_000;
const account = (id: string, name: string, signedIn = true) => ({ id, name, folder: `/fake/${id}`, signedIn });
const ACCOUNTS = [account("default", "Default"), account("work", "Work")];
const settle = async () => { for (let i = 0; i < 6; i++) await Bun.sleep(0); };

/** The card of a Codex limit on the default account, an hour from its reset. `replies`: what each accounts.list answers, in turn (the last one from then on); a promise answers when it's settled. */
function mount(card: { resetsAt?: number } = { resetsAt: NOW + HOUR }, replies: unknown[] = [ACCOUNTS]) {
    const asks: unknown[] = [];
    const [now, setNow] = solid.createSignal(NOW);
    const [on, setOn] = solid.createSignal("default");
    const [latest, setLatest] = solid.createSignal(true);
    const LimitActions = component(source, "LimitActions", {
        now, limitAlternatives, app: { providers: [] }, reportError(e: unknown) { throw e; }, toast() {},
        rpc: { call: async (method: string, params: unknown) => (method === "accounts.list" ? (asks.push(params), replies[Math.min(asks.length, replies.length) - 1]) : null) },
    });
    const root = node("root");
    const props = {
        provider: "codex", accountId: "default", ...card,
        get latest() { return latest(); },
        get state() { return { id: "s", busy: false, accounts: { codex: on() }, model: { provider: "codex" } }; },
    };
    const dispose = renderer.render(() => LimitActions(props), root);
    const offers = () => all(root).filter((n) => n.tag === "button").map((n) => text(n).trim());
    /** The shared clock's ticks (lib/clock.ts): one a second, `seconds` of them. */
    const tick = async (seconds: number) => { for (let i = 0; i < seconds; i++) { setNow((t: number) => t + 1000); await settle(); } };
    return { asks, offers, tick, setNow, setOn, setLatest, dispose };
}

test("the card asks once when it's drawn, not again on each tick of the clock", async () => {
    const m = mount();
    try {
        await settle();
        expect(m.asks).toEqual([{ provider: "codex", refresh: true }]);
        expect(m.offers()).toEqual(["Use Work account", "Continue after the limit resets"]);
        await m.tick(5);
        expect(m.asks).toHaveLength(1);
        expect(m.offers()).toEqual(["Use Work account", "Continue after the limit resets"]);
    } finally { m.dispose(); }
});

test("an answer that takes longer than a tick still fills the card", async () => {
    const slow = Promise.withResolvers<unknown>();
    // Only the first ask is answered: asked again at a tick, the card would drop that answer and wait for the next.
    const m = mount({ resetsAt: NOW + HOUR }, [slow.promise, new Promise(() => {})]);
    try {
        await m.tick(3);
        expect(m.offers()).toEqual(["Continue after the limit resets"]);
        slow.resolve(ACCOUNTS);
        await settle();
        expect(m.offers()).toEqual(["Use Work account", "Continue after the limit resets"]);
    } finally { m.dispose(); }
});

test("it asks again each time it has something to offer again, and offers what that answer says", async () => {
    const m = mount({ resetsAt: NOW + HOUR }, [ACCOUNTS, [...ACCOUNTS, account("home", "Home")], [account("default", "Default"), account("work", "Work", false)]]);
    try {
        await m.tick(2);
        expect(m.asks).toHaveLength(1);
        // The session moves to another account: nothing to offer, nothing asked.
        m.setOn("work");
        await m.tick(2);
        expect(m.offers()).toEqual([]);
        expect(m.asks).toHaveLength(1);
        // Back on the account that's out.
        m.setOn("default");
        await m.tick(2);
        expect(m.asks).toHaveLength(2);
        expect(m.offers()).toEqual(["Use Work account", "Use Home account", "Continue after the limit resets"]);
        // A later limit's card takes over, then this one is the latest again.
        m.setLatest(false);
        await m.tick(2);
        expect(m.offers()).toEqual([]);
        m.setLatest(true);
        await m.tick(2);
        expect(m.asks).toHaveLength(3);
        expect(m.offers()).toEqual(["Continue after the limit resets"]);
    } finally { m.dispose(); }
});

test("past its reset the card offers nothing and asks nothing more", async () => {
    const m = mount({ resetsAt: NOW + 3000 });
    try {
        await m.tick(2);
        expect(m.offers()).toEqual(["Use Work account", "Continue after the limit resets"]);
        await m.tick(3);
        expect(m.offers()).toEqual([]);
        expect(m.asks).toHaveLength(1);
    } finally { m.dispose(); }
});

test("a limit with no reset time asks once too", async () => {
    const m = mount({});
    try {
        await m.tick(3);
        expect(m.asks).toHaveLength(1);
        expect(m.offers()).toEqual(["Use Work account"]);
    } finally { m.dispose(); }
});
