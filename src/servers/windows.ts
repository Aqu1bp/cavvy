// Windows OpenSSH can start either cmd.exe or PowerShell. Send neither of
// them shell syntax, even for a path, machine label or forwarded argument.
import { ServerError, type ServerEntry } from "./store";
import { randomUUID } from "crypto";
import { sftpPut, ssh, type SshRunOptions } from "./ssh";

const prelude = String.raw`
$ErrorActionPreference='Stop'
$ProgressPreference='SilentlyContinue'
[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)
$env:CAVVY_NO_KEYCHAIN='1'
$d=Join-Path $HOME '.cavvy/server'
$b=Join-Path $d 'builds'
function readBuild($name) {
    $file=Join-Path $d $name
    if ([IO.File]::Exists($file)) {
        $id=[IO.File]::ReadAllText($file).Trim()
        if ($id -cmatch '^[a-z0-9][a-z0-9.-]{5,60}$' -and [IO.File]::Exists("$b/$id/cavvy.exe")) { return $id }
    }
}
$cur=readBuild current
$bin="$b/$cur/cavvy.exe"
`;

export function powershell(script: string, words: string[] = []): string {
    // JSON inside base64 also keeps PowerShell's curly quotes from acting as delimiters.
    const data = Buffer.from(JSON.stringify({ words })).toString("base64");
    const code = `${prelude}
$a=([Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('${data}')) | ConvertFrom-Json).words
try {
${script}
} catch { [Console]::Error.WriteLine($_.Exception.Message); exit 1 }
`;
    const command = "powershell.exe -NoLogo -NoProfile -EncodedCommand " + Buffer.from(code, "utf16le").toString("base64");
    if (command.length > 8100) throw new ServerError("That command is too long for Windows SSH.");
    return command;
}

// A PowerShell login shell can turn any nonzero exit of powershell.exe
// into 1. Carry the exact result in the reply for non-interactive commands.
// A truncated script or an empty reply must never count as success.
export async function windowsRequest(e: ServerEntry, script: string, words: string[], options: SshRunOptions = {}) {
    const command = powershell(`
function finish([int]$code) {
    [Console]::WriteLine("cavvy-result=$code")
    exit 0
}
${script}`, words);
    const r = await ssh(e, command, options);
    if (r.code !== 0) return r;
    const result = /^cavvy-result=([0-9]{1,3})\r?$/m.exec(r.stdout);
    if (!result) throw new ServerError(`Windows didn't report the result on ${e.name}.`);
    return { ...r, code: Number(result[1]), stdout: r.stdout.replace(result[0], "") };
}

export function windowsStartup(mode: string | undefined) {
    return mode === "boot" || mode === "connect" || mode === "desktop" ? mode : undefined;
}

const taskInfo = `
function taskMode($job) {
    $def=$job.Definition
    if (!$job.Enabled -or !$def.Settings.AllowDemandStart -or $def.Principal.RunLevel -ne 0) { return }
    if ($def.Principal.LogonType -eq 3) { return 'desktop' }
    if ($def.Principal.LogonType -in 1,2) {
        foreach ($trigger in $def.Triggers) {
            if ($trigger.Type -eq 8 -and $trigger.Enabled) { return 'boot' }
        }
        return 'connect'
    }
}
`;

export const WINDOWS_PROBE = `
${taskInfo}
"os=Windows"
"home=$HOME"
"user=$env:USERNAME"
"arch=$env:PROCESSOR_ARCHITECTURE"
"shell=PowerShell"
$drive=Get-PSDrive -Name ([IO.Path]::GetPathRoot($HOME).Substring(0,1)) -ErrorAction SilentlyContinue
if ($null -ne $drive.Free) { "disk=$([math]::Floor($drive.Free / 1MB))" }
if ([IO.Directory]::Exists($b)) {
    foreach ($dir in [IO.Directory]::GetDirectories($b)) {
        if ([IO.File]::Exists("$dir/cavvy.exe")) {
            $id=[IO.Path]::GetFileName($dir)
            "build=$id"
            if ([IO.File]::Exists("$dir/gui/index.html")) { "gui=$id" }
        }
    }
}
"current=$cur"
if ($cur) {
    try {
        $sid=[Security.Principal.WindowsIdentity]::GetCurrent().User.Value
        $scheduler=New-Object -ComObject Schedule.Service
        $scheduler.Connect()
        $job=$scheduler.GetFolder('\\').GetTask("Cavvy-$sid")
        "startup=$(taskMode $job)"
    } catch { } # Missing or unreadable task. Never promise automatic startup.
}
`;

