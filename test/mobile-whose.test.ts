// Which machine the phone takes something from, and what others call a machine (mobile/core/src/whose.ts).
import { expect, test } from "bun:test";
import { ofItsMachine, peerName } from "../mobile/core/src/whose";

test("a session two machines have a copy of: what they say of it is taken once, from the one it's listed on", () => {
    const said = [{ session: "s1", machine: "one", id: "a" }, { session: "s1", machine: "two", id: "a" }, { session: "s2", machine: "two", id: "b" }, { session: "s2", machine: "three", id: "b" }, { session: "s2", machine: "two", id: "c" }];
    const from = (listed: [string, string][]) => ofItsMachine(said, listed).map((x) => `${x.machine}:${x.id}`);
    expect(from([["s1", "two"], ["s1", "one"]])).toEqual(["two:a", "two:b", "two:c"]);
    expect(from([])).toEqual(["one:a", "two:b", "two:c"]);
});

test("a machine as an agent on another can reach it: a server by its own name, a computer as its servers call it", () => {
    expect(peerName({ key: "box", platform: "linux" })).toBe("box");
    expect(peerName({ key: "box 2", as: "box", via: "id", platform: "linux" })).toBe("box");
    expect(peerName({ key: "Renamed", as: "box", via: "id", platform: "linux" })).toBe("box");
    expect(peerName({ key: "My MacBook Pro", platform: "darwin" })).toBe("mac");
    expect(peerName({ key: "studio", as: "studio", platform: "darwin" })).toBe("mac");
    expect(peerName({ key: "mini", as: "mini", via: "id", platform: "darwin" })).toBe("mini");
    expect(peerName({ key: "My PC", platform: "linux" })).toBe("desktop");
});
