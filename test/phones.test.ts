// The phones store (src/servers/phones.ts): codes, tokens kept as hashes, the
// key a phone sends, and the line its key gets on a server.

import { afterAll, describe, expect, test } from "bun:test";
import { readFileSync, statSync } from "fs";
import { isolate } from "./helpers/isolate";

const iso = isolate();
const phones = await import("../src/servers/phones");
const { PairingCodes, addPhone, cleanPhoneName, listPhones, parsePhoneKey, phoneForToken, phoneKeyLine, phonesFile, phonesGone, removePhoneEntry, goneFrom, PAIR_CODE_MS } = phones;

afterAll(() => iso.cleanup());

// A real Ed25519 public key's base64 (51 bytes: "ssh-ed25519" and 32 key bytes).
const blob = (fill: number) => Buffer.concat([Buffer.from([0, 0, 0, 11]), Buffer.from("ssh-ed25519"), Buffer.from([0, 0, 0, 32]), Buffer.alloc(32, fill)]).toString("base64");
const KEY = `ssh-ed25519 ${blob(7)}`;

describe("pairing codes", () => {
    test("good once", () => {
        const c = new PairingCodes();
        const { code } = c.make();
        expect(c.pending()).toBe(true);
        expect(c.take(code)).toBe(true);
        expect(c.take(code)).toBe(false);
        expect(c.pending()).toBe(false);
    });

    test("for two minutes", () => {
        let now = 1_000_000;
        const c = new PairingCodes(() => now);
        const { code, expiresAt } = c.make();
        expect(expiresAt).toBe(now + PAIR_CODE_MS);
        now += PAIR_CODE_MS;
        expect(c.take(code)).toBe(false);
    });

    test("an older code stays good when a new one is made", () => {
        const c = new PairingCodes();
        const a = c.make().code;
        const b = c.make().code;
        expect(a).not.toBe(b);
        expect(c.take(a)).toBe(true);
        expect(c.take(b)).toBe(true);
    });

    test("128 bits, base64url", () => {
        expect(new PairingCodes().make().code).toMatch(/^[A-Za-z0-9_-]{22}$/);
    });

    test("too many wrong codes, and none is checked for a minute", () => {
        let now = 5_000_000;
        const c = new PairingCodes(() => now);
        const { code } = c.make();
        for (let i = 0; i < 20; i++) expect(c.take(`wrong${i}`)).toBe(false);
        expect(c.limited()).toBe(true);
        now += 61_000;
        expect(c.limited()).toBe(false);
        // The good code had expired meanwhile only if two minutes passed: one minute didn't.
        expect(c.take(code)).toBe(true);
    });

    test("not a string isn't a code", () => {
        const c = new PairingCodes();
        c.make();
        expect(c.take(undefined)).toBe(false);
        expect(c.take({})).toBe(false);
        expect(c.take("x".repeat(500))).toBe(false);
    });
});

describe("a phone's key", () => {
    test("one Ed25519 key, its comment dropped", () => {
        expect(parsePhoneKey(KEY)).toBe(KEY);
        expect(parsePhoneKey(`${KEY} my phone`)).toBe(KEY);
        expect(parsePhoneKey(`  ${KEY}\n`)).toBe(KEY);
    });

    test("anything else is refused", () => {
        expect(parsePhoneKey(undefined)).toBeUndefined();
        expect(parsePhoneKey("ssh-rsa AAAAB3NzaC1yc2EAAAADAQABAAABAQ")).toBeUndefined();
        expect(parsePhoneKey(`ssh-ed25519 ${blob(1).slice(0, 60)}`)).toBeUndefined();
        // The right length, the wrong type inside.
        const wrong = Buffer.concat([Buffer.from([0, 0, 0, 11]), Buffer.from("ssh-ed25518"), Buffer.from([0, 0, 0, 32]), Buffer.alloc(32, 1)]).toString("base64");
        expect(parsePhoneKey(`ssh-ed25519 ${wrong}`)).toBeUndefined();
        expect(parsePhoneKey(`${KEY}\nssh-ed25519 ${blob(2)}`)).toBeUndefined();
        expect(parsePhoneKey(`command="x" ${KEY}`)).toBeUndefined();
    });
});