// Large binary stdin can stall under Windows OpenSSH. SFTP writes to a
// unique file under the same account, then PowerShell verifies and unpacks it.
export async function windowsUpload(e: ServerEntry, file: string, script: string, words: string[], options: Pick<SshRunOptions, "signal" | "timeoutMs">) {
    const archive = `.cavvy-${randomUUID()}.tar.gz`;
    try {
        await sftpPut(e, file, archive, options);
        return await windowsRequest(e, script, [...words, archive], { signal: options.signal, timeoutMs: 120_000 });
    } catch (error) {
        // Also remove partial uploads after an interrupted transfer.
        await ssh(e, powershell("[IO.File]::Delete((Join-Path $HOME $a[0]))", [archive]), { timeoutMs: 10_000 }).catch(() => undefined);
        throw error;
    }
}

const unpack = `
$archive=Join-Path $HOME $a[-1]
$tmp=Join-Path $d ('.incoming-'+[guid]::NewGuid())
try {
    [void][IO.Directory]::CreateDirectory($tmp)
    tar.exe -xzf $archive -C $tmp
    if ($LASTEXITCODE) { throw 'Could not unpack the archive with tar.exe.' }
`;
const clean = `
} finally {
    [IO.File]::Delete($archive)
    if ([IO.Directory]::Exists($tmp)) { [IO.Directory]::Delete($tmp,$true) }
}
`;

export const WINDOWS_RECEIVE = `${unpack}
    $id=$a[0]
    if ($id -cnotmatch '^[a-z0-9][a-z0-9.-]{5,60}$') { throw 'Invalid build.' }
    $exe="$tmp/cavvy.exe"
    $file=[IO.File]::OpenRead($exe)
    $sha=[Security.Cryptography.SHA256]::Create()
    try { $hash=[BitConverter]::ToString($sha.ComputeHash($file)).Replace('-','') }
    finally { $file.Dispose(); $sha.Dispose() }
    if ($hash -ne $a[1]) { [Console]::Error.WriteLine('checksum mismatch'); finish 41 }
    $version=& $exe host version
    if ($LASTEXITCODE -or ($version | ConvertFrom-Json).build -cne $id) { finish 42 }
    [void][IO.Directory]::CreateDirectory($b)
    if (![IO.Directory]::Exists("$b/$id")) { [IO.Directory]::Move($tmp,"$b/$id") }
    elseif ([IO.Directory]::Exists("$tmp/gui") -and ![IO.Directory]::Exists("$b/$id/gui")) {
        # A running .exe cannot be replaced. Only the missing GUI needs to move.
        [IO.Directory]::Move("$tmp/gui","$b/$id/gui")
    }
${clean}
finish 0`;

export const WINDOWS_COPY = `${unpack}
    foreach ($f in [IO.Directory]::GetFiles($tmp,'*','AllDirectories')) {
        $rel=$f.Substring($tmp.Length+1).Replace('\\','/')
        $to=Join-Path $HOME $rel
        if (Test-Path -LiteralPath $to) { continue }
        [void][IO.Directory]::CreateDirectory([IO.Path]::GetDirectoryName($to))
        [IO.File]::Move($f,$to)
        "copied=$rel"
    }
${clean}
finish 0`;

export function windowsHost(words: string[]): string {
    return powershell(`if (!$cur) { exit 46 }
& $bin host @a
exit $LASTEXITCODE`, words);
}

// The action follows current, so a task configured once in Windows (including
// one with a password held by Task Scheduler) survives upgrades and rollbacks.
const launch = powershell(`
if (!$cur -or [IO.File]::Exists("$d/stopped")) { exit 0 }
& $bin host run
exit $LASTEXITCODE`).replace("powershell.exe ", "-NonInteractive -WindowStyle Hidden ");

