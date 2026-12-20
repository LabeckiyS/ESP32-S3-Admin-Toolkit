#requires -Version 5.1
<#
.SYNOPSIS
 Read-only Windows hardware inventory for ESP32-S3 Admin Toolkit.
.EXAMPLE
 .\Collect-Inventory.ps1 -NoTransfer
 .\Collect-Inventory.ps1 -Port COM7
.NOTES
 No elevation, execution-policy bypass, network upload or credential collection.
 The operator explicitly invokes this script in a trusted Windows session.
#>
[CmdletBinding()]
param(
    [ValidatePattern('^COM[0-9]+$')][string]$Port,
    [System.IO.Ports.SerialPort]$OpenSerial,
    [switch]$NoTransfer,
    [switch]$PassThru,
    [ValidateSet('updates','events')][string]$LocalProbe,
    [string]$OutputDirectory = (Join-Path $PSScriptRoot 'reports'), # Deprecated compatibility parameter; no report files are written.
    [ValidateRange(1,500)][int]$MaxPnpDevices = 120,
    [switch]$IncludeSerialNumbers,
    [ValidateSet('Fast','Full')][string]$Mode = 'Fast'
)
Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'
$PSDefaultParameterValues['Get-CimInstance:OperationTimeoutSec'] = 6
$scanStarted = [DateTime]::UtcNow
$scanTimer = [Diagnostics.Stopwatch]::StartNew()
$moduleResults = New-Object System.Collections.ArrayList

function Capture([string]$Module, [scriptblock]$Action) {
    try {
        $result = & $Action
        [void]$moduleResults.Add(@{name=$Module; status='ok'})
        return $result
    } catch {
        $category = [string]$_.CategoryInfo.Category
        $status = if ($_.Exception -is [TimeoutException]) { 'timeout' } elseif ($_.Exception -is [UnauthorizedAccessException] -or $category -in 'PermissionDenied','SecurityError' -or $_.Exception.HResult -in -2147024891,-2147217405) { 'denied' }
            elseif ($_.Exception.HResult -in -2147217394,-2147217392 -or $_.Exception -is [System.Management.Automation.CommandNotFoundException] -or $_.Exception -is [PlatformNotSupportedException]) { 'unsupported' }
            else { 'error' }
        [void]$moduleResults.Add(@{name=$Module; status=$status})
        return @{unavailable=$true; reason=$status; category=$category; errorType=$_.Exception.GetType().Name}
    }
}
# Resolve group SID first. Get-LocalGroupMember can throw
# PrincipalNotFoundException when one member is an orphaned/unresolvable SID.
# Fallback is read-only ADSI enumeration of the same local group.
function Get-GroupMembersSafe {
    param(
        [Parameter(Mandatory=$true)][string]$GroupSid,
        [ValidateRange(1,100)][int]$Limit = 40
    )
    $sidObject = New-Object System.Security.Principal.SecurityIdentifier($GroupSid)
    try {
        $members = @(Get-LocalGroupMember -SID $sidObject -ErrorAction Stop | Sort-Object Name)
        $items = @($members | Select-Object -First $Limit | ForEach-Object {
            [ordered]@{
                name = [string]$_.Name
                objectClass = [string]$_.ObjectClass
                principalSource = [string]$_.PrincipalSource
                sid = [string]$_.SID
            }
        })
        return [ordered]@{
            total = $members.Count
            truncated = ($members.Count -gt $Limit)
            members = $items
        }
    } catch {
        $originalError = $_.Exception.GetType().Name
    }

    # The built-in group's name depends on the installed Windows language.
    # Translate S-1-5-32-544 rather than hardcoding "Administrators".
    $qualifiedName = $sidObject.Translate([System.Security.Principal.NTAccount]).Value
    $groupName = ($qualifiedName -split '\\')[-1]
    $group = [ADSI]("WinNT://$env:COMPUTERNAME/$groupName,group")
    $items = New-Object System.Collections.ArrayList
    foreach ($member in @($group.psbase.Invoke('Members'))) {
        $comType = $member.GetType()
        $name = ''
        $class = ''
        $path = ''
        try { $name = [string]$comType.InvokeMember('Name', 'GetProperty', $null, $member, $null) }
        catch {}
        try { $class = [string]$comType.InvokeMember('Class', 'GetProperty', $null, $member, $null) }
        catch {}
        try { $path = [string]$comType.InvokeMember('ADsPath', 'GetProperty', $null, $member, $null) }
        catch {}
        if ([string]::IsNullOrWhiteSpace($name)) {
            $name = if ($path) { $path } else { 'Unresolved local group member' }
        }
        [void]$items.Add([ordered]@{
            name = $name
            objectClass = $class
            principalSource = 'ADSI'
            sid = $null
        })
    }
    $sorted = @($items | Sort-Object { $_['name'] })
    return [ordered]@{
        total = $sorted.Count
        truncated = ($sorted.Count -gt $Limit)
        members = @($sorted | Select-Object -First $Limit)
        lookupMethod = 'ADSI'
        lookupNote = $originalError
    }
}

# All local group lookups use invariant SIDs, so they work on RU/EN Windows.
function Get-LocalAccessAudit {
    $localUsers = Capture 'localUsers' {
        try {
            @(Get-LocalUser -ErrorAction Stop | Sort-Object Name | ForEach-Object {
                [ordered]@{
                    name = $_.Name
                    enabled = $_.Enabled
                    passwordRequired = $_.PasswordRequired
                    passwordExpires = $_.PasswordExpires
                    principalSource = [string](Read-Field $_ 'PrincipalSource')
                    passwordLastSet = $_.PasswordLastSet
                    lastLogon = $_.LastLogon
                    userMayChangePassword = $_.UserMayChangePassword
                    sid = [string]$_.SID
                }
            })
        } catch {
            # 32-bit PowerShell can lack Microsoft.PowerShell.LocalAccounts.
            @(Get-CimInstance Win32_UserAccount -Filter 'LocalAccount=True' -ErrorAction Stop |
                Sort-Object Name | ForEach-Object {
                    [ordered]@{
                        name = $_.Name
                        enabled = (-not $_.Disabled)
                        passwordRequired = $_.PasswordRequired
                        passwordLastSet = $null
                        lastLogon = $null
                        userMayChangePassword = $_.PasswordChangeable
                        sid = $_.SID
                    }
                })
        }
    }
    $groups = [ordered]@{}
    foreach ($entry in @(
        @{ name='administrators'; sid='S-1-5-32-544' },
        @{ name='users'; sid='S-1-5-32-545' },
        @{ name='remoteDesktopUsers'; sid='S-1-5-32-555' },
        @{ name='backupOperators'; sid='S-1-5-32-551' }
    )) {
        $sid = $entry.sid
        $groups[$entry.name] = Capture $entry.name {
            Get-GroupMembersSafe -GroupSid $sid -Limit 40
        }
    }
    $session = Capture 'session' {
        $identity = [Security.Principal.WindowsIdentity]::GetCurrent()
        $principal = New-Object Security.Principal.WindowsPrincipal($identity)
        $elevated = try { switch ([InventoryDisplay]::TokenFlag($identity.Token,20)) { 0 {$false} 1 {$true} } } catch { $null }
        $adminWithUac = try { switch ([InventoryDisplay]::TokenFlag($identity.Token,18)) {
                1 { $principal.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator) } 2 {$true} 3 {$true}
            } } catch { $null }
        [ordered]@{
            elevated = $elevated; adminWithUac = $adminWithUac
            sid = $identity.User.Value
            account = $identity.Name
            tokenHasAdministratorsRole = $principal.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
        }
    }
    [ordered]@{
        localUsers = $localUsers
        groups = $groups
        currentSession = $session
        note = 'PasswordRequired is policy metadata, not proof that a nonempty password is set. Domain nested groups and effective rights are not fully resolved.'
    }
}

