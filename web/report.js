'use strict';
// Deterministic human-readable report. This file has no network or file I/O.
function formatTechnicalReport(data) {
  const lines = [];
  const add = line => lines.push(line === undefined ? '' : String(line));
  const failure = x => ({denied:'недостаточно прав',unsupported:'не поддерживается',timeout:'истекло время ожидания',error:'ошибка запроса'}[x.reason] || 'нет доступа / запрос не поддержан');
  const val = x => {
    if (x === null || x === undefined || x === '') return 'не определено';
    if (x === true) return 'да';
    if (x === false) return 'нет';
    if (typeof x === 'string') {
      const ms = /^\/Date\((\d+)(?:[+-]\d+)?\)\/$/.exec(x);
      if (/^\d{4}-\d{2}-\d{2}T.*(?:Z|[+-]\d{2}:\d{2})$/.test(x) && Number.isFinite(Date.parse(x))) return new Date(x).toISOString();
      if (ms && Number.isFinite(new Date(Number(ms[1])).getTime())) return new Date(Number(ms[1])).toISOString();
    }
    if (typeof x === 'object') return x.unavailable ? failure(x) : 'не определено';
    return String(x);
  };
  const object = x => x && typeof x === 'object' && !Array.isArray(x) && !x.unavailable ? x : {};
  const array = x => Array.isArray(x) ? x : x == null || x.unavailable ? [] : [x];
  // IP/gateway/DNS properties are string arrays. Never stringify arbitrary error objects.
  const addresses = x => array(x).filter(v => typeof v === 'string' && v.trim()).join(', ') || '—';
  const enabled = x => x === 1 || x === true ? 'да' : x === 0 || x === false ? 'нет' : val(x);
  const bytes = x => typeof x === 'number' && Number.isFinite(x) ? (x / 1073741824).toFixed(2) + ' GiB' : val(x);
  const field = (name, x) => add(name + ': ' + val(x));
  const section = (title) => { add(''); add('=== ' + title.toUpperCase() + ' ==='); };
  const item = (i, title) => add('  ' + (i + 1) + '. ' + val(title));
  const unavailable = (x, text) => {
    if (x && x.unavailable) { add(text + ': ' + failure(x) + (x.errorType ? ' (' + x.errorType + ')' : '')); return true; }
    return false;
  };
  const details = (entries) => { for (const [name, v] of entries) add('     ' + name + ': ' + val(v)); };
  const sectionList = (title, data, makeItem) => {
    section(title);
    if (unavailable(data, 'Список')) return;
    const xs = array(data);
    if (!xs.length) { add('Записей нет / данные не получены'); return; }
    xs.forEach((v, i) => makeItem(object(v), i));
  };

  function ramRate(value, type) {
    // Reject firmware sentinels and implausible values; never guess a missing digit.
    const ceilings = {DDR:800, DDR2:1600, DDR3:4500, DDR4:8000, DDR5:16000};
    return Number.isInteger(value) && value >= 100 && value <= (ceilings[type] || 16000) ? value : null;
  }
  const profiles = ['Public','Private','DomainAuthenticated'];
  const connectivity = ['Disconnected','NoTraffic','Subnet','LocalNetwork','Internet'];
  const decode = (value, names) => Number.isInteger(value) ? (names[value] ?? ('неизвестный код ' + value)) : value;
  const linkSpeed = r => {
    if (['Disconnected','Disabled','Not Present'].includes(r.Status)) return 'соединения нет';
    if (typeof r.LinkSpeed !== 'number') return r.LinkSpeed;
    return r.LinkSpeed >= 1e9 ? (r.LinkSpeed/1e9)+' Gbps' : (r.LinkSpeed/1e6)+' Mbps';
  };
  const action = value => ({0:'не настроено',2:'разрешить',4:'блокировать',NotConfigured:'не настроено',Allow:'разрешить',Block:'блокировать'}[value] ?? null);
  const amount = value => typeof value === 'number' && Number.isFinite(value) && value >= 0;
  function printRam(r,i) {
    item(i,r.DeviceLocator);
    details([['Тип',r.MemoryType === 'Unknown' ? 'не определён' : r.MemoryType],['Объём',bytes(r.CapacityBytes)],
      ['Паспортная скорость, MT/s',ramRate(r.RatedMTs,r.MemoryType)],
      [data.schemaVersion === 2 ? 'Настроенная скорость, MT/s' : 'Скорость по SMBIOS, MT/s',
       ramRate(data.schemaVersion === 2 ? r.ConfiguredMTs : r.Speed,r.MemoryType)],
      ['Производитель',r.Manufacturer],['Артикул',r.PartNumber]]);
    if (r.SerialNumber) field('Серийный номер',r.SerialNumber);
    if (r.VoltageMV > 0 && r.VoltageMV < 5000) field('Напряжение, В',r.VoltageMV / 1000);
  }
  if (data.mode === 'hardware') {
    const sys=object(data.system), board=object(sys.mainboard), net=object(data.network);
    add('ИНВЕНТАРИЗАЦИЯ ЖЕЛЕЗА И IP');
    add('==========================');
    field('Имя ПК',sys.computerName);
    field('Дата UTC',data.collectedAt);
    field('Модель',[object(sys.machine).Manufacturer,object(sys.machine).Model].filter(Boolean).join(' '));
    field('Материнская плата',[board.Manufacturer,board.Product].filter(Boolean).join(' '));
    sectionList('Процессор',data.cpu,(r,i)=>{item(i,r.Name);details([['Ядра',r.NumberOfCores],['Потоки',r.NumberOfLogicalProcessors]]);});
    sectionList('Оперативная память',data.ram,printRam);
    sectionList('Физические диски',data.disks,(r,i)=>{
      item(i,r.Model);
      details([['Тип',r.DiskType === 'Unknown' ? 'не определён' : (r.DiskType === 'SSD (bus unknown)' ? 'SSD (интерфейс не определён)' : r.DiskType)],['Интерфейс',r.BusType],['Объём',bytes(r.SizeBytes)]]);
    });
    section('Физические сетевые адаптеры');
    if (!unavailable(net.adapters,'Сетевые карты')) {
      const cfg=array(net.ipConfig);
      array(net.adapters).forEach((r,i)=>{
        item(i,r.Name);
        const ip=object(cfg.find(x=>x.interfaceAlias===r.Name));
        details([['Устройство',r.InterfaceDescription],['Состояние',r.Status],
          ['MAC',r.MacAddress],['IPv4',addresses(ip.ipv4)]]);
      });
    }
    return lines.join('\n');
  }

  if (data.mode === 'fast') {
    const sys=object(data.system),os=object(sys.os),machine=object(sys.machine);
    const board=object(sys.mainboard),network=object(data.network),access=object(data.localAccess),sec=object(data.security);
    add('БАЗОВАЯ ДИАГНОСТИКА ПК');
    add('========================');
    field('Имя ПК',sys.computerName);
    field('Дата UTC',data.collectedAt);
    field('Windows',os.caption);
    field('Версия Windows',os.version); field('Сборка',os.build);
    field('Модель ПК',machine.model);
    field('Домен',machine.domainJoined);
    field('Материнская плата',[board.manufacturer,board.product].filter(Boolean).join(' '));
    field('ОЗУ всего',bytes(machine.totalMemory));
    sectionList('Процессор',data.cpu,(r,i)=>{item(i,r.Name);details([['Ядра',r.NumberOfCores],['Потоки',r.NumberOfLogicalProcessors]]);});
    sectionList('Оперативная память',data.ram,printRam);
    sectionList('Физические накопители',data.disks,(r,i)=>{item(i,r.Model);details([['Тип',r.DiskType === 'Unknown' ? 'не определён' : (r.DiskType === 'SSD (bus unknown)' ? 'SSD (интерфейс не определён)' : r.DiskType)],['Интерфейс',r.BusType],['Размер',bytes(r.SizeBytes)]]);});
    // Zero-sized phantom volumes are distracting in a quick asset inventory.
    const volumes = array(data.volumes).filter(r => Number(r.SizeBytes) > 0);
    sectionList('Разделы', data.volumes?.unavailable ? data.volumes : volumes,
      (r,i)=>{item(i,r.DeviceID);details([['Размер',bytes(r.SizeBytes)],['Свободно',bytes(r.FreeBytes)]]);});
    sectionList('Видеокарты',data.gpu,(r,i)=>item(i,r.Name));
    section('Физические сетевые адаптеры (MAC / IP / DNS)');
    const nics=array(network.adapters),ips=array(network.ipConfig);
    if(unavailable(network.adapters,'Сетевые карты') || unavailable(network.ipConfig,'IP/DNS')) {
      add('Проверь блок сети на ПК и уточни причину ошибки запроса.');
    }
    nics.forEach((r,i)=>{
      item(i,r.Name);
      const ip=object(ips.find(x=>x.interfaceAlias===r.Name));
      details([['Устройство',r.InterfaceDescription],['MAC',r.MacAddress],['Состояние',r.Status],
        ['IPv4',addresses(ip.ipv4)],['Шлюз',addresses(ip.gateway)],
        ['DNS',addresses(ip.dns)],['DHCP',ip.dhcp],['Скорость',linkSpeed(r)]]);
    });
    section('Локальные администраторы');
    const group=object(object(access.groups).administrators);
    if (unavailable(object(access.groups).administrators,'Группа')) {}
    else array(group.members).forEach((r,i)=>item(i,r.Name||r.name));
    section('Защита');
    sectionList('Брандмауэр Windows',sec.firewall,(r,i)=>{item(i,r.Name);field('Включён',enabled(r.Enabled));});
    if (!Object.prototype.hasOwnProperty.call(sec, 'defender')) {
      add('Антивирус: не проверяется в быстром режиме (см. расширенную диагностику)');
    } else if (!unavailable(sec.defender, 'Антивирус')) {
      field('Защита в реальном времени', object(sec.defender).RealTimeProtectionEnabled);
    }
    for (const [key,count] of Object.entries(object(data.omitted))) field('Пропущено при передаче ('+key+')',count);
    add('');
    return lines.join('\n');
  }
  const sys = object(data.system), machine = object(sys.machine), os = object(sys.os);
  const bios = object(sys.bios), board = object(sys.mainboard);
  add('ТЕХНИЧЕСКИЙ ПАСПОРТ КОМПЬЮТЕРА');
  add('====================================');
  field('Имя ПК', sys.computerName);
  field('Время диагностики (UTC)', data.collectedAt);
  field('Версия сборщика', data.collectorVersion);
  field('Версия схемы', data.schemaVersion);
  section('Операционная система и платформа');
  field('ОС', os.caption); field('Версия', os.version); field('Сборка', os.build);
  field('Архитектура', os.architecture); field('Последняя загрузка', os.lastBoot);
  field('Изготовитель', machine.manufacturer); field('Модель', machine.model);

  field('В домене', machine.domainJoined);
  field('BIOS производитель', bios.manufacturer); field('BIOS версия', bios.version);
  field('BIOS дата', bios.releaseDate);
  field('Материнская плата', [board.manufacturer, board.product].filter(Boolean).join(' '));
  field('Ревизия платы',board.revision);
  if (board.serialNumber) field('Серийный номер платы',board.serialNumber);
  field('Режим загрузки',data.firmwareMode);
  field('Доступно ОС',bytes(os.visibleBytes ?? machine.totalMemory));
  field('DisplayVersion',object(data.windows).DisplayVersion);
  if (object(data.windows).configuredInsiderBranch) field('Ветка, указанная в настройках Insider',data.windows.configuredInsiderBranch);
  if (Number.isInteger(object(data.windows).UBR)) field('Сборка с ревизией',os.build+'.'+data.windows.UBR);
  sectionList('Процессор', data.cpu, (c,i) => {
    item(i, c.Name);
    details([['Производитель',c.Manufacturer], ['Ядра',c.NumberOfCores],
      ['Потоки',c.NumberOfLogicalProcessors], ['Частота по WMI MaxClockSpeed, MHz',c.MaxClockSpeed || null],
      ['Текущая частота по WMI, MHz',c.CurrentClockSpeed || null],['L2, KiB',c.L2CacheSize || null],
      ['L3, KiB',c.L3CacheSize || null],['Расширения виртуализации по WMI',c.VMMonitorModeExtensions],
      ['Виртуализация включена в прошивке по WMI',c.VirtualizationFirmwareEnabled]]);
  });
  sectionList('Модули оперативной памяти',data.ram,printRam);
  const dimms = array(data.ram), arrays = array(data.memoryArrays);
  if (dimms.length && dimms.every(m=>m.CapacityBytes > 0)) {
    const installed = dimms.reduce((n,m)=>n+m.CapacityBytes,0);
    field('Физически установлено',bytes(installed));
    field('Занято слотов',dimms.length);
    if (arrays.length && arrays.every(a=>a.MemoryDevices > 0 && a.MemoryDevices < 1024)) {
      const slots = arrays.reduce((n,a)=>n+a.MemoryDevices,0);
      if (slots >= dimms.length) field('Свободно слотов по SMBIOS', slots-dimms.length);
    }
    if (arrays.length && arrays.every(a=>a.MaxCapacityEx > 0 || (a.MaxCapacity > 0 && a.MaxCapacity < 0x80000000))) {
      const max = arrays.reduce((n,a)=>n+(a.MaxCapacityEx || a.MaxCapacity)*1024,0);
      if (max >= installed && max <= 2**50) field('Предел массива по SMBIOS',bytes(max));
    }
  }
  sectionList('Накопители', data.disks, (r,i) => {
    item(i, r.Model);
    details([['Тип',r.DiskType === 'Unknown' ? 'не определён' : (r.DiskType === 'SSD (bus unknown)' ? 'SSD (интерфейс не определён)' : r.DiskType)],['Интерфейс',r.BusType],['Размер',bytes(r.SizeBytes)]]);
    field('Производитель',r.Manufacturer); field('Прошивка',r.Firmware);
    if (r.SerialNumber) field('Серийный номер',r.SerialNumber);
    if (amount(r.SizeBytes)) field('Десятичный объём',(r.SizeBytes/1e9).toFixed(2)+' GB');
    const t=object(r.Reliability), smart=object(r.Smart);
    field('SMART',smart.Passed===true?'пройден':smart.Passed===false?'обнаружена неисправность':null);
    field('Состояние по Windows Storage',r.HealthStatus);
    field('Температура, °C',smart.Temperature ?? (t.Temperature > 0 ? t.Temperature : null));
    field('Наработка, ч',smart.Hours ?? t.PowerOnHours);
    field('Включений',smart.Cycles);
    const wear=smart.Wear ?? (/SSD/i.test(r.DiskType || '') ? t.Wear : null);
    field('Остаточный ресурс SSD, %', amount(wear) && wear<=100 ? 100-wear : null);
    if (smart.Critical != null) field('Критические предупреждения NVMe (битовая маска)',smart.Critical);
    if (amount(smart.ReadBytes)) field('Прочитано',bytes(smart.ReadBytes));
    if (amount(smart.WrittenBytes)) field('Записано',bytes(smart.WrittenBytes));
  });
  sectionList('Дисковые разделы', data.volumes, (r,i) => {
    item(i, r.DeviceID);
    if (!r.SizeBytes && !r.FileSystem) { field('Носитель','нет носителя или размер недоступен'); return; }
    field('Тип по Windows',r.Virtual ? 'виртуальный' : decode(r.DriveType,{2:'съёмный',3:'локальный',4:'сетевой',5:'оптический',6:'RAM-диск'}));
    if (r.DiskNumbers?.length) field('Номера дисков по Windows',r.DiskNumbers.join(', '));
    if (amount(r.FreeBytes) && amount(r.SizeBytes) && r.SizeBytes > 0 && r.FreeBytes<=r.SizeBytes) {
      field('Занято',bytes(r.SizeBytes-r.FreeBytes));
      field('Заполнение',((1-r.FreeBytes/r.SizeBytes)*100).toFixed(1)+'%');
    }
    details([['Имя тома',r.VolumeName],['Файловая система',r.FileSystem],
      ['Размер',bytes(r.SizeBytes)],['Свободно',bytes(r.FreeBytes)]]);
  });
  sectionList('Видеокарты', data.gpu, (r,i) => {
    item(i, r.Name); details([['Драйвер',r.DriverVersion],['Производитель',r.Manufacturer],['Дата драйвера',r.DriverDate],['Выделенная VRAM',bytes(r.DedicatedBytes)],
      ['Доступная общая память GPU',bytes(r.SharedBytes)],['Источник VRAM',r.MemorySource],['Температура, °C',r.TemperatureC],['Мощность, W',r.PowerW]]);
  });
  sectionList('Мониторы', data.monitors, (r,i) => {
    item(i, r.Name);
    details([['Производитель',r.MonitorManufacturer],['Ширина',r.ScreenWidth],['Высота',r.ScreenHeight],['Текущий режим',r.Mode],['Год производства',r.Year || null],
      ['Диагональ по EDID, дюймы',r.DiagonalInches],['Серийный номер',r.SerialNumber],['Активен',r.Active],
      ['Подключение',decode(r.Connection,{0:'VGA',1:'S-Video',2:'Composite',3:'Component',4:'DVI',5:'HDMI',6:'LVDS',10:'DisplayPort',11:'eDP',15:'Miracast',16:'Indirect wired',17:'Indirect virtual',2147483648:'встроенный'})]]);
  });
  sectionList('Сетевые адаптеры и MAC-адреса', object(data.network).adapters, (r,i) => {
    item(i, r.Name);
    details([['Устройство',r.InterfaceDescription],['MAC-адрес',r.MacAddress],
      ['Состояние',r.Status],['Физический адаптер',r.HardwareInterface],
      ['Скорость канала',linkSpeed(r)],['Индекс',r.ifIndex]]);
  });
  sectionList('IP, шлюзы и DNS', object(data.network).ipConfig, (r,i) => {
    item(i, r.interfaceAlias);
    details([['IPv4',addresses(r.ipv4)],
      ['IPv6',addresses(r.ipv6)],
      ['Шлюз',addresses(r.gateway)],
      ['DNS',addresses(r.dns)],['DHCP',r.dhcp]]);
  });
  sectionList('Профили сети', object(data.network).profiles, (r,i) => {
    item(i, r.InterfaceAlias);
    details([['Сеть',r.Name],['Категория',decode(r.NetworkCategory,profiles)],
      ['IPv4 доступ',decode(r.IPv4Connectivity,connectivity)],['IPv6 доступ',decode(r.IPv6Connectivity,connectivity)]]);
  });
  if (object(data.network).wifi) sectionList('Радиоканал Wi-Fi',data.network.wifi,(r,i)=>{
    item(i,r.Name); details([['Стандарт',r.Standard],['Диапазон',r.Band],['Канал',r.Channel],['Сигнал, %',r.SignalPercent]]);
  });
  const access = object(data.localAccess);
  section('Локальные учётные записи');
  if (!unavailable(access.localUsers, 'Учётные записи')) {
    const accounts = array(access.localUsers);
    if (!accounts.length) add('Нет записей / недостаточно прав');
    accounts.forEach((raw,i) => {
      const u=object(raw);
      item(i,u.name);
      details([['Аккаунт включён',u.enabled],['Пароль обязателен',u.passwordRequired],
        ['Пароль последний раз задавался/менялся',u.passwordLastSet],
        ['Последний вход',u.lastLogon],['Может менять пароль',u.userMayChangePassword],
        ['Срок действия пароля',u.passwordExpires],['Источник',u.principalSource],['SID',u.sid]]);
      if (u.sid) for (const [key,label] of [['administrators','Администраторы'],['remoteDesktopUsers','Пользователи RDP']]) {
        const g=object(object(access.groups)[key]), members=array(g.members);
        const found=members.some(m=>m.sid===u.sid);
        field('Прямое членство: '+label,found ? true : (Number.isInteger(g.total) && g.total===members.length && members.every(m=>m.sid) ? false : null));
      }
    });
  }
  const groups = object(access.groups);
  for (const [key,title] of [
    ['administrators','Члены локальной группы Администраторы'],
    ['users','Члены локальной группы Пользователи'],
    ['remoteDesktopUsers','Пользователи удалённого рабочего стола'],
    ['backupOperators','Операторы архива']
  ]) {
    section(title);
    const g = groups[key];
    if (unavailable(g,'Группа')) continue;
    const gg=object(g),members=array(gg.members);
    field('Участников (учтено группой)', gg.total);
    if (!members.length) add(gg.total===0?'Членов нет':'Состав группы не определён');
    members.forEach((raw,i)=>{const m=object(raw);item(i,m.name);
      details([['Тип',m.objectClass],['Источник',m.principalSource],['SID',m.sid]]);
    });
    if (gg.truncated) field('Пропущено участников',gg.total-members.length);
  }
  section('Текущий сеанс Windows');
  const session = object(access.currentSession);
  field('Пользователь сеанса',session.account);
  const admins=groups.administrators;
  const direct=admins && !admins.unavailable ? array(admins.members).some(m=>session.sid && m.sid===session.sid) : false;
  field('Прямое членство текущего пользователя в группе администраторов',direct ? true :
    (session.sid && admins && !admins.unavailable && !admins.truncated && array(admins.members).every(m=>m.sid) ? false : null));
  field('Повышение процесса по Windows',session.elevated);
  field('Пользователь имеет административные полномочия с учётом UAC',session.adminWithUac);
  field('Токен содержит роль администратора',session.tokenHasAdministratorsRole);
  section('Подключённые PnP-устройства');
  const pnp=object(data.pnp);
  if (!unavailable(data.pnp,'PnP')) {
    field('Обнаружено активных устройств',pnp.total);
    field('В отчёте',pnp.included);
    if (pnp.truncated) field('Пропущено PnP-устройств',pnp.total-array(pnp.devices).length);
    array(pnp.devices).forEach((raw,i)=>{const d=object(raw);
      item(i,[d.class,d.name].filter(Boolean).join(' / '));
      details([['Состояние',d.status],['Код проблемы',d.problem]]);
      if (d.instanceId) add('     Идентификатор: '+val(d.instanceId));
    });
  }
  sectionList('Принтеры',data.printers,(r,i)=>{
    item(i,r.Name); details([['Драйвер',r.DriverName],['Порт',r.PortName],['Сетевой',r.Network],['По умолчанию',r.Default]]);
  });
  const sec=object(data.security);
  sectionList('Брандмауэр Windows',sec.firewall,(r,i)=>{
    item(i,r.Name);details([['Включён',enabled(r.Enabled)],['Активный профиль',r.Active],['Входящие',action(r.DefaultInboundAction)],['Исходящие',action(r.DefaultOutboundAction)]]);
  });
  section('Антивирус и защита системы');
  const defender=object(sec.defender);
  if (!unavailable(sec.defender,'Защитник Windows')){
    field('Служба Defender',defender.AMServiceEnabled);
    field('Режим Defender',defender.AMRunningMode);
    field('Последнее обновление баз Defender',defender.AntivirusSignatureLastUpdated);
    field('Базы Defender устарели',defender.DefenderSignaturesOutOfDate);
    field('Антивирус Defender',defender.AntivirusEnabled);
    field('Защита в реальном времени',defender.RealTimeProtectionEnabled);
  }
  const avs=Array.from(new Map(array(sec.antivirusProducts).map(a=>[String(a.displayName).trim().toLowerCase()+'|'+a.productState,a])).values());
  if(unavailable(sec.antivirusProducts,'Антивирусы SecurityCenter2')) {} else if(avs.length) {
    avs.forEach((raw,i)=>{const a=object(raw); item(i,a.displayName);
      add('     Зарегистрирован в Windows Security Center');
      if (a.productState!=null) add('     Код состояния Windows Security Center: '+val(a.productState));
      field('Состояние продукта по WSC',decode(a.wscState,['включён','выключен','приостановлен','истёк срок']));
      field('Базы по WSC',decode(a.signature,['устарели','актуальны']));
    });
  }
  if(!unavailable(sec.uac,'UAC')){
    const uac=object(sec.uac);
    field('UAC включён',enabled(uac.EnableLUA));
    field('Подтверждение администратора',uac.ConsentPromptBehaviorAdmin);
  }
  if(!unavailable(sec.bitLocker,'BitLocker')) {
    array(sec.bitLocker).forEach((raw,i)=>{const b=object(raw);item(i,b.MountPoint);
      details([['Состояние тома',decode(b.VolumeStatus,['расшифрован','зашифрован','шифруется','расшифровывается','шифрование приостановлено','расшифрование приостановлено'])],['Защита',decode(b.ProtectionStatus,['выключена','включена','неизвестно'])],
        ['Шифрование',decode(b.EncryptionMethod,['без шифрования','AES-128 с diffuser','AES-256 с diffuser','AES-128','AES-256','аппаратное','XTS-AES-128','XTS-AES-256'])]]);
    });
  }
  if(!unavailable(sec.tpm,'TPM')) {
    const t=object(sec.tpm);
    field('TPM установлен',t.TpmPresent); field('TPM готов',t.TpmReady);
    field('TPM активен',t.TpmEnabled); field('Версия спецификации TPM',t.SpecVersion);
  }
  field('Secure Boot',sec.secureBoot);
  const sw=object(data.installedSoftware);
  if(sw.products){
    section('Корпоративное ПО');
    for(const [key,name] of [['forti','FortiClient'],['kes','Kaspersky Endpoint Security'],['ksc','Агент KSC'],['oneC','1С']]){
      const matches=sw.products[key];
      field(name,Array.isArray(matches)?matches.map(p=>[p.DisplayName,p.DisplayVersion].filter(Boolean).join(' ')).join(', ')||'не найдено в реестре':null);
    }
  }
  section('Установленные программы (частичный список)');
  if(!unavailable(data.installedSoftware,'Установленное ПО')) {
    field('Всего записей в реестре',sw.total);
    if(sw.truncated)field('Пропущено программ',sw.total-array(sw.items).length);
    array(sw.items).forEach((raw,i)=>{const a=object(raw);
      item(i,[a.DisplayName,a.DisplayVersion].filter(Boolean).join(' — '));
      add('     Издатель: '+val(a.Publisher));
    });
  }
  sectionList('Недавние обновления Windows',data.recentUpdates,(r,i)=>{
    item(i,r.HotFixID || r.Description);details([['Описание',r.Description],['Дата записи',r.InstalledOn],['Результат WUA',decode(r.ResultCode,['не начато','в процессе','успешно','с ошибками','ошибка','отменено'])]]);
  });
  field('Ожидается перезагрузка для обновлений',data.rebootRequired);
  const sv=object(data.autoServicesNotRunning);
  section('Автослужбы, которые сейчас не запущены');
  if(!unavailable(data.autoServicesNotRunning,'Автослужбы')) {
    field('Всего',sv.total);
    if (sv.modes) {
      const names={Auto:'автоматический',Manual:'ручной',Disabled:'отключён',Boot:'при загрузке',System:'системный'};
      for (const [name,count] of Object.entries(sv.modes)) field('Всего служб, запуск '+(names[name]||name),count);
    }
    if(sv.truncated)field('Пропущено служб',sv.total-array(sv.items).length);
    array(sv.items).forEach((raw,i)=>{const a=object(raw);
      item(i,a.DisplayName||a.Name);
      details([['Служба',a.Name],['Состояние',a.State],['Тип запуска',a.DelayedAutoStart?'Auto (отложенный)':a.StartMode],['Есть триггеры',a.Trigger],['Код завершения',a.ExitCode],['Код службы',a.ServiceSpecificExitCode]]);
    });
  }
  sectionList('Ошибки системного журнала за 24 часа',data.systemErrors24h,(r,i)=>{
    item(i,[r.ProviderName,'ID '+val(r.Id)].join(' / '));
    details([['Время',r.TimeCreated],['Уровень',r.LevelDisplayName],['Журнал',r.LogName],['Служба / устройство',r.Component],['Сообщение',r.Message],['Повторов в выборке',r.Count]]);
  });
  section('Итоговое состояние системы');
  const problems=array(data.disks).filter(d=>d.Smart?.Passed===false);
  field('Подтверждённые аппаратные проблемы',problems.map(d=>d.Model+' — SMART failed').join(', ') || 'по собранным данным не установлены');
  const badDevices=array(object(data.pnp).devices).filter(d=>Number.isInteger(d.problem) && d.problem>0 && d.problem!==22 && d.problem!==45);
  field('Подтверждённые системные проблемы',badDevices.map(d=>d.name+' (код PnP '+d.problem+')').join(', ') || 'по собранным данным не установлены');
  const disabled=array(sec.firewall).filter(f=>f.Active===true && (f.Enabled===false || f.Enabled===0));
  field('Проблемы информационной безопасности',disabled.length ? 'выключен активный профиль брандмауэра: '+disabled.map(f=>f.Name).join(', ') : 'по собранным данным не установлены');
  const alerts=[];
  if(data.rebootRequired===true)alerts.push('Windows Update ожидает перезагрузку');
  const events=array(data.systemErrors24h);
  if(events.length)alerts.push('Ошибки и предупреждения в выборке журнала — '+events.reduce((sum,e)=>sum+(Number(e.Count)||1),0));
  field('Предупреждения',alerts.join(', ')||'в доступных данных не отмечены');
  field('Требует проверки',array(data.systemErrors24h).length?'события журнала, см. источники и сообщения':'по собранным данным не выявлено');
  const modules=array(data.modules);
  if (modules.length) {
    field('Недоступные данные',modules.filter(m=>m.status!=='ok').map(m=>m.name+' ('+failure({reason:m.status})+')').join(', ') || 'нет ошибок запросов');
    field('Успешных модулей',modules.filter(m=>m.status==='ok').length);
    field('Модулей с ошибкой',modules.filter(m=>['timeout','error'].includes(m.status)).length);
  }
  for (const [key,count] of Object.entries(object(data.omitted))) field('Пропущено при передаче ('+key+')',count);
  if (data.timing) {
    field('Начало (UTC)',data.timing.started); field('Окончание (UTC)',data.timing.ended);
    field('Продолжительность сбора, с',amount(data.timing.durationMs)?(data.timing.durationMs/1000).toFixed(1):null);
  }
  return lines.join('\n');
}
