import type { ServerCheck } from "@shared/protocol";

/** What a server lacks, a line each: only what the user would act on. */
export function checkLines(name: string, c: ServerCheck): string[] {
    const lines: string[] = [];
    const have = c.clis.filter((x) => x.installed);
    for (const cli of have) {
        if (cli.signedIn === false) lines.push(`${cli.product} isn't signed in there: Settings → Providers.`);
        else if (cli.signedIn === true && cli.on === false) lines.push(`${cli.product} is off there: Settings → Providers.`);
    }
    if (!have.length) lines.push("No agent CLI there. API keys work without one.");
    if (!c.git) lines.push("No git there.");
    if (!c.gh.installed) lines.push("No GitHub CLI there: pull requests need it.");
    else if (c.gh.signedIn === false) lines.push("The GitHub CLI isn't signed in there.");
    if (!c.browser) lines.push("No Chrome there: the Browser tool needs one.");
    if (c.xcode === "missing") lines.push("No Xcode there: iOS and Mac apps need it.");
    else if (c.xcode === "unopened") lines.push("Open Xcode once at that Mac's screen.");
    else if (c.xcode === "no-simulator") lines.push("No iOS simulator there. On it: xcodebuild -downloadPlatform iOS");
    if (!c.service) lines.push(`It won't start again after a reboot.${c.bootFix ? ` On it: ${c.bootFix}` : c.bootHere ? ` In a terminal here: cavvy servers boot ${name}` : ""}`);
    return lines;
}
