import { bootHelp, serverNeeds } from "../../../src/servers/readiness";
import type { ServerCheck } from "@shared/protocol";

/** What a server lacks, a line each: only what the user would act on. */
export function checkLines(name: string, c: ServerCheck, client: "desktop" | "phone" = "desktop"): string[] {
    const lines: string[] = [];
    const needs = serverNeeds(c);
    const where = client === "desktop" ? ": Settings → Providers." : ".";
    for (const { product, action } of needs.agents) {
        lines.push(`${product} ${action === "login" ? "isn't signed in" : "is off"} there${where}`);
    }
    if (needs.noAgent) lines.push("No agent CLI there. API keys work without one.");
    if (needs.git) lines.push("No git there.");
    if (needs.github === "install") lines.push("No GitHub CLI there: pull requests need it.");
    else if (needs.github === "login") lines.push("The GitHub CLI isn't signed in there.");
    if (needs.browser) lines.push("No Chrome there: the Browser tool needs one.");
    if (needs.xcode === "missing") lines.push("No Xcode there: iOS and Mac apps need it.");
    else if (needs.xcode === "unopened") lines.push("Open Xcode once at that Mac's screen.");
    else if (needs.xcode === "no-simulator") lines.push("No iOS simulator there. On it: xcodebuild -downloadPlatform iOS");
    const fix = bootHelp(c);
    if (fix) lines.push(`It won't start again after a reboot.${fix.there ? ` On it: ${fix.there}` : fix.here ? ` In a terminal here: cavvy servers boot ${name}` : ""}`);
    return lines;
}
