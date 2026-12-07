# Exercises the production serializer and privacy filters without Windows hardware.
$ErrorActionPreference = 'Stop'
Set-StrictMode -Version Latest
$root = Split-Path $PSScriptRoot
foreach ($file in 'Collect-Legacy.ps1','Collect-Inventory.ps1') {
    $errors = $null
    $tokens = $null
    $ast = [Management.Automation.Language.Parser]::ParseFile(
        (Join-Path $root "collectors/windows/$file"), [ref]$tokens, [ref]$errors)
    if ($errors.Count) { throw ($errors -join [Environment]::NewLine) }
}
foreach ($name in 'Get-InventoryBytes','Get-Serial','Protect-EventText','Initialize-DisplayReader','Read-Field') {
    $definition = $ast.Find({param($node) $node -is [Management.Automation.Language.FunctionDefinitionAst] -and $node.Name -eq $name},$true)
    . ([scriptblock]::Create($definition.Extent.Text))
}
Initialize-DisplayReader
$IncludeSerialNumbers = $true
if ((Get-Serial 'To Be Filled By O.E.M.') -or (Get-Serial '0000')) { throw 'OEM placeholder accepted' }
if ((Get-Serial 'ABC123') -ne 'ABC123') { throw 'Valid serial lost' }
$IncludeSerialNumbers = $false
if (Get-Serial 'ABC123') { throw 'Serial number opt-in ignored' }
if ((Protect-EventText 'Authorization: Bearer example') -match 'example') { throw 'Disclosure' }
if ((Protect-EventText 'Disk failure') -ne 'Disk failure') { throw 'Lost safe message' }
$items=@(1..160 | ForEach-Object { @{name=('Ж' * 520); id=$_} })
$data=[ordered]@{schemaVersion=2;mode='full';modules=@();timing=@{};pnp=@{total=$items.Count; devices=$items}}
$bytes=Get-InventoryBytes $data
if ($bytes -isnot [byte[]] -or $bytes.Length -gt 65536) { throw 'Invalid payload' }
$strictUtf8=New-Object Text.UTF8Encoding($false,$true)
$decoded=ConvertFrom-Json ($strictUtf8.GetString($bytes))
if ($decoded.pnp.devices.Count + $decoded.omitted.pnp -ne 160) { throw 'Incorrect omitted count' }
if ($decoded.pnp.devices[0].name -ne $items[0].name) { throw 'Corrupt UTF-8' }
Write-Output 'PowerShell syntax, native helper compilation, privacy filters and oversized report passed.'
# Exercise acquisition and joining, including two identical display models in different ports.
foreach ($name in 'Get-GpuInventory','Get-MonitorInventory','Read-MonitorText') {
    $node = $ast.Find({param($n) $n -is [Management.Automation.Language.FunctionDefinitionAst] -and $n.Name -eq $name},$true)
    . ([scriptblock]::Create($node.Extent.Text))
}
$hardwareId = 'PCI\VEN_1234&DEV_9876&SUBSYS_12345678'
$graphicsAdapters = @([pscustomobject]@{HardwareId=$hardwareId;DedicatedBytes=[long]24*1GB;SharedBytes=[long]16*1GB})
$controllers = @([pscustomobject]@{Name='Fixture GPU';PNPDeviceID=$hardwareId;DriverDate=$null;AdapterCompatibility='Fixture';DriverVersion='1';VideoProcessor='test'})
$displayModes = @{'DISPLAY\LAB\1'='2560 × 1440 @ 144 Hz'; 'DISPLAY\LAB\2'='1920 × 1080 @ 60 Hz'}
function Get-CimInstance {
    [CmdletBinding()] param([Parameter(Position=0)]$ClassName,$Namespace,$Filter)
    switch ($ClassName) {
        'Win32_VideoController' { $script:controllers }
        'WmiMonitorID' {
            foreach ($key in $displayModes.Keys) {
                [pscustomobject]@{InstanceName=$key+'_0';UserFriendlyName=[int[]][char[]]'VG271U'
                    ManufacturerName=[int[]][char[]]'LAB';SerialNumberID=@();YearOfManufacture=2022;Active=$true}
            }
        }
        'Win32_PnPEntity' { foreach ($key in $displayModes.Keys) { [pscustomobject]@{DeviceID=$key;Name='Generic PnP Monitor'} } }
    }
}
$gpu=@(Get-GpuInventory)
if ($gpu.Count -ne 1 -or $gpu[0].DedicatedBytes -ne ([long]24*1GB)) { throw '64-bit DXGI join failed' }
$script:controllers = @($controllers[0],$controllers[0])
if (@(Get-GpuInventory | Where-Object DedicatedBytes -ne $null).Count) { throw 'Ambiguous PCI join' }
$screens=@(Get-MonitorInventory)
if ($screens.Count -ne 2 -or $screens[0].Name -ne 'VG271U' -or $screens[0].Mode -eq $screens[1].Mode) { throw 'EDID/PnP display join' }
Write-Output 'Synthetic GPU and multiple-monitor joins passed.'
