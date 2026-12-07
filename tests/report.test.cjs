'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const code = fs.readFileSync(path.join(__dirname, '../web/report.js'), 'utf8');
const context = { };
vm.createContext(context);
vm.runInContext(code, context);
const format = value => vm.runInContext('formatTechnicalReport(sample)', Object.assign(context, {sample: value}));

test('Report includes network MACs and local admin membership', () => {
  const text = format({
    system: {computerName:'LAPTOP-TEST',machine:{domainJoined:false}},
    network:{adapters:[{Name:'Wi-Fi',MacAddress:'12-34-56-78-9A-BC'}]},
    localAccess:{localUsers:[{name:'operator',enabled:true,passwordRequired:false}],
      groups:{administrators:{total:1,members:[{name:'LAPTOP-TEST\\\\admin',principalSource:'Local'}]}}},
    pnp:{total:1,included:1,devices:[{name:'USB Mouse',class:'Mouse',status:'OK'}]}
  });
  for (const part of ['LAPTOP-TEST', '12-34-56-78-9A-BC',
    'operator', 'Пароль обязателен: нет', 'USB Mouse',
    'Члены локальной группы Администраторы'.toUpperCase()]) assert.ok(text.includes(part), part);
  assert.doesNotMatch(text, /Без BLE|Ограничения и безопасность|не передавай|НЕ проверка фактического наличия/i);
});

test('Missing and inaccessible data are labelled, not invented', () => {
  const text = format({security:{bitLocker:{unavailable:true}},network:{},pnp:{unavailable:true}});
  assert.match(text,/нет доступа/);
  assert.match(text,/не определено/);
});

test('Fast report omits phantom volumes and never renders network objects as strings', () => {
  const text = format({
    mode:'fast',
    system: {computerName:'TEST-PC',os:{caption:'Windows 11'},machine:{totalMemory:17179869184}},
    network: {
      adapters:[
        {Name:'Ethernet',MacAddress:'11-22-33-44-55-66',Status:'Disconnected'},
        {Name:'Wi-Fi',MacAddress:'AA-BB-CC-DD-EE-FF',Status:'Up'}
      ],
      ipConfig:[
        {interfaceAlias:'Ethernet',ipv4:[{unavailable:true}],gateway:[{unavailable:true}],dns:[{unavailable:true}]},
        {interfaceAlias:'Wi-Fi',ipv4:['192.168.2.41'],gateway:['192.168.2.1'],dns:['192.168.2.1'],dhcp:true}
      ]
    },
    volumes:[{DeviceID:'C:',SizeBytes:1073741824,FreeBytes:536870912},{DeviceID:'E:',SizeBytes:0,FreeBytes:0}],
    security:{firewall:[{Name:'Domain',Enabled:1},{Name:'Public',Enabled:0}]}
  });
  assert.ok(!text.includes('[object Object]'));
  assert.ok(text.includes('192.168.2.41'))
  assert.match(text, /AA-BB-CC-DD-EE-FF/);
  assert.doesNotMatch(text, /E:/);
  assert.match(text, /Включён: да/);
  assert.match(text, /Включён: нет/);
  assert.match(text, /Антивирус: не проверяется в быстром режиме/);
});


test('Fast and full report contain no operator security disclaimers', () => {
  const fast = format({mode:'fast',system:{computerName:'TEST-FAST'},security:{firewall:[]}});
  const full = format({mode:'full',system:{computerName:'TEST-FULL'},security:{firewall:[]}});
  for (const text of [fast, full]) {
    assert.doesNotMatch(text, /BLE-аутентификации|не передавай|Ограничения и безопасность|Не использовать для секретных/i);
  }
});

test('Full report renders disconnected or unavailable IPv6 as a dash, not an object', () => {
  const text = format({
    mode:'full',
    system:{computerName:'RUSAGRO-TEST'},
    network:{ipConfig:[{
      interfaceAlias:'Ethernet',
      ipv4:['192.168.80.81'],
      ipv6:[{unavailable:true}],
      gateway:['192.168.80.1'],
      dns:['10.3.251.11','10.1.8.10']
    }]}
  });
  assert.ok(text.includes('IPv4: 192.168.80.81'));
  assert.ok(text.includes('IPv6: —'));
  assert.ok(text.includes('DNS: 10.3.251.11, 10.1.8.10'));
  assert.ok(!text.includes('[object Object]'));
});

test('Both basic and extended reports display exact memory and physical disk classification', () => {
  for (const mode of ['fast','full']) {
    const text = format({
      mode, system:{computerName:'TEST-PC'},
      ram:[{DeviceLocator:'DIMM_1',MemoryType:'DDR4',CapacityBytes:8589934592,Speed:2666,Manufacturer:'Samsung',PartNumber:'XYZ'}],
      disks:[{Model:'WDC 1TB',DiskType:'HDD',BusType:'SATA',SizeBytes:1000204886016},
             {Model:'Kingston 500GB',DiskType:'NVMe SSD',BusType:'NVMe',SizeBytes:500107862016}],
      network:{adapters:[{Name:'Ethernet',MacAddress:'38-D5-47-21-FD-35',Status:'Up'}],
      ipConfig:[{interfaceAlias:'Ethernet',ipv4:['192.168.80.81']}]}
    });
    for(const expected of ['DDR4','2666','WDC 1TB','HDD','Kingston 500GB','NVMe SSD','SATA','192.168.80.81','38-D5-47-21-FD-35']) {
      assert.ok(text.includes(expected),mode+' missing '+expected);
    }
    assert.ok(!text.includes('[object Object]'));
  }
});

test('Full 0.7 uses measured units, 64-bit VRAM and per-display identities', () => {
  const text = format({schemaVersion:2, mode:'full', ram:[
    {DeviceLocator:'A2',MemoryType:'DDR4',CapacityBytes:16*2**30,RatedMTs:3600,ConfiguredMTs:25966}],
    gpu:[{Name:'RTX 3090',DedicatedBytes:24*2**30,MemorySource:'nvidia-smi'}],
    monitors:[{Name:'VG271U'},{Name:'Office display'}], cpu:[{Name:'CPU',MaxClockSpeed:3401}],
    volumes:[{DeviceID:'G:',Virtual:true,DriveType:3,SizeBytes:1000,FreeBytes:250}]});
  for (const phrase of ['24.00 GiB','VG271U','Office display','MT/s: 3600','75.0%','виртуальный','MaxClockSpeed']) {
    assert.ok(text.includes(phrase),phrase);
  }
  assert.doesNotMatch(text,/25966|Turbo.*3401/);
});

test('Missing SMART and denied BitLocker never imply health or unencrypted volume', () => {
  const text = format({schemaVersion:2,disks:[{Model:'USB',BusType:'USB'}],
    security:{bitLocker:{unavailable:true,reason:'denied'},antivirusProducts:[
      {displayName:'Test AV',productState:1},{displayName:'Test AV',productState:1}],
    firewall:[{Name:'Private',Enabled:true,DefaultInboundAction:0,DefaultOutboundAction:'Block'}]},
    modules:[{name:'bitLocker',status:'denied'}]});
  assert.match(text,/SMART: не определено/);
  assert.match(text,/BitLocker: недостаточно прав/);
  assert.match(text,/Входящие: не настроено/);
  assert.match(text,/Исходящие: блокировать/);
  assert.equal(text.split('Test AV').length,2);
});
