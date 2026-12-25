import { createStore } from "solid-js/store";
import { RpcError } from "../lib/rpc";
import { repeatedToast, ToastLifetime, toastMs, type Toast, type ToastAction } from "../lib/toasts";

// ---------------------------------------------------------------------------
// Toasts
//
// Confirmations and notices drop into the title bar's row (Toasts.tsx), at most two, each for a
// moment. Errors don't: they're cards by the composer (ErrorCards.tsx) and stay until they're
// dismissed, or until the code that raised them clears them. A repeat bumps the count of the one up.

// Two rows fit in the title bar's row.
const MAX_TOASTS = 2;
const MAX_QUEUED_TOASTS = 10;
/** Errors waiting to be dismissed: past this many, the oldest without an action goes. */
const MAX_ERRORS = 20;
let toastId = 0;
export const [toasts, setToasts] = createStore<Toast[]>([]);
const toastTimers = new Map<number, { life: ToastLifetime; duration: number; message: string; timer?: ReturnType<typeof setTimeout> }>();
const toastQueue: (Toast & { duration: number })[] = [];

export const isError = (t: Toast) => t.level === "error";
/** The title bar's toasts: all but the errors. */
const notices = () => toasts.filter((t) => !isError(t));

function showQueuedToasts() {
    while (notices().length < MAX_TOASTS && toastQueue.length) {
        const { duration, ...item } = toastQueue.shift()!;
        // Waiting in the queue uses none of the toast's visible lifetime.
        const life = new ToastLifetime(duration, performance.now());
        if (document.hidden) life.pause("hidden", performance.now());
        toastTimers.set(item.id, { life, duration, message: item.message });
        setToasts((t) => [...t, item]);
        scheduleToast(item.id);
    }
}

function scheduleToast(id: number) {
    const entry = toastTimers.get(id);
    if (!entry) return;
    clearTimeout(entry.timer);
    entry.timer = undefined;
    // An error waits for you.
    if (toasts.find((t) => t.id === id)?.level === "error") return;
    if (!entry.life.paused) entry.timer = setTimeout(() => dismissToast(id), entry.life.remaining(performance.now()));
}

export function pauseToast(id: number, reason: "hover" | "focus" | "hidden", paused: boolean) {
    const entry = toastTimers.get(id);
    if (!entry) return;
    if (paused) entry.life.pause(reason, performance.now());
    else entry.life.resume(reason, performance.now());
    scheduleToast(id);
}

export function toast(message: string, level: Toast["level"] = "info", actionOrActions?: ToastAction | ToastAction[], ms?: number) {
    const [action, ...additionalActions] = Array.isArray(actionOrActions) ? actionOrActions : actionOrActions ? [actionOrActions] : [];
    const existing = repeatedToast(toasts, message, level, action);
    if (existing) {
        const index = toasts.findIndex((t) => t.id === existing.id);
        setToasts(index, "count", existing.count + 1);
        toastTimers.get(existing.id)?.life.restart(toastMs(level, ms, action), performance.now());
        scheduleToast(existing.id);
        return;
    }
    const item: Toast = { id: ++toastId, level, message, count: 1, action, additionalActions: additionalActions.length ? additionalActions : undefined };
    const duration = toastMs(level, ms, action);
    if (level === "error") {
        // An error's action is a fix ("Show", "Try again"), not one operation's Undo: the same error with the same
        // fix is one card, counted, with the latest fix (repeatedToast keeps every Undo apart, so it doesn't merge these).
        const same = action && toasts.find((t) => isError(t) && !t.running && t.message === message && t.action?.label === action.label);
        if (same) {
            setToasts(toasts.indexOf(same), { count: same.count + 1, action, additionalActions: item.additionalActions });
            return;
        }
        // Straight into the error stack, which keeps them (it shows two and counts the rest).
        toastTimers.set(item.id, { life: new ToastLifetime(duration, performance.now()), duration, message });
        setToasts((t) => [...t, item]);
        capErrors(item.id);
        return;
    }
    const waiting = repeatedToast(toastQueue, message, level, action);
    if (waiting) {
        waiting.count++;
        return;
    }
    toastQueue.push({ ...item, duration });
    if (notices().length >= MAX_TOASTS) {
        const idle = notices().find((t) => !t.action && !t.running && !toastTimers.get(t.id)?.life.interacting);
        if (idle) dismissToast(idle.id);
    }
    showQueuedToasts();
    while (toastQueue.length > MAX_QUEUED_TOASTS) {
        const oldest = toastQueue.findIndex((t) => !t.action);
        // Recovery actions take precedence over the queue limit when none can be dropped.
        if (oldest < 0) break;
        toastQueue.splice(oldest, 1);
    }
}

/**
 * Past the cap the oldest errors go: ones without a fix first, then the oldest not running its fix.
 * Never `added`, the error just raised (it's the one you haven't seen yet). While every other error is
 * running its fix, there may be more for a moment: each fix as it ends calls this again (runToastChoice).
 */
function capErrors(added: number) {
    for (;;) {
        const errors = toasts.filter(isError);
        if (errors.length <= MAX_ERRORS) return;
        const others = errors.filter((t) => t.id !== added && !t.running);
        const oldest = others.find((t) => !t.action) ?? others[0];
        if (!oldest) return;
        dismissToast(oldest.id);
    }
}

/** A note that no longer holds (what it offered is done): taken away, shown or still waiting its turn. */
export function withdrawToast(message: string) {
    for (let i = toastQueue.length - 1; i >= 0; i--) if (toastQueue[i]!.message === message) toastQueue.splice(i, 1);
    for (const t of toasts.filter((t) => t.message === message && !isError(t))) dismissToast(t.id);
}

export function dismissToast(id: number) {
    clearTimeout(toastTimers.get(id)?.timer);
    toastTimers.delete(id);
    setToasts((t) => t.filter((x) => x.id !== id));
    showQueuedToasts();
}

export function runToastAction(id: number) {
    return runToastChoice(id, 0);
}

export async function runToastChoice(id: number, index: number) {
    const item = toasts.find((t) => t.id === id);
    const entry = toastTimers.get(id);
    const action = index === 0 ? item?.action : item?.additionalActions?.[index - 1];
    if (!action || item?.running || !entry) return;
    setToasts((t) => t.id === id, "running", true);
    entry.life.pause("action", performance.now());
    scheduleToast(id);
    try {
        if ((await action.run()) !== false) {
            dismissToast(id);
            return;
        }
        throw new RpcError("Action failed. Try again.");
    } catch (e) {
        if (!toasts.some((t) => t.id === id)) {
            reportError(e);
            return;
        }
        // The toast itself becomes the error card, keeping its action for an explicit retry (a separate
        // error would leave the failed Undo to time out). Its place in the title bar frees.
        const message = e instanceof Error ? e.message : String(e);
        setToasts((t) => t.id === id, { level: "error", message: `${entry.message}: ${message}` });
        showQueuedToasts();
    } finally {
        // A failed action gets its full lifetime again (an error's has no end), never an automatic retry.
        entry.life.restart(entry.duration, performance.now());
        entry.life.resume("action", performance.now());
        setToasts((t) => t.id === id, "running", false);
        scheduleToast(id);
        // Running, it couldn't go to keep the cap; now it, or another, can (this one's kept if it failed again).
        capErrors(id);
    }
}

export function reportError(e: unknown) {
    const msg = e instanceof Error ? e.message : String(e);
    toast(msg, "error");
}
