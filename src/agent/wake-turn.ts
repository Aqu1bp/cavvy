// An external report can start a turn even when no window is open.
import type { BackendWake } from "../backends/types";
import { getProvider } from "../providers/registry";
import { redact } from "../util/redact";
import type { Agent } from "./agent";
import type { SessionAccounts } from "./session-account";
import { formatWakes, wakeDisplay, wakesFrom, type Wake, type WakeQueue } from "./wakes";

interface Host {
    agent?: Agent;
    busy: boolean;
    toolState: { wakes?: WakeQueue };
    schedules: { resuming: boolean };
    nextQueued(): object | undefined;
    yieldIdleCompaction(): Promise<void>;
    goalPending(): boolean;
    goal?: { awaitsReports: boolean };
    startTurn(text: string, options: { kind: "wake"; display: string; wakes?: Wake[]; adopt?: BackendWake; from?: { id: string; title: string } }): Promise<unknown>;
    notice(text: string, level: "error"): void;
}

interface State {
    accounts(): SessionAccounts;
    check(): void;
    missingAccount(): boolean;
    compacting: boolean;
    closed: boolean;
    queued: number;
    blocked: boolean;
    showSender?: boolean;
}

export function wakeTurn(host: Host, state: State) {
    // The terminal can change sessions while we wait. Look up the current account queue again.
    // A CLI can have a turn waiting even when the tool queue has nothing to poke.
    const again = () => state.accounts().waiting ? state.check() : host.toolState.wakes?.poke();
    if (state.compacting) return void host.yieldIdleCompaction().then(again);
    // A held draft can wait behind a CLI's own turn, which has already started.
    if (state.closed || host.busy || (state.accounts().waiting ? host.nextQueued() : state.queued)) return;
    if (state.missingAccount()) return; // choosing an account checks again
    if (state.blocked || !host.agent || (host.goalPending() && !host.goal?.awaitsReports)) {
        setTimeout(again, 1000).unref?.();
        return;
    }
    const failed = (e: unknown) => host.notice(redact(e instanceof Error ? e.message : String(e)), "error");
    const adopt = state.accounts().take();
    if (adopt) {
        const label = adopt.label?.trim() || `${getProvider(adopt.provider)?.name ?? adopt.provider} reported back`;
        return void host.startTurn(label, { display: label, kind: "wake", adopt }).catch(failed);
    }
    // At the usage limit, tool reports go with the resume or the user's next message.
    if (host.schedules.resuming) return;
    const wakes = host.toolState.wakes?.takeForTurn();
    if (!wakes?.length) return;
    const sender = state.showSender && wakesFrom(wakes);
    const from = sender && { id: sender.id, title: redact(sender.title) };
    const display = from ? redact(wakes.map((w) => w.message ?? w.label).join("\n\n")) : wakeDisplay(wakes);
    void host.startTurn(formatWakes(wakes), { display, kind: "wake", wakes, ...(from ? { from } : {}) }).catch(failed);
}
