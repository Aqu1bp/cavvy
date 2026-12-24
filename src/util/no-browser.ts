import { mkdirSync, symlinkSync } from "fs";
import { join } from "path";
import { cavvyHome } from "../config/paths";

/** A program that does nothing, for BROWSER: the person's browser is on another machine, or a card opens the page. */
export function noBrowser(): string {
    return Bun.which("true", { PATH: process.env.PATH ?? "" }) ?? "/usr/bin/true";
}

/** `env` for a sign-in whose page opens elsewhere: its link is printed, and nothing opens here. */
export function withoutBrowser(env: Record<string, string>): Record<string, string> {
    const quiet = { ...env, BROWSER: noBrowser() };
    if (process.platform !== "darwin") return quiet;
    // Antigravity's asks for no BROWSER: it runs `open`.
    const dir = join(cavvyHome(), "no-browser");
    try {
        mkdirSync(dir, { recursive: true });
        symlinkSync("/usr/bin/true", join(dir, "open"));
    } catch (e) {
        if ((e as NodeJS.ErrnoException).code !== "EEXIST") return quiet;
    }
    return { ...quiet, PATH: `${dir}:${env.PATH ?? process.env.PATH ?? ""}` };
}