# Shared physical hardware facts for Fast and Full diagnostics.
# Read optional properties without turning missing provider fields into zeroes.
function Read-Field($row, [string]$name) {
    if ($null -ne $row) {
        $property = $row.PSObject.Properties[$name]
        if ($property) { return $property.Value }
    }
}

function Get-Serial($value) {
    if (!$IncludeSerialNumbers -or !$value) { return }
    $v = ([string]$value).Trim()
    if ($v -and $v -notmatch '^(0+|F+|unknown|none|n/a|default string|system serial number|not specified|not applicable|o\.?e\.?m\.?|not available|to be filled by o\.?e\.?m\.?)$') { $v }
}

function Read-MonitorText($codes) {
    if ($codes) { -join @($codes | Where-Object { $_ -gt 0 } | ForEach-Object { [char]$_ }) }
}

function Get-MonitorInventory {
    $screens = @(Get-CimInstance -Namespace root/wmi WmiMonitorID -ErrorAction SilentlyContinue)
    $sizes = @(Get-CimInstance -Namespace root/wmi WmiMonitorBasicDisplayParams -ErrorAction SilentlyContinue)
    $ports = @(Get-CimInstance -Namespace root/wmi WmiMonitorConnectionParams -ErrorAction SilentlyContinue)
    $pnpScreens = @(Get-CimInstance Win32_PnPEntity -Filter "PNPClass='Monitor'" -ErrorAction SilentlyContinue)
    $seen = @{}
    foreach ($screen in $screens) {
        $key = $screen.InstanceName -replace '_[0-9]+$',''
        if ($seen.ContainsKey($key)) { continue }
        $seen[$key] = $true
        $name = Read-MonitorText $screen.UserFriendlyName
        $pnpScreen = $pnpScreens | Where-Object DeviceID -eq $key | Select-Object -First 1
        if (!$name) { $name = Read-Field $pnpScreen 'Name' }
        $size = $sizes | Where-Object InstanceName -eq $screen.InstanceName | Select-Object -First 1
        $port = $ports | Where-Object InstanceName -eq $screen.InstanceName | Select-Object -First 1
        $w = Read-Field $size 'MaxHorizontalImageSize'
        $h = Read-Field $size 'MaxVerticalImageSize'
        [ordered]@{
            Name=$name; MonitorManufacturer=(Read-MonitorText $screen.ManufacturerName)
            SerialNumber=(Get-Serial (Read-MonitorText $screen.SerialNumberID))
            Year=$screen.YearOfManufacture; Active=$screen.Active
            DiagonalInches=if ($w -gt 0 -and $h -gt 0) { [math]::Round([math]::Sqrt($w*$w+$h*$h)/2.54,1) } else { $null }
            Connection=(Read-Field $port 'VideoOutputTechnology')
            Mode=$displayModes[$key]
        }
    }
    foreach ($p in $pnpScreens) {
        if (!$seen.ContainsKey($p.DeviceID)) {
            [ordered]@{Name=$p.Name; Mode=$displayModes[$p.DeviceID]; Active=$null}
        }
    }
    if (!$screens.Count -and !$pnpScreens.Count) {
        Get-CimInstance Win32_DesktopMonitor | Select-Object Name, MonitorManufacturer, ScreenWidth, ScreenHeight
    }
}

function Get-GpuInventory {
    $controllers = @(Get-CimInstance Win32_VideoController)
    $telemetry = @()
    # Absolute paths avoid executing a namesake from the working directory/PATH.
    foreach ($exe in @("$env:SystemRoot\System32\nvidia-smi.exe","$env:ProgramFiles\NVIDIA Corporation\NVSMI\nvidia-smi.exe")) {
        if ((Test-Path -LiteralPath $exe) -and ($controllers | Where-Object Name -match 'NVIDIA')) {
            $process = New-Object Diagnostics.Process
            $process.StartInfo.FileName = $exe
            $process.StartInfo.Arguments = '--query-gpu=name,memory.total,temperature.gpu,power.draw --format=csv,noheader,nounits'
            $process.StartInfo.UseShellExecute = $false
            $process.StartInfo.CreateNoWindow = $true
            $process.StartInfo.RedirectStandardOutput = $true
            try {
                [void]$process.Start()
                $output = $process.StandardOutput.ReadToEndAsync()
                if (!$process.WaitForExit(4000)) { $process.Kill() }
                elseif ($process.ExitCode -eq 0 -and $output.Wait(500)) {
                    $telemetry = @($output.Result -split '\r?\n' | Where-Object { $_.Trim() } |
                        ConvertFrom-Csv -Header Name,MiB,Temperature,Watts)
                }
            } catch {} finally { $process.Dispose() }
            break
        }
    }
    foreach ($g in $controllers) {
        $row = [ordered]@{Name=$g.Name; Manufacturer=$g.AdapterCompatibility; DriverVersion=$g.DriverVersion
            DriverDate=$g.DriverDate; VideoProcessor=$g.VideoProcessor; DedicatedBytes=$null; SharedBytes=$null}
        # Driver registry and DXGI may report different adapters. Join only on unique hardware IDs.
        $match = [regex]::Match([string]$g.PNPDeviceID,'(?i)^(PCI\\VEN_[0-9A-F]{4}&DEV_[0-9A-F]{4}&SUBSYS_[0-9A-F]{8})')
        if ($match.Success) {
            $id = $match.Groups[1].Value
            $dx = @($graphicsAdapters | Where-Object HardwareId -eq $id)
            if ($dx.Count -eq 1 -and @($controllers | Where-Object { $_.PNPDeviceID -like "$id*" }).Count -eq 1) {
                $row.DedicatedBytes=$dx[0].DedicatedBytes
                $row.SharedBytes=$dx[0].SharedBytes
                $row['MemorySource']='DXGI'
            }
        }
        $samples = @($telemetry | Where-Object { $_.Name.Trim() -eq $g.Name.Trim() })
        if ($samples.Count -eq 1 -and @($controllers | Where-Object Name -eq $g.Name).Count -eq 1) {
            $n = $samples[0]
            if ($n.MiB.Trim() -match '^\d+$') { $row.DedicatedBytes=[int64]$n.MiB*1MB; $row['MemorySource']='nvidia-smi' }
            if ($n.Temperature.Trim() -match '^\d+$') { $row['TemperatureC']=[int]$n.Temperature }
            if ($n.Watts.Trim() -match '^\d+(\.\d+)?$') { $row['PowerW']=[double]::Parse($n.Watts,[cultureinfo]::InvariantCulture) }
        }
        $row
    }
}

function Get-UpdateInventory {
    # QueryHistory reads the local WUA datastore. No Search/Download/Install call.
    $searcher = (New-Object -ComObject Microsoft.Update.Session).CreateUpdateSearcher()
    $count = [math]::Min(100,$searcher.GetTotalHistoryCount())
    if ($count -eq 0) { return }
    $searcher.QueryHistory(0,$count) | Where-Object { $_.Operation -eq 1 } |
        Select-Object -First 12 | ForEach-Object {
            [ordered]@{HotFixID=([regex]::Match($_.Title,'(?i)\bKB\d+\b')).Value
                Description=$_.Title; ResultCode=[int]$_.ResultCode
                InstalledOn=[DateTime]::SpecifyKind($_.Date,[DateTimeKind]::Utc).ToString('o')}
        }
}

function Protect-EventText([string]$text) {
    if ($text -match '(?i)password|парол|passwd|pwd\s*[:=]|secret|токен|token|credential|authorization|api[ _-]?key|private key|bearer\s|://[^\s/]+@|\beyJ[A-Za-z0-9_-]+\.|\b(?:\d{6}-){7}\d{6}\b|\b(?:sk-|gh[pousr]_|AKIA)[a-zA-Z0-9_-]+|[A-Za-z0-9_+/=-]{40,}') {
        return '[содержимое скрыто]'
    }
    $text = ($text -replace '[\x00-\x1F\x7F]+',' ').Trim()
    if ($text.Length -gt 280) { return $text.Substring(0,280) + '…' }
    $text
}

