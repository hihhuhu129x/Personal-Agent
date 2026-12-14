import { execFile } from 'node:child_process';
import { locateWindowsPowerShell } from './windows-system-tool.mjs';

// Fixed metadata-only Win32/NT calls. Define signatures in memory because Windows
// PowerShell's Add-Type compiler may create files. Paths travel as JSON on stdin.
const script = String.raw`
$ErrorActionPreference = 'Stop'
[Console]::InputEncoding = [Text.UTF8Encoding]::new($false)
$paths = [Console]::In.ReadToEnd() | ConvertFrom-Json
$name = [Reflection.AssemblyName]::new('FilePreview')
$assembly = [AppDomain]::CurrentDomain.DefineDynamicAssembly($name, 'Run')
$type = $assembly.DefineDynamicModule('Metadata').DefineType('Native', 'Public')
$ptr = [IntPtr]
function Signature($dll, $name, $result, [Type[]]$parameters) {
  $method = $type.DefinePInvokeMethod($name, $dll, 'Public, Static, PinvokeImpl', 'Standard', $result, $parameters, 'Winapi', 'Unicode')
  $method.SetImplementationFlags($method.GetMethodImplementationFlags() -bor [Reflection.MethodImplAttributes]::PreserveSig)
}
Signature kernel32 QueryDosDeviceW ([uint32]) @([string],[Text.StringBuilder],[uint32])
Signature kernel32 GetDriveTypeW ([uint32]) @([string])
Signature ntdll NtOpenFile ([int]) @($ptr.MakeByRefType(),[uint32],$ptr,$ptr,[uint32],[uint32])
Signature kernel32 GetFileInformationByHandle ([bool]) @($ptr,$ptr)
Signature kernel32 GetFinalPathNameByHandleW ([uint32]) @($ptr,[Text.StringBuilder],[uint32],[uint32])
Signature kernel32 CloseHandle ([bool]) @($ptr)
$native = $type.CreateType()
$marshal = [Runtime.InteropServices.Marshal]
function Inspect([string]$path) {
  $drive = $path.Substring(0,2)
  $device = [Text.StringBuilder]::new(1024)
  if ($native::GetDriveTypeW($drive + '\') -ne 3 -or
      !$native::QueryDosDeviceW($drive,$device,1024) -or
      $device.ToString() -notmatch '^\\Device\\HarddiskVolume[0-9]+$') { return @{state='unsupported-volume'} }
  $ntPath = $device.ToString() + $path.Substring(2)
  $width = [IntPtr]::Size
  $oaSize = if ($width -eq 8) { 48 } else { 24 }
  $namePtr = $marshal::StringToHGlobalUni($ntPath)
  $unicode = $marshal::AllocHGlobal(2*$width)
  $attributes = $marshal::AllocHGlobal($oaSize)
  $iosb = $marshal::AllocHGlobal(2*$width)
  $info = $marshal::AllocHGlobal(52)
  $handle = [IntPtr]::Zero
  try {
    $bytes = 2*$ntPath.Length
    $marshal::WriteInt16($unicode,0,$bytes)
    $marshal::WriteInt16($unicode,2,$bytes+2)
    $marshal::WriteIntPtr($unicode,$width,$namePtr)
    $marshal::Copy([byte[]]::new($oaSize),0,$attributes,$oaSize)
    $marshal::WriteInt32($attributes,0,$oaSize)
    $marshal::WriteIntPtr($attributes,2*$width,$unicode)
    # OBJ_DONT_REPARSE | OBJ_CASE_INSENSITIVE. Never resolve intermediate reparse points.
    $marshal::WriteInt32($attributes,3*$width,0x1040)
    # FILE_READ_ATTRIBUTES only, share all, FILE_OPEN_REPARSE_POINT (inspect leaf itself).
    $status = $native::NtOpenFile([ref]$handle,0x80,$attributes,$iosb,7,0x200000)
    if ($status -in -1073741772,-1073741766) { return @{state='absent'} }
    if ($status -ne 0) { return @{state='unavailable'} }
    if (!$native::GetFileInformationByHandle($handle,$info)) { return @{state='unavailable'} }
    $flags = $marshal::ReadInt32($info,0)
    if ($flags -band 0x1406) { return @{state='restricted'} } # hidden, system, reparse or offline
    $canonical = [Text.StringBuilder]::new(2048)
    $n = $native::GetFinalPathNameByHandleW($handle,$canonical,2048,2)
    if (!$n -or $n -ge 2048 -or ![string]::Equals($canonical.ToString(),$ntPath,[StringComparison]::OrdinalIgnoreCase)) {
      return @{state='alias'}
    }
    $directory = [bool]($flags -band 16)
    if (!$directory -and $marshal::ReadInt32($info,40) -ne 1) { return @{state='linked-file'} }
    $high = $marshal::ReadInt32($info,32)
    $low = $marshal::ReadInt32($info,36) -band [long]4294967295
    $bytes = [long]$high*4294967296 + $low
    $identity = '{0:X8}-{1:X8}-{2:X8}' -f $marshal::ReadInt32($info,28),$marshal::ReadInt32($info,44),$marshal::ReadInt32($info,48)
    $modified = '{0:X8}{1:X8}' -f $marshal::ReadInt32($info,24),$marshal::ReadInt32($info,20)
    if ($directory) { return @{state='directory';identity=$identity} }
    return @{state='file';identity=$identity;bytes=$bytes;modified=$modified}
  } finally {
    if ($handle -ne [IntPtr]::Zero) { $null = $native::CloseHandle($handle) }
    foreach ($p in @($info,$iosb,$attributes,$unicode,$namePtr)) { $marshal::FreeHGlobal($p) }
  }
}
$rows = foreach ($p in $paths) { Inspect $p }
[Console]::WriteLine((ConvertTo-Json -InputObject @($rows) -Compress))
`;

const identity = /^[0-9A-F]{8}-[0-9A-F]{8}-[0-9A-F]{8}$/;
function observation(row) {
  if (row?.state === 'directory' && identity.test(row.identity)) {
    return { state: 'directory', identity: row.identity };
  }
  if (row?.state === 'file' && identity.test(row.identity) && /^[0-9A-F]{16}$/.test(row.modified)
    && Number.isSafeInteger(row.bytes) && row.bytes >= 0) {
    return { state: 'file', identity: row.identity, bytes: row.bytes, modified: row.modified };
  }
  if (['unsupported-volume', 'absent', 'restricted', 'linked-file', 'alias', 'unavailable'].includes(row?.state)) {
    return { state: row.state };
  }
  throw new Error('metadata-unavailable');
}

export async function inspectBackupPaths(paths) {
  const system = await locateWindowsPowerShell();
  if (!system.executable) throw new Error('metadata-unavailable');
  return new Promise((resolve, reject) => {
    const child = execFile(system.executable, ['-NoLogo', '-NoProfile', '-NonInteractive', '-EncodedCommand',
      Buffer.from(script, 'utf16le').toString('base64')], {
      cwd: system.cwd, env: system.env, windowsHide: true, shell: false, timeout: 5000, maxBuffer: 16384
    }, (error, stdout) => {
      if (error) return reject(new Error(error.killed ? 'metadata-timeout' : 'metadata-unavailable'));
      try {
        const rows = JSON.parse(stdout);
        if (!Array.isArray(rows) || rows.length !== paths.length) throw new Error();
        resolve(rows.map(observation));
      } catch {
        reject(new Error('metadata-unavailable'));
      }
    });
    child.stdin.on('error', () => {}); // execFile reports transport failure on completion.
    child.stdin.end(JSON.stringify(paths));
  });
}
