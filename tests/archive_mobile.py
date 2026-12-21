import shutil
from playwright.sync_api import sync_playwright,expect
from http.server import ThreadingHTTPServer,SimpleHTTPRequestHandler
import threading
class H(SimpleHTTPRequestHandler):
 def log_message(self,*a):pass
server=ThreadingHTTPServer(('127.0.0.1',0),H)
threading.Thread(target=server.serve_forever,daemon=True).start()
with sync_playwright() as p:
 b=p.chromium.launch(executable_path=shutil.which('google-chrome') or shutil.which('chromium'),headless=True)
 page=b.new_page(viewport={'width':360,'height':800})
 page.set_default_timeout(12000)
 page.on('pageerror',lambda e: print('ERROR',e))
 page.on('dialog',lambda a:a.accept())
 page.goto(f'http://127.0.0.1:{server.server_port}/web/')
 page.evaluate("""()=>{
 const files={};let ans,tmp;
 window.mock={
 writeValueWithResponse:async packet=>{
 if(packet[0]!==165)throw Error('wrong archive channel');
 if(packet.length===1)return;
 const p=packet.slice(1);
 const op=String.fromCharCode(p[0]),id=p[2],arg=new DataView(p.buffer).getUint32(3,true);
 let body=new Uint8Array();
 if(op==='K')body=new Uint8Array(32).fill(42);
 if(op==='L'){body=new Uint8Array(32);if(files[1])body[0]=2}
 if(op==='W')tmp.set(p.slice(7),arg);
 if(['B','U'].includes(op))tmp=new Uint8Array(arg);
 if(op==='R'||op==='V'){
 let buf=op==='V'?tmp:files[id];body=new Uint8Array(4+Math.min(buf.length-arg,480));
 new DataView(body.buffer).setUint32(0,buf.length,true);body.set(buf.slice(arg,arg+480),4)}
 if(op==='C')files[id]=tmp;
 if(op==='X')delete files[id];
 ans=new DataView(Uint8Array.from([165,p[1],0,...body]).buffer)
 },readValue:async()=>ans};
 shelf.connect(mock,'phone',mock,mock);
 window.testPC=n=>shelf.received({mode:'full',schemaVersion:2,collectedAt:new Date(1760000000000+10000*n).toISOString(),system:{computerName:'Лаборатория',uuid:'68476b66-38fe-44bd-bc33-b7dc005c2516'},ram:[{CapacityBytes:n*8*2**30}]},true)
 }""")
 page.click('#tab-archive')
 page.fill('#pass','аБ2!99x')
 assert page.input_value('#pass')=='аБ2!99'
 page.fill('#pass','001239')
 page.click('#unlock');page.wait_for_selector('#shelf')
 for n in [1,2]:
  page.evaluate(f'testPC({n})')
  expect(page.locator("#vault-msg")).to_contain_text("Сохранено")
  page.click('#pc-list button');page.wait_for_selector('#pc-view')
  print(page.input_value('#pc-info')[:170], page.inner_text('#pc-count'))
  if n==1:
   page.click('#pc-view summary >> nth=0');page.fill('#meta2','Весовая');page.click('#edit')
   expect(page.locator("#vault-msg")).to_contain_text("обновлена")
   page.evaluate("shelf.disconnect();shelf.connect(mock,'phone',mock,mock);shelf.ready()")
   page.wait_for_selector('#shelf')
 assert 'Весовая' in page.input_value('#pc-info') and '8 → 16' in page.text_content('#changes')
 assert page.evaluate('document.documentElement.scrollWidth')==360
 page.click('#lock')
 page.fill('#pass','001238')
 page.click('#unlock')
 expect(page.locator('#vault-msg')).to_contain_text('Неверный')
 page.fill('#pass','001239')
 page.click('#unlock')
 page.click('#pc-list button')
 page.click('#remove-pc')
 expect(page.locator("#pc-count")).to_contain_text("из 0")
 print("UI OK")
 b.close()