function Get-RegisteredAntivirus {
    try {
        $type = [Type]::GetTypeFromCLSID([guid]'17072F7B-9ABE-4A74-A261-1EB76B55107A')
        $list = [Activator]::CreateInstance($type)
        $list.Initialize(4) # WSC_SECURITY_PROVIDER_ANTIVIRUS
        $items = @(for ($i=0; $i -lt $list.Count; $i++) {
            $product = $list.Item($i)
            [ordered]@{displayName=$product.ProductName; wscState=$product.ProductState; signature=$product.SignatureStatus}
        })
        return $items
    } catch {
        Get-CimInstance -Namespace root/SecurityCenter2 -ClassName AntivirusProduct -ErrorAction Stop |
            Select-Object displayName,productState | Sort-Object displayName,productState -Unique
    }
}

function Get-DiagnosticEvents {
    $records = @(Get-WinEvent -FilterHashtable @{ LogName='System'; Level=1,2,3; StartTime=(Get-Date).AddDays(-1) } -MaxEvents 128 -ErrorAction SilentlyContinue -ErrorVariable eventErrors)
    foreach ($err in $eventErrors) { if ($err.FullyQualifiedErrorId -notlike 'NoMatchingEventsFound*') { throw $err } }
    $groups = [ordered]@{}
    foreach ($e in $records) {
        $message = Protect-EventText $e.Message
        $key = '{0}|{1}|{2}|{3}|{4}' -f $e.LogName,$e.ProviderName,$e.Id,$e.Level,$message
        $component = $null
        if ($e.ProviderName -eq 'Service Control Manager') {
            try {
                $xml = [xml]$e.ToXml()
                $field = $xml.SelectSingleNode("//*[local-name()='EventData']/*[local-name()='Data' and @Name='param1']")
                if ($field) { $component = Protect-EventText $field.InnerText }
            } catch {}
        }
        $key += '|' + $component
        if (!$groups.Contains($key)) {
            $groups[$key] = [ordered]@{LogName=$e.LogName; ProviderName=$e.ProviderName; Id=$e.Id
                LevelDisplayName=$e.LevelDisplayName; TimeCreated=$e.TimeCreated.ToUniversalTime().ToString('o')
                Message=$message; Component=$component; Count=0}
        }
        $groups[$key]['Count'] += 1
    }
    $groups.Values | ForEach-Object { $_ }
}

function Initialize-DisplayReader {
    if ('InventoryDisplay' -as [type]) { return }
    Add-Type -TypeDefinition @'
// Read-only DXGI 1.1 and user32 queries, supported since Windows 7.
using System;
using System.Collections.Generic;
using System.Runtime.InteropServices;
public static class InventoryDisplay {
    [DllImport("kernel32.dll", SetLastError=true)] public static extern bool GetFirmwareType(out uint type);
    [DllImport("kernel32.dll", CharSet=CharSet.Unicode)]
    static extern uint QueryDosDevice(string drive, System.Text.StringBuilder path, int size);
    public static string DevicePath(string drive) {
        var path=new System.Text.StringBuilder(1024);
        return QueryDosDevice(drive,path,path.Capacity)>0 ? path.ToString() : null;
    }
    [DllImport("advapi32.dll", SetLastError=true)]
    static extern bool GetTokenInformation(IntPtr token,int info,out int value,int size,out int length);
    public static int TokenFlag(IntPtr handle, int kind) {
        int value, size;
        return GetTokenInformation(handle,kind,out value,4,out size) && size==4 ? value : -1;
    }
    public sealed class Adapter { public string HardwareId; public ulong DedicatedBytes, SharedBytes; }
    [StructLayout(LayoutKind.Sequential, CharSet=CharSet.Unicode)]
    struct Description {
        [MarshalAs(UnmanagedType.ByValTStr,SizeConst=128)] public string Name;
        public uint Vendor,Device,Subsys,Revision;
        public UIntPtr Dedicated, System, Shared;
        public uint LuidLow; public int LuidHigh; public uint Flags;
    }
    [DllImport("dxgi.dll")] static extern int CreateDXGIFactory1(ref Guid iid, out IntPtr factory);
    [UnmanagedFunctionPointer(CallingConvention.StdCall)]
    delegate int Enumerate(IntPtr self, uint index, out IntPtr adapter);
    [UnmanagedFunctionPointer(CallingConvention.StdCall)]
    delegate int Describe(IntPtr self, out Description desc);
    static Delegate Method(IntPtr instance, int index, Type type) {
        IntPtr ptr = Marshal.ReadIntPtr(Marshal.ReadIntPtr(instance), index * IntPtr.Size);
        return Marshal.GetDelegateForFunctionPointer(ptr,type);
    }
    public static List<Adapter> Adapters() {
        List<Adapter> rows=new List<Adapter>();
        if (IntPtr.Size!=8) return rows; // SIZE_T cannot represent 4+ GiB on x86.
        Guid id=new Guid("770aae78-f26f-4dba-a829-253c83d1b387");
        IntPtr factory;
        Marshal.ThrowExceptionForHR(CreateDXGIFactory1(ref id,out factory));
        try {
            Enumerate next=(Enumerate)Method(factory,12,typeof(Enumerate));
            for (uint i=0; i<64; i++) {
                IntPtr adapter;
                if (next(factory,i,out adapter)!=0) break;
                try {
                    Description desc;
                    if (((Describe)Method(adapter,10,typeof(Describe)))(adapter,out desc)==0) {
                        rows.Add(new Adapter {HardwareId=String.Format(@"PCI\VEN_{0:X4}&DEV_{1:X4}&SUBSYS_{2:X8}",desc.Vendor,desc.Device,desc.Subsys),
                            DedicatedBytes=desc.Dedicated.ToUInt64(), SharedBytes=desc.Shared.ToUInt64()});
                    }
                } finally { Marshal.Release(adapter); }
            }
        } finally { Marshal.Release(factory); }
        return rows;
    }
    [StructLayout(LayoutKind.Sequential, CharSet=CharSet.Unicode)]
    struct DisplayDevice {
        public int Size;
        [MarshalAs(UnmanagedType.ByValTStr,SizeConst=32)] public string Name;
        [MarshalAs(UnmanagedType.ByValTStr,SizeConst=128)] public string Label;
        public int Flags;
        [MarshalAs(UnmanagedType.ByValTStr,SizeConst=128)] public string Interface;
        [MarshalAs(UnmanagedType.ByValTStr,SizeConst=128)] public string Key;
    }
    // DEVMODEW display union offsets are independent of pointer width.
    [StructLayout(LayoutKind.Explicit,Size=220)]
    struct Mode {
        [FieldOffset(68)] public ushort Size;
        [FieldOffset(72)] public uint Fields;
        [FieldOffset(172)] public uint Width;
        [FieldOffset(176)] public uint Height;
        [FieldOffset(184)] public uint Frequency;
    }
    [DllImport("user32.dll",CharSet=CharSet.Unicode)] static extern bool EnumDisplayDevices(string parent,uint i,ref DisplayDevice item,uint flags);
    [DllImport("user32.dll",CharSet=CharSet.Unicode)] static extern bool EnumDisplaySettings(string name,int index,ref Mode mode);
    public static Dictionary<string,string> Modes() {
        var result=new Dictionary<string,string>(StringComparer.OrdinalIgnoreCase);
        DisplayDevice adapter=new DisplayDevice { Size=Marshal.SizeOf(typeof(DisplayDevice)) };
        for(uint i=0;EnumDisplayDevices(null,i,ref adapter,0);i++) {
            Mode mode=new Mode { Size=220 };
            if((adapter.Flags&1)==0 || !EnumDisplaySettings(adapter.Name,-1,ref mode)) continue;
            DisplayDevice monitor=new DisplayDevice { Size=adapter.Size };
            for(uint j=0;EnumDisplayDevices(adapter.Name,j,ref monitor,1);j++) {
                if ((monitor.Flags&1)==0 || String.IsNullOrEmpty(monitor.Interface)) continue;
                string[] parts=monitor.Interface.Split('#');
                if(parts.Length<4 || (mode.Fields&0x180000)!=0x180000) continue;
                string key=@"DISPLAY\"+parts[1]+@"\"+parts[2];
                result[key]=mode.Width+" × "+mode.Height+(((mode.Fields&0x400000)!=0 && mode.Frequency>1)?" @ "+mode.Frequency+" Hz":"");
            }
        }
        return result;
    }
}
'@
}

