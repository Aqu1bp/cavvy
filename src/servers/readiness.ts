// Shared by remote setup, the terminal and the apps. Older servers omit some
// answers. Only a known negative calls for signing in or turning a CLI on.
import type { ServerCheck } from "../server/protocol";

type Tools = Pick<ServerCheck, "clis" | "git" | "gh" | "browser" | "xcode">;
type Service = Pick<ServerCheck, "service" | "bootHere" | "bootFix">;

export function cliAction(cli: Tools["clis"][number]) {
    if (!cli.installed) return;
    if (cli.signedIn === false) return "login";
    if (cli.signedIn === true && cli.on === false) return "enable";
}

export function serverNeeds(c: Tools) {
    const agents: { product: string; action: "login" | "enable" }[] = [];
    const install: Tools["clis"] = [];
    let noAgent = true;
    for (const cli of c.clis) {
        if (cli.installed) noAgent = false;
        else if (cli.id === "claude-code" || cli.id === "codex") install.push(cli);
        const action = cliAction(cli);
        if (action) agents.push({ product: cli.product, action });
    }
    return {
        agents, noAgent, install, git: !c.git, browser: !c.browser,
        github: !c.gh.installed ? "install" : c.gh.signedIn === false ? "login" : undefined,
        xcode: c.xcode === "ready" ? undefined : c.xcode,
    } as const;
}

/** undefined means no warning. A service can be missing without a known remedy. */
export function bootHelp(s?: Service) {
    if (!s || s.service) return;
    if (s.bootFix) return { there: s.bootFix };
    if (s.bootHere) return { here: true };
    return {};
}
