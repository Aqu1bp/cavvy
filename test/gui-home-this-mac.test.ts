// Home moved back to this computer from a folder on a server (the machines menu, state/go-home.ts goHomeOn): in
// this computer's latest project, or in none when it has none. It used to keep the server's folder then.
import { expect, test } from "bun:test";
import { fileURLToPath } from "node:url";

test("back on this computer with no project of its own, Home shows none, not the server's folder", async () => {
    const src = await Bun.file(new URL("../gui/src/state/go-home.ts", import.meta.url)).text();
    const goTo = src.slice(src.indexOf("if (name === machine) {"), src.indexOf("let link: Rpc"));
    expect(goTo).toContain("let cwd = app.projects[0]?.path ?? app.hello?.startCwd;");
    expect(goTo).toContain("newSession(cwd, { machine });");
    expect(goTo).toContain('if (!cwd) setApp("homeCwd", undefined);');
    // And nothing of the folder it left: whether it was a repository, or needed trusting.
    const home = await Bun.file(new URL("../gui/src/components/Home.tsx", import.meta.url)).text();
    expect(home).toContain("const info = () => (app.homeCwd ? inspected() : undefined);");
});

const noProject = async (how: string) => {
    const child = Bun.spawn([process.execPath, "--no-env-file", "--conditions=browser", fileURLToPath(new URL("./fixtures/gui-no-project.ts", import.meta.url)), how], { stdout: "pipe", stderr: "pipe" });
    const [code, stdout, stderr] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()]);
    expect({ code, stdout, stderr }).toEqual({ code: 0, stdout: "", stderr: "" });
};

test("a window on a server with no projects starts with No project", () => noProject("server"));
test("on a server with an older Cavvy it starts with none chosen, and choosing No project says to update", () => noProject("old-server"));
test("Home on another machine with no projects starts with No project, in this window", () => noProject("box"));
test("and when that machine has an older Cavvy the window goes there, as before", () => noProject("old-box"));