// S4U runs as the SSH user without a desktop or saved password. A boot
// trigger separately requires administrator rights. Never request elevation.
const start = `
${taskInfo}
$who=[Security.Principal.WindowsIdentity]::GetCurrent()
$name="Cavvy-$($who.User.Value)"
$scheduler=New-Object -ComObject Schedule.Service
$scheduler.Connect()
$folder=$scheduler.GetFolder('\\')
function registerBuild($mode) {
    $task=$scheduler.NewTask(0)
    $task.Principal.RunLevel=0
    $task.Settings.ExecutionTimeLimit='PT0S'
    $task.Settings.DisallowStartIfOnBatteries=$false
    $task.Settings.StopIfGoingOnBatteries=$false
    $logon=2 # TASK_LOGON_S4U
    if ($mode -eq 'boot') {
        $null=$task.Triggers.Create(8) # TASK_TRIGGER_BOOT
        $task.Settings.RestartInterval='PT1M'
        $task.Settings.RestartCount=3
    }
    if ($mode -eq 'desktop') { $logon=3 } # TASK_LOGON_INTERACTIVE_TOKEN
    $action=$task.Actions.Create(0)
    $action.Path=Join-Path $PSHOME 'powershell.exe'
    $action.WorkingDirectory=$d
    $action.Arguments='${launch}'
    return $folder.RegisterTaskDefinition($name,$task,6,$who.Name,$null,$logon)
}
function startBuild($id) {
    $signIn="In Windows Task Scheduler, set the Cavvy task to 'Run whether user is logged on or not', or sign in on the PC as $env:USERNAME."
    $batchDenied="Windows denied batch logon. Ask an administrator to check 'Log on as a batch job' for $env:USERNAME."
    $existing=$null
    try { $existing=$folder.GetTask($name) } catch {
        if ($_.Exception.GetBaseException().HResult -ne 0x80070002) { throw }
    }
    $modes='boot','connect','desktop'
    if ($existing -and $existing.Definition.Principal.LogonType -in 1,2) {
        $def=$existing.Definition
        if (!$def.Settings.AllowDemandStart) {
            throw "In Task Scheduler, turn on 'Allow task to be run on demand' for the Cavvy task."
        }
        $principal=$def.Principal
        $action=$def.Actions.Item(1)
        if ($principal.RunLevel -ne 0 -or $principal.UserId -notin $who.Name,$who.User.Value,$env:USERNAME -or
            $def.Actions.Count -ne 1 -or $action.WorkingDirectory -ne $d -or !$existing.Enabled) {
            throw 'Check the Cavvy account, action and permissions in Windows Task Scheduler.'
        }
        $modes=@('existing')
    }
    $until=[DateTime]::UtcNow.AddSeconds(40)
    $denied='80070569','8007052E','80041320','800704DD','80070005'
    foreach ($mode in $modes) {
        try {
            if ($mode -eq 'existing') { $registered=$existing }
            else { $registered=registerBuild $mode }
            # Run can return successfully without starting a new instance.
            # LastTaskResult then still describes the previous request.
            $before=$registered.LastRunTime
            $previous=$registered.LastTaskResult
            $null=$registered.Run($null)
        } catch {
            if ($mode -in 'boot','connect') { continue }
            if ($_.Exception.GetBaseException().HResult -eq 0x80070569) { throw $batchDenied }
            if ($mode -eq 'desktop' -and $_.Exception.GetBaseException().HResult -in 0x80041320,0x800704DD) { throw $signIn }
            throw
        }
        do {
            Start-Sleep -Milliseconds 500
            $s=& "$b/$id/cavvy.exe" host status
            if (!$LASTEXITCODE -and ($s | ConvertFrom-Json).build -ceq $id) {
                [Console]::WriteLine("startup=$(taskMode $registered)")
                return $s
            }
            $code=$registered.LastTaskResult
            $result='{0:X8}' -f $code
            $fresh=$registered.LastRunTime -ne $before -or $code -ne $previous
            $state=$registered.State
            if ($state -eq 3 -and $fresh -and $result -in $denied) { break }
        } while ([DateTime]::UtcNow -lt $until)
        if ($state -eq 4) { throw "The Windows task is running, but Cavvy hasn't answered." }
        if ($state -eq 2) { throw "The Cavvy task is queued. Check its conditions in Windows Task Scheduler." }
        if (!$fresh) {
            if ($mode -eq 'desktop') { throw $signIn }
            # A failed batch logon can appear only in task history, which the
            # SSH account may be unable to read. Don't assume it was the cause.
            throw "Ask a Windows administrator to check the Cavvy task history and 'Log on as a batch job' for $env:USERNAME."
        }
        if ($mode -in 'boot','connect' -and $result -in $denied) { continue }
        if ($result -eq '80070569') { throw $batchDenied }
        if ($result -eq '8007052E') { throw "Check the account and password for the Cavvy task in Windows Task Scheduler." }
        if ($result -eq '00000000') { throw "The Windows task finished before Cavvy answered. Check its action in Task Scheduler." }
        if ($mode -eq 'desktop' -and $result -in '80041320','800704DD','00041303') { throw $signIn }
        throw "Check the Cavvy task in Windows Task Scheduler (result 0x$result)."
    }
}
`;

