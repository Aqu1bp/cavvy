// Leaving a session's menu for one of its sheets or screens.

import { router } from "expo-router";

/** Closes the menu and opens `pathname` for this session. */
export function openFromMenu(pathname: string, sessionKey: string, params: Record<string, string> = {}) {
    router.back();
    router.push({ pathname: pathname as never, params: { key: sessionKey, ...params } });
}
