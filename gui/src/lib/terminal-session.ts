import { createSignal, type Accessor, type Setter } from "solid-js";
import type { ServerEvent, TerminalLogin } from "@shared/protocol";
import { isTerminalReply } from "@shared/terminal-reply";
import { RpcError, type Rpc } from "./rpc";
import { EarlyInput, terminalInputChunks, type SavedTab } from "./terminal";

type Size = { cols: number; rows: number };
export type FirstShell = { ticket?: string; setupCurrent?: () => boolean; signIn?: { session: string; interaction: string }; line?: string };
type Phase = "new" | "opening" | "detached" | "attaching" | "ready" | "exited" | "failed" | "moved" | "restarting" | "closed";

interface TerminalHost {
    link: Pick<Rpc, "call">;
    online(): boolean;
    /** Data for the first shell only. Never part of the saved tab. */
    first(): FirstShell;
    measure?(): Size | undefined;
    focus?(): void;
    setupVisible?(): boolean;
    warn(message: string): void;
    error(e: unknown): void;
    draw(data: string, epoch: number, reset: boolean, replay: boolean): void;
    reset(done: () => void): void;
    accountsChanged(): void | Promise<void>;
    serverSignedIn?(server: string): void;
    setupLogin?(provider: string, accountId: string): Promise<boolean> | undefined;
    signedIn?(): void;
    close(id: string): void;
    replace(next: string, previous?: string): Promise<void>;
}

const message = (e: unknown) => e instanceof Error ? e.message : String(e);
const bounds = ({ cols, rows }: Size) => ({ cols: Math.max(2, Math.min(500, cols)), rows: Math.max(1, Math.min(300, rows)) });

/** A tab owns a shell on its machine. Replacing the emulator loses its output position, not the shell.
 * In particular a pending open survives the loss of its screen. Only an explicit restart gets a new id. */
export class TerminalSession {
    private phase: Phase;
    private id: string;
    private active = false;
    private initial: boolean;
    private checkedLogin?: string;
    private openingEpoch = 0;
    private owned = true;
    private pos?: number;
    private size = { cols: 80, rows: 24 };
    private sent?: Size;
    private early = new EarlyInput();
    private epoch = 0;
    private drawn = 0;
    private acking?: ReturnType<typeof setTimeout>;
    readonly ended: Accessor<string | undefined>;
    private setEnded: Setter<string | undefined>;
    readonly away: Accessor<boolean>;
    private setAway: Setter<boolean>;
    readonly restarting: Accessor<boolean>;
    private setRestarting: Setter<boolean>;
    readonly loginOutputLost: Accessor<boolean>;
    private setLoginOutputLost: Setter<boolean>;

    constructor(readonly tab: SavedTab, restored: boolean, private host: TerminalHost) {
        this.id = tab.terminal;
        this.initial = !restored;
        this.phase = restored ? "detached" : "new";
        [this.ended, this.setEnded] = createSignal<string>();
        [this.away, this.setAway] = createSignal(false);
        [this.restarting, this.setRestarting] = createSignal(false);
        [this.loginOutputLost, this.setLoginOutputLost] = createSignal(restored && !!tab.login);
    }
    get opened() { return this.phase === "ready"; }
    get restartLabel() { return this.tab.login?.install ? "Run again" : this.tab.login ? "Restart login" : "Restart shell"; }
    get loginNotice() {
        return this.loginOutputLost() ? "Login output isn't kept. Restart login for a new sign-in prompt." : undefined;
    }

