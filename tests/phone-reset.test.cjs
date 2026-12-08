const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const code = fs.readFileSync(require('node:path').join(__dirname, '../web/phone-reset.js'), 'utf8');

async function run(confirmed, responses) {
  let click, opened = false, closed = false, writes = [];
  const reader = {read: async () => responses.length
    ? {value:new TextEncoder().encode(responses.shift())} : {done:true},
    cancel:async()=>{}, releaseLock(){}};
  const port = {open:async()=>{opened=true;}, close:async()=>{closed=true;}, setSignals:async()=>{},
    readable:{getReader:()=>reader}, writable:{getWriter:()=>({
      write:async bytes=>writes.push(new TextDecoder().decode(bytes).trim()), releaseLock(){}
    })}};
  const button = {addEventListener:(name, handler)=>{click=handler;}}, status = {};
  vm.runInNewContext(code, {document:{getElementById:id=>id==='reset-phone'?button:status},
    confirm:()=>confirmed, navigator:{serial:{requestPort:async()=>port}},
    setTimeout, clearTimeout, TextEncoder, TextDecoder});
  await click({currentTarget:button});
  return {opened,closed,writes,status:status.textContent};
}
test('USB reset requires confirmation, verified firmware and an acknowledgement', async () => {
  assert.equal((await run(false, [])).opened, false);
  const old = await run(true, ['PONG|0.7.0\n']);
  assert.deepEqual(old.writes, ['PING']);
  assert.equal(old.closed, true);
  const ok = await run(true, ['PON','G|0.8.0\r\n', 'OK|PAIR_RESET\n']);
  assert.deepEqual(ok.writes, ['PING','PAIR|RESET']);
  assert.match(ok.status, /перезагружается/);
  const lost = await run(true, ['PONG|0.8.0\n']);
  assert.match(lost.status, /не подтверждён/);
});
