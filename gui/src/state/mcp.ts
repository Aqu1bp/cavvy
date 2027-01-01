// The session's MCP list, the selected server's approval card and actions on that exact card.
// The Mac owns a dialog. On the phone each open page owns its own instance.
import { batch, createEffect, createMemo, createSignal, on, onCleanup, type Accessor } from "solid-js";
import type { McpListInfo, McpServerInfo } from "@shared/protocol";
import { mcpChoices } from "../../../src/mcp/presentation";
import { mergeMcpStatus } from "../lib/mcp";
import { machine } from "../lib/platform";
import { SessionRequestGate } from "../lib/session-request-gate";
import { awayMachine, handleFor, reportError, requestTrust, rpc, rpcFor, toast } from "./app";
import { sessionReadReady } from "./changes";

const changes = {
    reject: "session.mcpReject",
    revoke: "session.mcpRevoke",
    reconnect: "session.mcpReconnect",
    signout: "session.mcpSignOut",
} as const;
export type McpAction = keyof typeof changes | "approve" | "trust" | "signin" | "link";
interface Browser {
    /** A browser can reserve a tab synchronously, while this is still a click. */
    begin: (label: string) => { show: (url: string) => void | Promise<void>; cancel?: () => void };
    /** In a desktop window on a server, this computer answers the callback. */
    local?: typeof rpc;
}
const message = (e: unknown) => (e as Error)?.message || String(e);

