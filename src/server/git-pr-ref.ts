/** "#123", "123", or a pull request's URL on github.com: its number, and its repository when a URL names one. */
export function parsePrRef(input: string): { number: number; repo?: string } | undefined {
    const s = input.trim();
    const n = /^#?(\d{1,9})$/.exec(s);
    if (n) return { number: Number(n[1]) };
    const u = /^(?:https?:\/\/)?(?:www\.)?github\.com\/([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)\/pull\/(\d{1,9})(?:[/?#].*)?$/i.exec(s);
    if (u && ![".", ".."].includes(u[1]!) && ![".", ".."].includes(u[2]!)) return { number: Number(u[3]), repo: `${u[1]}/${u[2]}` };
    return undefined;
}
