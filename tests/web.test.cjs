'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const source = fs.readFileSync(path.join(__dirname, '../web/app.js'), 'utf8');
const reportSource = fs.readFileSync(path.join(__dirname, '../web/report.js'), 'utf8');
function makeRuntime() {
  const elements = new Map();
  function element() {
    const listeners = new Map();
    return {
      textContent: '', hidden: false, disabled: false, style: {}, value: '',
      children: [], classList: { toggle() {} },
      addEventListener(name, handler) { listeners.set(name, handler); },
      append(...nodes) { this.children.push(...nodes); },
      replaceChildren(...nodes) { this.children = nodes; },
      click() { return listeners.get('click')?.(); }
    };
  }
  const doc = {
    getElementById(id) { if (!elements.has(id)) elements.set(id, element()); return elements.get(id); },
    createElement() { return element(); }
  };
  const writes = [];
  const env = {
    document: doc, navigator: {}, TextDecoder, TextEncoder, Uint8Array, DataView,
    Blob, URL: { createObjectURL() { return 'blob:mock'; }, revokeObjectURL() {} },
    setTimeout, Date, writes
  };
  vm.createContext(env);
  vm.runInContext(reportSource, env);
  vm.runInContext(source, env);
  vm.runInContext('rx = {writeValueWithResponse: async payload => writes.push(new TextDecoder().decode(payload))}', env);
  const frame = bytes => ({ target: {value: new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)} });
  return { env, elements, frame, send(bytes) { env.packet = frame(bytes); vm.runInContext('onFrame(packet)', env); },
    crc(bytes) { env.testData = bytes; return vm.runInContext('crc32(testData)', env); },
    get(key) { return vm.runInContext(key, env); }
  };
}

test('BLE metadata, data frames, CRC and JSON render', async () => {
  const r = makeRuntime();
  const bytes = new TextEncoder().encode(JSON.stringify({schemaVersion:1,system:{computerName:'TEST-PC',machine:{model:'Lab'},os:{caption:'Windows'}}}));
  const crc = r.crc(bytes).toString(16);
  r.send(new TextEncoder().encode(`M|${bytes.length}|${crc}`));
  for (let i = 0; i < bytes.length; i += 16) {
    const data = bytes.slice(i, i + 16);
    const index = i / 16;
    r.send(new Uint8Array([68, index & 255, index >> 8, ...data]));
  }
  r.send(new Uint8Array([69]));
  assert.equal(r.get('report.object.system.computerName'), 'TEST-PC');
  assert.equal(r.elements.get('summary').hidden, false);
  await new Promise(resolve => setImmediate(resolve));
  assert.ok(r.env.writes.includes('START'));
  assert.ok(r.env.writes.includes('A|0'));
});

test('CRC mismatch rejects report', () => {
  const r = makeRuntime();
  const bytes = new TextEncoder().encode('{"a":1}');
  r.send(new TextEncoder().encode(`M|${bytes.length}|deadbeef`));
  r.send(new Uint8Array([68,0,0,...bytes]));
  r.send(new Uint8Array([69]));
  assert.equal(r.get('report'), null);
  assert.match(r.elements.get('log').textContent, /CRC32/);
});


test('RUN button queues explicit BLE command', async () => {
  const r = makeRuntime();
  await r.get("queueCommand('RUN')");
  assert.equal(r.env.writes.at(-1), 'RUN');
  assert.ok(r.elements.has('run'));
});

test('DONE progress automatically requests report', async () => {
  const r = makeRuntime();
  r.send(new TextEncoder().encode('P|DONE'));
  await new Promise(resolve => setImmediate(resolve));
  assert.ok(r.env.writes.includes('GET'));
});

// No implicit host-language changes. RUN from RUS is refused locally.
test('RUS blocks diagnostic launch and never sends BLE RUN', async () => {
  const r = makeRuntime();
  r.env.document.getElementById('pc-layout').value = 'ru';
  r.get('ui()');
  assert.equal(r.elements.get('run').disabled, true);
  await r.elements.get('run').click();
  assert.equal(r.env.writes.length, 0);
  assert.match(r.elements.get('log').textContent, /вручную/);
});

test('ENG explicitly allows the diagnostic command without layout toggling', async () => {
  const r = makeRuntime();
  r.env.document.getElementById('pc-layout').value = 'en';
  r.get('ui()');
  await r.elements.get('run').click();
  assert.equal(r.env.writes.at(-1), 'RUN|EN|FAST');
  assert.ok(!r.env.writes.includes('RUN|RU'));
});

