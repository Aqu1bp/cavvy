// The same terminal sessions as in the window, with SwiftTerm drawing the output and acknowledging it on the phone.

import { batch, createMemo, createSignal, onCleanup, type Accessor, type Setter } from "solid-js";
import { SCRIPT_ICONS, type ScriptIcon, type TerminalLogin } from "@shared/protocol";
import { TerminalSession, type FirstShell } from "../../../../gui/src/lib/terminal-session";
import { basename } from "../../../../gui/src/lib/format";
import { RpcError, type Rpc } from "../../../../gui/src/lib/rpc";
import { MAX_TABS, loadTabs, restoreTabs, saveTabs, TerminalClosures, type SavedTab } from "../../../../gui/src/lib/terminal";
import { app, connOn, handleFor, homeOn, linkFor, machineLink, machineOf, reportError, toast } from "../../../../gui/src/state/app";
import { setSettingsTab, terminalActions, type SetupRun } from "../../../../gui/src/state/ui";
import { projectScripts } from "../../../../gui/src/state/project-scripts";
import { SCRIPT_LABEL, scriptForm } from "../../../../gui/src/state/script-form";
import { act, formActions } from "../act";
import { cutOff, machineOfKey } from "../hub";
import { toJson } from "../json";
import { openPrinted } from "../links";
import { signInPage } from "../sign-in-page";
import { openingError, page, type PageRow } from "../page";
import { short } from "../paths";
import { view } from "../view";
import { nameOn } from "./sessions";

type NewTab = Pick<SavedTab, "cwd" | "script" | "login"> & FirstShell;

function shell(at: Machine, tab: SavedTab, first?: FirstShell) {
    const link = at.link!;
    const restored = !first;
    const print = (data: string, epoch: number, reset: boolean, replay: boolean) => {
        native.emit(`term:${tab.id}`, toJson({ data, n: data.length, epoch, reset: reset || undefined, replay: replay || undefined }));
    };
    // A CLI opens its own sign-in page on a Mac. Here look for it only in live login output.
    let printed: string | undefined = !restored && tab.login && !tab.login.install ? "" : undefined;
    return new TerminalSession(tab, restored, {
        link,
        online: () => connOn(at.on) === "open",
        first() {
            const request = first;
            first = undefined;
            return request ?? {};
        },
        warn: (text) => toast(text, "warn"),
        error: reportError,
        draw(data, epoch, reset, replay) {
            print(data, epoch, reset, replay);
            if (printed === undefined) return;
            const url = replay ? null : signInPage((printed += data));
            if (url === undefined && printed.length < 20_000) return;
            printed = undefined;
            if (url) void openPrinted(machineOfKey(at.on), url).catch(reportError);
        },
        reset(done) {
            printed = tab.login && !tab.login.install ? "" : undefined;
            print("", 0, true, false);
            done();
        },
        close: (id) => at.closes.close(id),
        async replace(next, previous) {
            if (previous) await at.closes.beforeRestart(previous);
            tab.terminal = next;
            delete tab.script;
            at.save();
        },
        loginEnded(login) {
            void link.call("accounts.list", { provider: login.provider, refresh: true }).then(() => terminalActions.accountsChanged?.()).catch(reportError);
        },
    });
}
const lost = (e: unknown) => e instanceof RpcError && e.code === "disconnected";

