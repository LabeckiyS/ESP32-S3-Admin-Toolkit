'use strict';
const shelf=(()=>{
  let service, shared, deviceId, store, savedKey, candidate, selected, busy=false, seq=0, session=0, lastSaved;
  const manual=['ID наблюдения','Инвентарный номер','Рабочее место','ФИО сотрудника','Должность','Корпоративная почта','Активация Windows','Примечания'];
  const date=t=>new Date(t).toLocaleString('ru-RU');
  const msg=t=>{ $('vault-msg').textContent=t; $('archive-note').textContent=t; };
  const error=t=>{throw new Error(t);};
  manual.forEach((name,i)=>{
    const label=document.createElement('label'), input=document.createElement('input');
    label.textContent=name;input.id='meta'+i;input.maxLength=i===7?400:90;
    label.append(input);$('manual').append(label);
  });
  try{$('kes-min').value=localStorage.getItem('atk.kes')||'';}catch{}
  $('kes-min').onchange=()=>{
    const min=$('kes-min').value.trim();
    if(min&&!Archive.versionCheck('1.0',min)){msg('Укажи от двух до четырёх чисел через точку');return;}
    try{localStorage.setItem('atk.kes',min);}catch{}
    list();if(selected)view(selected.r,selected.d);
  };
  const rows=()=>Array.from(store.records.values(),v=>v.row).sort((a,b)=>Date.parse(b.last)-Date.parse(a.last));
  function updateCount(){
    const field=$('pass'),legacy=$('legacy-pass').checked;
    field.placeholder=legacy?'Прежний пароль':'6 символов';
    $('pass-count').textContent=legacy?'Только для существующих паспортов':Array.from(field.value).length+' из 6';
  }
  $('pass').oninput=()=>{
    const field=$('pass');
    if(!$('legacy-pass').checked && Array.from(field.value).length>6){
      field.value=Array.from(field.value).slice(0,6).join('');
      msg('Введены первые 6 символов. Для старого архива выбери прежний пароль.');
    }
    updateCount();
  };
  $('legacy-pass').onchange=()=>{$('pass').value='';updateCount();};
  $('pass').onkeydown=e=>{if(e.key==='Enter')$('unlock').click();};
  updateCount();
  function sharedChannel(sender,receiver){
    return {
      release:()=>sender.writeValueWithResponse(Uint8Array.of(0xa5)),
      async writeValueWithResponse(p){
        const bytes=new Uint8Array(p.length+1);bytes[0]=0xa5;bytes.set(p,1);
        await sender.writeValueWithResponse(bytes);
      },
      async readValue(){
        const v=await receiver.readValue();
        if(!v.byteLength||v.getUint8(0)!==0xa5)return new DataView(new ArrayBuffer(0));
        return new DataView(v.buffer,v.byteOffset+1,v.byteLength-1);
      }
    };
  }
  function exchange(channel,ticket){
    return async(op,id,arg,data=new Uint8Array())=>{
      const check=()=>{if(ticket!==session||!service)error('Подключение прервано');};
      check();
      const p=new Uint8Array(7+data.length);
      seq=seq%250+1;p.set([op.charCodeAt(0),seq,id]);p.set(data,7);
      new DataView(p.buffer).setUint32(3,arg,true);
      await channel.writeValueWithResponse(p);
      const until=Date.now()+6500;
      while(Date.now()<until){
        check();
        const v=await channel.readValue();
        check();
        if(v.byteLength>=2&&v.getUint8(0)===seq){
          const status=v.getUint8(1);
          if(status)error(['','Карта не готова. Проверь SD на дисплее.','Ошибка чтения или записи microSD','Данные изменились. Открой архив заново.','Ключ на плате не найден. Для архива 0.10.0 выбери старый пароль.'][status]||'Ошибка карты');
          return new Uint8Array(v.buffer,v.byteOffset+2,v.byteLength-2).slice();
        }
        await new Promise(resolve=>setTimeout(resolve,35));
      }
      error('Нет ответа от карты. Переподключи плату.');
    };
  }
  async function run(fn){
    if(busy)return;
    const t=session; busy=true;
    for(const id of ['unlock','archive-save','lock','edit','remove-pc','run','get'])$(id).disabled=true;
    try{await fn(t);}
    catch(e){if(t===session)msg(e.message);}
    finally{
      if(t===session&&shared)await shared.release().catch(()=>{});
      busy=false;
      for(const id of ['unlock','archive-save','lock','edit','remove-pc'])$(id).disabled=false;
      ui();
    }
  }
  function clearView(){
    selected=null;$('pc-view').hidden=true;
    $('pc-info').value=$('full-text').value=$('changes').textContent=$('pc-title').textContent='';
    manual.forEach((_,i)=>$('meta'+i).value='');
  }
  function close(forget){
    session++;store=null;clearView();
    if(forget)savedKey=null;
    $('pc-list').replaceChildren();$('pass').value=$('find-pc').value='';
    updateCount();$('gate').hidden=false;$('shelf').hidden=$('lock').hidden=true;
    msg('Архив закрыт');
  }
  function list(){
    const all=rows(), q=$('find-pc').value.trim().toLowerCase(), f=$('filter-pc').value;
    $('pc-list').replaceChildren();
    let count=0;
    for(const r of all){
      if(![r.name,r.id,...Object.values(r.manual)].join(' ').toLowerCase().includes(q))continue;
      const v=r.values, now=k=>r.dates[k]===r.last?v[k]:undefined;
      const flags={version:Archive.versionCheck(now('Версия KES'),$('kes-min').value.trim())==='ниже минимума',forti:now('FortiClient')==='не найдено в реестре',kes:now('Kaspersky Endpoint Security')==='не найдено в реестре',
        bases:now('Базы Kaspersky')==='устарели',admin:now('Права администратора с UAC')==='да',
        fw:/ нет/.test(now('Брандмауэр')||''),unknown:['FortiClient','Kaspersky Endpoint Security','Права администратора с UAC','Брандмауэр'].some(k=>!now(k))};
      if(f&&!flags[f])continue;
      count++;
      const b=document.createElement('button');b.className='secondary';
      b.textContent='#'+r.id+'  '+r.name+'  '+(r.manual['Рабочее место']||'')+'\n'+date(r.last)+' · '+r.status;
      b.onclick=()=>run(async t=>{
        msg('Читаю паспорт…');
        const d=await store.body(r.id);
        if(t===session){view(r,d);msg('Паспорт открыт');}
      });
      $('pc-list').append(b);
    }
    $('pc-count').textContent='Показано '+count+' из '+all.length;
  }
  function view(r,d){
    selected={r,d};
    $('pc-view').hidden=false;$('pc-title').textContent='#'+r.id+' · '+r.name;
    manual.forEach((k,i)=>$('meta'+i).value=r.manual[k]||'');
    const info=['Проверок — '+r.count,'Первая — '+date(r.first),'Последняя — '+date(r.last),r.status,''];
    for(const [k,v] of Object.entries(r.manual))if(v)info.push(k+' — '+v);
    for(const [k,v] of Object.entries(r.values))info.push(k+' — '+v+(r.dates[k]!==r.last?' (ранее, '+date(r.dates[k])+')':''));
    for(const k of ['FortiClient','Kaspersky Endpoint Security','Базы Kaspersky','1С','Права администратора с UAC','Брандмауэр','Активация Windows','Корпоративная почта'])
      if(!r.values[k]&&!r.manual[k])info.push(k+' — не определено');
    const minimum=$('kes-min').value.trim();
    if(minimum)info.push('KES, минимум '+minimum+' — '+Archive.versionCheck(r.dates['Версия KES']===r.last?r.values['Версия KES']:null,minimum));
    $('pc-info').value=info.join('\n');
    $('changes').textContent=(r.history.map(h=>date(h.at)+'\n'+h.changes.join('\n')).join('\n\n')||'Изменений не зафиксировано')+(r.dropped?'\nСтарых записей исключено — '+r.dropped:'');
    $('full-text').value=(r.reportAt!==r.last?'Сохранён полный отчёт от '+date(r.reportAt)+'. Свежие данные выше.\n\n':'')+formatTechnicalReport(d);
    $('pc-view').scrollIntoView({block:'start'});
  }
  async function unlock(t){
    if(!service)error('Подключи плату с прошивкой 0.10.1');
    const legacy=$('legacy-pass').checked,pass=$('pass').value;
    if(!shared&&!legacy)error('Для кода из 6 символов обнови прошивку ESP32 до 0.10.1 через USB.');
    if(!savedKey&&!legacy&&Array.from(pass).length!==6)error('Введи ровно 6 символов. Можно только цифры.');
    if(!savedKey&&legacy&&pass.length<10)error('Введи прежний пароль целиком');
    msg('Читаю список паспортов…');
    let channel=shared;
    if(!channel){
      try{channel=await service.getCharacteristic('6e400004-b5a3-f393-e0a9-e50e24dcca9e');}
      catch{error('Телефон не видит канал архива. Обнови плату до 0.10.1 и заново открой панель.');}
    }
    const s=new Archive.Store(exchange(channel,t),crc32);
    if(savedKey)Object.assign(s,savedKey);
    s.legacyOnly=legacy;
    await s.load(pass,!legacy);
    $('pass').value='';updateCount();
    if(t!==session)return;
    if(!savedKey && !s.records.size && !confirm('Паспортов нет. Создать архив с этим кодом при первой записи?')){msg('Создание отменено');return;}
    savedKey={key:s.key,salt:s.salt};store=s;
    $('gate').hidden=true;$('lock').hidden=$('shelf').hidden=false;
    list();msg('Архив открыт');
  }
  async function save(t,automatic){
    const d=candidate;
    if(!d)return;
    if(!store){selectTab('archive');msg('Открой архив и нажми «Сохранить текущий отчёт».');$('pending-save').hidden=false;return;}
    const result=Archive.match(rows(),d);
    let old=result.row;
    if(result.ask){
      if(automatic){msg('Проверь совпадение вручную. Нажми «Сохранить в архив».');return;}
      const answer=prompt('UUID отсутствует или совпадение неоднозначно. Введи номер карточки для обновления или 0 для новой.\n'+rows().map(x=>x.id+' — '+x.name).join('\n'));
      if(answer===null||!answer.trim())return;
      if(answer.trim()!=='0'){
        old=store.records.get(Number(answer))?.row;
        if(!old)error('Такого номера нет');
        if(!confirm('Обновить '+old.name+' данными '+d.system.computerName+'?'))return;
      }
    }
    const s=store,r=Archive.update(old,d,old?.id||s.free());
    msg('Сохраняю '+r.name+' на microSD. Не отключай плату.');
    const body=r.reportAt===r.last?d:await s.body(r.id);
    await s.save(r,body);
    if(t!==session)return;
    lastSaved=d.collectedAt;list();clearView();reset();
    msg('Сохранено · '+r.name+' · '+r.status);
  }
  function reset(){
    candidate=null;$('archive-save').hidden=$('pending-save').hidden=true;$('archive-note').textContent='';
  }
  $('tab-archive').onclick=()=>selectTab('archive');
  $('lock').onclick=()=>close(true);
  $('unlock').onclick=()=>run(unlock);
  $('archive-save').onclick=$('pending-save').onclick=()=>run(t=>save(t,false));
  $('filter-pc').onchange=$('find-pc').oninput=list;
  $('edit').onclick=()=>run(async t=>{
    const {r,d}=selected;
    const next={...r,manual:Object.fromEntries(manual.map((k,i)=>[k,$('meta'+i).value.trim()]))};
    msg('Идёт запись карточки…');await store.save(next,d);
    if(t===session){view(next,d);list();msg('Карточка обновлена');}
  });
  $('remove-pc').onclick=()=>run(async t=>{
    const {r}=selected;
    if(!confirm('Удалить паспорт и историю '+r.name+' с карты?'))return;
    await store.remove(r.id);
    if(t===session){clearView();list();msg('Паспорт удалён');}
  });
  for(const [button,field] of [['copy-inv','pc-info'],['copy-full','full-text']]){
    $(button).onclick=async()=>{
      try{await navigator.clipboard.writeText($(field).value);$(button).textContent='Скопировано';}
      catch{$(field).select();msg('Скопируй выделенный текст');}
    };
  }
  return {reset,
    connect(s,id,sender,receiver){
      shared=sender&&receiver?sharedChannel(sender,receiver):null;
      if(deviceId!==id)savedKey=null;
      deviceId=id;service=s;
    },
    ready(){if(savedKey&&!store&&!busy)run(unlock);else if(!store&&!busy)msg(shared?'Введи код архива':'Для нового архива обнови прошивку до 0.10.1');},
    disconnect(){shared=null;service=null;close(false);reset();},
    received(d,fresh){
      if(!service||d.collectedAt===lastSaved)return;
      candidate=d;$('archive-save').hidden=false;
      if(fresh&&store&&$('auto-save').checked)run(t=>save(t,true));
    }};
})();
