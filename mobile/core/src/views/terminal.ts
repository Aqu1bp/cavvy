// Terminals: shells on the user's machines, as the window's panel keeps them (gui/src/components/TerminalPanel.tsx and
// TerminalScreen.tsx). The phone's own emulator (SwiftTerm) draws what they print: it's handed over as it comes, on
// `term:<tab>`, and said to be drawn back, for the server holds output until it is.

import { batch, createMemo, createSignal, onCleanup, type Accessor, type Setter } from "solid-js";
import { SCRIPT_ICONS, SCRIPT_LIMITS, type ProjectScript, type ProjectScripts, type ScriptIcon, type ServerEvent, type TerminalLogin } from "@shared/protocol";
import { isTerminalReply } from "@shared/terminal-reply";
import { basename } from "@words/format";
import { RpcError, type Rpc } from "../../../../gui/src/lib/rpc";
import { EarlyInput, loadTabs, restoreTabs, saveTabs, TerminalClosures, terminalInputChunks, type SavedTab } from "../../../../gui/src/lib/terminal";
import { app, homeOn } from "../../../../gui/src/state/app";
import { connOn, linkFor } from "../../../../gui/src/state/machines";
import { handleFor } from "../../../../gui/src/state/handles";
import { reportError, toast } from "../../../../gui/src/state/toasts";
import { setSettingsTab, terminalActions, type SetupRun } from "../../../../gui/src/state/ui";
import { act } from "../act";
import { machineOfKey } from "../hub";
import { toJson } from "../json";
import { openPrinted } from "../links";
import { signInPage } from "../sign-in-page";
import { asked, page, type PageRow } from "../page";
import { short } from "../paths";
import { view } from "../view";
import { nameOn } from "./sessions";

/** As the window (TerminalPanel.tsx). */
const MAX_TABS = 12;
type Tab = SavedTab & { login?: TerminalLogin; signIn?: { session: string; interaction: string }; ticket?: string };

/** One tab's shell: opened, attached to again, sized, typed into. */
class Shell {
    private opened = false;
    private pos: number | undefined;
    private epoch = 0;
    private attempt = 0;
    private attaching = false;
    private early = new EarlyInput();
    private moved = false;
    private size = { cols: 80, rows: 24 };
    private sent = "";
    private drawn = 0;
    private acking: ReturnType<typeof setTimeout> | undefined;
    private started = false;
    private gone = false;
    readonly ended: Accessor<string | undefined>;
    readonly away: Accessor<boolean>;
    private setEnded: Setter<string | undefined>;
    private setAway: Setter<boolean>;