/** A machine's shells of this phone's. */
class Machine {
    link: Rpc | undefined;
    readonly shells: Accessor<TerminalSession[]>;
    private setShells: Setter<TerminalSession[]>;
    readonly ready: Accessor<boolean>;
    private setReady: Setter<boolean>;
    selected: string | undefined;
    next = 1;
    closes!: TerminalClosures;
    private restoring = false;
    constructor(readonly on: string) {
        [this.shells, this.setShells] = createSignal<TerminalSession[]>([]);
        [this.ready, this.setReady] = createSignal(false);
        void this.begin();
    }
    private async begin() {
        try {
            // Keep listening while offline, including when the first connection fails.
            const link = await machineLink(this.on);
            if (link.idle) link.reconnectNow();
            this.link = link;
            const saved = loadTabs(this.on);
            this.next = saved.next;
            this.selected = saved.selected;
            this.closes = new TerminalClosures(saved.closed ?? [], link, () => this.save());
            link.onEvent((e) => { if (e.type.startsWith("terminal.")) for (const s of this.shells()) s.heard(e); });
            link.onState((s) => {
                for (const x of this.shells()) x.conn(s === "open");
                if (s === "open") void (this.ready() ? this.closes.flush() : this.restore());
            });
            await this.restore();
        } catch (e) {
            machines.delete(this.on);
            if (!lost(e)) reportError(e);
        }
    }
    private async restore() {
        if (this.ready() || this.restoring || connOn(this.on) !== "open") return;
        this.restoring = true;
        try {
            await this.closes.flush();
            const back = restoreTabs({ ...loadTabs(this.on), closed: this.closes.ids }, await this.link!.call("terminal.list", {}));
            this.next = Math.max(this.next, back.next);
            batch(() => (this.setShells(back.tabs.map((t) => shell(this, t))), this.setReady(true)));
            this.save();
        } catch (e) {
            if (!lost(e)) reportError(e);
        } finally {
            this.restoring = false;
        }
    }
    save() {
        if (this.ready()) saveTabs({ tabs: this.shells().map((s) => s.tab), next: this.next, open: false, selected: this.selected, closed: this.closes.ids }, this.on);
    }
    /** Another tab: its shell starts once its screen is up. Undefined when it can't be, which was said. */
    add({ ticket, signIn, line, ...tab }: NewTab): string | undefined {
        if (!this.ready() || connOn(this.on) !== "open") return void toast("Reconnecting. Try again in a moment.", "warn");
        if (this.shells().length >= MAX_TABS) return void toast(`${MAX_TABS} terminals are open. Close one first.`, "warn");
        const id = crypto.randomUUID();
        this.selected = id;
        this.setShells((l) => [...l, shell(this, { id, terminal: id, number: this.next++, ...tab }, { ticket, signIn, line })]);
        this.save();
        return id;
    }
    remove(id: string) {
        const s = this.shells().find((x) => x.tab.id === id);
        if (!s) return;
        s.close();
        this.setShells((l) => l.filter((x) => x !== s));
        this.save();
    }
}
const machines = new Map<string, Machine>();
const machineAt = (on: string) => machines.get(on) ?? machines.set(on, new Machine(on)).get(on)!;
const machineForTab = (id: string) => [...machines.values()].find((m) => m.shells().some((s) => s.tab.id === id));
const shellOf = (id: string) => machineForTab(id)?.shells().find((s) => s.tab.id === id);
const placeOf = (id?: string) => (id ? { on: machineOf(id), cwd: handleFor(id)?.view.state.cwd } : { on: homeOn(), cwd: app.homeCwd });

/** What was asked to be shown in a terminal from elsewhere (a script, a sign-in): its tab, over whatever's on screen. */
export const [terminalUp, setTerminalUp] = createSignal<{ on: string; cwd: string; tab: string }>();
async function up(on: string | undefined, tab: NewTab): Promise<boolean> {
    if (on === undefined) return false;
    const m = machineAt(on);
    // Its tabs are on their way: a moment, or it's said that it can't.
    for (let i = 0; i < 50 && !m.ready(); i++) await new Promise((r) => setTimeout(r, 100));
    const id = m.add(tab);
    if (id) batch(() => (setSettingsTab(undefined), setTerminalUp({ on, cwd: tab.cwd, tab: id })));
    return id !== undefined;
}
const scriptTab = (s: { id: string; name: string }, setup?: SetupRun): Partial<NewTab> => ({ script: { id: s.id, name: s.name, ...(setup ? { setup: { label: setup.label, command: setup.command } } : {}) }, ...(setup ? { ticket: setup.ticket } : {}) });
terminalActions.runScript = (cwd, script, setup) => void up(placeOf(app.activeId).on, { cwd, ...scriptTab(script, setup) });
/** A sign-in card's command, in a terminal where its session is. False: none could be opened, which was said. */
export async function signInAt(session: string, interaction: string): Promise<boolean> {
    const at = placeOf(session);
    if (at.on === undefined || !at.cwd) return toast("Couldn't open a terminal there.", "warn"), false;
    return up(at.on, { cwd: at.cwd, signIn: { session, interaction } });
}
/** A shell on machine `on` with `line` typed in it, not run. */
export const typeOn = (on: string, line: string) => up(on, { cwd: machineHome(on), line });
/** An account's sign-in, or a CLI's install, on machine `on`. */
export const loginOn = (on: string, login: TerminalLogin) => void up(on, { cwd: machineHome(on), login });
const homes = new Map<string, string>();
const machineHome = (on: string) => homes.get(on) ?? "/";
export async function learnHome(on: string) {
    if (homes.has(on)) return;
    homes.set(on, (await (await linkFor(on)).call("hello", {})).homeDir);
}

