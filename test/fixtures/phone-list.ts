// A test entry into the actual bundled phone core. Count reads of titles,
// including work hidden by suppressing an identical JSON emit.
import "../../mobile/core/src/main";
import { reconcile } from "solid-js/store";
import { renameMachine } from "../../mobile/core/src/hub";
import { app, setApp } from "../../gui/src/state/app";
import { snoozeSessions } from "../../gui/src/state/row-actions";
import type { SessionSummary } from "../../src/server/protocol";

let reads = 0;
function summary(i: number, title: string): SessionSummary {
    return {
        id: `sample-${i}`, cwd: "/project", projectName: "Project", model: "mock:opus", machine: "Mac",
        status: "idle", updatedAt: Date.now(), createdAt: 1, messages: 1, archived: false, pinned: false, settled: false, live: true,
        get title() { reads++; return title; },
    };
}
Object.assign((globalThis as any).phone, {
    currentList: () => new WeakRef(app.sessions),
    snoozeSessions,
    seed(n: number) {
        reads = 0;
        setApp("sessions", Array.from({ length: n }, (_, i) => summary(i, `Title ${i}`)));
        return reads;
    },
    replace(i: number, title: string) {
        reads = 0;
        setApp("sessions", (all) => all.map((s, j) => j === i ? summary(i, title) : s));
        return reads;
    },
    update(i: number, patch: Partial<SessionSummary>) {
        setApp("sessions", i, patch);
    },
    reconnect(i: number, patch: Partial<SessionSummary>) {
        const before = app.sessions[i];
        const next = app.sessions.map((s, j) => {
            if (j !== i) return { ...s };
            const { away, ...online } = s;
            return { ...online, ...patch };
        });
        setApp("sessions", reconcile(next, { key: "id" }));
        return before === app.sessions[i];
    },
    plain() { setApp("sessions", (all) => all.map((s) => ({ ...s }))); },
    select(i: number) { setApp("activeId", app.sessions[i]!.id); },
    rename(name: string) { renameMachine("Mac", name); },
});
