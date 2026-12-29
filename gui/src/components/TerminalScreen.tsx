// One terminal tab's screen: the emulator (xterm) and its shell. Its own chunk, loaded once a terminal is opened
// (TerminalPanel): the emulator was a quarter of what the window loaded before anything showed.

import { createEffect, createSignal, For, on, onCleanup, onMount, Show } from "solid-js";
import { ClipboardPaste, Copy, Eraser, MessageSquarePlus, TextSelect } from "lucide-solid";
import { Terminal } from "@xterm/xterm";
import { FitAddon } from "@xterm/addon-fit";
import "@xterm/xterm/css/xterm.css";
import { app, awayMachine, handleFor, refreshProviders, reportError, rpc, toast, trustRequest } from "../state/app";
import { openInEditor } from "../state/actions";
import { adoptBrowserState, browserState, loadBrowserState, showBrowser } from "../state/browser";
import type { ConnectionState, Rpc } from "../lib/rpc";
import { prefs } from "../state/prefs";
import { terminalFontSize } from "../lib/text-size";
import { setComposerAdd, setupObscured, terminalActions } from "../state/ui";
import { TerminalSession } from "../lib/terminal-session";
import { copyText, isMod, mod, openExternal } from "../lib/platform";
import { isLongPaste, pastedText, type Attachment } from "../lib/attachments";
import { linkProvider } from "../lib/terminal-link-provider";
import { isLocalUrl } from "../lib/terminal-links";
import { Menu } from "./ui/Menu";
import { terminalKey } from "../state/keybindings";
import { quitsApp } from "../lib/quit-key";
import { terminalTakesKeys, terminalUsed } from "../lib/terminal-keys";
import { setupTickets, signInTabs, type Tab } from "../lib/terminal-tabs";