function Receive-InventoryJob($job,[int]$seconds) {
    try {
        if (!(Wait-Job $job -Timeout $seconds)) { throw [TimeoutException]::new('Storage provider') }
        Receive-Job $job -ErrorAction Stop
    } finally { Remove-Job $job -Force -ErrorAction SilentlyContinue }
}

function Get-SmartSample($drive,$disks,$exe) {
    if (!$exe -or !$drive.SerialNumber -or $smartTimer.Elapsed.TotalSeconds -ge 12) { return }
    $id = $drive.SerialNumber.Trim()
    $mapped = @($disks | Where-Object { $_.SerialNumber -and $_.SerialNumber.Trim() -eq $id -and $_.Size -eq $drive.Size })
    if ($mapped.Count -ne 1 -or $mapped[0].Number -notmatch '^\d+$') { return }
    $p = New-Object Diagnostics.Process
    $p.StartInfo.FileName = $exe
    $p.StartInfo.Arguments = '-j -a -n standby /dev/pd' + $mapped[0].Number
    $p.StartInfo.UseShellExecute = $false
    $p.StartInfo.CreateNoWindow = $true
    $p.StartInfo.RedirectStandardOutput = $true
    try {
        [void]$p.Start()
        $output = $p.StandardOutput.ReadToEndAsync()
        if (!$p.WaitForExit(2500)) { $p.Kill(); return }
        if (!$output.Wait(500) -or $output.Result.Length -gt 1048576) { return }
        $data = ConvertFrom-Json $output.Result
        if ([string](Read-Field $data 'serial_number') -ne $id) { return }
        $nv = Read-Field $data 'nvme_smart_health_information_log'
        $readUnits = Read-Field $nv 'data_units_read'
        $writtenUnits = Read-Field $nv 'data_units_written'
        [ordered]@{Passed=Read-Field (Read-Field $data 'smart_status') 'passed'
            Temperature=Read-Field (Read-Field $data 'temperature') 'current'
            Hours=Read-Field (Read-Field $data 'power_on_time') 'hours'
            Cycles=Read-Field $data 'power_cycle_count'
            Wear=Read-Field $nv 'percentage_used'; Critical=Read-Field $nv 'critical_warning'
            ReadBytes=if ($null -ne $readUnits) { [decimal]$readUnits * 512000 } else { $null }
            WrittenBytes=if ($null -ne $writtenUnits) { [decimal]$writtenUnits * 512000 } else { $null }}
    } catch { return } finally { $p.Dispose() }
}

function Get-VolumeInventory {
    $partitions = @()
    $disks = @()
    try { $partitions = @(Receive-InventoryJob (Get-Partition -AsJob -ErrorAction Stop) 5); $disks = @(Receive-InventoryJob (Get-Disk -AsJob -ErrorAction Stop) 5) } catch {}
    foreach ($v in Get-CimInstance Win32_LogicalDisk) {
        $numbers = @($partitions | Where-Object { $_.DriveLetter -and ([string]$_.DriveLetter + ':') -eq $v.DeviceID } |
            Select-Object -ExpandProperty DiskNumber -Unique)
        $virtual = $false
        foreach ($disk in $disks) {
            if ($numbers -contains $disk.Number -and [string]$disk.BusType -in 'Virtual','File Backed Virtual') { $virtual=$true }
        }
        try { if ([InventoryDisplay]::DevicePath($v.DeviceID) -match 'GoogleDriveFS|DriveFS|WinFsp') { $virtual=$true } } catch {}
        [ordered]@{DeviceID=$v.DeviceID; FileSystem=$v.FileSystem; VolumeName=$v.VolumeName; DriveType=$v.DriveType
            DiskNumbers=$numbers; Virtual=$virtual; SizeBytes=$v.Size; FreeBytes=$v.FreeSpace}
    }
}

function Get-HardwareDetails {
    $uuid = Capture 'uuid' {
        (Get-CimInstance Win32_ComputerSystemProduct -ErrorAction Stop |
            Select-Object -First 1).UUID
    }
    $ram = Capture 'ram' {
        @(Get-CimInstance Win32_PhysicalMemory -ErrorAction Stop |
            Select-Object DeviceLocator, @{N='CapacityBytes';E={[int64]$_.Capacity}},
                Speed, ConfiguredClockSpeed, ConfiguredVoltage, SerialNumber, SMBIOSMemoryType, MemoryType, Manufacturer, PartNumber |
            ForEach-Object {
                $code = [int]$_.SMBIOSMemoryType
                if ($code -eq 0) { $code = [int]$_.MemoryType }
                $type = switch ($code) {
                    20 {'DDR'} 21 {'DDR2'} 24 {'DDR3'} 26 {'DDR4'}
                    22 {'DDR2 FB-DIMM'} 27 {'LPDDR'} 28 {'LPDDR2'} 29 {'LPDDR3'} 30 {'LPDDR4'} 34 {'DDR5'} 35 {'LPDDR5'}
                    default {'Unknown'}
                }
                [ordered]@{
                    DeviceLocator = [string]$_.DeviceLocator
                    CapacityBytes = [int64]$_.CapacityBytes
                    Speed = if ($null -ne $_.ConfiguredClockSpeed -and [int]$_.ConfiguredClockSpeed -gt 0) {
                        [int]$_.ConfiguredClockSpeed
                    } else { [int]$_.Speed }
                    MemoryType = $type
                    RatedMTs = $_.Speed
                    ConfiguredMTs = $_.ConfiguredClockSpeed
                    VoltageMV = $_.ConfiguredVoltage
                    SerialNumber = Get-Serial $_.SerialNumber
                    Manufacturer = [string]$_.Manufacturer
                    PartNumber = [string]$_.PartNumber
                }
            })
    }
    $disks = Capture 'disks' {
        # Win32_DiskDrive.MediaType is often "Fixed hard disk media" for *any* SSD.
        $physical = @()
        try { $physical = @(Receive-InventoryJob (Get-PhysicalDisk -AsJob -ErrorAction Stop) 5 | Where-Object { $_.Size -gt 0 }) }
        catch { $physical = @() }
        if ($physical.Count -gt 0) {
            $smartTimer = [Diagnostics.Stopwatch]::StartNew()
            $smartExe = $null
            $osDisks = @()
            if ($Mode -eq 'Full') {
                $installed = Join-Path ([Environment]::GetFolderPath('ProgramFiles')) 'smartmontools\bin\smartctl.exe'
                if (Test-Path -LiteralPath $installed -PathType Leaf) {
                    $smartExe = $installed
                    try { $osDisks = @(Receive-InventoryJob (Get-Disk -AsJob -ErrorAction Stop) 5) } catch {}
                }
            }
            @($physical | Select-Object -First 16 | ForEach-Object {
                $media = [string]$_.MediaType
                $bus = [string]$_.BusType
                $kind = if ($bus -eq 'USB') { 'USB' } elseif ($media -eq 'HDD') { 'HDD' }
                    elseif ($media -eq 'SSD' -and $bus -eq 'NVMe') { 'NVMe SSD' }
                    elseif ($media -eq 'SSD' -and $bus -eq 'SATA') { 'SATA SSD' }
                    elseif ($media -eq 'SSD') { 'SSD (bus unknown)' }
                    else { 'Unknown' }
                [ordered]@{
                    Manufacturer = Read-Field $_ 'Manufacturer'
                    Firmware = Read-Field $_ 'FirmwareVersion'
                    SerialNumber = Get-Serial (Read-Field $_ 'SerialNumber')
                    Smart = if ($smartExe) { Get-SmartSample $_ $osDisks $smartExe } else { $null }
                    Reliability = if ($Mode -eq 'Full' -and $smartTimer.Elapsed.TotalSeconds -lt 20) {
                        try {
                            Receive-InventoryJob (Get-StorageReliabilityCounter -PhysicalDisk $_ -AsJob -ErrorAction Stop) 3 |
                                Select-Object Temperature,PowerOnHours,StartStopCycleCount,Wear,ReadErrorsUncorrected,WriteErrorsUncorrected
                        } catch { $null }
                    } else { $null }
                    HealthStatus = [string]$_.HealthStatus
                    Model = [string]$_.FriendlyName
                    SizeBytes = [int64]$_.Size
                    DiskType = $kind
                    BusType = $bus
                }
            })
        } else {
            @(Get-CimInstance Win32_DiskDrive -ErrorAction Stop |
                Select-Object -First 16 | ForEach-Object {
                    [ordered]@{
                        Manufacturer = $_.Manufacturer
                        Firmware = $_.FirmwareRevision
                        SerialNumber = Get-Serial $_.SerialNumber
                        Model = [string]$_.Model
                        SizeBytes = [int64]$_.Size
                        DiskType = 'Unknown'
                        BusType = [string]$_.InterfaceType
                    }
                })
        }
    }
    return [ordered]@{ uuid = $uuid; ram = $ram; disks = $disks }
}

