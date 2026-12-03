// One async git call that ends, and then a SIGTERM: sent as the call ends (in the same tick as its last
// steps, so before any handler could run), sent once nothing runs, or none, to see the process end on its own.
const { gitAsync } = await import("../../src/util/git");
const [dir, when] = process.argv.slice(2) as [string, "as-it-ends" | "after" | "none"];
const ac = new AbortController();
if (when === "as-it-ends") {
    // The call lets go of the caller's abort signal as it ends.
    const remove = ac.signal.removeEventListener.bind(ac.signal);
    ac.signal.removeEventListener = ((...args: Parameters<typeof remove>) => {
        process.kill(process.pid, "SIGTERM");
        return remove(...args);
    }) as typeof remove;
}
const head = await gitAsync(dir, ["rev-parse", "HEAD"], { signal: ac.signal });
process.stdout.write(`${head ? "ran" : "failed"}\n`);
if (when === "after") process.kill(process.pid, "SIGTERM");
if (when !== "none") setTimeout(() => process.stdout.write("still running\n"), 1000);