    /** The phone gives the size with its first screen. The window measures its own cells. */
    show() {
        if (this.active || this.phase === "closed") return;
        this.active = true;
        if (this.phase === "opening") this.early.begin();
        else this.connect();
    }
    resize(cols: number, rows: number) {
        this.size = bounds({ cols, rows });
        if (this.active) this.fit(true);
        else this.show();
    }
    fit(changed = false) {
        const size = this.host.measure ? this.host.measure() : this.size;
        if (!size) return;
        this.size = bounds(size);
        if (changed && this.sent?.cols === this.size.cols && this.sent.rows === this.size.rows) return;
        if (!this.opened || !this.host.online()) return;
        // A full-screen program redraws on attach/show even at the same size.
        this.sent = this.size;
        void this.host.link.call("terminal.resize", { id: this.id, ...this.size }).catch(() => {});
    }
    private forget() {
        clearTimeout(this.acking);
        this.acking = undefined;
        this.drawn = 0;
        this.epoch++;
        this.early.take();
    }
    private detach() {
        this.forget();
        if (this.opened || this.phase === "attaching" || this.phase === "exited") this.phase = "detached";
    }
    hidden() {
        this.detach();
        this.active = false;
        this.pos = undefined;
        this.sent = undefined;
    }
    conn(open: boolean) {
        if (!open) {
            this.detach();
            if (this.active && (this.phase === "detached" || this.phase === "opening")) this.setAway(true);
        } else if (this.active) this.connect();
    }
    /** Count UTF-16 characters only after the emulator drew them. Attach resets the server's count. */
    drew(n: number, epoch: number) {
        if (epoch !== this.epoch || !this.active || n <= 0) return;
        this.drawn += n;
        const ack = () => {
            clearTimeout(this.acking);
            this.acking = undefined;
            const chars = this.drawn;
            this.drawn = 0;
            if (chars && this.host.online()) void this.host.link.call("terminal.ack", { id: this.id, chars }).catch(() => {});
        };
        if (this.drawn >= 65_536) ack();
        else this.acking ??= setTimeout(ack, 30);
    }
    input(data: string, replaying: boolean) {
        if (!this.active || !this.host.online() || (replaying && isTerminalReply(data))) return;
        if (!this.early.hold(data) && this.opened) this.send(data);
    }
    private send(data: string) {
        for (const chunk of terminalInputChunks(data)) void this.host.link.call("terminal.write", { id: this.id, data: chunk }).catch((e) => {
            if (!(e instanceof RpcError && e.code === "terminal_not_open")) this.host.error(e);
        });
    }
    private connected(line?: string, arm = false) {
        this.phase = "ready";
        const typed = this.early.take();
        // A Ctrl+C typed meanwhile cancels a staged script before the socket delivers the arm.
        if (typed) this.send(typed);
        else if (line) this.send(line);
        if (arm) void this.host.link.call("terminal.arm", { id: this.id }).catch(() => {});
        this.fit();
        this.host.focus?.();
    }
    private failed(why: string) {
        this.phase = "failed";
        this.early.take();
        this.setAway(false);
        this.setEnded(why);
    }
    private connect() {
        if (this.phase === "new") void this.start();
        else if (this.phase === "detached") void this.attach();
    }
    private reconnect() {
        this.phase = "detached";
        if (!this.active) return;
        if (this.host.online()) void this.attach();
        else this.setAway(true);
    }
    private async start() {
        const { tab, host, id, epoch } = this;
        const script = this.initial ? tab.script : undefined;
        const failure = (why: string) => script?.setup
            ? `Setup script “${script.name}” didn't run. ${why.charAt(0).toUpperCase()}${why.slice(1).replace(/\.?$/, ".")} Run it from the project scripts menu.`
            : script ? `Couldn't run “${script.name}”: ${why}` : why;
        if (!host.online()) {
            if (script) this.failed(failure("not connected to Cavvy server."));
            else this.setAway(true);
            return;
        }
        const { ticket, setupCurrent, signIn, line } = this.initial ? host.first() : {};
        this.initial = false;
        if (script?.setup && (!ticket || setupCurrent?.() === false)) {
            const why = failure("this setup run is no longer available.");
            host.warn(why);
            return this.failed(why);
        }
        this.phase = "opening";
        this.openingEpoch = epoch;
        this.setAway(false);
        this.setEnded(undefined);
        this.fit();
        this.early.begin();
        try {
            const shell = { id, cwd: tab.cwd, ...this.size };
            if (script) await host.link.call("scripts.run", { ...shell, script: script.id, ...(ticket ? { setup: ticket } : {}) });
            else await host.link.call("terminal.open", { ...shell, login: tab.login, ...(signIn ? { signIn } : {}) });
        } catch (e) {
            if (this.closed()) return this.closeOwned(id);
            if (this.phase !== "opening" || id !== this.id) return;
            if (script?.setup) host.warn(failure(message(e)));
            if (e instanceof RpcError && e.code === "disconnected") return this.reconnect();
            return this.failed(failure(message(e)));
        }
        // A close can reach the server before scripts.run has looked up its command.
        if (this.closed()) return this.closeOwned(id);
        if (this.phase !== "opening" || id !== this.id) return;
        if (script?.setup && (epoch !== this.epoch || setupCurrent?.() === false || host.setupVisible?.() === false)) {
            const why = failure("the setup terminal is no longer visible");
            this.failed(why);
            host.warn(why);
            void host.link.call("terminal.close", { id }).catch(() => {});
            return;
        }
        if (epoch !== this.epoch || !host.online()) return this.reconnect();
        this.connected(line, !!(script || signIn));
    }
    /** Output sent while away arrives before the reply. A new screen needs the whole replay. */
    private async attach() {
        const { id, epoch, host } = this;
        if (!host.online()) return void this.setAway(true);
        this.phase = "attaching";
        this.setAway(false);
        this.setEnded(undefined);
        if (this.tab.login) this.setLoginOutputLost(true);
        // A replacement screen may already have buffered typing while the original open was outstanding.
        this.early.begin();
        const current = () => this.phase === "attaching" && epoch === this.epoch;
        try {
            const info = await host.link.call("terminal.attach", { id, ...(this.pos === undefined ? {} : { have: this.pos }) });
            if (!current()) return;
            if (info.exitCode !== undefined) return this.exited(info.exitCode);
            this.connected();
        } catch (e) {
            if (!current()) return;
            this.early.take();
            if (e instanceof RpcError && e.code === "disconnected") return this.reconnect();
            this.failed(e instanceof RpcError && e.code === "terminal_not_open" ? "This shell has stopped." : message(e));
        }
    }
    private exited(code: number) {
        const { login } = this.tab;
        this.phase = this.active ? "exited" : "detached";
        this.early.take();
        this.setEnded(`${login?.install ? "Install" : login ? "Login" : "Shell"} exited (${code})`);
        // Attach can report the same exit again, including while a check is still running.
        if (login && this.checkedLogin !== this.id) void this.checkLogin(login, this.id);
    }
    private async checkLogin(login: TerminalLogin, id: string) {
        this.checkedLogin = id;
        const { host } = this;
        try {
            if (login.server && host.serverSignedIn) return host.serverSignedIn(login.server);
            const setup = host.setupLogin?.(login.provider, login.accountId);
            if (setup) {
                if (await setup && this.checkedLogin === id && this.owned && !this.closed()) host.signedIn?.();
                return;
            }
            await host.link.call("accounts.list", { provider: login.provider, refresh: true });
            await host.accountsChanged();
        } catch (e) {
            if (this.checkedLogin === id) this.checkedLogin = undefined;
            host.error(e);
        }
    }
    heard(e: ServerEvent) {
        if (!("id" in e) || e.id !== this.id || this.phase === "moved" || this.phase === "closed" || this.phase === "restarting") return;
        if (e.type === "terminal.data") {
            if (!this.active || !(this.opened || this.phase === "attaching" || this.phase === "opening")) return;
            // A replacement screen has not seen any of the original output. Wait for its full replay.
            if (this.phase === "opening" && this.openingEpoch !== this.epoch) return;
            this.pos = e.pos;
            this.host.draw(e.data, this.epoch, !!e.reset, this.phase === "attaching" || !!e.reset);
        } else if (e.type === "terminal.exit") this.exited(e.exitCode);
        else if (e.type === "terminal.moved") {
            this.phase = "moved";
            this.owned = false;
            this.forget();
            this.setAway(false);
            this.setEnded("This terminal moved to another window.");
        }
    }
    private closed() { return this.phase === "closed"; }
    private closeOwned(id: string) {
        if (this.owned) this.host.close(id);
    }
    async restart() {
        if (!this.active || this.restarting() || this.closed() || !this.host.online()) return;
        if (this.phase !== "exited" && this.phase !== "moved" && this.phase !== "failed" && !this.opened) return;
        const previous = this.owned ? this.id : undefined;
        this.forget();
        this.checkedLogin = undefined;
        this.phase = "restarting";
        this.setRestarting(true);
        const next = crypto.randomUUID();
        try { await this.host.replace(next, previous); }
        catch (e) {
            if (!this.closed()) this.failed(message(e));
            this.setRestarting(false);
            return;
        }
        if (this.closed()) return;
        this.id = next;
        this.owned = true;
        this.initial = false;
        this.pos = undefined;
        this.sent = undefined;
        this.setLoginOutputLost(false);
        // The emulator resets in order, after the last writes from the old shell.
        this.host.reset(() => {
            if (this.closed()) return;
            this.setRestarting(false);
            this.phase = "new";
            if (this.active) this.connect();
        });
    }
    close() {
        if (this.closed()) return;
        this.phase = "closed";
        this.active = false;
        this.forget();
        this.closeOwned(this.id);
    }
}
