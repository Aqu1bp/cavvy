// The header follows the latest worktree check, even if the answers come back out of order.
import { expect, test } from "bun:test";
import { isolate } from "./helpers/isolate";

const iso = isolate();
const { WorktreeClaims } = await import("../src/server/worktree-claims");

test("a late check can't clear a newer header or update a closed session", async () => {
    const first = Promise.withResolvers<undefined>();
    const last = Promise.withResolvers<undefined>();
    const checks = [first.promise, Promise.resolve(undefined), last.promise];
    const changes: unknown[] = [];
    const claims = new WorktreeClaims({
        session: {
            meta: { id: "test", cwd: iso.home, createdAt: 1, version: "1" },
            path: "", made: [], madeScanned: true, workdir: undefined,
            addMade() {}, dropMade() {}, setMadeScanned() {}, setWorkdir() {},
        },
        cwd: iso.home, absent: false,
        snapshots: () => ({
            workedIn: () => checks.shift()!,
            sessionIn: async () => undefined,
            sessionShown: () => true,
        }),
        state: () => ({ ownBranch: true }),
        setState: (patch) => changes.push(patch),
        earlierBuilt: () => undefined, toolEndedAt: () => undefined, visitCalls: () => true,
        turns: () => [], agents: () => [], related: () => false, sessionHere: async () => false, claimed() {},
    });
    expect(claims.folders).toEqual([iso.home]);
    claims.updateWorkedIn();
    claims.updateWorkedIn();
    await Bun.sleep(0);
    expect(changes).toEqual([{ ownBranch: undefined }]);
    first.resolve(undefined);
    claims.updateWorkedIn();
    await Bun.sleep(0);
    expect(changes).toHaveLength(1);
    expect(checks).toHaveLength(0);
    claims.dispose();
    last.resolve(undefined);
    await Bun.sleep(0);
    expect(changes).toHaveLength(1);
});
