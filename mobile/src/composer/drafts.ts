// What's written in a session's box and not sent, kept for that session, as the desktop keeps it
// (gui/src/lib/drafts.ts): going back and opening the session again finds it there, and so does the next launch.
// Text only, never pictures or files. What looks like a key or a sign-in isn't written to the phone's storage: it
// stays until the app closes. A draft not touched for 30 days goes, and only the latest 100 are kept.

import { AppState } from "react-native";
import { matchesSecretPattern } from "../../../src/util/secret-patterns";
import { flush, readJson, writeJson } from "../state/persist";

const KEY = "drafts";
const MAX_AGE = 30 * 24 * 60 * 60 * 1000;
const LIMIT = 100;
/** Written this long after the last change: not at each key. */
const SAVE_AFTER = 400;

type Saved = [session: string, text: string, at: number][];

/** As the desktop: what it can't keep on disk. */
const privateText = (t: string) => /^\s*\/login\b/im.test(t) || /\bsk-[A-Za-z0-9_-]{20,}/.test(t) || matchesSecretPattern(t);

const kept = new Map<string, { text: string; at: number }>();
for (const [session, text, at] of readJson<Saved>(KEY, [])) {
    if (typeof session === "string" && typeof text === "string" && typeof at === "number" && Date.now() - at < MAX_AGE) kept.set(session, { text, at });
}

let timer: ReturnType<typeof setTimeout> | undefined;

function save() {
    timer = undefined;
    const list: Saved = [...kept]
        .filter(([, d]) => !privateText(d.text))
        .sort((a, b) => a[1].at - b[1].at)
        .slice(-LIMIT)
        .map(([session, d]) => [session, d.text, d.at]);
    writeJson(KEY, list.length ? list : undefined);
}

/** What's waiting in the session's box. */
export const draftOf = (session: string) => kept.get(session)?.text ?? "";

/** The session's box now holds `text` (empty: nothing waits). */
export function keepDraft(session: string, text: string) {
    if ((kept.get(session)?.text ?? "") === text) return;
    if (text) kept.set(session, { text, at: Date.now() });
    else kept.delete(session);
    clearTimeout(timer);
    timer = setTimeout(save, SAVE_AFTER);
}

// Leaving the app (it may be closed from the switcher next): written now.
AppState.addEventListener("change", (state) => {
    if (state === "active" || !timer) return;
    clearTimeout(timer);
    save();
    flush();
});
