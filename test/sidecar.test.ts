import { expect, test } from "bun:test";
import { CANCEL_RESTART, NETWORK_RETURNED, QUIT, readDesktopCommands, readSidecarMessages, shareSpeech, sidecarLine } from "../src/server/sidecar";

const bytes = (s: string) => new TextEncoder().encode(s);
const ready = { type: "ready", port: 43371, token: "sample", version: "1.0 (café ☕)", build: "test-build" } as const;

test("the desktop and the server still speak the installed app's line protocol", () => {
    expect(sidecarLine(ready)).toBe('{"type":"ready","port":43371,"token":"sample","version":"1.0 (café ☕)","build":"test-build"}\n');
    expect(sidecarLine({ type: "quit-for-update" })).toBe('{"type":"quit-for-update"}\n');
    expect(QUIT).toBe("quit\n");
    expect(CANCEL_RESTART).toBe("restart-cancelled\n");
});

test("every byte split and several messages in one read, including a partial last line", () => {
    const quit = { type: "quit-for-update" } as const;
    const blob = bytes("diagnostic\n" + sidecarLine(ready) + sidecarLine(quit) + sidecarLine(ready).trimEnd());
    for (let i = 0; i <= blob.length; i++) {
        const seen: unknown[] = [];
        const read = readSidecarMessages((message) => seen.push(message));
        read(blob.slice(0, i));
        read(blob.slice(i));
        expect(seen).toEqual([ready, quit]);
        read(bytes("\r\n"));
        expect(seen).toEqual([ready, quit, ready]);
    }
});

test("no other output supplies a connection, and a new process starts with an empty reader", () => {
    const seen: unknown[] = [];
    const receive = (event: unknown) => seen.push(event);
    const read = readSidecarMessages(receive);
    read(bytes('\n[]\nnull\nnot json\n{"type":"unknown"}\n'));
    for (const port of [0, -2, 65536, 1.5, "80", null]) read(bytes(JSON.stringify({ ...ready, port }) + "\n"));
    for (const token of ["", " ", 12, false, null]) read(bytes(JSON.stringify({ ...ready, token }) + "\n"));
    read(bytes('{"type":"quit-for-up'));
    const restart = readSidecarMessages(receive);
    restart(bytes('date"}\n{"type":"ready","port":1,"token":"sample"}\n'));
    expect(seen).toHaveLength(1);
    expect(seen[0]).toMatchObject({ type: "ready", port: 1, token: "sample" });
});

test("waking up and returning online reach the running server without quitting it", () => {
    let returns = 0;
    const quit = readDesktopCommands(() => { throw new Error("unexpected restart"); }, () => returns++);
    expect(quit(bytes("network-"))).toBeFalse();
    expect(returns).toBe(0);
    expect(quit(bytes("returned\nnetwork-returned\r\n"))).toBeFalse();
    expect(returns).toBe(2);
    expect(quit(bytes(QUIT))).toBeTrue();
});

test("cancelling the update keeps the server up. A following quit or legacy line stops it", () => {
    const data = bytes("restart-cancelled\r\nrestart-cancelled\nquit");
    for (let i = 0; i <= data.length; i++) {
        let cancels = 0;
        const quit = readDesktopCommands(() => cancels++);
        expect(quit(data.slice(0, i))).toBeFalse();
        expect(quit(data.slice(i))).toBeFalse();
        expect(cancels).toBe(2);
        expect(quit(bytes("\n"))).toBeTrue();
    }
    for (const final of [QUIT, "stop\n", "\n"]) {
        let cancels = 0;
        expect(readDesktopCommands(() => cancels++)(bytes(CANCEL_RESTART + final))).toBeTrue();
        expect(cancels).toBe(1);
    }
});

test("only a complete desktop message can share speech, and stopping it does not quit the app", () => {
    const values: (string | undefined)[] = [];
    let returns = 0;
    const data = bytes(shareSpeech("/Offline/हिन्दी\npath") + NETWORK_RETURNED + shareSpeech() + 'share-speech "file:relative"\n');
    const read = readDesktopCommands(() => {}, () => returns++, (folder) => values.push(folder));
    for (const byte of data) expect(read(new Uint8Array([byte]))).toBeFalse();
    expect(returns).toBe(1);
    expect(values).toEqual(["/Offline/हिन्दी\npath", undefined, undefined]);
    expect(read(bytes(QUIT + shareSpeech("/ignored")))).toBeTrue();
    expect(values).toHaveLength(3);

    const seen: unknown[] = [];
    const activity = readSidecarMessages((message) => seen.push(message));
    activity(bytes('{"type":"speech-active","busy":"yes"}\n' + sidecarLine({ type: "speech-active", busy: true })));
    expect(seen).toEqual([{ type: "speech-active", busy: true }]);
});
