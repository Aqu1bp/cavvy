// A desktop reconnect can ask for a sign-in on the same authenticated SSH
// connection as the forward. Never put the sign-in endpoint on a TCP port.
import { existsSync, lstatSync, mkdirSync, mkdtempSync, rmSync, watch, type FSWatcher } from "fs";
import { join } from "path";
import { serverKeysDir } from "./keys";

// Only a plain absolute path can be one half of ssh's -L argument. Leave
// room for the terminating NUL in macOS's sockaddr_un.
function pathOk(path: string) {
    return path.startsWith("/") && Buffer.byteLength(path) < 104 &&
        !/[:%\\[\]\x00-\x1f\x7f]/.test(path) && !path.split("/").includes("..");
}

export function pairForward(remote: string | undefined) {
    if (!remote?.endsWith("/server/pair.sock") || !pathOk(remote) || process.platform === "win32") return;
    const root = serverKeysDir();
    if (!pathOk(join(root, ".p-XXXXXX", "s"))) return;
    let directory: string | undefined;
    let watcher: FSWatcher | undefined;
    const ready = Promise.withResolvers<boolean>();
    const close = () => {
        ready.resolve(false);
        watcher?.close();
        if (!directory) return;
        try { rmSync(directory, { recursive: true, force: true }); } catch { /* already closed */ }
        directory = undefined;
    };
    try {
        mkdirSync(root, { recursive: true, mode: 0o700 });
        const st = lstatSync(root);
        if (!st.isDirectory() || (st.mode & 0o077) || st.uid !== process.getuid?.()) return;
        directory = mkdtempSync(join(root, ".p-"));
        const local = join(directory, "s");
        // Start before spawning ssh. It creates the socket once signed in.
        watcher = watch(directory, () => {
            if (existsSync(local)) ready.resolve(true);
        }).on("error", close);
        return { local, remote, ready: ready.promise, close };
    } catch {
        close();
        return;
    }
}

export type PairForward = NonNullable<ReturnType<typeof pairForward>>;
