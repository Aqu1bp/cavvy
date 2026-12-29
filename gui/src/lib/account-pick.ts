import type { AccountInfo, ProviderInfo, SessionState } from "@shared/protocol";
import { baseCli } from "../../../src/backends/cli-id";

/**
 * Whether picking account `id` asks the server to switch: another account than the session's, the session's own
 * when it's missing (removed), or the one messages are held for (#410). That account may be back, added again under
 * the same id: picking it is what sends them, so the pick must reach the server even though nothing changes.
 */
export function sendsAccountPick(id: string, selected: string, o: { missing: boolean; needed: boolean }): boolean {
    return id !== selected || o.missing || o.needed;
}

/**
 * The accounts a picker offers: those that can run a turn on the machine. One that isn't signed in there (made on
 * another machine and synced by name) is left to Settings, which offers its sign-in. One not checked yet stays, as
 * does one usable without a sign-in (`free`), and the session's own (`selected`): what it's on is never missing
 * from its own list.
 */
export function offeredAccounts<A extends { id: string; signedIn?: boolean; free?: boolean }>(accounts: readonly A[], selected: string): A[] {
    return accounts.filter((a) => a.signedIn !== false || a.free || a.id === selected);
}

type Pickable = Partial<AccountInfo> & Pick<AccountInfo, "id" | "name">;

/** One list per CLI, shared by its instances. Home changes the default. A
 * session changes its own selection and keeps the full provider for old servers. */
export function pickerAccounts(providers: readonly ProviderInfo[], session?: Pick<SessionState, "accounts" | "accountNeeded">) {
    function menu(info: ProviderInfo, cli: NonNullable<ProviderInfo["agentCli"]>) {
        const selected = (session ? session.accounts?.[info.id] : cli.defaultAccount) ?? "default";
        const all: Pickable[] = cli.accounts ?? [{ id: "default", name: "Default" }];
        const offered = offeredAccounts(all, selected);
        const current = offered.find((a) => a.id === selected);
        const needed = baseCli(session?.accountNeeded) === info.id;
        return { info, selected, offered, current, missing: !current, needed, several: cli.multiAccount !== false, show: offered.length > 1 || !current };
    }
    const byCli = new Map<string, ReturnType<typeof menu>>();
    for (const info of providers) if (info.agentCli) byCli.set(info.id, menu(info, info.agentCli));
    return (provider?: string) => byCli.get(baseCli(provider) ?? "");
}

/** A limit applies to this model instance only while it is on that CLI account. */
export function currentLimitAccount(state: Pick<SessionState, "accounts" | "model"> | undefined, provider: string, id: string): boolean {
    return state?.model?.provider === provider && (state.accounts?.[baseCli(provider)] ?? "default") === id;
}
