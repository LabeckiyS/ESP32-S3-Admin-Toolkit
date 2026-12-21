'use strict';
// This control talks only to the running firmware's wired CDC interface.
document.getElementById('reset-phone').addEventListener('click', async event => {
  const button = event.currentTarget;
  const status = document.getElementById('reset-status');
  if (!navigator.serial) { status.textContent = 'Открой страницу в Chrome или Edge на ПК.'; return; }
  if (!globalThis.confirm('Удалить привязку телефона с подключённой по USB платы?')) return;
  let port, reader, writer, opened = false;
  button.disabled = true;
  try {
    port = await navigator.serial.requestPort({filters: [{usbVendorId: 0x303a}]});
    await port.open({baudRate: 115200});
    opened = true;
    await port.setSignals({dataTerminalReady: true});
    reader = port.readable.getReader();
    writer = port.writable.getWriter();
    let buffer = '';
    async function exchange(command, expected) {
      const timer = setTimeout(() => reader.cancel().catch(() => {}), 4000);
      try {
        await writer.write(new TextEncoder().encode(command + '\n'));
        while (buffer.length <= 512) {
          const newline = buffer.indexOf('\n');
          if (newline >= 0) {
            const response = buffer.slice(0, newline).trim();
            buffer = buffer.slice(newline + 1);
            if (expected.includes(response)) return;
            if (response.startsWith('ERR|')) throw new Error(response);
            continue;
          }
          const {value, done} = await reader.read();
          if (done) break;
          buffer += new TextDecoder().decode(value);
        }
        throw new Error('Плата не подтвердила команду');
      } finally { clearTimeout(timer); }
    }
    await exchange('PING', ['PONG|0.8.0', 'PONG|0.9.0', 'PONG|0.10.0', 'PONG|0.10.1']);
    await exchange('PAIR|RESET', ['OK|PAIR_RESET']);
    status.textContent = 'Плата перезагружается. Подключи новый телефон и введи код с экрана платы.';
  } catch (error) {
    status.textContent = 'Сброс не подтверждён: ' + error.message;
  } finally {
    writer?.releaseLock();
    if (reader) { await reader.cancel().catch(() => {}); reader.releaseLock(); }
    if (opened) await port.close().catch(() => {});
    button.disabled = false;
  }
});
