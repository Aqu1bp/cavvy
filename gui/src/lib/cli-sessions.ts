import type { CliSessionInfo, CliSessionsList, ProviderInfo } from "@shared/protocol";

/** Conversations already in Cavvy are in the session list. Keep the CLI's
 * identity with the id, including when two providers use the same id. */
export const cliKey = (s: CliSessionInfo) => `${s.source}:${s.id}`;

export function terminalList(list: CliSessionsList | undefined) {
    const sessions = (list?.sessions ?? []).filter((s) => !s.cavvyId).sort((a, b) => b.updatedAt - a.updatedAt);
    const sources = list?.sources ?? [];
    const name = (id: string) => sources.find((s) => s.source === id)?.name ?? id;
    // The provider may have just been turned on or off in Settings.
    const enabled = (id: string, providers: readonly Pick<ProviderInfo, "id" | "configured">[]) =>
        providers.find((p) => p.id === id)?.configured ?? sources.find((s) => s.source === id)?.enabled ?? false;
    const older = sources.reduce((n, s) => n + s.more, 0);
    const foot = older ? `${older} older ${older === 1 ? "session" : "sessions"} not shown` : undefined;
    return { sessions, name, enabled, foot };
}
