import { expect, jest, test } from "bun:test";
import { DelayedPending } from "../gui/src/lib/delayed-pending";

test("pending starts at 400ms, clears immediately on finish, and cancellation suppresses old waits", () => {
    jest.useFakeTimers();
    let shown = 0;
    const pending = new DelayedPending(() => shown++);
    try {
        // Fast opens (< 400 ms) never flash a loading state.
        pending.start();
        jest.advanceTimersByTime(399);
        expect(shown).toBe(0);
        pending.finish();
        jest.advanceTimersByTime(1000);
        expect(shown).toBe(0);

        // Slow opens show at 400 ms and release immediately on finish (no artificial hold).
        pending.start();
        jest.advanceTimersByTime(400);
        expect(shown).toBe(1);
        jest.advanceTimersByTime(50);
        pending.finish();
        jest.advanceTimersByTime(1000);
        expect(shown).toBe(1);

        // Restarting or cancelling suppresses any earlier timer.
        pending.start();
        jest.advanceTimersByTime(300);
        pending.start();
        jest.advanceTimersByTime(399);
        expect(shown).toBe(1);
        pending.cancel();
        jest.advanceTimersByTime(1000);
        expect(shown).toBe(1);
    } finally { pending.cancel(); jest.useRealTimers(); }
});
