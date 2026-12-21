'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const {Store,match,update,fields}=require('../web/archive.js');
const pc=(n=1,gb=8)=>({system:{computerName:'Лаборатория',uuid:'68476b66-38fe-44bd-bc33-b7dc005c2516'},
  mode:'full',collectedAt:new Date(1760000000000+n*10000).toISOString(),
  ram:[{CapacityBytes:gb*2**30}],installedSoftware:{products:{forti:[],kes:[{DisplayName:'KES',DisplayVersion:'12.8'}]}},
  network:{ipConfig:[{ipv4:['192.168.1.'+n]}]}});
test('same machine, rename and RAM upgrade, no changes for IP',()=>{
  const a=update(null,pc(),1);a.manual.room='Весы';
  const b=update(a,pc(2),1);
  assert.equal(b.count,2);assert.equal(b.history.length,0);
  const d=pc(3,16); d.system.computerName='Новый';
  assert.equal(match([b],d).row,b);
  const c=update(b,d,1);
  assert.equal(c.manual.room,'Весы');assert.deepEqual(c.history[0].changes,['Имя ПК — Лаборатория → Новый','ОЗУ, GiB — 8 → 16']);
  assert.throws(()=>update(c,d,1));
});
test('placeholder, same name, duplicate and conflicting UUID never silently merge',()=>{
  const a=update(null,pc(),1),d=pc(2);
  assert.ok(match([a,a],d).ask);
  d.system.uuid='00000000-0000-0000-0000-000000000000';
  assert.ok(match([a],d).ask);
  d.system.uuid='68476b66-38fe-44bd-bc33-b7dc005c2517';
  assert.ok(match([a],d).ask);
  d.system.computerName='Другой';
  assert.deepEqual(match([a],d),{ask:false});
});
test('partial scan keeps dated values and original full report; unknown is distinct from missing',()=>{
  const a=update(null,pc(),1),d=pc(2);
  d.mode='fast';delete d.installedSoftware;d.ram={unavailable:true};
  const b=update(a,d,1);assert.equal(b.reportAt,a.last);
  assert.equal(b.values['ОЗУ, GiB'],'8');assert.equal(b.dates.FortiClient,a.last);
  assert.equal(fields(d).FortiClient,undefined);assert.equal(a.values.FortiClient,'не найдено в реестре');
  assert.equal(a.values['Kaspersky Endpoint Security'],'KES 12.8');
});
test('encrypted round trip, wrong password, interrupted update, reconnect, removal',async()=>{
  let live,tmp,damage=false;
  async function io(op,id,pos,bytes){
    if(op==='L'){const bits=new Uint8Array(32);if(live)bits[0]=2;return bits;}
    if(op==='R'||op==='V'){
      const buf=op==='R'?live:tmp;
      const out=new Uint8Array(4+Math.min(buf.length-pos,47));new DataView(out.buffer).setUint32(0,buf.length,true);
      out.set(buf.slice(pos,pos+47),4);if(op==='V'&&damage)out[4]^=1;return out;
    }
    if(op==='B'||op==='U')tmp=new Uint8Array(pos);
    if(op==='W')tmp.set(bytes,pos);
    if(op==='C')live=tmp;
    if(op==='X')live=null;
  }
  const load=p=>new Store(io,b=>b.length).load(p);
  const a=await load('passphrase'),r=update(null,pc(),a.free());
  await a.save(r,pc());
  assert.equal(Buffer.from(live).includes(Buffer.from('Лаборатория')),false);
  await assert.rejects(load('wrong'));
  damage=true;await assert.rejects(a.save(update(r,pc(2),1),pc(2)));
  const b=await load('passphrase');assert.deepEqual(await b.body(1),pc());
  live[live.length-1]^=1;await assert.rejects(b.body(1));
  await b.remove(1);assert.equal(live,null);
});
test('KES comparison uses numeric components and excludes unknown versions',()=>{
  const {versionCheck}=require('../web/archive.js');
  assert.equal(versionCheck('12.10.1','12.9'),'соответствует');
  assert.equal(versionCheck('12.8','12.8.0.1'),'ниже минимума');
  assert.equal(versionCheck(undefined,'12.8'),'не определено');
  assert.equal(versionCheck('12.8',''),'');
});
test('short code counts characters, keeps leading zeroes, binds to board, no creation in legacy mode',async()=>{
  const io=async op=>new Uint8Array(32).fill(op==='K'?27:0);
  for(const pin of ['000012','яZ1!а2','😃12345']){
    const s=await new Store(io,()=>0).load(pin,true);
    assert.ok(s.key);
  }
  for(const pin of ['12345','1234567'])await assert.rejects(new Store(io,()=>0).load(pin,true));
  const s=new Store(io,()=>0);s.legacyOnly=true;
  await assert.rejects(s.load('password123'));
});