    constructor(
        readonly at: Machine,
        readonly tab: Tab,
        /** The server keeps a shell for it: attached to rather than opened. */
        private attach: boolean,
    ) {
        [this.ended, this.setEnded] = createSignal<string>();
        [this.away, this.setAway] = createSignal(false);
    }
    private get link() { return this.at.link!; }
    private get open() { return connOn(this.at.on) === "open"; }
    private emit(v: { data: string; reset?: boolean; replay?: boolean }) {
        native.emit(`term:${this.tab.id}`, toJson({ ...v, n: v.data.length, epoch: this.epoch }));
    }
    /** The screen is up, this big: the shell starts, or comes back. */
    resize(cols: number, rows: number) {
        this.size = { cols: Math.max(2, Math.min(500, cols)), rows: Math.max(1, Math.min(300, rows)) };
        if (!this.started) (this.started = true), void this.start();
        else this.fit(true);
    }
    /** The screen that showed it has gone, and what it had drawn: a new one asks for all of it. */
    hidden() {
        this.forget();
        this.pos = undefined;
        this.started = false;
        this.opened = false;
        this.sent = "";
    }
    private fit(changed = false) {
        const size = `${this.size.cols}x${this.size.rows}`;
        if (changed && size === this.sent) return;
        if (!this.opened || this.ended() || !this.open) return;
        this.sent = size;
        void this.link.call("terminal.resize", { id: this.tab.terminal, ...this.size }).catch(() => {});
    }
    private forget() {
        clearTimeout(this.acking);
        this.acking = undefined;
        this.drawn = 0;
        this.epoch++;
    }
    /** Swift drew that much of what it was handed. */
    drew(n: number, epoch: number) {
        if (epoch !== this.epoch) return;
        this.drawn += n;
        const ack = () => {
            clearTimeout(this.acking);
            this.acking = undefined;
            const chars = this.drawn;
            this.drawn = 0;
            if (chars && this.open) void this.link.call("terminal.ack", { id: this.tab.terminal, chars }).catch(() => {});
        };
        if (this.drawn >= 65_536) ack();
        else this.acking ??= setTimeout(ack, 30);
    }
    /** Typed. `replaying`: said by the emulator as it drew what was printed before, which isn't an answer now. */
    input(data: string, replaying: boolean) {
        if (replaying && isTerminalReply(data)) return;
        if (this.early.hold(data)) return;
        if (!this.opened || this.ended() || !this.open) return;
        this.send(data);
    }
    private send(data: string) {
        for (const chunk of terminalInputChunks(data)) void this.link.call("terminal.write", { id: this.tab.terminal, data: chunk }).catch((e) => { if (!(e instanceof RpcError && e.code === "terminal_not_open")) reportError(e); });
    }
    private async start() {
        if (this.attach) return this.reattach();
        const { tab } = this;
        const { script, signIn, ticket } = tab;
        delete tab.signIn;
        delete tab.ticket;
        const failed = (why: string) => (script?.setup ? `Setup script “${script.name}” didn't run. ${why.charAt(0).toUpperCase()}${why.slice(1).replace(/\.?$/, ".")} Run it from the project scripts menu.` : why);
        if (script?.setup && !ticket) return void this.setEnded(failed("this setup run is no longer available."));
        if (!this.open) return void (script ? this.setEnded(failed("not connected.")) : this.setAway(true));
        this.setEnded(undefined);
        this.early.begin();
        const { terminal } = tab;
        try {
            const shell = { id: terminal, cwd: tab.cwd, ...this.size };
            this.printed = tab.login && !tab.login.install ? "" : undefined;
            if (script) await this.link.call("scripts.run", { ...shell, script: script.id, ...(ticket ? { setup: ticket } : {}) });
            else await this.link.call("terminal.open", { ...shell, login: tab.login, ...(signIn ? { signIn } : {}) });
            this.opened = this.attach = true;
            const typed = this.early.take();
            if (this.gone) return;
            if (typed) this.send(typed);
            const line = lines.get(tab.id);
            // Not after what was typed meanwhile: it would be one line with it.
            lines.delete(tab.id);
            if (line && !typed) this.send(line);
            if (script || signIn) void this.link.call("terminal.arm", { id: terminal }).catch(() => {});
            this.fit();
        } catch (e) {
            this.early.take();
            if (this.gone) return;
            if (lost(e)) {
                this.attach = true;
                this.setAway(true);
                if (this.open) void this.reattach();
                return;
            }
            if (script) tab.script = script;
            this.setEnded(failed(said(e)));
        }
    }
    /** Back to the shell the server kept: what it printed meanwhile comes first, as terminal.data. */
    private async reattach() {
        if (!this.open) return void this.setAway(true);
        batch(() => (this.setAway(false), this.setEnded(undefined)));
        this.early.begin();
        this.attaching = true;
        const mine = ++this.attempt;
        const at = this.epoch;
        const stale = () => this.gone || at !== this.epoch || mine !== this.attempt;
        try {
            const info = await this.link.call("terminal.attach", { id: this.tab.terminal, ...(this.pos === undefined ? {} : { have: this.pos }) });
            if (stale()) return;
            const typed = this.early.take();
            if (info.exitCode !== undefined) return this.exited(info.exitCode);
            this.opened = true;
            if (typed) this.send(typed);
            this.fit();
        } catch (e) {
            if (stale()) return;
            this.early.take();
            if (lost(e)) {
                this.setAway(true);
                if (this.open) void this.reattach();
                return;
            }
            this.attach = false;
            this.setEnded(e instanceof RpcError && e.code === "terminal_not_open" ? "This shell has stopped." : said(e));
        } finally {
            if (mine === this.attempt) this.attaching = false;
        }
    }
    private exited(code: number) {
        const { login } = this.tab;
        this.opened = false;
        this.attach = true;
        this.setEnded(`${login?.install ? "Install" : login ? "Login" : "Shell"} exited (${code})`);
        if (login) void this.link.call("accounts.list", { provider: login.provider, refresh: true }).then(() => terminalActions.accountsChanged?.()).catch(reportError);
    }
    heard(e: ServerEvent) {
        if (!("id" in e) || e.id !== this.tab.terminal) return;
        if (e.type === "terminal.data") {
            if (!this.started) return;
            this.pos = e.pos;
            this.page(e.data, Boolean(e.reset) || this.attaching);
            this.emit({ data: e.data, ...(e.reset ? { reset: true } : {}), ...(this.attaching || e.reset ? { replay: true } : {}) });
        } else if (e.type === "terminal.exit") this.exited(e.exitCode);
        else if (e.type === "terminal.moved") {
            this.opened = this.attach = false;
            this.moved = true;
            this.early.take();
            this.forget();
            batch(() => (this.setAway(false), this.setEnded("This terminal moved to another window.")));
        }
    }
    /** What an account's sign-in has printed, until its page is opened: on a Mac the CLI does that itself. */
    private printed?: string;
    private page(data: string, before: boolean) {
        if (this.printed === undefined) return;
        const url = before ? null : signInPage((this.printed += data));
        if (url === undefined && this.printed.length < 20_000) return;
        this.printed = undefined;
        if (url) void openPrinted(machineOfKey(this.at.on), url).catch(reportError);
    }
    conn(open: boolean) {
        if (!open) {
            this.forget();
            if (this.attach && !this.away() && this.started) {
                this.opened = false;
                this.setAway(true);
            }
        } else if (this.away()) void (this.attach ? this.reattach() : this.start());
    }
    async restart() {
        const before = this.moved ? undefined : this.tab.terminal;
        this.forget();
        this.moved = this.attach = this.opened = false;
        this.pos = undefined;
        this.setEnded(undefined);
        try {
            if (before) await this.link.call("terminal.close", { id: before });
        } catch (e) {
            if (!(e instanceof RpcError && e.code === "terminal_not_open")) return void this.setEnded(said(e));
        }
        this.tab.terminal = crypto.randomUUID();
        // Typed by the first shell only.
        const { script: _, ...plain } = this.tab;
        if (this.tab.script) delete this.tab.script;
        Object.assign(this.tab, plain);
        this.at.save();
        this.emit({ data: "", reset: true });
        void this.start();
    }
    close() {
        this.gone = true;
        this.forget();
        if (!this.moved) this.at.closes.close(this.tab.terminal);
    }
}
const lost = (e: unknown) => e instanceof RpcError && e.code === "disconnected";
const said = (e: unknown) => (e instanceof Error ? e.message : String(e));

