import { router } from "expo-router";

/** A sub-agent's own view, as a screen over the session. From a sheet, the sheet goes first (a screen pushed over one opens inside it). */
export function openAgent(sessionKey: string, agentId: string, fromSheet: boolean) {
    if (fromSheet) router.back();
    router.push({ pathname: "/agent" as never, params: { key: sessionKey, agent: agentId } });
}
