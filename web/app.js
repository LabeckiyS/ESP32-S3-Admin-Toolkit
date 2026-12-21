'use strict';
// No network access. The report moves only across a direct Web Bluetooth link.
const SERVICE = '6e400001-b5a3-f393-e0a9-e50e24dcca9e';
const RX = '6e400002-b5a3-f393-e0a9-e50e24dcca9e';
const TX = '6e400003-b5a3-f393-e0a9-e50e24dcca9e';
const $ = id => document.getElementById(id);
let device = null, rx = null, tx = null, current = null, report = null;
// A persisted report is never considered fresh merely because GET succeeded.
let scanPending = false, scanCompletedThisConnection = false;
let writeQueue = Promise.resolve();
const decoder = new TextDecoder('utf-8', { fatal: true });
const encoder = new TextEncoder();
function log(message) { $('log').textContent = `[${new Date().toLocaleTimeString()}] ${message}\n` + $('log').textContent.slice(0, 4200); }
let connecting = false;
let generation = 0, reconnectTimer = null, retry = 0, resumeWanted = false;
function remembered(id) {
  try {
    if (id === undefined) return globalThis.sessionStorage?.getItem('toolkit-device');
    if (id) globalThis.sessionStorage?.setItem('toolkit-device', id);
    else globalThis.sessionStorage?.removeItem('toolkit-device');
  } catch { /* storage disabled */ }
}
function retryWhenVisible() {
  if (!resumeWanted || !device || rx || connecting || document.hidden || reconnectTimer !== null) return;
  const wait = Math.min(15000, 500 * 2 ** Math.min(retry++, 5));
  reconnectTimer = setTimeout(() => { reconnectTimer = null; if (!document.hidden) connect(false); }, wait);
}
function status(message, connected) {
  $('status').textContent = message;
  $('dot').classList.toggle('online', !!connected);
  $('connect').textContent = connected ? 'Отключить ESP32' : 'Подключить ESP32';
  $('connect').classList.toggle('secondary', !!connected);
}
function ui() {
  $('connect').disabled = connecting;
  // The chosen layout is informational; the dongle never changes Windows language.
  $('run').disabled = !rx || $('pc-layout').value !== 'en';
  $('get').disabled = !rx;
  $('cancel').disabled = !rx || !current;
  if (typeof updateKeyboardUI === 'function') updateKeyboardUI(!!rx);
}
function progress(done, total) { $('progress').style.width = (total ? Math.min(100, 100 * done / total) : 0).toFixed(1) + '%'; }
function queueBytes(payload, withoutResponse = false) {
  if (!rx) return Promise.reject(new Error('BLE не подключён'));
  // Shared GATT serialization for commands, diagnostics ACKs, and mouse packets.
  // Mouse supports WRITE_NR to avoid a BLE round-trip per cursor movement.
  const characteristic = rx;
  const ticket = generation;
  const result = writeQueue.then(() => {
    if (ticket !== generation || rx !== characteristic) throw new Error('Соединение прервано');
    return withoutResponse && typeof characteristic.writeValueWithoutResponse === 'function'
    ? characteristic.writeValueWithoutResponse(payload)
    : characteristic.writeValueWithResponse(payload);
  });
  writeQueue = result.catch(() => {});
  return result;
}
function queueCommand(text) { return queueBytes(encoder.encode(text)); }
function crc32(bytes) {
  let crc = 0xFFFFFFFF;
  for (const byte of bytes) {
    crc ^= byte;
    for (let i = 0; i < 8; i++) crc = (crc >>> 1) ^ ((crc & 1) ? 0xEDB88320 : 0);
  }
  return (crc ^ 0xFFFFFFFF) >>> 0;
}
let cardTimer = null;
function queryCard(attempt = 0) {
  const ticket = generation;
  if (attempt >= 12) {
    $('card-status').textContent = 'microSD · результат пока недоступен. Проверь дисплей платы.';
    return;
  }
  cardTimer = setTimeout(() => {
    if (ticket === generation && rx) queryCard(attempt + 1);
  }, 1500);
  queueCommand('SD?').catch(() => {});
}
function showCard(message) {
  const field = $('card-status');
  const states = ['Идёт проверка…', 'Запись и чтение проверены', 'Карта отсутствует или не открывается',
    'Не удалось прочитать параметры тома', 'Ошибка записи', 'Ошибка чтения',
    'Данные при чтении не совпали', 'Не удалось удалить тестовый файл', 'Проверка не запустилась'];
  if (message === 'SD|0') {
    field.textContent = 'microSD · ' + states[0];
    return;
  }
  const parts = /^SD[|]([1-8])[|](0|12|16|32)[|]([0-9A-F]{1,6})[|]([0-9A-F]{1,6})$/.exec(message);
  if (!parts) return;
  const total = parseInt(parts[3], 16), free = parseInt(parts[4], 16);
  if (free > total || (parts[1] === '1' && !total)) return;
  if (cardTimer !== null) clearTimeout(cardTimer);
  cardTimer = null;
  field.hidden = false;
  const fs = parts[2] === '0' ? '' : 'FAT' + parts[2] + ' · ';
  const size = total ? (free / 1024).toFixed(2) + ' из ' + (total / 1024).toFixed(2) + ' GiB свободно · ' : '';
  field.textContent = 'microSD · ' + fs + size + states[parts[1]];
}
function onFrame(event) {
  const view = event.target.value;
  const buf = new Uint8Array(view.buffer, view.byteOffset, view.byteLength);
  if (!buf.length) return;
  if (buf[0] === 68) { // D, binary data frame
    if (!current || buf.length < 4) return;
    const seq = buf[1] | (buf[2] << 8);
    if (seq === current.seq) {
      const payload = buf.slice(3);
      if (current.received + payload.length > current.size) {
        log('Ошибка: слишком длинный отчёт'); queueCommand('STOP').catch(() => {}); current = null; ui(); return;
      }
      current.parts.push(payload);
      current.received += payload.length;
      current.seq++;
      progress(current.received, current.size);
      $('detail').textContent = `${current.received} / ${current.size} байт · пакет ${seq}`;
      if (seq % current.window === current.window - 1 || current.received === current.size)
        queueCommand('A|' + seq).catch(err => { log('ACK: ' + err.message); });
    } else if (seq < current.seq) {
      // Duplicate from a retransmitted window: ACK most recent contiguous packet.
      queueCommand('A|' + (current.seq - 1)).catch(() => {});
    } else {
      log(`Неверный порядок BLE-пакетов: ${seq}, ожидался ${current.seq}`);
    }
    return;
  }
  let message;
  try { message = decoder.decode(buf); } catch { log('Некорректный служебный BLE-пакет'); return; }
  if (message.startsWith('SD|')) { showCard(message); if(message.startsWith('SD|1|')&&typeof shelf!=='undefined') shelf.ready(); return; }
  if (message === 'Q|OK' || message === 'Q|FULL') {
    if (typeof onKeyboardAck === 'function') onKeyboardAck(message === 'Q|OK');
    return;
  }
  if (message.startsWith('M|')) {
    const fields = message.split('|');
    const size = Number(fields[1]);
    const crc = Number.parseInt(fields[2], 16) >>> 0;
    if (!Number.isSafeInteger(size) || size < 1 || size > 65536 || !/^[0-9a-f]{1,8}$/i.test(fields[2] || '')) {
      log('ESP32 прислала неверные параметры отчёта'); return;
    }
    current = { size, crc, parts: [], received: 0, seq: 0, window: fields[3] === 'W4' ? 4 : 1 };
    progress(0, size); ui();
    log(`Передача началась: ${size} байт, CRC32 ${fields[2].toUpperCase()}`);
    queueCommand('START').catch(err => log('START: ' + err.message));
  } else if (message === 'E') {
    finishReport();
  } else if (message.startsWith('N|')) {
    if (message === 'N|ENG_REQUIRED') {
      $('detail').textContent = 'На ПК выбрана RUS. Переключи язык вручную на ENG и выбери ENG в панели.';
      log($('detail').textContent);
    } else if (message === 'N|CANCELLED') {
      $('detail').textContent = 'Запрос расширенной диагностики отменён.'; log($('detail').textContent);
    } else log('Ошибка устройства: ' + message.slice(2));
    if (scanPending) { scanPending = false; scanCompletedThisConnection = false; }
    current = null; ui();
  } else if (message.startsWith('P|')) {
    const phase = message.slice(2);
    const labels = { CONFIRM: 'Для расширенного сбора нажми боковую кнопку BOOT на подключённой ESP32 в течение 30 секунд.', LAUNCHING: 'Открывается PowerShell на компьютере', BOOTSTRAP: 'Загружается сборщик через USB CDC', COLLECTOR: 'Windows получает сборщик с ESP32', RECEIVING: 'Windows передаёт диагностические данные', DONE: 'Диагностика завершена; получаем отчёт', READY: 'Ожидание' };
    $('detail').textContent = labels[phase] || ('Состояние: ' + phase);
    log($('detail').textContent);
    if (phase === 'DONE') {
      if (scanPending) { scanPending = false; scanCompletedThisConnection = true; }
      queueCommand('GET').catch(err => log('GET: ' + err.message));
    }
  } else if (message.startsWith('S|')) {
    log('Размер сохранённого отчёта: ' + message.slice(2));
  } else {
    log('Неизвестное BLE-сообщение: ' + message);
  }
}
function finishReport() {
  if (!current) return;
  const t = current;
  current = null; ui();
  if (t.received !== t.size) { log(`Ошибка длины: ${t.received} != ${t.size}`); return; }
  const bytes = new Uint8Array(t.size);
  let offset = 0;
  for (const part of t.parts) { bytes.set(part, offset); offset += part.length; }
  if (crc32(bytes) !== t.crc) { log('Ошибка CRC32. Файл отклонён.'); return; }
  try {
    report = { object: JSON.parse(decoder.decode(bytes)), bytes };
    showReport(report.object);
    if(typeof shelf!=='undefined') shelf.received(report.object,scanCompletedThisConnection);
    progress(t.size, t.size);
    $('detail').textContent = `Проверен CRC32 · ${t.size} байт · данные получены`; log('Отчёт получен и проверен.');
  } catch (err) { log('Ошибка JSON: ' + err.message); }
}
function showReport(data) {
  const computerName = typeof data?.system?.computerName === 'string' ? data.system.computerName : 'не определено';
  const stamp = typeof data?.collectedAt === 'string' ? data.collectedAt : null;
  const date = stamp && !Number.isNaN(Date.parse(stamp)) ? new Date(stamp).toLocaleString('ru-RU') : (stamp || 'не определено');
  const source = scanCompletedThisConnection
    ? 'Новая диагностика завершилась и передала отчёт в текущем подключении.'
    : scanPending
      ? 'ВНИМАНИЕ: новая диагностика ещё не подтверждена. Это последний ранее сохранённый отчёт ESP32, возможно с другого ПК.'
      : 'Последний сохранённый отчёт ESP32. Он может относиться к другому ПК.';
  $('report-origin').textContent = source + ' Компьютер: ' + computerName + '. Время сбора: ' + date + '.';
  $('report-text').value = formatTechnicalReport(data);
  $('copy-status').textContent = '';
  $('summary').hidden = false;
}
function clearLink() {
  if(typeof shelf!=='undefined') shelf.disconnect();
  if (cardTimer !== null) clearTimeout(cardTimer);
  cardTimer = null;
  $('card-status').hidden = true;
  ++generation;
  if (tx) tx.removeEventListener('characteristicvaluechanged', onFrame);
  rx = tx = current = null;
  writeQueue = Promise.resolve();
  scanPending = scanCompletedThisConnection = false;
  if (!$('summary').hidden) $('report-origin').textContent = 'Предыдущий отчёт. Сверь имя ПК и время сбора.';
  if (typeof onKeyboardAck === 'function') onKeyboardAck(false);
  if (typeof clearMouseMovement === 'function') clearMouseMovement();
  ui();
}
function lostLink(event) {
  if (event.target !== device) return;
  clearLink();
  status('Связь прервалась. Жду ESP32…', false);
  retryWhenVisible();
}
function disconnect() {
  resumeWanted = false;
  remembered(null);
  if (reconnectTimer !== null) clearTimeout(reconnectTimer);
  reconnectTimer = null;
  device?.removeEventListener('gattserverdisconnected', lostLink);
  if (device?.gatt.connected) device.gatt.disconnect();
  device = null;
  clearLink();
  status('Не подключено', false);
}
function watchDevice(selected) {
  device?.removeEventListener('gattserverdisconnected', lostLink);
  device = selected;
  device.addEventListener('gattserverdisconnected', lostLink);
}
async function connect(manual = true) {
  if (connecting || rx) return;
  if (!navigator.bluetooth) { log('Требуется Chrome с Web Bluetooth по HTTPS.'); return; }
  connecting = true;
  const ticket = ++generation;
  ui();
  status('Подключение…', false);
  try {
    if (!device) {
      if (!manual) return;
      const selected = await navigator.bluetooth.requestDevice({ filters: [{ services: [SERVICE] }] });
      if (ticket !== generation) return;
      watchDevice(selected);
    }
    const selected = device;
    const gatt = await selected.gatt.connect();
    const service = await gatt.getPrimaryService(SERVICE);
    const sender = await service.getCharacteristic(RX);
    const receiver = await service.getCharacteristic(TX);
    let proof;
    if (receiver.properties.read) {
      status('Первое сопряжение? Введи код с экрана ESP32 в окне Android.', false);
      // Android can finish link encryption before the peripheral has persisted its bond.
      for (let attempt = 0; attempt < 8 && ticket === generation; attempt++) {
        proof = decoder.decode(await receiver.readValue());
        if (proof !== 'LOCKED') break;
        await new Promise(resolve => setTimeout(resolve, 200));
      }
      if (proof !== 'LINK|0.8' && proof !== 'LINK|0.9' && proof !== 'LINK|0.10' && proof !== 'LINK|0.10.1') throw new Error('Телефон не привязан');
    }
    await receiver.startNotifications();
    if (ticket !== generation || selected !== device || !gatt.connected) return;
    receiver.addEventListener('characteristicvaluechanged', onFrame);
    tx = receiver; rx = sender;
    if (proof === 'LINK|0.10.1') shelf.connect(service,selected.id,sender,receiver);
    else if (proof === 'LINK|0.10') shelf.connect(service,selected.id);
    if (proof === 'LINK|0.9' || proof === 'LINK|0.10' || proof === 'LINK|0.10.1') {
      $('card-status').hidden = false;
      showCard('SD|0');
      queryCard();
    }
    remembered(selected.id);
    resumeWanted = true;
    retry = 0;
    status('Подключено к ' + (device.name || 'ESP32-S3'), true);
  } catch (err) {
    if (ticket === generation) {
      if (device?.gatt.connected) device.gatt.disconnect();
      if (!resumeWanted) disconnect();
      status('Ошибка подключения: ' + err.message, false);
    }
  } finally {
    connecting = false;
    ui();
    retryWhenVisible();
  }
}
async function resumeKnownDevice() {
  const id = remembered();
  if (!id || rx || connecting || document.hidden) return;
  if (!device && navigator.bluetooth?.getDevices) {
    const ticket = generation;
    try {
      const known = (await navigator.bluetooth.getDevices()).find(d => d.id === id);
      if (ticket !== generation || !known || device || id !== remembered()) return;
      watchDevice(known);
      resumeWanted = true;
    } catch { return; }
  }
  retryWhenVisible();
}
document.addEventListener?.('visibilitychange', resumeKnownDevice);
globalThis.addEventListener?.('pageshow', resumeKnownDevice);
resumeKnownDevice();
// Default tab is always the keyboard, independent of the previous visit.
function selectTab(name) {
  for(const key of ['keyboard','diagnostics','archive']){
    $(key+'-panel').hidden = name!==key;
    $('tab-'+key).classList.toggle('selected',name===key);
    $('tab-'+key).setAttribute('aria-selected',String(name===key));
  }
}
$('tab-keyboard').addEventListener('click', () => selectTab('keyboard'));
$('tab-diagnostics').addEventListener('click', () => selectTab('diagnostics'));
$('connect').addEventListener('click', async () => {
  if (rx || device?.gatt?.connected) disconnect();
  else await connect();
});
$('pc-layout').addEventListener('change', () => {
  ui();
  $('detail').textContent = $('pc-layout').value === 'en'
    ? 'Режим ENG: запуск разрешён. Раскладка Windows автоматически не меняется.'
    : 'Режим RUS: перед запуском вручную переключи Windows на ENG и выбери ENG здесь.';
});
$('run').addEventListener('click', async () => {
  if ($('pc-layout').value !== 'en') {
    log('Запуск отменён: на ПК должна быть вручную установлена раскладка ENG.');
    return;
  }
  try {
    const mode = $('scan-mode').value === 'full' ? 'FULL' : 'FAST';
    await queueCommand('RUN|EN|' + mode);
    if(typeof shelf!=='undefined') shelf.reset();
    scanPending = true;
    scanCompletedThisConnection = false;
    if (!$('summary').hidden) $('report-origin').textContent = 'Запущена новая проверка. Отчёт ниже — предыдущий до подтверждения завершения новой диагностики.';
    log('Старт ' + (mode === 'FAST' ? 'базовой диагностики' : 'расширенной диагностики') + ': PowerShell, ENG.');
  } catch (err) { log('RUN: ' + err.message); }
});
$('get').addEventListener('click', async () => {
  try {
    current = null; progress(0, 1);
    await queueCommand('GET');
    log('Запрошен последний сохранённый отчёт ESP32 (не обязательно от подключённого ПК).');
  }
  catch (err) { log('GET: ' + err.message); }
});
$('cancel').addEventListener('click', async () => {
  try { await queueCommand('STOP'); } catch (err) { log('STOP: ' + err.message); }
  current = null; ui();
});
$('copy-report').addEventListener('click', async () => {
  const field = $('report-text');
  if (!field.value) return;
  try {
    if (!navigator.clipboard?.writeText) throw new Error('Clipboard API не предоставлен');
    await navigator.clipboard.writeText(field.value);
    $('copy-status').textContent = 'Отчёт скопирован в буфер обмена.';
  } catch (error) {
    // Android Chrome lets users manually select the contents of readonly textarea.
    // Legacy fallback stays inside the real user click, not in an async background task.
    field.focus();
    field.select();
    let copied = false;
    try { copied = !!document.execCommand?.('copy'); } catch {}
    $('copy-status').textContent = copied
      ? 'Отчёт скопирован.'
      : 'Выделен весь текст. Нажми «Копировать» в меню выделения Android.';
  }
});
ui();
