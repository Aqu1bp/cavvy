import { childEnv } from "./env";
import { isWebUrl } from "./web-url";

/** Start the browser for a web link. The caller also prints it in case the browser never opens. */
export function openInBrowser(url: string): boolean {
    if (!isWebUrl(url)) return false;
    // Not cmd /c start: cmd would take the URL's & as a command separator.
    const argv = process.platform === "darwin" ? ["open", url] : process.platform === "win32" ? ["rundll32", "url.dll,FileProtocolHandler", url] : ["xdg-open", url];
    try {
        Bun.spawn(argv, { stdout: "ignore", stderr: "ignore", stdin: "ignore", env: childEnv() }).exited.catch(() => undefined);
        return true;
    } catch {
        return false;
    }
}
