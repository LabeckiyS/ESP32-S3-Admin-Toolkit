'use strict';
// One authenticated, encrypted summary followed by one encrypted technical report.
// Only summaries need to cross BLE while opening the list.
const Archive = (() => {
  const enc = new TextEncoder(), dec = new TextDecoder('utf-8',{fatal:true});
  const join = (...parts) => {
    const out=new Uint8Array(parts.reduce((n,p)=>n+p.length,0));
    let offset=0;
    for(const p of parts){out.set(p,offset); offset+=p.length;}
    return out;
  };
  const same=(a,b)=>a.length===b.length && a.every((v,i)=>v===b[i]);
  const random=n=>crypto.getRandomValues(new Uint8Array(n));
  const fail=msg=>{throw new Error(msg);};
  async function keyFor(pass,salt){
    const material=await crypto.subtle.importKey('raw',enc.encode(pass),'PBKDF2',false,['deriveKey']);
    return crypto.subtle.deriveKey({name:'PBKDF2',salt,iterations:600000,hash:'SHA-256'},material,
      {name:'AES-GCM',length:256},false,['encrypt','decrypt']);
  }
  async function compress(bytes,unpack=false){
    const stream=new Blob([bytes]).stream().pipeThrough(unpack?new DecompressionStream('gzip'):new CompressionStream('gzip'));
    const reader=stream.getReader(), chunks=[];
    let size=0;
    for(;;){
      const {done,value}=await reader.read();
      if(done) return join(...chunks);
      if((size+=value.length)>131072){await reader.cancel(); fail('Слишком большой паспорт');}
      chunks.push(value);
    }
  }
  async function seal(key,tag,value){
    const iv=random(12);
    const data=await compress(enc.encode(JSON.stringify(value)));
    return join(iv,new Uint8Array(await crypto.subtle.encrypt({name:'AES-GCM',iv,additionalData:enc.encode(tag)},key,data)));
  }
  async function open(key,tag,bytes){
    try {
      const data=await crypto.subtle.decrypt({name:'AES-GCM',iv:bytes.slice(0,12),additionalData:enc.encode(tag)},key,bytes.slice(12));
      return JSON.parse(dec.decode(await compress(data,true)));
    } catch {fail('Неверный пароль архива или повреждён паспорт № '+tag.split('/')[1]);}
  }
  class Store {
    constructor(exchange,checksum){
      this.call=exchange; this.crc=checksum; this.records=new Map();
    }
    async read(id,header=false,op='R'){
      let data,cut=0;
      for(let at=0; ;){
        const block=await this.call(op,id,at);
        if(block.length<5)fail('Неполный ответ карты');
        const size=new DataView(block.buffer,block.byteOffset).getUint32(0,true);
        if(size<74||size>98304||at+block.length-4>size)fail('Неверная длина файла');
        if(!data)data=new Uint8Array(size);
        if(size!==data.length)fail('Файл изменился');
        data.set(block.subarray(4),at); at+=block.length-4;
        if(header && at>=18){
          cut=18+data[16]+256*data[17];
          if(cut<46||cut+28>size)fail('Ошибка заголовка архива');
          if(at>=cut)return data.slice(0,cut);
        }
        if(at===size)return data;
      }
    }
    async load(pass,shortCode=false){
      const bits=await this.call('L',0,0);
      if(bits.length!==32&&bits.length!==34)fail('Не удалось получить список');
      this.chunk=bits.length===34?Math.min(440,Math.max(13,bits[32]+256*bits[33]-10)):160;
      const empty=!bits.slice(0,32).some(Boolean);
      if(shortCode && !this.key){
        if(Array.from(pass).length!==6)fail('Введи ровно 6 символов');
        const factor=await this.call('K',0,empty?1:0);
        if(factor.length!==32)fail('Не удалось получить ключ платы');
        pass='ATK2/'+Array.from(factor,x=>x.toString(16).padStart(2,'0')).join('')+'/'+pass;
        factor.fill(0);
      }else if(!this.key && empty && !shortCode && this.legacyOnly){
        fail('Архив пуст. Сними отметку старого пароля и задай код из 6 символов.');
      }
      const list=new Map();
      for(let id=1;id<=255;id++){
        if(!(bits[id>>3]&(1<<(id%8))))continue;
        const h=await this.read(id,true);
        if(!this.key){this.salt=h.slice(0,16);this.key=await keyFor(pass,this.salt);}
        if(!same(this.salt,h.slice(0,16)))fail('На карте несколько разных архивов');
        const row=await open(this.key,'v1/'+id+'/info',h.slice(18));
        if(row.id!==id)fail('Неверный номер карточки');
        list.set(id,{row,h});
      }
      if(!this.key){this.salt=random(16);this.key=await keyFor(pass,this.salt);}
      this.records=list;
      return this;
    }
    async body(id){
      const rec=this.records.get(id), file=await this.read(id);
      if(!same(rec.h,file.slice(0,rec.h.length)))fail('Обнови список архива');
      return open(this.key,'v1/'+id+'/'+rec.row.reportAt,file.slice(rec.h.length));
    }
    free(){
      for(let id=1;id<=255;id++)if(!this.records.has(id))return id;
      fail('Заняты все 255 карточек');
    }
    async save(row,data){
      const id=row.id, old=this.records.get(id);
      if(old && !same(old.h,await this.read(id,true)))fail('Обнови список архива');
      const info=await seal(this.key,'v1/'+id+'/info',row);
      const h=join(this.salt,Uint8Array.of(info.length&255,info.length>>8),info);
      const bytes=join(h,await seal(this.key,'v1/'+id+'/'+row.reportAt,data));
      if(info.length>65535 || bytes.length>98304)fail('Превышен лимит 96 КиБ. Паспорт не заменён');
      await this.call(old?'U':'B',id,bytes.length);
      for(let pos=0;pos<bytes.length;pos+=this.chunk)await this.call('W',id,pos,bytes.slice(pos,pos+this.chunk));
      if(!same(bytes,await this.read(id,false,'V')))fail('Сверка записи не прошла');
      await this.call('C',id,this.crc(bytes));
      this.records.set(id,{row,h});
    }
    async remove(id){
      if(!same(this.records.get(id).h,await this.read(id,true)))fail('Обнови список архива');
      await this.call('X',id,0); this.records.delete(id);
    }
  }
  const arr=x=>Array.isArray(x)?x.filter(v=>v!=null):x&&!x.unavailable?[x]:[];
  const valid=s=>typeof s==='string' && !/^(?:unknown|default string|system serial number|to be filled.*|none|n\/a|0+|f+|не определено|123456789)$/i.test(s.trim())?s.trim().toUpperCase():'';
  function identity(d){
    const s=d.system||{},u=valid(s.uuid);
    return {
      uuid:/^[A-F0-9]{8}(-[A-F0-9]{4}){3}-[A-F0-9]{12}$/.test(u)&&!/^([0-9A-F])\1+$|^03000200040005000006000700080009|^00020003000400050006000700080009|^FFFFFFFF|^12345678/.test(u.replaceAll('-',''))?u:'',
      board:valid(s.mainboard?.serialNumber),bios:valid(s.bios?.serialNumber),
      mac:arr(d.network?.adapters).filter(x=>x.HardwareInterface===true).map(x=>valid(x.MacAddress)).filter(Boolean)
    };
  }
  function match(rows,d){
    const k=identity(d), keys=['uuid','board','bios'];
    const strong=rows.filter(r=>keys.some(n=>k[n]&&k[n]===r.keys[n]));
    const weak=rows.filter(r=>valid(r.name)===valid(d.system.computerName)||k.mac.some(m=>r.keys.mac.includes(m)));
    if(strong.length===1){
      const r=strong[0];
      if(!keys.some(n=>k[n]&&r.keys[n]&&k[n]!==r.keys[n]) &&
         (k.uuid===r.keys.uuid && k.uuid || (k.board && k.bios && k.board!==k.bios && k.board===r.keys.board && k.bios===r.keys.bios)) &&
         !weak.some(x=>x!==r))return {row:r};
    }
    return {ask:!!(strong.length||weak.length||!k.uuid)};
  }
  const yes=v=>v===true||v===1?'да':v===false||v===0?'нет':null;
  const names=(list,fn)=>arr(list).map(fn).filter(x=>typeof x==='string'&&x.trim()).map(x=>x.trim()).sort().join(', ');
  function fields(d){
    const s=d.system||{},sw=d.installedSoftware?.products,sec=d.security||{},a=d.localAccess?.currentSession;
    const ram=arr(d.ram),fire=arr(sec.firewall);
    const product=k=>Array.isArray(sw?.[k])?(names(sw[k],x=>[x.DisplayName,x.DisplayVersion].filter(Boolean).join(' '))||'не найдено в реестре'):null;
    const kas=arr(sec.antivirusProducts).find(x=>/kaspersky|касперск/i.test(x.displayName));
    const result={
      'Имя ПК':s.computerName,'Windows':s.os?.caption,'Сборка':s.os?.build,
      'В домене':yes(s.machine?.domainJoined),'Плата':s.mainboard?.product,'BIOS':s.bios?.version,
      'Процессор':names(d.cpu,x=>x.Name),'ОЗУ, GiB':ram.length&&ram.every(x=>x.CapacityBytes>0)?String(ram.reduce((n,x)=>n+Number(x.CapacityBytes),0)/1073741824):null,
      'Модули':names(ram,x=>x.CapacityBytes?[x.DeviceLocator,x.MemoryType,x.PartNumber].filter(Boolean).join(' '):''),
      'Накопители':names(d.disks,x=>x.Model && x.Model+(x.SizeBytes?' '+Math.round(x.SizeBytes/1e9)+' GB':'')),
      'Видео':names(d.gpu,x=>x.Name),'Мониторы':names(d.monitors,x=>x.Name),
      'Сеть':names(arr(d.network?.adapters).filter(x=>x.HardwareInterface===true),x=>x.InterfaceDescription),
      'Принтеры':names(d.printers,x=>x.Name),'FortiClient':product('forti'),'Kaspersky Endpoint Security':product('kes'),
      'Версия KES':sw?.kes?.length===1?sw.kes[0].DisplayVersion:null,'Агент KSC':product('ksc'),'1С':product('oneC'),
      'Антивирусы в WSC':names(sec.antivirusProducts,x=>x.displayName),
      'Kaspersky по WSC':['включён','выключен','приостановлен','истёк срок'][kas?.wscState],
      'Базы Kaspersky':['устарели','актуальны'][kas?.signature],
      'Defender в реальном времени':yes(sec.defender?.RealTimeProtectionEnabled),
      'Брандмауэр':names(fire,x=>x.Name&&yes(x.Enabled)?x.Name+' '+yes(x.Enabled):''),
      'Пользователь':a?.account,'Права администратора с UAC':yes(a?.adminWithUac),
      'Процесс повышен':yes(a?.elevated),'IPv4':names(d.network?.ipConfig,x=>arr(x.ipv4).join(', '))
    };
    return Object.fromEntries(Object.entries(result).filter(([,v])=>v!=null&&v!=='').map(([k,v])=>[k,String(v)]));
  }
  function update(old,d,id){
    const at=d.collectedAt;
    if(!d.system?.computerName||!Number.isFinite(Date.parse(at)))fail('Нет имени или даты проверки');
    if(old && Date.parse(at)<=Date.parse(old.last))fail('Эта проверка уже сохранена или старше карточки');
    const fresh=fields(d), previous=old?.values||{}, values={...previous,...fresh};
    const changes=[];
    for(const [k,v] of Object.entries(fresh)){
      if(['IPv4','Пользователь','Процесс повышен','Права администратора с UAC'].includes(k))continue;
      if(previous[k] && previous[k]!==v)changes.push(k+' — '+previous[k]+' → '+v);
    }
    const keys=identity(d);
    for(const k of ['uuid','board','bios'])if(!keys[k])keys[k]=old?.keys[k]||'';
    if(!keys.mac.length)keys.mac=old?.keys.mac||[];
    const history=old?.history?.slice()||[];
    if(changes.length)history.unshift({at,changes});
    const keep=old?.full && d.mode==='fast';
    const dates={...old?.dates};
    if(fresh['Kaspersky Endpoint Security']&&!fresh['Версия KES'])delete values['Версия KES'];
    for(const k in fresh)dates[k]=at;
    // Do not attribute a previous user's privileges to a new session.
    if(fresh['Пользователь']!==previous['Пользователь'] && fresh['Пользователь']){
      for(const k of ['Права администратора с UAC','Процесс повышен'])if(!fresh[k])delete values[k];
    }
    return {id,keys,name:d.system.computerName,first:old?.first||at,last:at,count:(old?.count||0)+1,
      manual:old?.manual||{},values,dates,history:history.slice(0,30),dropped:(old?.dropped||0)+Math.max(0,history.length-30),
      status:!old?'Новый ПК':changes.length?'Изменений · '+changes.length:'Без изменений в проверенных полях',
      full:keep||d.mode==='full',reportAt:keep?old.reportAt:at};
  }
  function versionCheck(actual,minimum){
    if(!/^\d+(?:\.\d+){1,3}$/.test(minimum))return '';
    if(!/^\d+(?:\.\d+){1,3}$/.test(actual))return 'не определено';
    const a=actual.split('.').map(Number),b=minimum.split('.').map(Number);
    for(let i=0;i<4;i++){
      const delta=(a[i]||0)-(b[i]||0);
      if(delta)return delta<0?'ниже минимума':'соответствует';
    }
    return 'соответствует';
  }
  return {Store,match,update,fields,versionCheck};
})();
if(typeof module!=='undefined')module.exports=Archive;