# Compact inventory: avoid PnP, installed software, services and log scans.
function Get-QuickInventory {
    $os=Capture 'os' { Get-CimInstance Win32_OperatingSystem -ErrorAction Stop }
    $cs=Capture 'cs' { Get-CimInstance Win32_ComputerSystem -ErrorAction Stop }
    $board=Capture 'board' { Get-CimInstance Win32_BaseBoard -ErrorAction Stop }
    $cpu=Capture 'cpu' { @(Get-CimInstance Win32_Processor -ErrorAction Stop |
        Select-Object -First 2 Name, NumberOfCores, NumberOfLogicalProcessors) }
    $hardware = Get-HardwareDetails
    $volumes=Capture 'volumes' { @(Get-CimInstance Win32_LogicalDisk -Filter 'DriveType=3' -ErrorAction Stop |
        Select-Object -First 8 DeviceID, FileSystem, @{N='SizeBytes';E={[int64]$_.Size}}, @{N='FreeBytes';E={[int64]$_.FreeSpace}}) }
    $gpu=Capture 'gpu' { @(Get-CimInstance Win32_VideoController -ErrorAction Stop | Select-Object -First 2 Name) }
    $adapters=Capture 'adapters' { @(Get-InventoryAdapters -Physical |
        Select-Object -First 8 Name, InterfaceDescription, MacAddress, Status, LinkSpeed, ifIndex) }
    $ipConfig=Capture 'ipConfig' {
        $cfgs=@(Get-CimInstance Win32_NetworkAdapterConfiguration -Filter 'IPEnabled=True' -ErrorAction Stop)
        $nics=@(Get-InventoryAdapters -Physical | Select-Object -First 8)
        @($nics | ForEach-Object {
            $nic=$_; $found=@($cfgs | Where-Object { $_.InterfaceIndex -eq $nic.ifIndex })
            $c=if ($found.Count) { $found[0] } else { $null }
            [ordered]@{
                interfaceAlias=[string]$nic.Name
                ipv4=if ($null -ne $c) {@($c.IPAddress | Where-Object { $_ -match '^\d{1,3}(\.\d{1,3}){3}$' })} else {@()}
                gateway=if ($null -ne $c) {@($c.DefaultIPGateway | Where-Object { $_ })} else {@()}
                dns=if ($null -ne $c) {@($c.DNSServerSearchOrder | Where-Object { $_ })} else {@()}
                dhcp=if ($null -ne $c) {[bool]$c.DHCPEnabled} else {$null}
            }
        })
    }
    $admins=Capture 'admins' {
        Get-GroupMembersSafe -GroupSid 'S-1-5-32-544' -Limit 12
    }
    $firewall=Capture 'firewall' { @(Get-FirewallInventory | ForEach-Object { [ordered]@{ Name=$_.Name; Enabled=$_.Enabled } }) }
    return [ordered]@{
        schemaVersion=2;collectorVersion='0.7.1';mode='fast'
        collectedAt=(Get-Date).ToUniversalTime().ToString('o')
        system=[ordered]@{
            computerName=$env:COMPUTERNAME
            uuid=$hardware.uuid
            os=if ($os -is [Microsoft.Management.Infrastructure.CimInstance]) {
                [ordered]@{caption=$os.Caption;version=$os.Version;build=$os.BuildNumber;architecture=$os.OSArchitecture}
            } else {$os}
            machine=if ($cs -is [Microsoft.Management.Infrastructure.CimInstance]) {
                [ordered]@{manufacturer=$cs.Manufacturer;model=$cs.Model;domainJoined=$cs.PartOfDomain;totalMemory=[int64]$cs.TotalPhysicalMemory}
            } else {$cs}
            mainboard=if ($board -is [Microsoft.Management.Infrastructure.CimInstance]) {
                [ordered]@{manufacturer=$board.Manufacturer;product=$board.Product}
            } else {$board}
        }
        cpu=$cpu;ram=$hardware.ram;disks=$hardware.disks;volumes=$volumes;gpu=$gpu
        network=[ordered]@{adapters=$adapters;ipConfig=$ipConfig}
        localAccess=[ordered]@{groups=[ordered]@{administrators=$admins}}
        security=[ordered]@{firewall=$firewall}
    }
}

function Get-InventoryAdapters([switch]$Physical) {
    if (Get-Command Get-NetAdapter -ErrorAction SilentlyContinue) {
        Get-NetAdapter -Physical:$Physical -ErrorAction Stop
    } else {
        foreach ($nic in Get-CimInstance Win32_NetworkAdapter) {
            if (!$nic.NetConnectionID -or ($Physical -and !$nic.PhysicalAdapter)) { continue }
            [pscustomobject]@{Name=$nic.NetConnectionID; InterfaceDescription=$nic.Name; MacAddress=$nic.MACAddress
                Status=switch ($nic.NetConnectionStatus) { 2 {'Up'} 7 {'Disconnected'} default {'Unknown'} }
                LinkSpeed=if ($nic.NetConnectionStatus -eq 2 -and $nic.Speed) { '{0} Mbps' -f ([double]$nic.Speed/1e6) } else { $null }
                HardwareInterface=$nic.PhysicalAdapter; ifIndex=$nic.InterfaceIndex}
        }
    }
}

function Get-WifiRadio {
    $netsh = Join-Path $env:SystemRoot 'System32\netsh.exe'
    # Read-only command. Only allow-listed radio properties leave this function.
    $job = Start-Job -ScriptBlock { param($tool) & $tool wlan show interfaces } -ArgumentList $netsh
    try {
        if (!(Wait-Job $job -Timeout 5)) { throw [TimeoutException]::new('WLAN query') }
        $entry = @{}
        foreach ($line in @(Receive-Job $job)) {
            if ($line -notmatch '^\s*([^:]+?)\s*:\s*(.*?)\s*$') { continue }
            $label = $matches[1].Trim()
            $value = $matches[2]
            switch -Regex ($label) {
                '^(Name|Имя)$' { if ($entry.Count) { $entry }; $entry=@{Name=$value} }
                '^(Radio type|Тип радио(?:модуля)?|Тип радиосети)$' { $entry['Standard']=$value }
                '^(Band|Диапазон)$' { $entry['Band']=$value }
                '^(Channel|Канал)$' { if ($value -match '^\d+$') { $entry['Channel']=[int]$value } }
                '^(Signal|Сигнал|Уровень сигнала)$' { if ($value -match '^(\d{1,3})%$') { $entry['SignalPercent']=[int]$matches[1] } }
            }
        }
        if ($entry.ContainsKey('Name')) { $entry }
    } finally { Remove-Job $job -Force }
}

