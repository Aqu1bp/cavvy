// Where the window runs: a phone. Stands in for gui/src/lib/platform.ts when the core is bundled (build.ts), with
// everything that file says. The window's "own machine" is the phone itself (hub.ts), so the Mac and the servers are
// each another machine of its, reached over their own connections.

import type { Credentials } from "../../../gui/src/lib/rpc";
import type { ElectronBridge, Os } from "../../../gui/src/lib/platform";
import { ask } from "./shims";
export type * from "../../../gui/src/lib/platform";

export const isTauri = false;
export const electron: ElectronBridge | undefined = undefined;
export const isElectron = false;
export const isDesktop = false;
export const isPhone = true;
export const serversUi = () => import("./servers-ui");
export const setupUi = () => import("../../../gui/src/state/setup");
export const themeEvents = () => import("../../../gui/src/state/theme-events");
export const MACHINE_KEY = "cavvy.machine";
export const machine: string | undefined = undefined;
export const os: Os = "other";
export const mod = "Ctrl";
export const isMod = () => false;
export const canReveal = false;
export const isWindowShown = () => true;
export const showWindow = () => {};
export const forgetToken = () => {};
export const windowCommand = () => Promise.resolve(undefined);
export const setNativeTheme = () => Promise.resolve();
export const revealPath = () => Promise.resolve();

let key: string | undefined;
/** The phone's own, for as long as the app's installed: its terminals are its again when it's back. */
export function windowKey(): string {
    if (key) return key;
    const kept = localStorage.getItem("cavvy.window");
    if (kept && /^[0-9a-f]{32}$/.test(kept)) return (key = kept);
    key = Array.from(crypto.getRandomValues(new Uint8Array(16)), (b) => b.toString(16).padStart(2, "0")).join("");
    localStorage.setItem("cavvy.window", key);
    return key;
}

/** The phone's own machine (hub.ts). */
export const credentials = async (): Promise<Credentials | undefined> => ({ url: "phone://hub", token: "" });

export async function openExternal(url: string) {
    if (/^(https?:|mailto:)/i.test(url)) await ask("open", { url });
}
export async function copyText(text: string): Promise<boolean> {
    return ask("copy", { text }).then(() => true, () => false);
}

/** What a notification does when it's tapped, by its id. */
const taps = new Map<string, () => void>();
export async function notify(title: string, body: string, onClick?: () => void, opts: { tag?: string; id?: string } = {}) {
    const id = opts.tag ?? `n${Date.now()}`;
    if (onClick) {
        taps.set(id, onClick);
        if (taps.size > 50) taps.delete(taps.keys().next().value!);
    }
    await ask("notify", { id, title, body, // One of another machine's says which in its tag alone (state/other-machines.ts).
    session: opts.id ?? /^machine:.*:([^:]+)$/s.exec(opts.tag ?? "")?.[1] }).catch(() => undefined);
}
export const tapped = (id: string) => taps.get(id)?.();
export function tagId(tag: string): number {
    let h = 0;
    for (let i = 0; i < tag.length; i++) h = (Math.imul(h, 31) + tag.charCodeAt(i)) | 0;
    return h;
}
export const focused = () => !document.hidden;
