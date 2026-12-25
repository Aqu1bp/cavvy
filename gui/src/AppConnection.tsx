import { Match, Show, Switch } from "solid-js";
import { Unplug } from "lucide-solid";
import { app, connNote, rpc, rpcFor, serversUi } from "./state/app";
import { connFor, problemFor } from "./state/machines";
import { reportError } from "./state/toasts";
import { isDesktop, machine } from "./lib/platform";
import { Mark, Spinner } from "./components/ui/bits";

export function Disconnected() {
    // On a server, what's being reached is that server, through this computer's own Cavvy.
    if (machine) return <div class="splash" ref={(el) => void serversUi().then((m) => m.mountCover(el, () => rpc.reconnectNow()), reportError)} />;
    return (
        <div class="splash">
            <div class="splash-body">
                <Switch
                    fallback={
                        <>
                            <Mark size={40} />
                            <p class="splash-text splash-line" role="status">
                                <Spinner size={13} />
                                <span>{app.conn === "reconnecting" ? "Reconnecting to Cavvy server…" : "Starting…"}</span>
                            </p>
                            <button type="button" class="btn" onClick={() => rpc.reconnectNow()}>
                                Reconnect now
                            </button>
                        </>
                    }
                >
                    <Match when={app.conn === "unauthorized"}>
                        <Mark size={40} />
                        <h1 class="splash-title">Open Cavvy from your terminal</h1>
                        <p class="splash-text">
                            Run <code>cavvy gui</code> and use the link it opens or prints.
                        </p>
                    </Match>
                    <Match when={app.conn === "unavailable"}>
                        <Unplug size={32} class="splash-glyph" />
                        <h1 class="splash-title">Can't reach Cavvy server</h1>
                        <Show
                            when={isDesktop}
                            fallback={
                                <p class="splash-text splash-line">
                                    <Spinner size={13} />
                                    <span>
                                        Is <code>cavvy gui</code> still running? Still trying to reconnect…
                                    </span>
                                </p>
                            }
                        >
                            <p class="splash-text">The background process stopped. Quit and reopen the app.</p>
                        </Show>
                        <button type="button" class="btn" onClick={() => rpc.reconnectNow()}>
                            Reconnect now
                        </button>
                    </Match>
                </Switch>
            </div>
        </div>
    );
}

export function Reconnecting() {
    return (
        <>
            {/* The window's own connection, or the one the session on screen is shown over (another machine's). */}
            <Show when={app.conn !== "open" || connFor(app.activeId) !== "open"}>
                <div class="banner" role="status">
                    <Show
                        when={app.conn === "open" && problemFor(app.activeId)}
                        fallback={
                            <>
                                <Spinner size={12} /> {(app.conn !== "open" && connNote()) || "Not connected"} · Reconnecting…
                                <button class="link-btn" onClick={() => (app.conn !== "open" ? rpc : rpcFor(app.activeId)).reconnectNow()}>
                                    Reconnect now
                                </button>
                            </>
                        }
                    >
                        {(issue) => (
                            <>
                                {/* Tried again by itself; or that machine needs the user's word (its key, an update, starting it), asked there. */}
                                <Show when={issue().status === "failed"}><Spinner size={12} /></Show> {issue().message}
                                <Show
                                    when={issue().status !== "failed"}
                                    fallback={<button class="link-btn" onClick={() => rpcFor(app.activeId).reconnectNow()}>Reconnect now</button>}
                                >
                                    <button class="link-btn" onClick={() => void serversUi().then((m) => m.switchMachine(issue().machine || undefined, app.activeId), reportError)}>
                                        Go to {issue().machine}
                                    </button>
                                </Show>
                            </>
                        )}
                    </Show>
                </div>
            </Show>
            <Show when={app.conn === "open" && app.slowRequest}>
                <div class="banner" role="status">
                    The server is taking a while…
                </div>
            </Show>
        </>
    );
}
