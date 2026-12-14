import { batch } from "solid-js";
import { prefs, setPrefs } from "./prefs";
import { focusOutOfPanel, inspectorPane, review, setInspectorPane, setReview } from "./ui";

/** Shells outlive their tab. Only the selected tool controls visibility and focus. */
export const terminalOpen = () => prefs.panel && inspectorPane() === "terminal" && !review();

export function setTerminalOpen(open: boolean) {
    batch(() => {
        if (open) {
            setReview(undefined);
            setInspectorPane("terminal");
        } else focusOutOfPanel();
        setPrefs("panel", open);
    });
}
