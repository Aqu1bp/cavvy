// Picking a CLI account in the model picker. Pure, so the rule is tested without a browser.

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