describe("names", () => {
    test("kept to letters, digits and a few marks", () => {
        expect(cleanPhoneName("Sam’s iPhone")).toBe("Sam's iPhone");
        expect(cleanPhoneName('a"b;c$(d)`e')).toBe("abcde");
        expect(cleanPhoneName("  ")).toBe("Phone");
        expect(cleanPhoneName("x".repeat(80)).length).toBe(40);
    });
});

describe("the store", () => {
    test("keeps the token's hash only, in a file only this user reads", () => {
        const { phone, token } = addPhone({ name: "Test phone", platform: "ios", key: KEY });
        expect(phone.id).toMatch(/^[0-9a-f]{32}$/);
        expect(token).toMatch(/^[A-Za-z0-9_-]{43}$/);
        const text = readFileSync(phonesFile(), "utf-8");
        expect(text).not.toContain(token);
        expect(statSync(phonesFile()).mode & 0o777).toBe(0o600);
        expect(phoneForToken(token)?.id).toBe(phone.id);
        expect(phoneForToken(token.slice(0, -1) + (token.endsWith("A") ? "B" : "A"))).toBeUndefined();
        expect(phoneForToken("short")).toBeUndefined();
    });

    test("pairing again with the same key keeps its id, and the old token stops working", () => {
        const first = addPhone({ name: "Again", platform: "android", key: `ssh-ed25519 ${blob(9)}` });
        const second = addPhone({ name: "Again 2", platform: "android", key: `ssh-ed25519 ${blob(9)}` });
        expect(second.phone.id).toBe(first.phone.id);
        expect(phoneForToken(first.token)).toBeUndefined();
        expect(phoneForToken(second.token)?.name).toBe("Again 2");
        expect(listPhones().filter((p) => p.id === first.phone.id).length).toBe(1);
    });

    test("removed: gone here, and remembered for the servers still to clean", () => {
        const { phone, token } = addPhone({ name: "Gone", platform: "ios", key: `ssh-ed25519 ${blob(3)}` });
        expect(removePhoneEntry(phone.id, ["box", "other"])?.id).toBe(phone.id);
        expect(phoneForToken(token)).toBeUndefined();
        expect(phonesGone().find((g) => g.id === phone.id)?.servers).toEqual(["box", "other"]);
        goneFrom(phone.id, "box");
        goneFrom(phone.id, "other");
        expect(phonesGone().find((g) => g.id === phone.id)).toBeUndefined();
    });
});

describe("the line on a server", () => {
    test("restricted to phone.sh and forwards to the server's loopback, found again by its comment", () => {
        const line = phoneKeyLine({ id: "0123456789abcdef0123456789abcdef", name: "Sam's iPhone", key: KEY });
        expect(line).toBe(`restrict,port-forwarding,permitopen="127.0.0.1:*",command="sh .cavvy/server/phone.sh 0123456789abcdef0123456789abcdef 'Sams iPhone'" ${KEY} cavvy-phone:0123456789abcdef0123456789abcdef`);
    });

    test("a name with nothing plain in it", () => {
        expect(phoneKeyLine({ id: "0123456789abcdef0123456789abcdef", name: "日本", key: KEY })).toContain("'Phone'");
    });
});