test('ESP32 rejects outdated RUN|RU commands without changing Windows language', () => {
  const r = makeRuntime();
  r.send(new TextEncoder().encode('N|ENG_REQUIRED'));
  assert.match(r.elements.get('detail').textContent, /вручную/);
});


test('BLE connection button reflects connected state and allows disconnect', () => {
  const r = makeRuntime();
  r.get("status('Подключено к AdminToolkit-S3', true)");
  assert.equal(r.elements.get('connect').textContent, 'Отключить ESP32');
  assert.equal(r.elements.get('status').textContent, 'Подключено к AdminToolkit-S3');
  r.get('disconnect()');
  assert.equal(r.elements.get('connect').textContent, 'Подключить ESP32');
  assert.equal(r.elements.get('status').textContent, 'Не подключено');
  assert.equal(r.elements.get('run').disabled, true);
});


test('Technical passport displays copyable text, without download controls', () => {
  const r = makeRuntime();
  r.get("showReport({schemaVersion:2,collectorVersion:'0.3.8',system:{computerName:'TEST-01'},network:{adapters:[{Name:'Ethernet',MacAddress:'AA-BB-CC-DD-EE-FF'}]},localAccess:{localUsers:[{name:'user',enabled:true,passwordRequired:true}],groups:{administrators:{total:1,members:[{name:'TEST-01\\\\Administrator'}]}}}})");
  const text = r.elements.get('report-text').value;
  assert.match(text,/TEST-01/);
  assert.match(text,/AA-BB-CC-DD-EE-FF/);
  assert.match(text,/Пароль обязателен: да/);
  assert.match(text,/локальной группы Администраторы/i);
  assert.match(source,/formatTechnicalReport/);
  assert.ok(!source.includes('createObjectURL'));
});

test('Full diagnostics explicitly selects the FULL collector', async () => {
  const r = makeRuntime();
  r.elements.get('pc-layout').value='en';
  r.env.document.getElementById('scan-mode').value='full';
  await r.elements.get('run').click();
  assert.equal(r.env.writes.at(-1), 'RUN|EN|FULL');
});

test('W4 BLE metadata acknowledges each four-frame window, not each packet', async () => {
  const r = makeRuntime();
  const bytes=new TextEncoder().encode(JSON.stringify({schemaVersion:1,mode:'fast',system:{computerName:'TEST-PC'},payload:'x'.repeat(115)}));
  const crc=r.crc(bytes).toString(16);
  r.send(new TextEncoder().encode('M|'+bytes.length+'|'+crc+'|W4'));
  for(let pos=0,seq=0;pos<bytes.length;pos+=16,seq++)
    r.send(new Uint8Array([68,seq&255,seq>>8,...bytes.slice(pos,pos+16)]));
  r.send(new Uint8Array([69]));
  await new Promise(resolve=>setImmediate(resolve));
  assert.ok(!r.env.writes.includes('A|0'));
  assert.ok(!r.env.writes.includes('A|1'));
  assert.ok(!r.env.writes.includes('A|2'));
  assert.ok(r.env.writes.includes('A|3'));
  assert.equal(r.get('report.object.system.computerName'),'TEST-PC');
});

test('Compact report displays physical MAC and IPv4', () => {
  const r=makeRuntime();
  r.get("showReport({schemaVersion:1,mode:'fast',system:{computerName:'TEST-FAST'},network:{adapters:[{Name:'Ethernet',MacAddress:'AA-BB-CC-DD-EE-FF'}],ipConfig:[{interfaceAlias:'Ethernet',ipv4:['192.0.2.25'],gateway:['192.0.2.1'],dns:['1.1.1.1']}]}})");
  assert.match(r.elements.get('report-text').value,/192\.0\.2\.25/);
  assert.match(r.elements.get('report-text').value,/AA-BB-CC-DD-EE-FF/);
});

test('Saved report is explicitly marked as potentially from another PC', () => {
  const r = makeRuntime();
  r.get("showReport({mode:'fast',collectedAt:'2026-11-18T04:47:43Z',system:{computerName:'OLD-PC'}})");
  assert.match(r.elements.get('report-origin').textContent, /Последний сохранённый отчёт/);
  assert.match(r.elements.get('report-origin').textContent, /OLD-PC/);
});

