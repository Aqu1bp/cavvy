// The pages opened in Home follow the first message from that folder on that machine.
import type { BrowserState } from "@shared/protocol";
import type { Rpc } from "../lib/rpc";
import { handOver } from "./actions";
import { reportError, rpc } from "./app";
import { adoptBrowserState, browserState } from "./browser";

type Folder = { cwd: string; on?: string; link: Rpc };
type Desktop = { local?: Rpc; moved: (session: string, state: BrowserState) => Promise<void> };

let last = 0;
let current: (Folder & { id: string }) | undefined;
let stop: (() => void) | undefined;

export const projectFor = (id: string) => current?.id === id ? current : undefined;

function forget() {
    stop?.();
    stop = undefined;
    current = undefined;
    handOver.pages = undefined;
}

/** A Mac lending its browser to a server opens the pages here. The folder still belongs to the server. */
export async function openProjectBrowser({ cwd, on, link }: Folder, desktop?: Desktop) {
    const request = ++last;
    if (current && (current.cwd !== cwd || current.on !== on)) forget();
    const local = desktop?.local;
    const here = on && local ? await local.call("projects.browser", { cwd, server: on }).catch(() => undefined) : undefined;
    if (request !== last) return;
    const { id } = here ?? await link.call("projects.browser", { cwd });
    if (request !== last) return;
    const at = here && local ? local : link;
    forget();
    const project = { id, cwd, on, link: at };
    current = project;
    // A folder's id isn't a session. Follow its own connection even when the pane is hidden.
    if (at !== rpc) stop = at.onEvent(e => e.type === "browser.state" && e.sessionId === id && adoptBrowserState(id, e.state));

    async function move(sessionId: string) {
        const moved = await at.call("projects.browserMove", { sessionId, projectId: id });
        if (!moved) return;
        if (desktop) await desktop.moved(sessionId, moved.state);
        else adoptBrowserState(sessionId, moved.state);
    }
    handOver.pages = async (session, from, there) => {
        if (current !== project || from !== cwd || there !== on || !browserState(id)?.tabs.length) return;
        // Claim once, before awaiting the move. A slow browser can finish after the first message.
        ++last;
        forget();
        let timer: ReturnType<typeof setTimeout> | undefined;
        const limit = new Promise<void>(resolve => { timer = setTimeout(resolve, 2000); });
        try { await Promise.race([move(session).catch(reportError), limit]); }
        finally { clearTimeout(timer); }
    };
    return { id, on: here ? undefined : on, link: at };
}