const stop = `
function stopBuild {
    if (!$cur) { return }
    & $bin host stop | Out-Null
    if ($LASTEXITCODE -notin 0,3) { throw 'Could not stop Cavvy.' }
}
`;

const operations = {
    status: `$s=& $bin host status; $rc=$LASTEXITCODE; "status=$s"; finish $rc`,
    check: `$s=& $bin host check
$rc=$LASTEXITCODE
if ($rc -or !$s) { throw "Cavvy could not report its tools (exit $rc)." }
[Console]::WriteLine("check=$s")
finish 0`,
    previous: `$prev=readBuild previous; if (!$prev -or $prev -eq $cur) { finish 49 }; "previous=$prev"`,
    revoke: `& $bin host revoke --machine $a[0] --client $a[1]; finish $LASTEXITCODE`,
    stop: `${stop}
[IO.File]::WriteAllText("$d/stopped",'')
stopBuild
[IO.File]::Delete("$d/working.json")
`,
    pair: `
& $bin host status | Out-Null
if ($LASTEXITCODE -eq 3) {
    if ($a[2] -eq 'resume' -and [IO.File]::Exists("$d/stopped")) { finish 47 }
    ${start}
    $stopped=[IO.File]::Exists("$d/stopped")
    [IO.File]::Delete("$d/stopped")
    try { startBuild $cur | Out-Null } catch {
        if ($stopped) { [IO.File]::WriteAllText("$d/stopped",'') }
        throw
    }
}
$p=& $bin host pair --machine $a[0] --label $a[1] --client $a[3]
$rc=$LASTEXITCODE
"pair=$p"
finish $rc
`,
    apply: `${start}
${stop}
function pointAt($id) {
    if (!$id) { [IO.File]::Delete("$d/current"); return }
    [IO.File]::WriteAllText("$d/current.new",$id)
    if ([IO.File]::Exists("$d/current")) { [IO.File]::Replace("$d/current.new","$d/current",[System.Management.Automation.Language.NullString]::Value) }
    else { [IO.File]::Move("$d/current.new","$d/current") }
}
$id=$a[0]
if (![IO.File]::Exists("$b/$id/cavvy.exe")) { finish 43 }
$stopped=[IO.File]::Exists("$d/stopped")
stopBuild
pointAt $id
[IO.File]::Delete("$d/stopped")
try {
    $s=startBuild $id
} catch {
    [Console]::Error.WriteLine($_.Exception.Message)
    pointAt $cur
    if ($stopped) { [IO.File]::WriteAllText("$d/stopped",''); finish 45 }
    if (!$cur -or $cur -eq $id) { finish 45 }
    try { $s=startBuild $cur; "status=$s"; finish 44 } catch { finish 45 }
}
if ($cur -and $cur -ne $id) { [IO.File]::WriteAllText("$d/previous",$cur) }
"status=$s"
`,
    prune: `
$keep=@($cur,(readBuild previous))+$a
foreach ($dir in Get-ChildItem -LiteralPath $b -Directory) {
    if ($dir.Name -notmatch '^[a-z0-9][a-z0-9.-]{5,60}$' -or $dir.Name -in $keep -or $dir.LastWriteTime -gt (Get-Date).AddHours(-1)) { continue }
    Remove-Item -LiteralPath $dir.FullName -Recurse -Force
}
`,
};

// Keep long scripts off cmd's command line. The exclusive handle is
// released by Windows even if the updating SSH connection disappears.
export function windowsService(e: ServerEntry, op: keyof typeof operations, words: string[], options: { timeoutMs: number; signal?: AbortSignal }) {
    const locked = ["apply", "pair", "stop"].includes(op);
    const script = `
${locked ? `try { $lock=[IO.File]::Open("$d/applying.lock",'OpenOrCreate','ReadWrite','None') } catch [IO.IOException] { finish 48 }
$cur=readBuild current
$bin="$b/$cur/cavvy.exe"` : ""}
${op === "apply" || op === "prune" ? "" : "if (!$cur) { finish 46 }"}
${operations[op]}
`;
    return windowsRequest(e, "& ([ScriptBlock]::Create([Console]::In.ReadToEnd()))", words, {
        ...options, stdin: new TextEncoder().encode(script + "\nfinish 0"),
    });
}
