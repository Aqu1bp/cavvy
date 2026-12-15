// The short request/response part of both CLI protocols. A timeout only retires the request. It doesn't
// mean the CLI rejected it, and a late answer mustn't complete another request.

export const requestTiming = { controlMs: 30_000 };

export class ControlTimeout extends Error {}
export class ControlStopped extends Error {}

interface Pending {
    resolve(value: any): void;
    reject(error: Error): void;
    timer?: ReturnType<typeof setTimeout>;
    detach?: () => void;
}

export class PendingRequests {
    private pending = new Map<number, Pending>();

    wait(id: number, method: string, timeoutMs = requestTiming.controlMs, signal?: AbortSignal): Promise<any> {
        return new Promise((resolve, reject) => {
            const entry: Pending = { resolve, reject };
            if (timeoutMs > 0) {
                entry.timer = setTimeout(() => {
                    this.take(id)?.reject(new ControlTimeout(`No answer to ${method} after ${timeoutMs / 1000} seconds.`));
                }, timeoutMs);
            }
            this.pending.set(id, entry);
            if (signal) {
                const abort = () => this.take(id)?.reject(new ControlStopped(`Stopped waiting for ${method}.`));
                entry.detach = () => signal.removeEventListener("abort", abort);
                signal.addEventListener("abort", abort, { once: true });
                if (signal.aborted) abort();
            }
        });
    }

    take(id: number): Pending | undefined {
        const entry = this.pending.get(id);
        if (entry) {
            this.pending.delete(id);
            clearTimeout(entry.timer);
            entry.detach?.();
        }
        return entry;
    }

    close(error: Error) {
        for (const id of this.pending.keys()) this.take(id)!.reject(error);
    }
}
