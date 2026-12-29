import { expect, test } from "bun:test";
import { HOST_PATH, listSocket, localCredentials, loopbackSocket, socketOffer, socketProtocols, STREAM_PATH, validWindowKey } from "../src/server/socket-wire";

test("installed windows and phones put their credentials in the upgrade, in wire order", () => {
    const where = { port: 39123, token: "example-token" };
    const key = "0123456789abcdef".repeat(2);
    expect(localCredentials(where)).toEqual({ url: "ws://127.0.0.1:39123/ws", token: where.token });
    expect(localCredentials(where, true)).toEqual({ url: "ws://127.0.0.1:39123/ws?answers", token: where.token });
    expect(loopbackSocket(where.port, HOST_PATH)).toBe("ws://127.0.0.1:39123/browser-host");
    expect(loopbackSocket(where.port, STREAM_PATH)).toBe("ws://127.0.0.1:39123/browser-stream");
    expect(socketProtocols(where.token)).toEqual(["cavvy.v1", "auth.example-token"]);
    expect(socketProtocols(where.token, key)).toEqual(["cavvy.v1", "auth.example-token", "window." + key]);
    expect(socketOffer(`cavvy.v1,auth.example-token, window.${key}, resume.chat.epoch.42`)).toEqual({
        compatible: true, auth: where.token, window: key, resume: "resume.chat.epoch.42",
    });
});

test("the server reads the first of each field, even an empty one", () => {
    expect(socketOffer(null)).toEqual({ compatible: false, auth: "", window: undefined, resume: undefined });
    expect(socketOffer("cavvy.v10, auth., auth.second, window., window.second, resume.first, resume.second")).toEqual({
        compatible: false, auth: "", window: "", resume: "resume.first",
    });
    expect(validWindowKey("a".repeat(32))).toBe(true);
    for (const value of ["", "a".repeat(31), "a".repeat(33), "g".repeat(32), "A".repeat(32)]) {
        expect(validWindowKey(value)).toBe(false);
    }
});

test("only a request for the session list can ride with the upgrade", () => {
    const ask = JSON.stringify({ id: 1, method: "sessions.lists", params: { since: "a & b+#" } });
    const base = "ws://127.0.0.1:12345/ws";
    expect(listSocket(12345, "/ws", ask)).toBe(base + "?first=" + encodeURIComponent(ask));
    for (const other of [undefined, "", "null", "invalid", '{"method":"session.send"}', '{"method":"session.open"}']) {
        expect(listSocket(12345, "/ws", other)).toBe(base);
    }
});
