// The window's own problems (gui/src/lib/problems.ts), with the page stood in for: as the desktop app's window
// (`bridge`: there's an app to tell) or as a browser tab. Prints what was told to whom. For test/problems.test.ts.
const mode = process.argv[2];
const told: unknown[] = [];
const printed: string[] = [];
const page = new EventTarget() as EventTarget & { cavvyDesktop?: unknown };
if (mode === "bridge") page.cavvyDesktop = { problem: (p: unknown) => told.push({ app: p }), problemsWatched: () => told.push("watched") };
(globalThis as { window?: unknown }).window = page;
console.error = (...a: unknown[]) => void printed.push(a.join(" "));

const { problemsToServer, reportProblem } = await import("../../gui/src/lib/problems");
// As main.tsx loads it: before anything else of the page's.
await import("../../gui/src/lib/problems-watch");

const event = (type: string, more: Record<string, unknown>) => Object.assign(new Event(type), more);
const boom = new TypeError("no such thing in /Users/alice/work/app.ts");
page.dispatchEvent(event("error", { error: boom, message: `Uncaught ${boom}` }));
page.dispatchEvent(event("unhandledrejection", { reason: new Error(`refused with sk-ant-api03-${"k".repeat(40)}`) }));
page.dispatchEvent(event("unhandledrejection", { reason: "just words" }));
// Not a failure: the rest of a ResizeObserver's callbacks wait a frame.
page.dispatchEvent(event("error", { error: null, message: "ResizeObserver loop completed with undelivered notifications." }));
// Told before there's a server to tell: it waits. Then the connection is there, and down again for the first told.
let down = true;
const send = (p: unknown) => {
    if (down) {
        down = false;
        told.push("refused");
        return false;
    }
    told.push({ server: p });
    return true;
};
problemsToServer(send);
await new Promise((r) => setTimeout(r, 10));
// It opens again: what's waiting goes.
problemsToServer(send);
reportProblem(new RangeError("drawn wrong"), "Render");
// Too long to tell whole: nothing of it is told, rather than a part cut where a secret may be.
reportProblem("y".repeat(200_001), "Render");
await new Promise((r) => setTimeout(r, 10));
process.stdout.write(JSON.stringify({ told, printed }));
