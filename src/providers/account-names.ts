export function validAccountId(id: unknown): id is string {
    return typeof id === "string" && /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,47}$/.test(id);
}
export function validAccountName(name: unknown): name is string {
    return typeof name === "string" && /^[a-zA-Z0-9][a-zA-Z0-9 _.-]{0,63}$/.test(name) && name === name.trim() && !name.includes("..");
}

/** The syntax for a new account. The server checks the actual folder and its ownership. */
export function validNewAccountFolder(folder: unknown): folder is string {
    return typeof folder === "string" && folder.length <= 1024 && folder.startsWith("/") && /^[a-zA-Z0-9 /_.-]+$/.test(folder) && !folder.split("/").includes("..");
}