const labelOf = (t: SavedTab) => (t.login ? (t.login.install ? t.login.name : `Sign in · ${t.login.name}`) : t.script ? (t.script.setup?.label ?? t.script.name) : undefined);

view<{ id?: string; on?: string; cwd?: string }>("terminals", (p) => {
    const place = createMemo(() => (p.on !== undefined ? { on: p.on, cwd: p.cwd } : placeOf(p.id)), undefined, { equals: (a, b) => a.on === b.on && a.cwd === b.cwd });
    const m = createMemo(() => (place().on !== undefined ? machineAt(place().on!) : undefined));
    return () => {
        const { on, cwd } = place();
        const mine = (m()?.shells() ?? []).filter((s) => s.tab.login || s.tab.cwd === cwd);
        let shells = 0;
        return {
            on, name: nameOn(on), cwd, folder: cwd && short(cwd), ready: Boolean(cwd && m()?.ready()), conn: connOn(on), full: (m()?.shells().length ?? 0) >= MAX_TABS || undefined,
            tabs: mine.map((s) => {
                const label = labelOf(s.tab);
                return { id: s.tab.id, label: label ?? (++shells === 1 ? basename(s.tab.cwd) : `${basename(s.tab.cwd)} ${shells}`), kind: s.tab.login && !s.tab.login.install ? "login" : s.tab.script ? "script" : undefined, ended: s.ended() ?? (s.away() ? undefined : s.loginNotice), away: s.away() || cutOff(on) || undefined, again: s.restartLabel };
            }),
        };
    };
});

act({
    "term.add": (p) => { const at = p.on !== undefined ? { on: p.on, cwd: p.cwd } : placeOf(p.id); return at.on !== undefined && at.cwd ? machineAt(at.on).add({ cwd: at.cwd }) : undefined; },
    "term.size": (p) => shellOf(p.tab)?.resize(p.cols, p.rows),
    "term.hidden": (p) => shellOf(p.tab)?.hidden(),
    "term.input": (p) => shellOf(p.tab)?.input(p.data, Boolean(p.replaying)),
    "term.drew": (p) => shellOf(p.tab)?.drew(p.n, p.epoch),
    "term.restart": (p) => shellOf(p.tab)?.restart(),
    /** A link in what it prints: a page only its machine reaches comes over the connection. */
    "term.link": (p) => void openPrinted(machineOfKey(machineForTab(p.tab)?.on), p.url).catch(reportError),
    "term.close": (p) => { for (const m of machines.values()) m.remove(p.tab); },
});

// ---- project scripts

const ICONS: Record<ScriptIcon, string> = {
    play: "play", test: "testtube.2", lint: "checklist", build: "hammer", setup: "arrow.down.circle", debug: "ladybug",
};