/** A machine's shells of this phone's. */
class Machine {
    link: Rpc | undefined;
    readonly shells: Accessor<Shell[]>;
    private setShells: Setter<Shell[]>;
    readonly ready: Accessor<boolean>;
    private setReady: Setter<boolean>;
    selected: string | undefined;
    next = 1;
    closes!: TerminalClosures;
    private restoring = false;
    constructor(readonly on: string) {
        [this.shells, this.setShells] = createSignal<Shell[]>([]);
        [this.ready, this.setReady] = createSignal(false);
        void this.begin();
    }
    private async begin() {
        try {
            const link = await linkFor(this.on);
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
            batch(() => (this.setShells(back.tabs.map((t) => new Shell(this, t, true))), this.setReady(true)));
            this.save();
        } catch (e) {
            if (!lost(e)) reportError(e);
        } finally {
            this.restoring = false;
        }
    }
    save() {
        if (this.ready()) saveTabs({ tabs: this.shells().map(({ tab: { signIn: _, ticket: __, ...t } }) => t), next: this.next, open: false, selected: this.selected, closed: this.closes.ids }, this.on);
    }
    /** Another tab: its shell starts once its screen is up. Undefined when it can't be, which was said. */
    add(tab: Pick<Tab, "cwd"> & Partial<Tab>): string | undefined {
        if (!this.ready() || connOn(this.on) !== "open") return void toast("Reconnecting. Try again in a moment.", "warn");
        if (this.shells().length >= MAX_TABS) return void toast(`${MAX_TABS} terminals are open. Close one first.`, "warn");
        const id = crypto.randomUUID();
        this.selected = id;
        this.setShells((l) => [...l, new Shell(this, { id, terminal: id, number: this.next++, ...tab }, false)]);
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
const shellOf = (id: string) => [...machines.values()].flatMap((m) => m.shells()).find((s) => s.tab.id === id);
const placeOf = (id?: string) => (id ? { on: app.sessions.find((s) => s.id === id)?.machine ?? app.archived.find((s) => s.id === id)?.machine, cwd: handleFor(id)?.view.state.cwd } : { on: homeOn(), cwd: app.homeCwd });

/** What was asked to be shown in a terminal from elsewhere (a script, a sign-in): its tab, over whatever's on screen. */
export const [terminalUp, setTerminalUp] = createSignal<{ on: string; cwd: string; tab: string }>();
async function up(on: string | undefined, tab: Pick<Tab, "cwd"> & Partial<Tab>, line?: string): Promise<boolean> {
    if (on === undefined) return false;
    const m = machineAt(on);
    // Its tabs are on their way: a moment, or it's said that it can't.
    for (let i = 0; i < 50 && !m.ready(); i++) await new Promise((r) => setTimeout(r, 100));
    const id = m.add(tab);
    if (id && line) lines.set(id, line);
    if (id) batch(() => (setSettingsTab(undefined), setTerminalUp({ on, cwd: tab.cwd, tab: id })));
    return id !== undefined;
}
const scriptTab = (s: { id: string; name: string }, setup?: SetupRun): Partial<Tab> => ({ script: { id: s.id, name: s.name, ...(setup ? { setup: { label: setup.label, command: setup.command } } : {}) }, ...(setup ? { ticket: setup.ticket } : {}) });
terminalActions.runScript = (cwd, script, setup) => void up(placeOf(app.activeId).on, { cwd, ...scriptTab(script, setup) });
/** A sign-in card's command, in a terminal where its session is. False: none could be opened, which was said. */
export async function signInAt(session: string, interaction: string): Promise<boolean> {
    const at = placeOf(session);
    if (at.on === undefined || !at.cwd) return toast("Couldn't open a terminal there.", "warn"), false;
    return up(at.on, { cwd: at.cwd, signIn: { session, interaction } });
}
/** What's typed into a shell once it's open, for the user to run: by its tab. */
const lines = new Map<string, string>();
/** A shell on machine `on` with `line` typed in it, not run. */
export const typeOn = (on: string, line: string) => up(on, { cwd: machineHome(on) }, line);
/** An account's sign-in, or a CLI's install, on machine `on`. */
export const loginOn = (on: string, login: TerminalLogin) => void up(on, { cwd: machineHome(on), login });
const homes = new Map<string, string>();
const machineHome = (on: string) => homes.get(on) ?? "/";
export async function learnHome(on: string) {
    if (homes.has(on)) return;
    homes.set(on, (await (await linkFor(on)).call("hello", {})).homeDir);
}

const labelOf = (t: Tab) => (t.login ? (t.login.install ? t.login.name : `Sign in · ${t.login.name}`) : t.script ? (t.script.setup?.label ?? t.script.name) : undefined);

view<{ id?: string; on?: string; cwd?: string }>("terminals", (p) => {
    const place = createMemo(() => (p.on !== undefined ? { on: p.on, cwd: p.cwd } : placeOf(p.id)), undefined, { equals: (a, b) => a.on === b.on && a.cwd === b.cwd });
    const m = createMemo(() => (place().on !== undefined ? machineAt(place().on!) : undefined));
    return () => {
        const { on, cwd } = place();
        const mine = (m()?.shells() ?? []).filter((s) => s.tab.login || s.tab.cwd === cwd);
        let shells = 0;
        return {
            on, name: nameOn(on), cwd, folder: cwd && short(cwd), ready: m()?.ready() ?? false, conn: connOn(on), full: (m()?.shells().length ?? 0) >= MAX_TABS || undefined,
            tabs: mine.map((s) => {
                const label = labelOf(s.tab);
                return { id: s.tab.id, label: label ?? (++shells === 1 ? basename(s.tab.cwd) : `${basename(s.tab.cwd)} ${shells}`), kind: s.tab.login && !s.tab.login.install ? "login" : s.tab.script ? "script" : undefined, ended: s.ended(), away: s.away() || undefined, again: s.tab.login?.install ? "Run again" : s.tab.login ? "Restart login" : "Restart shell" };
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
    "term.link": (p) => void openPrinted(machineOfKey(shellOf(p.tab)?.at.on), p.url).catch(reportError),
    "term.close": (p) => { for (const m of machines.values()) m.remove(p.tab); },
});

// ---- project scripts

const ICONS: Record<ScriptIcon, { icon: string; label: string }> = {
    play: { icon: "play", label: "Run" },
    test: { icon: "testtube.2", label: "Test" },
    lint: { icon: "checklist", label: "Lint" },
    build: { icon: "hammer", label: "Build" },
    setup: { icon: "arrow.down.circle", label: "Setup" },
    debug: { icon: "ladybug", label: "Debug" },
};
page<{ id?: string }>("scripts", ({ id }) => {
    const at = placeOf(id);
    const link = () => linkFor(at.on);
    const list = asked<ProjectScripts>(async () => (await link()).call("scripts.list", { cwd: at.cwd! }));
    let off: (() => void) | undefined;
    void link().then((l) => (off = l.onEvent((e) => { if (e.type === "scripts.changed" && (!list.get() || list.get()!.project === e.project)) void list.again(); }))).catch(() => undefined);
    onCleanup(() => off?.());
    act({
        "scripts.run": (p) => { const s = list.get()?.scripts.find((x) => x.id === p.script); if (s) void up(at.on, { cwd: at.cwd!, ...scriptTab(s) }); return { close: 1 }; },
        "scripts.delete": async (p) => (await (await link()).call("scripts.delete", { cwd: at.cwd!, id: p.script }), list.again()),
        async "scripts.up"(p) {
            const ids = list.get()!.scripts.map((s) => s.id);
            const i = ids.indexOf(p.script);
            if (i < 1) return;
            [ids[i - 1], ids[i]] = [ids[i]!, ids[i - 1]!];
            list.set(await (await link()).call("scripts.reorder", { cwd: at.cwd!, ids }));
        },
    });
    return () => {
        const l = list.get();
        const all = l?.scripts ?? [];
        return {
            title: "Scripts", loading: !l && !list.error(), error: list.error(), refresh: undefined,
            sections: [
                {
                    foot: l?.setAside ? `${l.setAside.count} in ${short(l.setAside.file)} can't be used` : undefined,
                    rows: all.map((s, i): PageRow => ({
                        k: "row", id: s.id, icon: ICONS[s.icon ?? "play"].icon, label: s.name, detail: s.command, value: s.runOnWorktreeCreate ? "Setup" : undefined, do: ["scripts.run", { script: s.id }],
                        more: [
                            { label: "Edit", do: ["go", { page: "script", id, script: s }] },
                            ...(i ? [{ label: "Move up", do: ["scripts.up", { script: s.id }] as PageRow["do"] & {} }] : []),
                            { label: "Delete", tone: "danger", do: ["scripts.delete", { script: s.id }], sure: { title: `Delete “${s.name}”?`, yes: "Delete" } },
                        ],
                    })),
                },
                Boolean(l) && all.length < SCRIPT_LIMITS.perProject && { rows: [{ k: "row", id: "add", icon: "plus", label: all.length ? "Add script…" : "Add your first script…", go: ["script", { id }] }] },
            ],
        };
    };
});

page<{ id?: string; script?: ProjectScript }>("script", ({ id, script }) => {
    const at = placeOf(id);
    const [name, setName] = createSignal(script?.name ?? "");
    const [command, setCommand] = createSignal(script?.command ?? "");
    const [icon, setIcon] = createSignal<ScriptIcon>(script?.icon ?? "play");
    const [setup, setSetup] = createSignal(Boolean(script?.runOnWorktreeCreate));
    const [error, setError] = createSignal<string>();
    const [busy, setBusy] = createSignal(false);
    act({
        "script.name": (p) => void setName(p.text),
        "script.command": (p) => void setCommand(p.text),
        "script.icon": (p) => void setIcon(p.value),
        "script.setup": (p) => void setSetup(p.on),
        async "script.save"() {
            setBusy(true);
            setError(undefined);
            try {
                await (await linkFor(at.on)).call("scripts.save", { cwd: at.cwd!, id: script?.id, name: name(), command: command(), icon: icon(), runOnWorktreeCreate: setup() });
                return { close: 1 };
            } catch (e) {
                setError(said(e));
            } finally {
                setBusy(false);
            }
        },
    });
    return () => ({
        title: script ? "Edit script" : "Add script", error: undefined,
        sections: [
            { rows: [{ k: "field", id: "name", label: "Name", value: name(), placeholder: "dev", draft: true, do: ["script.name"] }, { k: "field", id: "command", label: "Command", value: command(), placeholder: "bun run dev", mono: true, draft: true, do: ["script.command"] }] },
            { rows: [{ k: "pick", id: "icon", label: "Icon", value: icon(), options: SCRIPT_ICONS.map((i) => ({ id: i, label: ICONS[i].label })), do: ["script.icon"] }] },
            { foot: "Only in projects you trust.", rows: [{ k: "toggle", id: "setup", label: "Run when a worktree is created", on: setup(), do: ["script.setup"] }, error() && { k: "note", id: "error", label: error(), tone: "danger" }] },
        ],
        buttons: [{ k: "button", id: "save", label: script ? "Save" : "Add script", busy: busy(), off: busy() || !name().trim() || !command().trim(), do: ["script.save"] }],
    });
});