describe("the scripts a server runs, by sh in a stand-in home", async () => {
    const { mkdirSync, mkdtempSync, writeFileSync, chmodSync, existsSync: exists } = await import("fs");
    const { join } = await import("path");
    const { tmpdir } = await import("os");
    const { PHONE_ADD, PHONE_DOOR, PHONE_REMOVE, phoneConnectScript } = await import("../src/servers/service");
    const ID = "0123456789abcdef0123456789abcdef";
    const OTHER = "fedcba9876543210fedcba9876543210";
    const fresh = () => mkdtempSync(join(tmpdir(), "cavvy-phone-sh-"));
    const sh = (home: string, script: string, args: string[], env: Record<string, string> = {}) => {
        const r = Bun.spawnSync(["sh", "-c", script, "cavvy", ...args], { env: { PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: home, ...env }, stdout: "pipe", stderr: "pipe" });
        return { code: r.exitCode, out: r.stdout.toString(), err: r.stderr.toString() };
    };
    const keys = (home: string) => readFileSync(join(home, ".ssh", "authorized_keys"), "utf-8");
    const line = (id: string, fill: number) => phoneKeyLine({ id, name: "Test phone", key: `ssh-ed25519 ${blob(fill)}` });

    test("adds the phone's line after the user's own, which stay as they were; again is a no-op", () => {
        const home = fresh();
        mkdirSync(join(home, ".ssh"), { mode: 0o700 });
        // The user's own line, with no newline at its end.
        writeFileSync(join(home, ".ssh", "authorized_keys"), "ssh-ed25519 AAAAuser me@laptop", { mode: 0o600 });
        expect(sh(home, PHONE_ADD, [phoneConnectScript(), line(ID, 1), `cavvy-phone:${ID}`]).out).toContain("phone=ok");
        expect(keys(home)).toBe(`ssh-ed25519 AAAAuser me@laptop\n${line(ID, 1)}\n`);
        expect(sh(home, PHONE_ADD, [phoneConnectScript(), line(ID, 1), `cavvy-phone:${ID}`]).out).toContain("phone=ok");
        expect(keys(home)).toBe(`ssh-ed25519 AAAAuser me@laptop\n${line(ID, 1)}\n`);
        expect(statSync(join(home, ".ssh", "authorized_keys")).mode & 0o777).toBe(0o600);
        expect(readFileSync(join(home, ".cavvy", "server", "phone.sh"), "utf-8")).toBe(phoneConnectScript());
    });

    test("a phone's new key replaces its old line; another phone's stays", () => {
        const home = fresh();
        sh(home, PHONE_ADD, [phoneConnectScript(), line(ID, 1), `cavvy-phone:${ID}`]);
        sh(home, PHONE_ADD, [phoneConnectScript(), line(OTHER, 2), `cavvy-phone:${OTHER}`]);
        sh(home, PHONE_ADD, [phoneConnectScript(), line(ID, 3), `cavvy-phone:${ID}`]);
        expect(keys(home)).toBe(`${line(OTHER, 2)}\n${line(ID, 3)}\n`);
        expect(statSync(join(home, ".ssh")).mode & 0o777).toBe(0o700);
    });

    test("removing takes only that phone's line out", () => {
        const home = fresh();
        mkdirSync(join(home, ".ssh"), { mode: 0o700 });
        writeFileSync(join(home, ".ssh", "authorized_keys"), "ssh-ed25519 AAAAuser me@laptop\n", { mode: 0o600 });
        sh(home, PHONE_ADD, [phoneConnectScript(), line(ID, 1), `cavvy-phone:${ID}`]);
        sh(home, PHONE_ADD, [phoneConnectScript(), line(OTHER, 2), `cavvy-phone:${OTHER}`]);
        expect(sh(home, PHONE_REMOVE, [ID]).out).toContain("phone=ok");
        expect(keys(home)).toBe(`ssh-ed25519 AAAAuser me@laptop\n${line(OTHER, 2)}\n`);
        expect(sh(home, PHONE_REMOVE, [OTHER, ID]).out).toContain("phone=ok");
        expect(keys(home)).toBe("ssh-ed25519 AAAAuser me@laptop\n");
        // No file at all: nothing to do.
        expect(sh(fresh(), PHONE_REMOVE, [ID]).code).toBe(0);
    });

    describe("phone.sh, as the key's forced command runs it", () => {
        /** A stand-in Cavvy there: `host status` answers while `running` exists, `host pair` prints a pairing. */
        function cavvyThere(o: { running: boolean }) {
            const home = fresh();
            const bin = join(home, ".cavvy", "server", "builds", "b1");
            mkdirSync(bin, { recursive: true });
            writeFileSync(
                join(bin, "cavvy"),
                `#!/bin/sh
d="$HOME/.cavvy/server"
case "$1 $2" in
  "host status") [ -f "$d/running" ] && echo '{"running":true}' && exit 0; exit 3 ;;
  "host run") : > "$d/running"; exit 0 ;;
  "host pair") echo "{\\"code\\":\\"c0de\\",\\"machine\\":\\"$4\\",\\"label\\":\\"$6\\"}"; exit 0 ;;
esac
exit 9
`,
            );
            chmodSync(join(bin, "cavvy"), 0o755);
            Bun.spawnSync(["ln", "-s", "builds/b1", join(home, ".cavvy", "server", "current")]);
            if (o.running) writeFileSync(join(home, ".cavvy", "server", "running"), "");
            writeFileSync(join(home, ".cavvy", "server", "phone.sh"), phoneConnectScript());
            return home;
        }
        const run = (home: string, command: string) => {
            const r = Bun.spawnSync(["sh", ".cavvy/server/phone.sh", ID, "Test phone"], { cwd: home, env: { PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: home, SSH_ORIGINAL_COMMAND: command }, stdout: "pipe", stderr: "pipe" });
            return { code: r.exitCode, out: r.stdout.toString(), err: r.stderr.toString() };
        };

        test("pair start: signs the phone in as itself, by its name", () => {
            const r = run(cavvyThere({ running: true }), "pair start");
            expect(r.code).toBe(0);
            expect(r.out).toContain(`pair={"code":"c0de","machine":"${ID}","label":"Test phone"}`);
        });

        test("pair start starts Cavvy there first when it isn't running", () => {
            const home = cavvyThere({ running: false });
            const r = run(home, "pair start");
            expect(r.code).toBe(0);
            expect(r.out).toContain("pair=");
            expect(exists(join(home, ".cavvy", "server", "running"))).toBe(true);
        });

        test("pair resume leaves a Cavvy stopped on purpose stopped", () => {
            const home = cavvyThere({ running: false });
            writeFileSync(join(home, ".cavvy", "server", "stopped"), "");
            expect(run(home, "pair resume").code).toBe(47);
        });

        test("no Cavvy there: 46", () => {
            const home = fresh();
            mkdirSync(join(home, ".cavvy", "server"), { recursive: true });
            writeFileSync(join(home, ".cavvy", "server", "phone.sh"), phoneConnectScript());
            expect(run(home, "pair start").code).toBe(46);
        });

        test("door: the port this phone's computer holds there, its own only; none yet: 48", () => {
            const home = cavvyThere({ running: true });
            expect(run(home, "door").code).toBe(48);
            expect(sh(home, PHONE_DOOR, ["41234", ID, OTHER]).out).toContain("door=ok");
            expect(run(home, "door")).toEqual({ code: 0, out: "41234\n", err: "" });
            expect(sh(home, PHONE_DOOR, ["-", ID]).out).toContain("door=ok");
            expect(run(home, "door").code).toBe(48);
            // Removing a phone takes its door away too; another phone's stays.
            sh(home, PHONE_DOOR, ["41235", ID]);
            sh(home, PHONE_REMOVE, [ID]);
            expect(run(home, "door").code).toBe(48);
            expect(readFileSync(join(home, ".cavvy", "server", "door", OTHER), "utf-8")).toBe("41234\n");
        });

        test("anything else the key asks for is refused", () => {
            const home = cavvyThere({ running: true });
            for (const c of ["", "sh", "pair", "door; id", "door x", "pair start; id", "ls -la", "pair start\nid"]) {
                const r = run(home, c);
                expect(r.code).toBe(2);
                expect(r.out).toBe("");
            }
        });
    });
});