/** `link`: the connection to the machine its shell runs on, and `conn` its state (the window's own, unless given). */
export default function TerminalScreen(p: { tab: Tab; visible: boolean; onEnded?: (ended: boolean) => void; onSignedIn?: () => void; onClose: (terminal: string) => void; onRestart: (terminal: string, previous?: string) => Promise<void>; link?: Rpc; conn?: () => ConnectionState }) {
    const link = p.link ?? rpc;
    const conn = () => (p.conn ? p.conn() : app.conn);
    let container!: HTMLDivElement;
    let tipAt!: HTMLSpanElement;
    let term: Terminal;
    let fit: FitAddon;
    let disposed = false;
    /** The keyboard, when this terminal comes into view: not from a card that waits unless the user asked for the terminal. */
    const takeKeys = () => { if (p.visible && terminalTakesKeys(container)) term.focus(); };
    /** Typed, clicked or scrolled in, or left (seen before the emulator, which keeps some keys to itself). */
    const used = { handleEvent: () => terminalUsed(container), capture: true, passive: true };
    let fitting = 0;
    let replayWrites = 0;
    const shell = new TerminalSession(p.tab, !!p.tab.attach, {
        link,
        online: () => conn() === "open",
        first() {
            const ticket = setupTickets.get(p.tab.id);
            const signIn = signInTabs.get(p.tab.id);
            setupTickets.delete(p.tab.id);
            signInTabs.delete(p.tab.id);
            return { ticket, signIn };
        },
        measure() {
            if (disposed || !p.visible || !container?.clientHeight || !term) return;
            fit.fit();
            return { cols: term.cols, rows: term.rows };
        },
        focus: takeKeys,
        setupVisible: () => p.visible && !setupObscured() && !trustRequest(),
        warn: (text) => toast(text, "warn"),
        error: reportError,
        draw(data, epoch, reset, replay) {
            if (replay) replayWrites++;
            // RIS in order with what's queued. Only output from the server counts toward its window.
            term.write(reset ? `\x18\x1bc${data}` : data, () => {
                if (replay) replayWrites--;
                shell.drew(data.length, epoch);
            });
        },
        reset: (done) => term.write("\x18\x1bc", done),
        close: (id) => p.onClose(id),
        replace: (next, previous) => p.onRestart(next, previous),
        loginEnded(login) {
            // A server's sign-in: the server is asked how it stands now. This machine's own: its account is. Another
            // machine's (the user's computer, in a window on a server): what shows it reads it again.
            if (login.server) terminalActions.serverSignedIn?.(login.server);
            else if (link !== rpc) void link.call("accounts.list", { provider: login.provider, refresh: true }).then(() => terminalActions.accountsChanged?.()).catch(reportError);
            else {
                // Setting up, its tile says how it went: signed in, the terminal has nothing more to show.
                const setup = terminalActions.loginEnded?.(login.provider, login.accountId);
                if (setup) void setup.then((signedIn) => signedIn && !disposed && p.onSignedIn?.());
                else void link.call("accounts.list", { provider: login.provider, refresh: true }).then(refreshProviders).catch(reportError);
            }
        },
    });
    const { ended, away, restarting } = shell;
    const restart = () => shell.restart();
    onCleanup(() => {
        setupTickets.delete(p.tab.id);
        signInTabs.delete(p.tab.id);
    });
    // -----------------------------------------------------------------------
    // Links and the context menu

    /** Its shell runs on another machine (that machine's terminal panel): its paths aren't files here, so they aren't links. */
    const elsewhere = link !== rpc;
    /** The session this terminal's folder is, when it's the one in view here (paths are then its: its other folders too). */
    const session = () => {
        const id = app.activeId;
        return !elsewhere && id && awayMachine(id) === undefined && handleFor(id)?.view.state.cwd === p.tab.cwd ? id : undefined;
    };
    const scope = () => (session() ? { sessionId: session() } : { cwd: p.tab.cwd });
    /** A server on this machine (localhost) in the session's Browser pane, where there is one; anything else in the system's browser. */
    const openUrl = async (url: string) => {
        const id = session();
        if (id && isLocalUrl(url)) {
            if (!browserState(id)) await loadBrowserState(id).catch(() => undefined);
            const status = browserState(id)?.status;
            if (status && status !== "unavailable") {
                try {
                    adoptBrowserState(id, await rpc.call("browser.command", { id, command: "new_tab", url }));
                    showBrowser();
                } catch (e) {
                    reportError(e);
                }
                return;
            }
        }
        void openExternal(url);
    };
    const [menuAt, setMenuAt] = createSignal<{ x: number; y: number }>();
    const [selected, setSelected] = createSignal(false);
    const closeMenu = () => setMenuAt(undefined);
    /** The selection, into the session's message: inline as a code block, or past the composer's paste limits as an attachment. */
    const addToChat = () => {
        const text = term.getSelection().replace(/[ \t]+$/gm, "").replace(/^\n+|\s+$/g, "");
        if (!text) return;
        const fence = "`".repeat(Math.max(3, ...[...text.matchAll(/`{3,}/g)].map((m) => m[0].length + 1)));
        setComposerAdd({ sessionId: app.activeId, ...(isLongPaste(text) ? { attach: (list: readonly Attachment[]) => pastedText(text, list, "Terminal output") } : { text: `${fence}\n${text}\n${fence}\n` }) });
    };
    const paste = async () => {
        try {
            const text = await navigator.clipboard.readText();
            if (text) term.paste(text);
        } catch {
            toast(`Press ${mod}+V to paste here`);
        }
        term.focus();
    };
    const contextMenu = (e: MouseEvent) => {
        e.preventDefault();
        setSelected(term.hasSelection());
        setMenuAt({ x: e.clientX, y: e.clientY });
    };
    const menuItems = () => [
        { icon: MessageSquarePlus, label: "Add to chat", off: !selected(), run: addToChat },
        { icon: Copy, label: "Copy", off: !selected(), run: () => void copyText(term.getSelection()) },
        { icon: ClipboardPaste, label: "Paste", off: !shell.opened || !!ended(), run: () => void paste() },
        { icon: TextSelect, label: "Select all", run: () => term.selectAll() },
        { icon: Eraser, label: "Clear", run: () => (term.clear(), term.clearSelection()) },
    ];

    onMount(() => {
        term = new Terminal({ fontFamily: '"Geist Mono Variable", ui-monospace, monospace', fontSize: terminalFontSize(prefs.fontSize), lineHeight: 1.25, cursorBlink: true, scrollback: 5000, allowProposedApi: false, allowTransparency: true });
        fit = new FitAddon();
        term.loadAddon(fit);
        term.open(container);
        // Asked for by xterm only for the line under the pointer, as it moves there: nothing per chunk of output.
        term.registerLinkProvider(linkProvider(term, {
            exists: (paths) => (elsewhere ? Promise.resolve(paths.map(() => null)) : rpc.call("fs.exists", { ...scope(), paths })),
            openUrl: (url) => void openUrl(url),
            openFile: (path, line, col) => void openInEditor(path, line, { col, ...scope() }),
            // The link's tooltip, drawn as the app's are (ui/Tooltip): on a mark at the pointer, which the tooltips find
            // by its data-tip as they would one pointed at.
            hint: (l, on, at) => {
                tipAt.dispatchEvent(new PointerEvent("pointerout", { bubbles: true, pointerType: "mouse" }));
                delete tipAt.dataset.tip;
                if (!on || !at) return;
                const box = tipAt.parentElement!.getBoundingClientRect();
                tipAt.style.left = `${at.clientX - box.left}px`;
                tipAt.style.top = `${at.clientY - box.top - 8}px`;
                tipAt.dataset.tip = l.kind === "path" ? "Open in editor" : session() && isLocalUrl(l.url) && browserState(session()!)?.status !== "unavailable" ? "Open in the Browser pane" : "Open in your browser";
                tipAt.dispatchEvent(new PointerEvent("pointerover", { bubbles: true, pointerType: "mouse" }));
            },
        }));
        const theme = () => {
            const style = getComputedStyle(container);
            // No ground of its own: the panel's tint over the window's glass shows through (terminal.css).
            term.options.theme = { background: "rgba(0, 0, 0, 0)", foreground: style.getPropertyValue("--fg").trim(), cursor: style.getPropertyValue("--fg").trim(), selectionBackground: "#80808060" };
        };
        theme();
        const themeObserver = new MutationObserver(theme);
        themeObserver.observe(document.documentElement, { attributes: true, attributeFilter: ["data-theme"] });
        term.attachCustomKeyEventHandler((e) => {
            // Leave the app's toggle (and its chords), Quit and clipboard shortcuts to their owners.
            if (quitsApp(e) || terminalKey(e) === "app") return false;
            if (isMod(e) && e.key.toLowerCase() === "c" && term.hasSelection()) {
                if (e.type === "keydown") void copyText(term.getSelection());
                return false;
            }
            return true;
        });
        const input = term.onData((data) => shell.input(data, replayWrites > 0));
        const off = link.onEvent((e) => shell.heard(e));
        const stateOff = link.onState((state) => shell.conn(state === "open"));
        // While the panels slide, the panel keeps one size (lib/layout.ts heldSizes): this fits once as it opens.
        const observer = new ResizeObserver(() => { cancelAnimationFrame(fitting); fitting = requestAnimationFrame(() => shell.fit(true)); });
        observer.observe(container);
        shell.show();
        onCleanup(() => {
            disposed = true;
            cancelAnimationFrame(fitting);
            observer.disconnect();
            themeObserver.disconnect();
            input.dispose(); off(); stateOff();
            // Only an explicit tab close stops its shell; unmounting the panel does not.
            shell.close();
            term.dispose();
        });
    });
    createEffect(() => { if (p.visible) requestAnimationFrame(() => { if (!disposed && term) { shell.fit(); takeKeys(); } }); });
    // Settings → Appearance → Text size: the cells follow it, and the shell gets the new size.
    createEffect(on(() => prefs.fontSize, (size) => { if (term && !disposed) { term.options.fontSize = terminalFontSize(size); shell.fit(true); } }, { defer: true }));
    createEffect(() => p.onEnded?.(!!ended() || away()));
    return <div class="tty terminal-screen" style={{ display: p.visible ? "flex" : "none" }}>
        <span class="tty-tip" ref={tipAt} aria-hidden="true" />
        <div class="terminal-emulator" ref={container} on:keydown={used} on:pointerdown={used} on:wheel={used} on:focusout={used} onContextMenu={contextMenu} />
        <Menu label="Terminal actions" open={!!menuAt()} point={menuAt()} anchor={() => container} returnFocus={() => term.textarea} onClose={closeMenu} width={200}>
            <For each={menuItems()}>{(it) => (
                <button role="menuitem" class="menu-item compact" disabled={it.off} onClick={() => (closeMenu(), it.run())}>
                    <it.icon size={14} /> <span class="menu-item-name">{it.label}</span>
                </button>
            )}</For>
        </Menu>
        <Show when={shell.loginNotice}><div class="tty-ended">
            <span>{shell.loginNotice}</span>
            <Show when={!away() && !ended()}><button class="btn btn-sm" disabled={conn() !== "open" || restarting()} onClick={restart}>{shell.restartLabel}</button></Show>
        </div></Show>
        <Show when={away() || ended()}><div class="tty-ended">
            <span>{away() ? "Disconnected. The process stays on the server and reconnects here." : ended()}</span>
            <Show when={!away()}><button class="btn btn-sm" disabled={conn() !== "open" || restarting()} onClick={restart}>{shell.restartLabel}</button></Show>
        </div></Show>
    </div>;
}
