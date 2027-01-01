import { expect, test } from "bun:test";
import { fileURLToPath } from "node:url";

test("the branch picked on Home is its folder's own, goes with the chat, and is gone once that chat is made", async () => {
    const child = Bun.spawn([process.execPath, "--no-env-file", "--conditions=browser", fileURLToPath(new URL("./fixtures/gui-home-start.ts", import.meta.url))], { stdout: "pipe", stderr: "pipe" });
    const [code, stdout, stderr] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()]);
    expect({ code, stdout, stderr }).toEqual({ code: 0, stdout: "", stderr: "" });
});

const noProject = async (how: string) => {
    const child = Bun.spawn([process.execPath, "--no-env-file", "--conditions=browser", fileURLToPath(new URL("./fixtures/gui-no-project.ts", import.meta.url)), how], { stdout: "pipe", stderr: "pipe" });
    const [code, stdout, stderr] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()]);
    expect({ code, stdout, stderr }).toEqual({ code: 0, stdout: "", stderr: "" });
};

test("with no project: each message makes a session named from it, Home comes back to it, and it's never in the way of where the user went", () => noProject("local"));
test("with no project, a reload never shows its folder's name", () => noProject("reload"));
test("a project saves nothing about No project, No project is saved and back after a reload, and another session's replies save nothing", () => noProject("saved"));
