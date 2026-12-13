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

export const WINDOWS_PROBE = `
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

// A scheduled task outlives the SSH session. Run only on demand, as the
// signed-in user, at normal privilege. No password, logon trigger or time limit.
const start = `
function startBuild($id) {
    $who=[Security.Principal.WindowsIdentity]::GetCurrent()
    $name="Cavvy-$($who.User.Value)"
    # Use the scheduler directly so this works without PowerShell script modules.
    $scheduler=New-Object -ComObject Schedule.Service
    $scheduler.Connect()
    $task=$scheduler.NewTask(0)
    $task.Settings.ExecutionTimeLimit='PT0S'
    $task.Settings.DisallowStartIfOnBatteries=$false
    $task.Settings.StopIfGoingOnBatteries=$false
    $action=$task.Actions.Create(0)
    $action.Path=Join-Path $PSHOME 'powershell.exe'
    $action.WorkingDirectory=Join-Path $b $id
    $action.Arguments='-NoLogo -NoProfile -WindowStyle Hidden -Command "$env:CAVVY_NO_KEYCHAIN=1; & ./cavvy.exe host run; exit $LASTEXITCODE"'
    # TASK_CREATE_OR_UPDATE, TASK_LOGON_INTERACTIVE_TOKEN
    $registered=$scheduler.GetFolder('\\').RegisterTaskDefinition($name,$task,6,$who.Name,$null,3)
    $signIn="Sign in to Windows as $env:USERNAME on the PC, then try again."
    try { $null=$registered.Run($null) } catch {
        if ($_.Exception.GetBaseException().HResult -in 0x80041320,0x800704DD) { throw $signIn }
        throw
    }
    $until=[DateTime]::UtcNow.AddSeconds(40)
    do {
        Start-Sleep -Milliseconds 500
        $s=& "$b/$id/cavvy.exe" host status
        if (!$LASTEXITCODE -and ($s | ConvertFrom-Json).build -ceq $id) { return $s }
    } while ([DateTime]::UtcNow -lt $until)
    $result='{0:X8}' -f $registered.LastTaskResult
    if ($result -in '80041320','800704DD') { throw $signIn }
    if ($result -eq '00041303') { throw "Windows hasn't started the task. $signIn" }
    throw "Check the Cavvy task in Windows Task Scheduler (result 0x$result)."
}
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
    stop: `${start}
stopBuild
[IO.File]::WriteAllText("$d/stopped",'')
[IO.File]::Delete("$d/working.json")
`,
    pair: `${start}
& $bin host status | Out-Null
if ($LASTEXITCODE -eq 3) {
    if ($a[2] -eq 'resume' -and [IO.File]::Exists("$d/stopped")) { finish 47 }
    [IO.File]::Delete("$d/stopped")
    startBuild $cur | Out-Null
}
$p=& $bin host pair --machine $a[0] --label $a[1] --client $a[3]
$rc=$LASTEXITCODE
"pair=$p"
finish $rc
`,
    apply: `${start}
$id=$a[0]
if (![IO.File]::Exists("$b/$id/cavvy.exe")) { finish 43 }
stopBuild
[IO.File]::Delete("$d/stopped")
try {
    $s=startBuild $id
} catch {
    [Console]::Error.WriteLine($_.Exception.Message)
    if (!$cur -or $cur -eq $id) { finish 45 }
    try { $s=startBuild $cur; "status=$s"; finish 44 } catch { finish 45 }
}
if ($cur -and $cur -ne $id) { [IO.File]::WriteAllText("$d/previous",$cur) }
[IO.File]::WriteAllText("$d/current",$id)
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