export function mcpPanel(open: Accessor<{ focus?: string } | undefined>, active: Accessor<string | undefined>, browser: Browser) {
    const [id, setId] = createSignal<string>();
    const [list, setList] = createSignal<McpListInfo>();
    const [error, setError] = createSignal<string>();
    const [chosen, choose] = createSignal<string>();
    const [detail, setDetail] = createSignal<{ source: McpServerInfo; result?: McpListInfo; error?: string }>();
    const [busy, setBusy] = createSignal(false);
    const [link, setLink] = createSignal<{ source: McpServerInfo; url: string }>();
    const requests = new SessionRequestGate(() => open() ? active() : undefined);
    const handle = () => id() ? handleFor(id()) : undefined;
    const ready = createMemo(() => {
        const h = handleFor(active());
        return Boolean(h && sessionReadReady(h));
    });
    const live = createMemo(() => new Map((handle()?.view.state.mcp ?? []).map((s) => [s.name, s])));
    // Tools and warnings update in place. Membership, approvals and sign-in require fresh descriptions.
    const shape = createMemo(() => JSON.stringify([...live().values()].map((s) =>
        [s.name, s.source, s.approval?.state, s.approval?.reason, s.approval?.viaAll, s.status === "needs-auth"],
    )));
    let revision = 0;
    let task = 0;
    let reserved: ReturnType<Browser["begin"]> | undefined;
    const cancelPage = () => {
        if (!reserved) return;
        const page = reserved;
        reserved = undefined;
        task++;
        setBusy(false);
        page.cancel?.();
    };
    let lastShape: string | undefined;
    const refresh = async () => {
        const request = requests.capture();
        if (!request) return;
        const mine = ++revision;
        lastShape = shape();
        batch(() => { setError(undefined); setList(undefined); setLink(undefined); });
        try {
            const result = await rpc.call("session.mcp", { id: request.id });
            if (request.current() && mine === revision) setList(result);
        } catch (e) {
            if (request.current() && mine === revision) {
                setError(message(e));
                if (ready()) reportError(e);
            }
        }
    };
    createEffect(on(open, (o) => {
        const sid = o ? active() : undefined;
        requests.open(sid);
        setId(sid);
        setBusy(false);
        choose(o?.focus);
        if (sid) void refresh();
        else setList(undefined);
    }));
    onCleanup(() => { requests.open(); cancelPage(); });
    createEffect(on(shape, (next) => {
        if (id() && next !== lastShape) void refresh();
    }, { defer: true }));

    const servers = createMemo(() => (list()?.servers ?? []).map((s) => mergeMcpStatus(s, live().get(s.name))));
    const summary = createMemo(() => list()?.servers.find((s) => s.name === chosen()));
    // A render effect can run before the fetch effect clears its last reply. Only ever expose
    // a reply for this exact summary, even when two successive lists name the same server.
    const full = createMemo(() => detail()?.source === summary() ? detail() : undefined);
    const detailError = () => full()?.error;
    createEffect(on(ready, (ok) => {
        if (ok && (!list() || detailError())) void refresh();
    }, { defer: true }));
    createEffect(on(summary, (s) => {
        cancelPage();
        setDetail(undefined);
        setLink(undefined);
        if (!s?.partial) return;
        const request = requests.capture();
        if (!request) return;
        let disposed = false;
        onCleanup(() => { disposed = true; });
        const current = () => !disposed && request.current() && s === summary();
        void rpc.call("session.mcp", { id: request.id, name: s.name }).then((one) => {
            if (!current()) return;
            const server = one.servers[0];
            if (server?.name === s.name && !server.partial) setDetail({ source: s, result: one });
            else setDetail({ source: s, error: server ? "Couldn't load the server details." : "Not there any more." });
        }, (e) => { if (current()) setDetail({ source: s, error: message(e) }); });
    }));

    // Taps can reach the phone core after the page has drawn a different description.
    let nextCard = 0;
    const card = createMemo(() => {
        const s = summary();
        if (!s) return;
        const context = s.partial ? full()?.result : list();
        const shown = s.partial ? context?.servers[0] : s;
        if (!context || !shown || shown.name !== s.name) return;
        const server = mergeMcpStatus(shown, live().get(s.name));
        return { source: s, server, list: context, choices: mcpChoices(server), key: ++nextCard, link: link()?.source === s ? link()!.url : undefined };
    });

    const run = async (what: McpAction, key: number) => {
        const request = requests.capture();
        const shown = card();
        if (!request || !shown || key !== shown.key || busy()) return;
        const { choices, server: s, list: context } = shown;
        const { id: sid, current } = request;
        const name = s.name;
        if (what === "trust") {
            const cwd = handle()?.view.state.cwd;
            if (!cwd || !choices.review || !context.trusted || context.userTrusted) return;
            requestTrust(cwd, () => {
                if (current()) void refresh();
            }, "mcp-approval", undefined, rpcFor(sid), awayMachine(sid));
            return;
        }
        const mine = revision;
        const action = ++task;
        const sameList = () => current() && mine === revision;
        const afterChange = (result: McpListInfo) => {
            if (!current()) return;
            // A refresh that started during the action may have read the old configuration,
            // or one even newer than this reply. Read again after the write in that case.
            if (mine === revision) setList(result);
            else void refresh();
        };
        setBusy(true);
        try {
            if (what === "approve") {
                if (!choices.approve || !s.fingerprint || !context.trusted || !context.userTrusted) return;
                const r = await rpc.call("session.mcpApprove", { id: sid, name, fingerprint: s.fingerprint });
                afterChange(r.list);
                if (current() && !r.approved) toast(`Not approved: ${s.label} changed. Review it again.`, "warn");
            } else if (what === "signin" || what === "link") {
                if (!choices.signin || (what === "link" && !shown.link)) return;
                const page = browser.begin(s.label);
                try {
                    if (what === "link") return await page.show(shown.link!);
                    reserved = page;
                    const valid = () => reserved === page && sameList() && card()?.choices.signin;
                    const { url } = await rpc.call("session.mcpSignIn", { id: sid, name });
                    if (!valid()) return;
                    if (!/^https?:\/\//i.test(url)) throw new Error("The sign-in link isn't a web page.");
                    // "" means this computer's session in a window on a server. Its callback is already local.
                    const on = awayMachine(sid) ?? machine;
                    if (on) await (browser.local ?? rpc).call("servers.mcpCallback", { name: on, url });
                    if (!valid()) return;
                    reserved = undefined;
                    setLink({ source: shown.source, url });
                    await page.show(url);
                } catch (e) {
                    if (reserved !== page && action === task) page.cancel?.();
                    if (action === task && sameList()) reportError(e);
                } finally {
                    if (reserved === page) cancelPage();
                }
            } else if (typeof what === "string" && Object.hasOwn(changes, what) && choices[what]) {
                const result = await rpc.call(changes[what], { id: sid, name });
                afterChange(result);
            }
        } catch (e) {
            if (current()) {
                reportError(e);
                if (sameList()) void refresh();
            }
        } finally {
            if (current() && action === task) setBusy(false);
        }
    };
    return { id, handle, list, error, servers, refresh, chosen, choose, card, busy, run, detailError };
}
