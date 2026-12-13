// A plan limit's card (gui/src/components/blocks/Notices.tsx LimitActions), drawn by the real component under a clock
// that ticks: how often it asks which accounts are signed in, and that what it offers stays as it was.
import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import * as solid from "../../gui/node_modules/solid-js/dist/solid.js";
import { all, component, node, renderer, text } from "../helpers/gui-render";
import { codeRuns, errorParts, isLatestLimitCard } from "../../gui/src/lib/notices";
import { limitAlternatives } from "../../gui/src/lib/limits";

const source = readFileSync(new URL("../../gui/src/components/blocks/Notices.tsx", import.meta.url), "utf8").replace(/^import [\s\S]*?;\n/gm, "");
const NOW = 1_800_000_000_000;
const HOUR = 3_600_000;
const account = (id: string, name: string, signedIn = true) => ({ id, name, folder: `/fake/${id}`, signedIn });
const ACCOUNTS = [account("default", "Default"), account("work", "Work")];
const settle = async () => { for (let i = 0; i < 6; i++) await Bun.sleep(0); };

/**
 * The card of a Codex limit on the default account, an hour from its reset. `replies`: what each accounts.list answers,
 * in turn (the last one from then on); a promise answers when it's settled. `listedAtFirst`: Codex's accounts as the
 * app lists them when the card is drawn; null, it has no providers yet (a window that has just loaded).
 */
function mount(card: { resetsAt?: number; provider?: string } = { resetsAt: NOW + HOUR }, replies: unknown[] = [ACCOUNTS], listedAtFirst: unknown[] | null = ACCOUNTS) {
    const provider = card.provider ?? "codex";
    const asks: unknown[] = [];
    const [now, setNow] = solid.createSignal(NOW);
    const [on, setOn] = solid.createSignal("default");
    const [latest, setLatest] = solid.createSignal(true);
    // The app's own list of the CLI's accounts (state/app.ts app.providers), as Settings changes it.
    const [listed, setListed] = solid.createSignal<unknown[] | null>(listedAtFirst);
    const LimitActions = component(source, "LimitActions", {
        now, limitAlternatives, app: { get providers() { const accounts = listed(); return accounts ? [{ id: "codex", agentCli: { accounts } }] : []; } }, reportError(e: unknown) { throw e; }, toast() {},
        rpc: { call: async (method: string, params: unknown) => (method === "accounts.list" ? (asks.push(params), replies[Math.min(asks.length, replies.length) - 1]) : null) },
    });
    const root = node("root");
    const props = {
        provider, accountId: "default", ...card,
        get latest() { return latest(); },
        get state() { return { id: "s", busy: false, accounts: { [provider]: on() }, model: { provider } }; },
    };
    const dispose = renderer.render(() => LimitActions(props), root);
    const offers = () => all(root).filter((n) => n.tag === "button").map((n) => text(n).trim());
    /** The shared clock's ticks (lib/clock.ts): one a second, `seconds` of them. */
    const tick = async (seconds: number) => { for (let i = 0; i < seconds; i++) { setNow((t: number) => t + 1000); await settle(); } };
    return { asks, offers, tick, setNow, setOn, setLatest, setListed, dispose };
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

test("an account added or signed in while the card is up is asked about once, and offered", async () => {
    const home = account("home", "Home", false);
    const m = mount({ resetsAt: NOW + HOUR }, [ACCOUNTS, [...ACCOUNTS, home], [...ACCOUNTS, { ...home, signedIn: true }]]);
    try {
        await m.tick(2);
        // Added in Settings, not signed in yet: asked, nothing more to offer.
        m.setListed([...ACCOUNTS, home]);
        await m.tick(2);
        expect(m.asks).toHaveLength(2);
        expect(m.offers()).toEqual(["Use Work account", "Continue after the limit resets"]);
        // Its sign-in ends.
        m.setListed([...ACCOUNTS, { ...home, signedIn: true }]);
        await m.tick(2);
        expect(m.asks).toHaveLength(3);
        expect(m.offers()).toEqual(["Use Work account", "Use Home account", "Continue after the limit resets"]);
        // The same list again (the app asked for it again): nothing changed, nothing asked.
        m.setListed([...ACCOUNTS, { ...home, signedIn: true }]);
        await m.tick(2);
        expect(m.asks).toHaveLength(3);
        // On a card with nothing to offer, a change asks nothing.
        m.setLatest(false);
        m.setListed(ACCOUNTS);
        await m.tick(2);
        expect(m.asks).toHaveLength(3);
    } finally { m.dispose(); }
});

test("in a window that has just loaded, the card asks once the app has the accounts, and once only", async () => {
    const slow = Promise.withResolvers<unknown>();
    const m = mount({ resetsAt: NOW + HOUR }, [slow.promise, [...ACCOUNTS, account("home", "Home")]], null);
    try {
        // The card is drawn before the app has its providers.
        await m.tick(2);
        expect(m.asks).toHaveLength(0);
        expect(m.offers()).toEqual(["Continue after the limit resets"]);
        m.setListed(ACCOUNTS);
        await m.tick(2);
        slow.resolve(ACCOUNTS);
        await settle();
        expect(m.asks).toHaveLength(1);
        expect(m.offers()).toEqual(["Use Work account", "Continue after the limit resets"]);
        // A change after that is asked about.
        m.setListed([...ACCOUNTS, account("home", "Home")]);
        await m.tick(2);
        expect(m.asks).toHaveLength(2);
        expect(m.offers()).toEqual(["Use Work account", "Use Home account", "Continue after the limit resets"]);
    } finally { m.dispose(); }
});

test("a named instance's card asks again when its CLI's accounts change", async () => {
    const m = mount({ resetsAt: NOW + HOUR, provider: "codex@work" }, [ACCOUNTS, [...ACCOUNTS, account("home", "Home")]]);
    try {
        await m.tick(2);
        expect(m.asks).toEqual([{ provider: "codex@work", refresh: true }]);
        m.setListed([...ACCOUNTS, account("home", "Home")]);
        await m.tick(2);
        expect(m.asks).toHaveLength(2);
        expect(m.offers()).toEqual(["Use Work account", "Use Home account", "Continue after the limit resets"]);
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

test("an error shows and copies its title, diagnostic and details and reports a failed copy", async () => {
    const copied: string[] = [];
    const block = {
        id: "a", t: "notice", level: "error", title: "Build failed", text: "The compiler stopped.",
        details: ["File missing", "Check the path"], link: "https://example.com/help",
    };
    const ErrorCard = component(source, "ErrorCard", {
        codeRuns, errorParts, isLatestLimitCard, AlertCircle: () => null, Copy: () => null, ExternalLink: () => null,
        copyText: async (value: string) => { copied.push(value); return copied.length > 1; },
    });
    const root = node("root");
    const dispose = renderer.render(() => ErrorCard({ block }), root);
    try {
        const message = "Build failed\nThe compiler stopped.\nFile missing\nCheck the path";
        for (const line of message.split("\n")) expect(text(root)).toContain(line);
        expect(all(root).find((n) => n.tag === "a")?.props.href).toBe(block.link);
        const button = all(root).find((n) => n.tag === "button")!;
        await button.props.onClick();
        expect(text(button)).toContain("Couldn't copy");
        await button.props.onClick();
        expect(text(button)).toContain("Copied");
        expect(copied).toEqual([message, message]);
    } finally {
        dispose();
    }
});
