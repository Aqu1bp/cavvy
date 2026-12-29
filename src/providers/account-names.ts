export function validAccountId(id: unknown): id is string {
    return typeof id === "string" && /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,47}$/.test(id);
}
export function validAccountName(name: unknown): name is string {
    return typeof name === "string" && /^[a-zA-Z0-9][a-zA-Z0-9 _.-]{0,63}$/.test(name) && name === name.trim() && !name.includes("..");
}
