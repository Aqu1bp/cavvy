// What several commands print and ask with.

import { spawnSync } from "bun";
import { type SettingsScope, settingsPath } from "../config/settings";
import { isWebUrl } from "../mcp/oauth";
import { bold, padEnd, theme } from "../ui/ansi";
import type { App } from "../ui/app";
import { MessageDialog, SelectDialog } from "../ui/dialogs";
import { childEnv } from "../util/env";
import { displayPath } from "../util/files";

export function ago(ms: number): string {
    const s = Math.max(0, Math.round((Date.now() - ms) / 1000));
    if (s < 60) return `${s}s ago`;
    if (s < 3600) return `${Math.round(s / 60)}m ago`;
    if (s < 86400) return `${Math.round(s / 3600)}h ago`;
    return `${Math.round(s / 86400)}d ago`;
}

export function heading(text: string): string {
    return bold(text);
}

export function kv(label: string, value: string, w = 18): string {
    return `  ${padEnd(theme.muted(label), w)}${value}`;
}

export async function withProgress<T>(app: App, lines: string[], fn: (signal: AbortSignal) => Promise<T>): Promise<T | undefined> {
    const ac = new AbortController();
    const d = new MessageDialog([...lines, "", theme.subtle("esc to cancel")], theme.permission, () => ac.abort());
    d.yields = true;
    app.requests.pushDialog(d);
    try {
        return await Promise.race([fn(ac.signal), new Promise<undefined>((r) => ac.signal.addEventListener("abort", () => r(undefined)))]);
    } finally {
        app.requests.popDialog(d);
    }
}

export async function confirm(app: App, title: string, header: string[] = [], yes = "Yes", no = "No"): Promise<boolean> {
    const d = new SelectDialog<boolean>({ title, header, items: [{ label: yes, value: true }, { label: no, value: false }], numbers: true });
    return (await app.requests.showDialog(d)) === true;
}

export async function copyToClipboard(text: string): Promise<string> {
    const tryCmd = (argv: string[]): boolean => {
        if (!Bun.which(argv[0]!)) return false;
        const r = spawnSync(argv, { stdin: new TextEncoder().encode(text), stdout: "ignore", stderr: "ignore", timeout: 5000, env: childEnv() });
        return r.exitCode === 0;
    };
    if (process.platform === "darwin" && tryCmd(["pbcopy"])) return "clipboard";
    if (process.platform === "win32" && tryCmd(["clip"])) return "clipboard";
    if (process.env.WAYLAND_DISPLAY && tryCmd(["wl-copy"])) return "clipboard";
    if (tryCmd(["xclip", "-selection", "clipboard"]) || tryCmd(["xsel", "--clipboard", "--input"])) return "clipboard";
    // OSC 52: works over SSH in most modern terminals.
    process.stdout.write(`\x1b]52;c;${Buffer.from(text).toString("base64")}\x07`);
    return "clipboard (via terminal OSC 52)";
}

export function scopeLabel(scope: SettingsScope, cwd: string): string {
    return `${scope} (${displayPath(settingsPath(scope, cwd), cwd)})`;
}

/** Open a link in the user's browser; the link is printed too, for when this can't. */
export function openInBrowser(url: string) {
    if (!isWebUrl(url)) return;
    // Not cmd /c start: cmd would take the URL's & as a command separator.
    const argv = process.platform === "darwin" ? ["open", url] : process.platform === "win32" ? ["rundll32", "url.dll,FileProtocolHandler", url] : ["xdg-open", url];
    try {
        Bun.spawn(argv, { stdout: "ignore", stderr: "ignore", stdin: "ignore", env: childEnv() }).exited.catch(() => undefined);
    } catch {
        // printed above
    }
}
