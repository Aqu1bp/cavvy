// What a plan limit's card offers (gui/src/components/blocks/Notices.tsx LimitActions), drawn by the real component:
// another account, continuing after the reset or not, and when the card offers nothing.
import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import * as solid from "../gui/node_modules/solid-js/dist/solid.js";
import * as protocol from "../src/server/protocol";
import { all, component, renderer, text, type Node } from "./helpers/gui-slots";
import { libImports } from "./helpers/gui-imports";

const file = new URL("../gui/src/components/blocks/Notices.tsx", import.meta.url);
const source = readFileSync(file, "utf8").replace(/^import [\s\S]*?;\n/gm, "");
const libs = await libImports(file, ["../../lib/platform", "../../lib/clock"]);
const NOW = 1_800_000_000_000;
const ACCOUNTS = [
    { id: "default", name: "Default", folder: "/a", signedIn: true },
    { id: "work", name: "Work", folder: "/b", signedIn: true },
    { id: "old", name: "Old", folder: "/c", signedIn: false },
    { id: "home", name: "Home", folder: "/d", signedIn: true },
];

/** `accounts`: what accounts.list answers. */
function mount(props: Record<string, unknown>, accounts = ACCOUNTS) {
    const calls: unknown[][] = [], toasts: unknown[][] = [];
    const icon = () => ({ tag: "icon", props: {}, children: [] });
    const LimitActions = component(source, "LimitActions", {
        ...protocol, ...libs, now: () => NOW, app: { providers: [{ id: "codex", agentCli: { accounts: ACCOUNTS } }] }, handleFor: () => undefined, findReveal() {}, copyText: async () => true, openExternal() {},
        reportError(e: unknown) { throw e; }, toast: (...a: unknown[]) => void toasts.push(a),
        rpc: { call: async (method: string, params: unknown) => (calls.push([method, params]), method === "accounts.list" ? accounts : null) },
        ProviderIcon: icon, AlertCircle: icon, AlertTriangle: icon, BellRing: icon, ChevronRight: icon, CircleStop: icon, ExternalLink: icon, Hourglass: icon, Info: icon,
    });
    const root: Node = { tag: "root", props: {}, children: [] };
    let dispose!: () => void;
    solid.createRoot((d: () => void) => { dispose = d; renderer.insert(root, () => LimitActions(props)); });
    const buttons = () => all(root).filter((n) => n.tag === "button").map((n) => ({ text: text(n).trim(), disabled: n.props.disabled, title: n.props.title, click: n.props.onClick }));
    return { root, calls, toasts, buttons, dispose };
}
const settle = async () => { for (let i = 0; i < 6; i++) await Bun.sleep(0); };
const state = (o: object = {}) => ({ id: "s", busy: false, accounts: { codex: "default" }, model: { provider: "codex" }, ...o });
const card = { provider: "codex", accountId: "default", resetsAt: NOW + 3_600_000, latest: true };
const said = (m: ReturnType<typeof mount>) => m.buttons().map((b) => `${b.text}${b.disabled ? " (disabled)" : ""} — ${b.title}`);

test("pinned: the latest card, on the account that's out, before its reset: other signed-in accounts, and continuing after the reset", async () => {
    const m = mount({ ...card, state: state() });
    try {
        await settle();
        expect(m.calls).toEqual([["accounts.list", { provider: "codex", refresh: true }]]);
        expect(said(m)).toEqual([
            "Use Work account — Starts a new CLI thread with this conversation; send your message again",
            "Use Home account — Starts a new CLI thread with this conversation; send your message again",
            "Continue after the limit resets — Pick up where it left off once the limit resets",
        ]);
        m.buttons()[0]!.click(); await settle();
        m.buttons()[2]!.click(); await settle();
        expect(m.calls.slice(1)).toEqual([["session.setAccount", { id: "s", provider: "codex", accountId: "work" }], ["session.resumeAfterLimit", { id: "s" }]]);
        expect(m.toasts).toEqual([["Account switched. Send your message again.", "info"]]);
    } finally { m.dispose(); }
});

test("pinned: a switch waits for the reply, not for an idle compaction; a waiting resume can be called off from any card", async () => {
    // Not drawn here: a card whose row first appears when the accounts arrive (this fixture's renderer doesn't settle on it).
    const cases: [string, Record<string, unknown>, string[], typeof ACCOUNTS?][] = [
        ["busy", { state: state({ busy: true }) }, ["Use Work account (disabled)", "Use Home account (disabled)", "Continue after the limit resets"]],
        ["idle compaction", { state: state({ busy: true, activity: { label: "Compacting while idle", since: 0, idle: true } }) }, ["Use Work account", "Use Home account", "Continue after the limit resets"]],
        ["waiting to continue", { state: state(), resume: "r1" }, ["Use Work account", "Use Home account", "Don't continue"]],
        ["no reset known, waiting to continue", { state: state(), resetsAt: undefined, resume: "r1" }, ["Use Work account", "Use Home account", "Don't continue"]],
        ["no reset known, no other account", { state: state(), resetsAt: undefined }, [], ACCOUNTS.slice(0, 1)],
        ["past its reset", { state: state(), resetsAt: NOW - 1 }, []],
        ["past its reset, waiting to continue", { state: state(), resetsAt: NOW - 1, resume: "r1" }, ["Don't continue"]],
        ["not the latest", { state: state(), latest: false }, []],
        ["another account now", { state: state({ accounts: { codex: "work" } }) }, []],
        ["another CLI now", { state: state({ model: { provider: "claude-code" } }) }, []],
        ["the default account", { state: state({ accounts: {} }) }, ["Use Work account", "Use Home account", "Continue after the limit resets"]],
        ["no session", { state: undefined }, []],
    ];
    const seen: [string, string[]][] = [];
    for (const [name, o, , accounts] of cases) {
        const m = mount({ ...card, ...o }, accounts);
        try {
            await settle();
            seen.push([name, said(m).map((s) => s.replace(/ — .*$/, ""))]);
            if (o.resume) {
                m.buttons().at(-1)!.click(); await settle();
                expect(m.calls.at(-1)).toEqual(["session.schedule", { id: "s", scheduleId: "r1", action: "delete" }]);
                expect(m.buttons().at(-1)!.title).toBe("Wait for your next message instead");
            }
        } finally { m.dispose(); }
    }
    expect(seen).toEqual(cases.map(([name, , want]) => [name, want]));
});
