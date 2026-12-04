import { describe, expect, test } from "bun:test";
import { endLeftTunnels } from "../src/servers/phone-relay";

describe("tunnels an earlier run left", () => {
    test("a recorded pid still running what was recorded is ended; one running something else is left alone", async () => {
        const tunnel = Bun.spawn(["sleep", "30"], { stdin: "ignore", stdout: "ignore", stderr: "ignore" });
        const other = Bun.spawn(["sleep", "31"], { stdin: "ignore", stdout: "ignore", stderr: "ignore" });
        try {
            const said: string[] = [];
            await endLeftTunnels(
                [
                    { pid: tunnel.pid, argv: ["sleep", "30"] },
                    // The pid now runs something else (reused): not ours.
                    { pid: other.pid, argv: ["ssh", "-N", "-R", "127.0.0.1:0:127.0.0.1:1"] },
                    { pid: 1, argv: ["launchd"] },
                ],
                (m) => said.push(m),
            );
            expect(await tunnel.exited).not.toBe(0);
            expect(other.exitCode).toBeNull();
            expect(said).toEqual([`phones: ended a tunnel an earlier run left (pid ${tunnel.pid})`]);
        } finally {
            tunnel.kill();
            other.kill();
        }
    });
});