test('Failed or unfinished new scan never marks old report as fresh', async () => {
  const r = makeRuntime();
  r.elements.get('pc-layout').value='en';
  await r.elements.get('run').click();
  r.get("showReport({mode:'fast',system:{computerName:'OLD-PC'}})");
  assert.match(r.elements.get('report-origin').textContent, /ещё не подтверждена/);
  r.send(new TextEncoder().encode('P|DONE'));
  r.get("showReport({mode:'fast',system:{computerName:'NEW-PC'}})");
  assert.match(r.elements.get('report-origin').textContent, /Новая диагностика завершилась/);
  assert.match(r.elements.get('report-origin').textContent, /NEW-PC/);
});

test('Mode select always emits either FAST or FULL, never a third hardware mode', async () => {
  const r = makeRuntime();
  r.env.document.getElementById('pc-layout').value='en';
  r.env.document.getElementById('scan-mode').value='fast';
  await r.elements.get('run').click();
  assert.equal(r.env.writes.at(-1),'RUN|EN|FAST');
  r.env.document.getElementById('scan-mode').value='full';
  await r.elements.get('run').click();
  assert.equal(r.env.writes.at(-1),'RUN|EN|FULL');
  assert.ok(!r.env.writes.some(x=>x.includes('HARDWARE')));
});

test('The page contains only two diagnostics and a copyable text report, with no PC register', () => {
  const page = fs.readFileSync(path.join(__dirname,'../web/index.html'), 'utf8');
  const css = fs.readFileSync(path.join(__dirname,'../web/style.css'), 'utf8');
  assert.match(page,/value="fast" selected/);
  assert.match(page,/value="full"/);
  assert.equal((page.match(/<option value="(?:fast|full)"/g)||[]).length,2);
  assert.match(page,/id="copy-report"/);
  assert.match(page,/id="report-text"/);
  for (const removed of ['registry-panel','registry-export','registry-clear','registry-rows',
    'add-to-registry','inventory.js','.xlsx','Реестр компьютеров']) {
    assert.ok(!page.includes(removed), 'UI still includes '+removed);
  }
  assert.doesNotMatch(source,/addHardwareToRegistry|hardwareRegistry|localStorage|registry-panel/);
  assert.doesNotMatch(css,/\.registry-scroll|\.registry-table/);
});

test('Fresh and stored reports still display and remain copyable without any registry', () => {
  const r = makeRuntime();
  r.get("showReport({mode:'fast',collectedAt:'2026-11-29T05:30:00Z',system:{computerName:'TEST-PC'},cpu:[{Name:'Pentium'}]})");
  assert.equal(r.elements.get('summary').hidden, false);
  assert.match(r.elements.get('report-text').value,/TEST-PC/);
  assert.match(r.elements.get('report-text').value,/Pentium/);
  assert.match(r.elements.get('report-origin').textContent,/Последний сохранённый отчёт/);
});

test('queued writes from a disconnected phone session are discarded', async () => {
  const r = makeRuntime();
  const stale = r.get("queueCommand('RUN|EN|FULL')");
  r.get('clearLink()');
  await assert.rejects(stale, /прервано/);
  assert.deepEqual(r.env.writes, []);
});

test('returning to a known ESP reconnects without chooser or replay', async () => {
  const r = makeRuntime();
  r.env.navigator.bluetooth = {requestDevice: () => { throw Error('unexpected chooser'); }};
  r.get(`rx = null;
    device = {name:'Test', id:'saved', gatt:{connected:true, connect:async () => ({
      connected:true, getPrimaryService:async () => ({getCharacteristic:async id =>
        id===RX ? {writeValueWithResponse: v=>writes.push(v)} : {
          properties:{read:true}, readValue:async()=>new TextEncoder().encode('LINK|0.8'),
          startNotifications:async()=>{}, addEventListener(){}, removeEventListener(){}}
      })})}};
    resumeWanted = true;`);
  await r.get('connect(false)');
  assert.equal(r.get('!!rx'), true);
  assert.deepEqual(r.env.writes, []);
});

test('card result shows verified storage and clears on disconnect', () => {
  const r = makeRuntime();
  const send = msg => r.send(new TextEncoder().encode(msg));
  send('SD|1|32|7400|7000');
  const field = r.elements.get('card-status');
  assert.match(field.textContent, /FAT32.*28.00 из 29.00 GiB.*проверены/);
  send('SD|1|32|10|20');
  assert.match(field.textContent, /29.00/);
  send('SD|2|0|0|0');
  assert.match(field.textContent, /отсутствует/);
  r.get('clearLink()');
  assert.equal(field.hidden, true);
  assert.deepEqual(r.env.writes, []);
});
