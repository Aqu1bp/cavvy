/** A program that does nothing, for BROWSER: the person's browser is on another machine, or a card opens the page. */
export function noBrowser(): string {
    return Bun.which("true", { PATH: process.env.PATH ?? "" }) ?? "/usr/bin/true";
}
