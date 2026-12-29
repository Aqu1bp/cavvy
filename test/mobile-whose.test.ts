// Which machine the phone takes something from, and what others call a machine (mobile/core/src/whose.ts).
import { expect, test } from "bun:test";
import { ofItsMachine, peerMachine, peerName } from "../mobile/core/src/whose";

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

test("peer links use names given by the receiving computer, including another name for the same server", () => {
    const home = { key: "Mac", name: "Laptop", id: "a", platform: "darwin" };
    const other = { key: "Office", name: "Studio", id: "b", platform: "linux" };
    const server = { key: "box 2", name: "Lab", as: "box", id: "c", via: "a", platform: "linux" };
    const sibling = { key: "dev", name: "Work", as: "build", id: "d", via: "b", also: { a: "dev" }, platform: "linux" };
    const machines = [home, other, server, sibling];
    expect(peerMachine(machines, home, "box")).toBe(server.key);
    expect(peerMachine(machines, home, "Lab")).toBeUndefined();
    expect(peerMachine(machines, other, "box")).toBeUndefined();
    expect(peerMachine(machines, server, "mac")).toBe(home.key);
    expect(peerMachine(machines, server, "dev")).toBe(sibling.key);
    expect(peerMachine(machines, server, "build")).toBeUndefined();
    expect(peerMachine(machines, sibling, "box")).toBe(server.key);
    expect(peerMachine(machines, sibling, "desktop")).toBe(other.key);
    expect(peerMachine(machines, sibling, "mac")).toBe(home.key);
    expect(peerMachine([...machines, { ...server, key: "box", id: "e", via: "b" }], sibling, "box")).toBeUndefined();
    expect(peerMachine([home, { ...server, removed: true }], home, "box")).toBeUndefined();
    expect(peerMachine([home, { ...server, old: true }], home, "box")).toBeUndefined();
    expect(peerMachine([home, { ...server, as: "mac" }], home, "mac")).toBe(server.key);
});
