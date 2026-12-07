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
