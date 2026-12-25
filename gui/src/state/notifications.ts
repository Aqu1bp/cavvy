import { batch, createSignal } from "solid-js";
import type { ServerEvent } from "@shared/protocol";
import { focused, isPhone, notify } from "../lib/platform";
import { prefs, setPrefs } from "./prefs";
import { COALESCE_MS, combineEnded, noticeRoute } from "../lib/background";
import { setAgentFocus, setInspectorPane, setReview } from "./ui";
import { app } from "./app";
import { activate } from "./navigation";

/** Background tasks whose end was told here (a toast or a notification), by tag: once each. */
const toldEnded = new Set<string>();

/** A background task ended on its own: a desktop notification, unless its session is the one in view. */
export function backgroundEnded(ev: Extract<ServerEvent, { type: "notify" }>) {
    const tag = ev.tag ?? `${ev.sessionId}:${ev.body}`;
    const route = noticeRoute({ focused: focused(), active: app.activeId === ev.sessionId, notifications: prefs.notifications, seen: toldEnded.has(tag) });
    if (route === "none") return;
    toldEnded.add(tag);
    const reveal = () => {
        void activate(ev.sessionId);
        revealBackground(ev.sessionId);
    };
    desktopEnded(ev.sessionId, ev.title, ev.body, tag, reveal);
}

/** A session's task endings waiting a moment to go out as one desktop notification. */
const gathering = new Map<string, { title: string; bodies: string[]; tags: string[] }>();

/** A desktop notification for task endings: those close together (a burst) go as one, so they don't pile up. */
function desktopEnded(sessionId: string, title: string, body: string, tag: string, reveal: () => void) {
    let g = gathering.get(sessionId);
    if (!g) {
        const batch = (g = { title, bodies: [], tags: [] });
        gathering.set(sessionId, batch);
        setTimeout(() => {
            gathering.delete(sessionId);
            void notify(batch.title, combineEnded(batch.bodies), reveal, { tag: batch.tags.length === 1 ? batch.tags[0] : `background:${sessionId}`, ...(isPhone ? { id: sessionId } : {}) });
        }, COALESCE_MS);
    }
    g.bodies.push(body);
    g.tags.push(tag);
}

/** Counts each time the list is asked for: all of it shows again, whatever was filtered (TasksPane). */
export const [backgroundAsked, setBackgroundAsked] = createSignal(0);

/** Notifications, /tasks and the composer open the same combined list. */
export function revealBackground(sessionId = app.activeId) {
    if (!sessionId) return;
    batch(() => {
        setBackgroundAsked((n) => n + 1);
        setAgentFocus(undefined);
        setReview(undefined);
        setInspectorPane("tasks");
        setPrefs("panel", true);
    });
}