// The editor belongs to the menu it opened from. It sees setup changes as they
// arrive and a saved tap cannot open an editor for a different machine.
const scriptMenus = new Map<string, ReturnType<typeof projectScripts>>();
page<{ id?: string }>("scripts", ({ id }) => {
    const place = createMemo(() => placeOf(id), undefined, { equals: (a, b) => a?.cwd === b.cwd && a?.on === b.on });
    const menu = createMemo(() => {
        const { on, cwd } = place();
        if (!cwd || on === undefined) return;
        const at = projectScripts(id, cwd);
        const action = formActions();
        const menu = action("scripts");
        scriptMenus.set(menu, at);
        onCleanup(() => { scriptMenus.delete(menu); });
        act({
            [action("scripts.run")]: (p) => {
                const s = at.scripts().find((s) => s.id === p.script);
                if (!s || !at.online()) return;
                void up(on, { cwd, ...scriptTab(s) });
                return { close: 1 };
            },
            [action("scripts.delete")]: (p) => at.change("delete", p.script),
            [action("scripts.up")]: (p) => at.change("up", p.script),
        });
        return { at, action, menu };
    });
    return () => {
        const m = menu();
        if (!m) {
            const error = openingError(id);
            return { title: "Scripts", sections: [], loading: !error, error };
        }
        const { at, action, menu: from } = m;
        const l = at.list(), all = at.scripts();
        const off = !at.online();
        const error = off ? "Not connected" : at.error();
        return {
            title: "Scripts", loading: !l && !error, error,
            sections: [
                {
                    foot: l?.setAside ? `${l.setAside.count} in ${short(l.setAside.file)} can't be used` : undefined,
                    rows: all.map((s, i): PageRow => ({
                        k: "row", id: s.id, icon: ICONS[s.icon ?? "play"], label: s.name, detail: s.command, value: s.runOnWorktreeCreate ? "Setup" : undefined,
                        off, moreOff: off || at.writing(), do: [action("scripts.run"), { script: s.id }],
                        more: [
                            { label: "Edit", do: ["go", { page: "script", from, scriptId: s.id }] },
                            ...(i ? [{ label: "Move up", do: [action("scripts.up"), { script: s.id }] as PageRow["do"] & {} }] : []),
                            { label: "Delete", tone: "danger", do: [action("scripts.delete"), { script: s.id }], sure: { title: `Delete “${s.name}”?`, yes: "Delete" } },
                        ],
                    })),
                },
                Boolean(l) && !at.full() && { rows: [{ k: "row", id: "add", icon: "plus", label: all.length ? "Add script…" : "Add your first script…", off, go: ["script", { from }] }] },
            ],
        };
    };
});

page<{ from: string; scriptId?: string }>("script", ({ from, scriptId }) => {
    const at = scriptMenus.get(from);
    const script = scriptId ? at?.scripts().find((s) => s.id === scriptId) : undefined;
    const title = scriptId ? "Edit script" : "Add script";
    if (!at || (scriptId && !script)) return () => ({
        title, sections: [], error: at ? "That script is no longer available." : "That folder is no longer open.",
    });
    const { draft, edit, busy, error, ready, save, hint } = scriptForm(at, script);
    const action = formActions();
    const [ack, setAck] = createSignal({ name: 0, command: 0 });
    act({
        [action("script.field")]: (p) => batch(() => {
            edit(p.field, p.text);
            setAck((a) => ({ ...a, [p.field]: p.edit }));
        }),
        [action("script.icon")]: (p) => edit("icon", p.value),
        [action("script.setup")]: (p) => edit("setup", p.on),
        [action("script.save")]: async () => await save() ? { close: 1 } : undefined,
    });
    const field = (id: "name" | "command", label: string, placeholder: string): PageRow => ({
        k: "field", id, label, value: draft()[id], placeholder, mono: id === "command", draft: true, off: busy(), ack: ack()[id], do: [action("script.field"), { field: id }],
    });
    return () => ({
        title, error: at.closed() ? "That folder is no longer open." : !at.online() ? "Not connected" : undefined,
        sections: [
            { rows: [field("name", "Name", "dev"), field("command", "Command", "bun run dev")] },
            { rows: [{ k: "pick", id: "icon", label: "Icon", value: draft().icon ?? "play", off: busy(), options: SCRIPT_ICONS.map((i) => ({ id: i, label: SCRIPT_LABEL[i] })), do: [action("script.icon")] }] },
            { foot: hint(), rows: [{ k: "toggle", id: "setup", label: "Run when a worktree is created", on: draft().setup, off: busy(), do: [action("script.setup")] }, error() && { k: "note", id: "error", label: error(), tone: "danger" }] },
        ],
        buttons: [{ k: "button", id: "save", label: script ? "Save" : "Add script", busy: busy(), off: !ready(), do: [action("script.save")] }],
    });
});
