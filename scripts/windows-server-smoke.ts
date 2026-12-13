// On a disposable Windows runner, use the real default shell and task scheduler.
// Only SSH itself is replaced. No listening SSH service or keys needed.
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, writeFileSync, readFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { setUpServer } from "../src/servers/install";
import { exchangeCode } from "../src/servers/connect";
import { applyBuild, NotSetUp, pairOverSsh, remoteCheck, remoteStatus, revokeOverSsh, stopRemote, StoppedThere } from "../src/servers/service";
import { windowsRequest } from "../src/servers/windows";
import { probeServer } from "../src/servers/remote";
import { type ServerEntry } from "../src/servers/store";
import { childEnv, runShell } from "../src/tools/bash";

if (process.platform !== "win32" || process.env.GITHUB_ACTIONS !== "true" || process.env.RUNNER_ENVIRONMENT !== "github-hosted") throw new Error("Use a disposable Windows runner.");
const dir = mkdtempSync(join(tmpdir(), "server test "));
const server = join(homedir(), ".cavvy", "server");
assert(!existsSync(server));
const shim = join(dir, "ssh.ts");
const exe = join(dir, "ssh.exe");
writeFileSync(shim, `
import { copyFileSync } from "node:fs";
import { join } from "node:path";
import { homedir } from "node:os";
const cmd = process.argv.at(-1);
if (process.argv.includes("-b")) {
    const batch = (await Bun.stdin.text()).trim();
    const transfer = /^put (bundle[.]tar[.]gz) ([.]cavvy-[a-f0-9-]+[.]tar[.]gz)$/.exec(batch);
    if (!transfer || !process.argv.includes("StrictHostKeyChecking=yes")) process.exit(2);
    copyFileSync(transfer[1], join(homedir(),transfer[2]));
    process.exit(0);
}
if (cmd === "sh -s") process.exit(1);
if (!/^powershell[.]exe [-a-zA-Z0-9+ /=]+$/.test(cmd)) process.exit(2);
const child = Bun.spawn(["cmd.exe", "/d", "/c", ...cmd.split(" ")], {stdin:"inherit", stdout:"inherit", stderr:"inherit"});
// A PowerShell login shell reduces every nonzero native exit to 1.
process.exit((await child.exited) === 0 ? 0 : 1);
`);
assert.equal(Bun.spawnSync([process.execPath, "build", "--compile", "--outfile", exe, shim]).exitCode, 0);
process.env.CAVVY_SSH = exe;
process.env.CAVVY_SFTP = exe;
process.env.CAVVY_NO_KEYCHAIN = "1";
const entry: ServerEntry = { name: "pc", destination: "pc.example", addedAt: "" };
const machine = { id: "a".repeat(32), label: "A PC & $(exit 1)", client: "b".repeat(16) };
try {
    await assert.rejects(remoteStatus({ ...entry, windows: true }), NotSetUp);
    await assert.rejects(windowsRequest(entry, "exit 0", []), /didn't report the result/);
    const progress: number[] = [];
    const result = await setUpServer(entry, { progress: { step: console.log, copied: (n) => progress.push(n) } });
    assert.deepEqual(progress, []);
    assert.equal(entry.windows, true);
    const facts = await probeServer(entry);
    assert.equal(facts.current, result.status.build);
    // The hosted runner can register a boot trigger. A desktop fallback must
    // not turn this test green, even if its account happens to be signed in.
    assert.equal(facts.windowsStartup, "boot");
    assert.equal(result.service?.service, true);
    const task = `
$sid=[Security.Principal.WindowsIdentity]::GetCurrent().User.Value
$scheduler=New-Object -ComObject Schedule.Service
$scheduler.Connect()
$job=$scheduler.GetFolder('\\').GetTask("Cavvy-$sid")
`;
    const verify = await windowsRequest(entry, task + `
if ($job.Definition.Principal.LogonType -ne 2 -or $job.Definition.Principal.RunLevel -ne 0) { finish 1 }
if ((Get-Process -Id $a[0]).SessionId -ne 0) { finish 2 }
finish 0`, [String(result.status.pid)]);
    assert.equal(verify.code, 0);
    assert.equal((await applyBuild(entry, result.status.build)).windowsStartup, "boot");
    assert.equal((await remoteStatus(entry))?.build, result.status.build);
    console.log("Server started");
    const { port } = JSON.parse(readFileSync(join(server, "control.sock"), "utf8"));
    assert.equal((await fetch(`http://127.0.0.1:${port}/status`)).status, 403);
    const pair = await pairOverSsh(entry, machine);
    assert(await exchangeCode(pair.port, pair.code));
    await revokeOverSsh(entry, machine.id, { client: machine.client });
    await stopRemote(entry);
    // Invoke the registered action exactly as a boot would after a deliberate stop.
    const stopped = await windowsRequest(entry, task + `
$before=$job.LastRunTime
$null=$job.Run($null)
$until=[DateTime]::UtcNow.AddSeconds(15)
do {
    Start-Sleep -Milliseconds 250
} while (($job.State -in 2,4 -or $job.LastRunTime -eq $before) -and [DateTime]::UtcNow -lt $until)
if ($job.LastRunTime -eq $before -or $job.State -ne 3 -or $job.LastTaskResult -ne 0) { finish 1 }
finish 0`, []);
    assert.equal(stopped.code, 0);
    assert.equal(await remoteStatus(entry), undefined);
    await assert.rejects(pairOverSsh(entry, machine, { resume: true }), StoppedThere);
    // A request to start a task can return success without launching it.
    // Its previous successful exit must not be reported for this attempt.
    const demandStart = async (enabled: boolean) => {
        const change = await windowsRequest(entry, task + `
$def=$job.Definition
$def.Settings.AllowDemandStart=$${enabled}
$null=$scheduler.GetFolder('\\').RegisterTaskDefinition($job.Name,$def,4,[Security.Principal.WindowsIdentity]::GetCurrent().Name,$null,2)
finish 0`, []);
        assert.equal(change.code, 0);
    };
    await demandStart(false);
    await assert.rejects(pairOverSsh(entry, machine), /Allow task to be run on demand/);
    await assert.rejects(pairOverSsh(entry, machine, { resume: true }), StoppedThere);
    await demandStart(true);
    assert.notEqual((await pairOverSsh(entry, machine)).run, pair.run);
    console.log("Paired, stopped and reconnected");
    const shell = await runShell({ command: "printf hello", env: childEnv(), cwd: dir, signal: AbortSignal.timeout(10000), timeoutMs: 10000 });
    assert.equal(shell.output, "hello");
    assert.equal(shell.newCwd?.toLowerCase(), dir.toLowerCase());
    // Check the program itself separately from the PowerShell wrapper.
    const raw = Bun.spawnSync([join(server, "builds", result.status.build, "cavvy.exe"), "host", "check"]);
    console.log("Host check", raw.exitCode, raw.stdout.length, raw.stderr.length);
    assert.equal(raw.exitCode, 0);
    assert.equal(JSON.parse(raw.stdout.toString()).mode, "bypassPermissions");
    assert.equal((await remoteCheck(entry)).mode, "bypassPermissions");
} finally {
    if (entry.windows && existsSync(join(server, "current"))) await stopRemote(entry);
}
