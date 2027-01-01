// What's large (pictures) comes over a second connection to its machine, whose bytes give way there to the first's
// (src/link/link.ts `pictures`). On the conversation's own, three screenshots on a phone's worst connection held what
// was said next for more than 25 seconds.

import { LinkError, opened } from "../../../gui/src/lib/machine-links";
import { Rpc, RpcError } from "../../../gui/src/lib/rpc";
import { linkedMachine, rpc } from "../../../gui/src/state/app";
import { finishList, forgets, laneTo } from "./hub";

/** A picture looked at closely: all of its pixels, in far fewer bytes than the file (src/server/tool-images.ts fitted). */
const CLOSELY = { width: 16_383, height: 16_383 };
/** What goes over the second connection, and what it's asked with when the caller says nothing else. */
const LARGE: Record<string, object> = { "fs.image": { box: CLOSELY }, "session.toolImage": { box: CLOSELY }, "session.promptImages": { box: CLOSELY } };
/** With nothing to bring for this long, it's let go: made again when it's next needed. */
const REST_MS = 60_000;

interface Lane { link: Rpc; busy: number; rest?: ReturnType<typeof setTimeout> }
const lanes = new Map<string, Lane>();

function laneOf(on: string): Lane {
    let l = lanes.get(on);
    if (l) return l;
    const link = new Rpc(() => laneTo(on));
    // Its machine is away: tried again, as the conversation's own connection is.
    link.retriesCredentials = true;
    lanes.set(on, (l = { link, busy: 0 }));
    void link.connect();
    return l;
}
function letGo(on: string) {
    const l = lanes.get(on);
    if (!l) return;
    lanes.delete(on);
    clearTimeout(l.rest);
    l.link.close();
}
forgets.add(letGo);

async function over(on: string, method: string, params: object): Promise<unknown> {
    const l = laneOf(on);
    l.busy++;
    clearTimeout(l.rest);
    try {
        await opened(l.link, on);
        return await (l.link.call as (m: string, p: unknown) => Promise<unknown>)(method, params);
    } catch (e) {
        // Down to the connection, not to what was asked: said as any call's is.
        throw e instanceof LinkError ? new RpcError(e.message, "disconnected") : e;
    } finally {
        if (!--l.busy && lanes.get(on) === l) l.rest = setTimeout(() => letGo(on), REST_MS);
    }
}

const usual = rpc.route;
rpc.route = (method, params) => {
    const p = params as { id?: string; sessionId?: string } | undefined;
    const id = p?.sessionId ?? p?.id;
    const at = (LARGE[method] || method === "session.open") && id !== undefined ? linkedMachine(id) : undefined;
    if (at?.on && LARGE[method]) return over(at.on, method, { ...LARGE[method], ...p });
    const sent = usual?.(method, params);
    // A large list paused after the first screen can go behind the chat now.
    if (sent && at?.on && method === "session.open") finishList(at.on);
    return sent;
};

/** How long `backOn` waits before it says not yet: who asked may have gone meanwhile. */
const BACK_MS = 20_000;
/** Whether the connection `session` is on is there: once it is, or after a while without. (One that isn't open here has none to wait for.) */
export function backOn(session: string): Promise<boolean> {
    const link = linkedMachine(session)?.link;
    if (!link || link.state === "open") return Promise.resolve(true);
    return new Promise((done) => {
        const end = (back: boolean) => {
            off();
            clearTimeout(late);
            done(back);
        };
        const off = link.onState((s) => s === "open" && end(true));
        const late = setTimeout(() => end(false), BACK_MS);
    });
}
