#requires -Version 2.0
# Local, operator-initiated Windows 7 inventory. Writes text to standard output.
param([switch]$IncludeSerialNumbers)
$started = [DateTime]::UtcNow
$clock = [Diagnostics.Stopwatch]::StartNew()
$ok = 0
$failed = 0
$sections = @(
    @('Windows','Win32_OperatingSystem','Caption,Version,BuildNumber,OSArchitecture,TotalVisibleMemorySize'),
    @('Компьютер','Win32_ComputerSystem','Manufacturer,Model,TotalPhysicalMemory'),
    @('Процессор','Win32_Processor','Name,NumberOfCores,NumberOfLogicalProcessors,CurrentClockSpeed,L2CacheSize,L3CacheSize'),
    @('Модули памяти','Win32_PhysicalMemory','DeviceLocator,Manufacturer,PartNumber,Capacity,MemoryType'),
    @('Плата','Win32_BaseBoard','Manufacturer,Product,Version'),
    @('BIOS','Win32_BIOS','Manufacturer,SMBIOSBIOSVersion,ReleaseDate'),
    @('Накопители','Win32_DiskDrive','Index,Manufacturer,Model,FirmwareRevision,Size,InterfaceType'),
    @('Тома','Win32_LogicalDisk','DeviceID,DriveType,VolumeName,FileSystem,Size,FreeSpace'),
    @('Видео','Win32_VideoController','Name,AdapterCompatibility,DriverVersion,DriverDate'),
    @('Мониторы','WmiMonitorID','ManufacturerName,UserFriendlyName,YearOfManufacture,Active'),
    @('Локальные учётные записи','Win32_UserAccount','Name,SID,Disabled,PasswordRequired,PasswordExpires,PasswordChangeable'),
    @('Брандмауэр','Firewall',''),
    @('Регистрация антивируса','AntivirusProduct','displayName'),
    @('Сеть','Win32_NetworkAdapterConfiguration','Description,MACAddress,IPAddress,DHCPEnabled,DefaultIPGateway,DNSServerSearchOrder')
)
"ТЕХНИЧЕСКИЙ ПАСПОРТ ПК — $env:COMPUTERNAME"
"Сборщик 0.7.0 | Ручной режим Windows PowerShell 2.0 | Начало UTC $($started.ToString('o'))"
"Capacity, Size, FreeSpace и TotalPhysicalMemory указаны в байтах, TotalVisibleMemorySize и кэш в KiB, CurrentClockSpeed в MHz."
foreach ($section in $sections) {
    "=== $($section[0]) ==="
    $job = $null
    try {
        $job = Start-Job -ErrorAction Stop -ArgumentList $section[1],$section[2],([bool]$IncludeSerialNumbers) -ScriptBlock {
            param($class,$list,$serial)
            $ErrorActionPreference = 'Stop'
            $namespace = 'root\cimv2'
            $suffix = ''
            if ($class -eq 'Win32_UserAccount') { $suffix = ' WHERE LocalAccount=True' }
            if ($class -eq 'AntivirusProduct') { $namespace = 'root\SecurityCenter2' }
            if ($class -eq 'Firewall') {
                $fw = New-Object -ComObject HNetCfg.FwPolicy2
                $actions = @('Блокировать','Разрешить')
                foreach ($profile in @(1,2,4)) {
                    $name = switch ($profile) { 1 {'Domain'} 2 {'Private'} 4 {'Public'} }
                    '{0}: Active={1}, Enabled={2}, In={3}, Out={4}' -f $name,[bool]($fw.CurrentProfileTypes -band $profile),$fw.FirewallEnabled($profile),$actions[[int]$fw.DefaultInboundAction($profile)],$actions[[int]$fw.DefaultOutboundAction($profile)]
                }
                return
            }
            if ($class -eq 'WmiMonitorID') { $namespace = 'root\wmi' }
            if ($class -eq 'Win32_NetworkAdapterConfiguration') { $suffix = ' WHERE IPEnabled=True' }
            if ($serial -and (@('Win32_BaseBoard','Win32_BIOS','Win32_PhysicalMemory') -contains $class)) { $list += ',SerialNumber' }
            $rows = @(Get-WmiObject -Namespace $namespace -Query ("SELECT "+$list+" FROM "+$class+$suffix))
            if ($rows.Count -eq 0) { 'Записей нет' }
            foreach ($row in $rows) {
                foreach ($name in $list.Split(',')) {
                    $v = $row.$name
                    if ($class -eq 'WmiMonitorID' -and $v -is [array]) { $v = -join @($v | Where-Object { $_ } | ForEach-Object { [char]$_ }) }
                    if ($name -eq 'SerialNumber' -and ([string]$v).Trim() -match '^(0+|F+|default string|none|unknown|system serial number|to be filled by o\.?e\.?m\.?)$') { $v = $null }
                    if ($name -eq 'ReleaseDate' -or $name -eq 'DriverDate') {
                        try { $v = $row.ConvertToDateTime($v).ToUniversalTime().ToString('o') } catch { $v = $null }
                    }
                    if ($null -eq $v -or [string]$v -eq '') { $v = 'не определено' }
                    '{0}: {1}' -f $name,($v -join ', ')
                }
                ''
            }
        }
        if (Wait-Job $job -Timeout 12) {
            Receive-Job $job -ErrorAction Stop
            $ok++
        } else { 'Истекло время ожидания'; $failed++ }
    } catch {
        "Запрос недоступен ($($_.Exception.GetType().Name))"
        $failed++
    } finally { if ($job) { Remove-Job $job -Force -ErrorAction SilentlyContinue } }
}
'=== ИТОГОВОЕ СОСТОЯНИЕ СИСТЕМЫ ==='
"Успешных запросов: $ok. Ошибок или тайм-аутов: $failed."
"Окончание UTC $([DateTime]::UtcNow.ToString('o')). Продолжительность: $([int]$clock.Elapsed.TotalSeconds) с."
'Ручной режим собирает базовые сведения. Состояние защиты, SMART и журнал требуют отдельной проверки.'