function Get-FirewallInventory {
    $policy = New-Object -ComObject HNetCfg.FwPolicy2
    foreach ($entry in @(@{mask=1;name='Domain'},@{mask=2;name='Private'},@{mask=4;name='Public'})) {
        $mask = $entry.mask
        # NET_FW_ACTION (COM): 0=BLOCK, 1=ALLOW. Serialize names, not API-specific ordinals.
        $actions = @{0='Block';1='Allow'}
        [ordered]@{Name=$entry.name; Active=[bool]($policy.CurrentProfileTypes -band $mask)
            Enabled=$policy.FirewallEnabled($mask)
            DefaultInboundAction=$actions[[int]$policy.DefaultInboundAction($mask)]
            DefaultOutboundAction=$actions[[int]$policy.DefaultOutboundAction($mask)]}
    }
}

function Get-Inventory {
    $displayModes = @{}
    $graphicsAdapters = @()
    try { Initialize-DisplayReader; $displayModes = [InventoryDisplay]::Modes() } catch {}
    try { $graphicsAdapters = @([InventoryDisplay]::Adapters()) } catch {}
    $memoryArrays = Capture 'memoryArrays' {
        Get-CimInstance Win32_PhysicalMemoryArray -Filter 'Use=3' |
            Select-Object MemoryDevices,MaxCapacity,MaxCapacityEx
    }
    $windows = Capture 'windows' {
        $ring = Get-ItemProperty 'HKLM:\SOFTWARE\Microsoft\WindowsSelfHost\Applicability' -ErrorAction SilentlyContinue
        $key = Get-ItemProperty 'HKLM:\SOFTWARE\Microsoft\Windows NT\CurrentVersion'
        [ordered]@{ DisplayVersion=(Read-Field $key 'DisplayVersion'); UBR=(Read-Field $key 'UBR'); configuredInsiderBranch=(Read-Field $ring 'BranchName') }
    }
    $hardware = Get-HardwareDetails
    $os = Capture 'os' { Get-CimInstance Win32_OperatingSystem -ErrorAction Stop }
    $cs = Capture 'cs' { Get-CimInstance Win32_ComputerSystem -ErrorAction Stop }
    $bios = Capture 'bios' { Get-CimInstance Win32_BIOS -ErrorAction Stop }
    $board = Capture 'board' { Get-CimInstance Win32_BaseBoard -ErrorAction Stop }

    $system = [ordered]@{
        computerName = $env:COMPUTERNAME
        uuid = $hardware.uuid
        os = if ($os -is [Microsoft.Management.Infrastructure.CimInstance]) {
            [ordered]@{ caption = $os.Caption; version = $os.Version; build = $os.BuildNumber; architecture = $os.OSArchitecture; lastBoot = $os.LastBootUpTime; visibleBytes = [int64]$os.TotalVisibleMemorySize * 1KB }
        } else { $os }
        machine = if ($cs -is [Microsoft.Management.Infrastructure.CimInstance]) {
            [ordered]@{ manufacturer = $cs.Manufacturer; model = $cs.Model; domainJoined = $cs.PartOfDomain; totalMemory = [int64]$cs.TotalPhysicalMemory }
        } else { $cs }
        bios = if ($bios -is [Microsoft.Management.Infrastructure.CimInstance]) {
            $result = [ordered]@{ manufacturer = $bios.Manufacturer; version = $bios.SMBIOSBIOSVersion; releaseDate = $bios.ReleaseDate }
            if ($IncludeSerialNumbers) { $result['serialNumber'] = Get-Serial $bios.SerialNumber }
            $result
        } else { $bios }
        mainboard = if ($board -is [Microsoft.Management.Infrastructure.CimInstance]) {
            $result = [ordered]@{ manufacturer = $board.Manufacturer; product = $board.Product; revision = $board.Version }
            if ($IncludeSerialNumbers) { $result['serialNumber'] = Get-Serial $board.SerialNumber }
            $result
        } else { $board }
    }

    $cpu = Capture 'cpu' {
        @(Get-CimInstance Win32_Processor -ErrorAction Stop | Select-Object Name, Manufacturer, NumberOfCores, NumberOfLogicalProcessors, MaxClockSpeed, CurrentClockSpeed, L2CacheSize, L3CacheSize, VMMonitorModeExtensions, VirtualizationFirmwareEnabled)
    }
    $volumes = Capture 'volumes' {
        Get-VolumeInventory
    }
    $gpu = Capture 'gpu' {
        Get-GpuInventory
    }
    $monitors = Capture 'monitors' {
        Get-MonitorInventory
    }
    $printers = Capture 'printers' {
        @(Get-CimInstance Win32_Printer -ErrorAction Stop | Select-Object Name, DriverName, PortName, Network, Default)
    }
    $pnp = Capture 'pnp' {
        $all = @(Get-PnpDevice -PresentOnly -ErrorAction Stop | Sort-Object Class, FriendlyName)
        $wanted = @('DiskDrive','Display','Net','Monitor','Ports','Bluetooth','Firmware')
        $focus = @($all | Where-Object { $_.Status -ne 'OK' -or $_.Class -in $wanted } |
          Sort-Object Class, FriendlyName -Unique | Select-Object -First $MaxPnpDevices)
        $selected = @($focus | ForEach-Object {
            [ordered]@{
                class = $_.Class
                name = $_.FriendlyName
                status = $_.Status
                problem = $_.Problem
                instanceId = if ($IncludeSerialNumbers) { $_.InstanceId } else { $null }
            }
        })
        [ordered]@{ total = $all.Count; included = $selected.Count; truncated = ($all.Count -gt $selected.Count); devices = $selected }
    }
    # Keep virtual interfaces in Full; join IP configuration by interface index.
    $adapters = Capture 'adapters' {
        @(Get-InventoryAdapters | Sort-Object @{Expression='HardwareInterface';Descending=$true}, Name | Select-Object Name, InterfaceDescription, Status, MacAddress, LinkSpeed, HardwareInterface, ifIndex)
    }
    $ipConfig = Capture 'ipConfig' {
        $nics = @(Get-InventoryAdapters | Sort-Object @{Expression='HardwareInterface';Descending=$true}, Name)
        $cfgs = @(Get-CimInstance Win32_NetworkAdapterConfiguration -Filter 'IPEnabled=True' -ErrorAction Stop)
        @($nics | ForEach-Object {
            $nic = $_
            $m = @($cfgs | Where-Object { $_.InterfaceIndex -eq $nic.ifIndex })
            $c = if ($m.Count) { $m[0] } else { $null }
            [ordered]@{
                interfaceAlias = [string]$nic.Name
                ipv4 = if ($null -ne $c) { @($c.IPAddress | Where-Object { $_ -match '^\d{1,3}(\.\d{1,3}){3}$' }) } else { @() }
                ipv6 = if ($null -ne $c) { @($c.IPAddress | Where-Object { $_ -match ':' }) } else { @() }
                gateway = if ($null -ne $c) { @($c.DefaultIPGateway | Where-Object { $_ }) } else { @() }
                dns = if ($null -ne $c) { @($c.DNSServerSearchOrder | Where-Object { $_ }) } else { @() }
                dhcp = if ($null -ne $c) { [bool]$c.DHCPEnabled } else { $null }
            }
        })
    }
    $profiles = Capture 'profiles' {
        @(Get-NetConnectionProfile -ErrorAction Stop | Select-Object InterfaceAlias, Name, NetworkCategory, IPv4Connectivity, IPv6Connectivity)
    }
    $firewall = Capture 'firewall' { Get-FirewallInventory }
    $wifi = Capture 'wifi' { Get-WifiRadio }
    $defender = Capture 'defender' {
        Get-MpComputerStatus -ErrorAction Stop | Select-Object AMServiceEnabled, AntivirusEnabled, RealTimeProtectionEnabled, AMRunningMode, AntivirusSignatureLastUpdated, DefenderSignaturesOutOfDate
    }
    # Read-only software/services/security checks: no Win32_Product MSI repair.
    $software = Capture 'software' {
        $paths = @(
            'HKLM:\Software\Microsoft\Windows\CurrentVersion\Uninstall\*',
            'HKLM:\Software\WOW6432Node\Microsoft\Windows\CurrentVersion\Uninstall\*',
            'HKCU:\Software\Microsoft\Windows\CurrentVersion\Uninstall\*'
        )
        # Registry entries do not always contain DisplayName or DisplayVersion.
        # Project nullable properties first so StrictMode cannot abort the scan.
        $all = @(Get-ItemProperty -Path $paths -ErrorAction SilentlyContinue |
            Select-Object DisplayName, DisplayVersion, Publisher, InstallDate |
            Where-Object { -not [string]::IsNullOrWhiteSpace($_.DisplayName) } |
            Sort-Object DisplayName, DisplayVersion -Unique)
        # Index only corporate products from the same read-only inventory before the display cap.
        $products = [ordered]@{}
        $patterns = [ordered]@{
            forti='^FortiClient(?!.*(Updater|Agent Only))'
            kes='^(Kaspersky Endpoint Security|Антивирус Касперского для рабочих станций)'
            ksc='(Kaspersky Security Center.*Network Agent|Агент администрирования Kaspersky)'
            oneC='^1[СC][ :]*(Предприятие|Enterprise)'
        }
        foreach ($k in $patterns.Keys) {
            $products[$k] = @($all | Where-Object { $_.DisplayName -match $patterns[$k] } |
                Select-Object -First 8 DisplayName, DisplayVersion)
        }
        [ordered]@{
            products=$products
            total=$all.Count
            truncated=($all.Count -gt 25)
            items=@($all | Select-Object -First 25 |
                Select-Object DisplayName, DisplayVersion, Publisher, InstallDate)
        }
    }
    $updates = Capture 'updates' {
        try { Invoke-LocalProbe 'updates' } catch [TimeoutException] { throw } catch {
            Get-HotFix | Select-Object -First 12 HotFixID,Description,@{N='InstalledOn';E={
                if ($_.InstalledOn -is [datetime]) { $_.InstalledOn.ToString('yyyy-MM-dd') }
            }}
        }
    }
    $services = Capture 'services' {
        $services = @(Get-CimInstance Win32_Service -ErrorAction Stop)
        $modes = [ordered]@{}
        foreach ($g in $services | Group-Object StartMode) { $modes[$g.Name]=$g.Count }
        $all = @($services | Where-Object { $_.StartMode -eq 'Auto' -and $_.State -ne 'Running' } |
            Sort-Object DisplayName)
        [ordered]@{
            total=$all.Count
            truncated=($all.Count -gt 25)
            modes=$modes
            items=@($all | Select-Object -First 25 |
                Select-Object Name, DisplayName, State, StartMode,ExitCode,ServiceSpecificExitCode,
                    @{N='DelayedAutoStart';E={Read-Field $_ 'DelayedAutoStart'}},
                    @{N='Trigger';E={Test-Path -LiteralPath ("HKLM:\SYSTEM\CurrentControlSet\Services\"+$_.Name+'\TriggerInfo')}})
        }
    }
    $antivirus = Capture 'antivirus' {
        @(Get-RegisteredAntivirus)
    }
    $uac = Capture 'uac' {
        Get-ItemProperty -Path 'HKLM:\SOFTWARE\Microsoft\Windows\CurrentVersion\Policies\System' -ErrorAction Stop |
            Select-Object EnableLUA, ConsentPromptBehaviorAdmin
    }
    $bitLocker = Capture 'bitLocker' {
        # Query only volume status properties. No Get-BitLockerVolume key protectors or recovery data.
        Get-CimInstance -Namespace 'root/CIMV2/Security/MicrosoftVolumeEncryption' -ClassName Win32_EncryptableVolume -Property DriveLetter,ConversionStatus,ProtectionStatus,EncryptionMethod -ErrorAction Stop |
            Select-Object @{N='MountPoint';E={$_.DriveLetter}},@{N='VolumeStatus';E={$_.ConversionStatus}},ProtectionStatus,EncryptionMethod
    }
    $tpm = Capture 'tpm' {
        if (!(Get-Command Get-Tpm -ErrorAction SilentlyContinue)) {
            $devices = @(Get-CimInstance -Namespace root/cimv2/security/microsofttpm -ClassName Win32_Tpm -ErrorAction Stop)
            if (!$devices.Count) { return @{TpmPresent=$false} }
            return @{TpmPresent=$true; TpmEnabled=$devices[0].IsEnabled_InitialValue; SpecVersion=$devices[0].SpecVersion}
        }
        $state=Get-Tpm -ErrorAction Stop | Select-Object TpmPresent, TpmReady, TpmEnabled, @{N='SpecVersion';E={$null}}
        try { $state.SpecVersion=(Get-CimInstance -Namespace root/cimv2/security/microsofttpm -ClassName Win32_Tpm).SpecVersion } catch {}
        $state
    }
    $firmwareMode = Capture 'firmwareMode' {
        [uint32]$kind=0
        if ([InventoryDisplay]::GetFirmwareType([ref]$kind)) { switch ($kind) { 1 {'Legacy'} 2 {'UEFI'} } }
    }
    $reboot = Capture 'reboot' { (New-Object -ComObject Microsoft.Update.SystemInfo).RebootRequired }
    $secureBoot = Capture 'secureBoot' { Confirm-SecureBootUEFI -ErrorAction Stop }

    $recentErrors = Capture 'recentErrors' {
        @(Invoke-LocalProbe 'events')
    }

    return [ordered]@{
        schemaVersion = 2
        collectorVersion = '0.7.1'
        mode = 'full'
        collectedAt = (Get-Date).ToUniversalTime().ToString('o')
        memoryArrays = $memoryArrays
        windows = $windows
        firmwareMode = $firmwareMode
        rebootRequired = $reboot
        system = $system
        localAccess = Get-LocalAccessAudit
        cpu = $cpu
        ram = $hardware.ram
        disks = $hardware.disks
        volumes = $volumes
        gpu = $gpu
        monitors = $monitors
        printers = $printers
        pnp = $pnp
        network = [ordered]@{ adapters = $adapters; ipConfig = $ipConfig; profiles = $profiles; wifi=$wifi }
        security = [ordered]@{
            firewall = $firewall
            defender = $defender
            antivirusProducts = $antivirus
            uac = $uac
            bitLocker = $bitLocker
            tpm = $tpm
            secureBoot = $secureBoot
        }
        installedSoftware = $software
        recentUpdates = $updates
        autoServicesNotRunning = $services
        systemErrors24h = $recentErrors
    }
}

function Get-Crc32([byte[]]$Bytes) {
    [uint32]$crc = [uint32]::MaxValue
    [uint32]$polynomial = 3988292384
    foreach ($byte in $Bytes) {
        $crc = [uint32]($crc -bxor [uint32]$byte)
        for ($bit=0; $bit -lt 8; $bit++) {
            if (($crc -band [uint32]1) -ne 0) {
                $crc = [uint32](($crc -shr 1) -bxor $polynomial)
            } else {
                $crc = [uint32]($crc -shr 1)
            }
        }
    }
    return [uint32]($crc -bxor [uint32]::MaxValue)
}
function Receive-Reply([System.IO.Ports.SerialPort]$Serial, [string]$Expected) {
    # Ignore delayed duplicate ACKs from a previous USB retry.
    for ($attempt = 0; $attempt -lt 6; $attempt++) {
        $response = $Serial.ReadLine().Trim()
        if ($response -like 'ERR|*') { throw "Устройство вернуло ошибку: $response" }
        if ($response.StartsWith($Expected, [StringComparison]::Ordinal)) {
            return $response
        }
        if ($response -match '^ACK\|[0-9]+$') { continue }
        throw "Неожиданный ответ устройства: $response (ожидалось $Expected)"
    }
    throw "От ESP32 не поступило ожидаемое подтверждение $Expected"
}
function Send-Inventory([byte[]]$Bytes, [uint32]$Checksum, [string]$ComPort, [System.IO.Ports.SerialPort]$ExistingSerial) {
    # The bootstrap passes its already-open USB CDC handle. Reopening the
    # serial device after downloading the script can lose the Windows COM port.
    $ownsPort = ($null -eq $ExistingSerial)
    if ($ownsPort) {
        $serial = [System.IO.Ports.SerialPort]::new($ComPort, 115200, [System.IO.Ports.Parity]::None, 8, [System.IO.Ports.StopBits]::One)
    } else {
        $serial = $ExistingSerial
        if (-not $serial.IsOpen) { throw 'Existing USB CDC handle is closed' }
    }
    $serial.NewLine = "`n"
    $serial.ReadTimeout = 3500
    $serial.WriteTimeout = 3500
    try {
        if ($ownsPort) {
            $serial.DtrEnable = $false
            $serial.RtsEnable = $false
            $serial.Open()
            Start-Sleep -Milliseconds 800
        }
        $serial.DiscardInBuffer()
        $serial.WriteLine('PING')
        [void](Receive-Reply $serial 'PONG|')
        $serial.WriteLine(('BEGIN|{0}|{1:X8}' -f $Bytes.Length, $Checksum))
        [void](Receive-Reply $serial 'READY')
        $seq = 0
        for ($offset = 0; $offset -lt $Bytes.Length; $offset += 64) {
            $len = [Math]::Min(64, $Bytes.Length - $offset)
            $part = New-Object byte[] $len
            [Array]::Copy($Bytes, $offset, $part, 0, $len)
            $hex = [BitConverter]::ToString($part).Replace('-', '')
            $command = "DATA|$seq|$hex"
            $serial.WriteLine($command)
            $expected = "ACK|$seq"
            try { [void](Receive-Reply $serial $expected) }
            catch {
                # Re-send the same block once. Firmware recognizes duplicate sequence.
                $serial.WriteLine($command)
                [void](Receive-Reply $serial $expected)
            }
            $seq++
        }
        $serial.WriteLine('END')
        [void](Receive-Reply $serial 'DONE|')
    }
    finally {
        if ($ownsPort) {
            if ($serial.IsOpen) { $serial.Close() }
            $serial.Dispose()
        }
    }
}

# Keep blocking WUA/event-log providers outside the collector process.
function Invoke-LocalProbe([string]$name) {
    $job = Start-Job -ScriptBlock { param($path,$probe) & $path -LocalProbe $probe } -ArgumentList $PSCommandPath,$name
    try {
        if (!(Wait-Job $job -Timeout 12)) { throw [TimeoutException]::new($name) }
        Receive-Job $job -ErrorAction Stop | ForEach-Object {
            # Jobs add transport-only metadata to returned dictionaries.
            if ($_ -is [Collections.IDictionary]) {
                $copy=[ordered]@{}
                foreach ($key in $_.Keys) { $copy[$key]=$_[$key] }
                $copy
            } else { $_ }
        }
    } finally { Remove-Job $job -Force }
}

function Get-InventoryBytes($inventory) {
    # Shrink structured lists before encoding. Never cut UTF-8 or serialized JSON.
    $utf8 = New-Object System.Text.UTF8Encoding($false)
    $omitted = [ordered]@{}
    $inventory['omitted'] = $omitted
    $lists = @(
        @{parent=$inventory['pnp']; key='devices'; name='pnp'},
        @{parent=$inventory['installedSoftware']; key='items'; name='installedSoftware'},
        @{parent=$inventory; key='systemErrors24h'; name='systemErrors24h'},
        @{parent=$inventory['autoServicesNotRunning']; key='items'; name='autoServicesNotRunning'},
        @{parent=$inventory; key='recentUpdates'; name='recentUpdates'},
        @{parent=$inventory; key='printers'; name='printers'}
    )
    $bytes = $utf8.GetBytes((ConvertTo-Json -InputObject $inventory -Depth 8 -Compress))
    foreach ($list in $lists) {
        if ($bytes.Length -le 65536) { break }
        $parent=$list.parent
        if ($parent -isnot [Collections.IDictionary] -or !$parent.Contains($list.key)) { continue }
        $items=@($parent[$list.key])
        if (!$items.Count -or $items[0] -is [Collections.IDictionary] -and $items[0]['unavailable']) { continue }
        $keep=$items.Count
        while ($keep -gt 0 -and $bytes.Length -gt 65536) {
            $keep=[int][math]::Floor($keep/2)
            $parent[$list.key]=@($items | Select-Object -First $keep)
            $omitted[$list.name]=$items.Count-$keep
            if ($list.key -in 'devices','items') { $parent['truncated']=$true }
            if ($list.name -eq 'pnp') { $parent['included']=$keep }
            $bytes=$utf8.GetBytes((ConvertTo-Json -InputObject $inventory -Depth 8 -Compress))
        }
    }
    if ($bytes.Length -gt 65536) {
        # Keep identity, timing, diagnostics coverage and exact omission counts if even
        # a pathological device string or an unusually large required section overflows.
        foreach ($name in @('network','localAccess','system','cpu','ram','memoryArrays','volumes','gpu','monitors','disks','security','windows','wifi')) {
            if ($bytes.Length -le 65536) { break }
            if (!$inventory.Contains($name)) { continue }
            $section=$inventory[$name]
            if ($name -eq 'system') {
                $inventory[$name]=@{computerName=$env:COMPUTERNAME}
            } else {
                $inventory.Remove($name)
            }
            $omitted[$name]=if ($section -is [array]) {$section.Count} else {1}
            $bytes=$utf8.GetBytes((ConvertTo-Json -InputObject $inventory -Depth 8 -Compress))
        }
    }
    if ($bytes.Length -gt 65536) {
        foreach ($key in @($inventory.Keys)) {
            if ($key -in 'mode','schemaVersion','collectorVersion','timing','omitted','modules') { continue }
            $section = $inventory[$key]
            $omitted[$key] = if ($section -is [array]) { $section.Count } else { 1 }
            $inventory.Remove($key)
            $bytes = $utf8.GetBytes((ConvertTo-Json -InputObject $inventory -Depth 8 -Compress))
            if ($bytes.Length -le 65536) { break }
        }
    }
    return ,$bytes
}

if ($LocalProbe -eq 'updates') { Get-UpdateInventory; return }
if ($LocalProbe -eq 'events') { Get-DiagnosticEvents; return }
$inventory = if ($Mode -eq 'Fast') { Get-QuickInventory } else { Get-Inventory }
$inventory['timing'] = @{started=$scanStarted.ToString('o'); ended=[DateTime]::UtcNow.ToString('o'); durationMs=$scanTimer.ElapsedMilliseconds}
$inventory['modules'] = @($moduleResults.ToArray())
$bytes = Get-InventoryBytes $inventory
$utf8 = New-Object System.Text.UTF8Encoding($false)
$crc = Get-Crc32 $bytes
Write-Host ("Инвентаризация в памяти: UTF-8 {0} байт; CRC32: {1:X8}" -f $bytes.Length, $crc)
if ($bytes.Length -gt 65536) {
    throw 'Report exceeds 65536-byte firmware limit even after list reduction'
}
if ($PassThru -and $NoTransfer) { $utf8.GetString($bytes); return }
if ($NoTransfer) { Write-Host 'Диагностика завершена без передачи. Файлы отчётов не создаются.'; return }
if (-not $Port -and $null -eq $OpenSerial) {
    Write-Host 'Укажи COM-порт прибора: .\Collect-Inventory.ps1 -Port COM7'
    Write-Host 'Доступные порты: '
    [System.IO.Ports.SerialPort]::GetPortNames() | ForEach-Object { Write-Host "  $_" }
    return
}
Send-Inventory -Bytes $bytes -Checksum $crc -ComPort $Port -ExistingSerial $OpenSerial
Write-Host 'Данные переданы на ESP32. Открой вкладку Диагностика на телефоне для копирования технического текста.'
