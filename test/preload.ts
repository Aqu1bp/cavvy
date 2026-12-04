import { afterAll, afterEach } from "bun:test";
import { mkdtempSync, rmSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";

// Run before test modules import application code, without replacing explicit isolation.
if (!process.env.CAVVY_HOME) {
    const home = mkdtempSync(join(tmpdir(), "cavvy-test-preload-"));
    process.env.CAVVY_HOME = home;
    ((globalThis as { __cavvyTestDirs?: string[] }).__cavvyTestDirs ??= []).push(home);
    process.on("exit", () => {
        try { rmSync(home, { recursive: true, force: true }); } catch { /* Best-effort cleanup. */ }
    });
}
process.env.CAVVY_NO_KEYCHAIN ??= "1";
// Tests never build or run the real Mac app helper (src/desktop/helper.ts): each run of it can add an entry to
// macOS's privacy lists. A live run opts in with CAVVY_DESKTOP_LIVE=1. A test that reached for it fails, even where
// the refusal was caught on the way.
process.env.CAVVY_TEST = "1";
afterEach(() => {
    const g = globalThis as Record<symbol, number>;
    const refused = g[Symbol.for("cavvy.desktop.realHelperRefused")];
    if (!refused) return;
    g[Symbol.for("cavvy.desktop.realHelperRefused")] = 0;
    throw new Error("This test reached for the real Cavvy Desktop Control: use a fake helper (setDesktopHelperStarter), or set CAVVY_DESKTOP_LIVE=1 for a live run.");
});
// No real inhibitor while tests run turns (src/agent/keep-awake.ts): bun test runs no "exit" handlers to stop it.
process.env.CAVVY_NO_KEEP_AWAKE ??= "1";

// After the last test file: the folders test/helpers/isolate.ts made (`bun test` doesn't run "exit" handlers).
afterAll(() => {
    if (process.env.CAVVY_KEEP_TEST_DIRS) return;
    for (const d of (globalThis as { __cavvyTestDirs?: string[] }).__cavvyTestDirs?.splice(0) ?? []) {
        try { rmSync(d, { recursive: true, force: true }); } catch { /* Best effort. */ }
    }
});
