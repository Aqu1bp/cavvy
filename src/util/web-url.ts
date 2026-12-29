/** An http(s) URL, the only kind a sign-in may send the browser or a request to. */
export function isWebUrl(v: unknown): v is string {
    if (typeof v !== "string") return false;
    try {
        return /^https?:$/.test(new URL(v).protocol);
    } catch {
        return false;
    }
}

/** The schemes a user can open from the app, including mail links. */
export function canOpenExternal(url: unknown): url is string {
    return typeof url === "string" && /^(https?:|mailto:)/i.test(url);
}
