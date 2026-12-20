import shutil
from playwright.sync_api import sync_playwright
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
 window.mock={getCharacteristic:async()=>({
 writeValueWithResponse:async p=>{
 const op=String.fromCharCode(p[0]),id=p[2],arg=new DataView(p.buffer).getUint32(3,true);
 let body=new Uint8Array();
 if(op==='L'){body=new Uint8Array(32);if(files[1])body[0]=2}
 if(op==='W')tmp.set(p.slice(7),arg);
 if(['B','U'].includes(op))tmp=new Uint8Array(arg);
 if(op==='R'||op==='V'){
 let buf=op==='V'?tmp:files[id];body=new Uint8Array(4+Math.min(buf.length-arg,480));
 new DataView(body.buffer).setUint32(0,buf.length,true);body.set(buf.slice(arg,arg+480),4)}
 if(op==='C')files[id]=tmp;
 if(op==='X')delete files[id];
 ans=new DataView(Uint8Array.from([p[1],0,...body]).buffer)
 },readValue:async()=>ans})};
 shelf.connect(mock,'phone');
 window.testPC=n=>shelf.received({mode:'full',schemaVersion:2,collectedAt:new Date(1760000000000+10000*n).toISOString(),system:{computerName:'Лаборатория',uuid:'68476b66-38fe-44bd-bc33-b7dc005c2516'},ram:[{CapacityBytes:n*8*2**30}]},true)
 }""")
 page.click('#tab-archive')
 page.fill('#pass','password-123')
 page.click('#unlock');page.wait_for_selector('#shelf')
 for n in [1,2]:
  page.evaluate(f'testPC({n})')
  page.wait_for_function("document.getElementById('vault-msg').textContent.startsWith('Сохранено')")
  page.click('#pc-list button');page.wait_for_selector('#pc-view')
  print(page.input_value('#pc-info')[:170], page.inner_text('#pc-count'))
  if n==1:
   page.click('#pc-view summary >> nth=0');page.fill('#meta2','Весовая');page.click('#edit')
   page.wait_for_function("document.getElementById('vault-msg').textContent.includes('обновлена')")
   page.evaluate("shelf.disconnect();shelf.connect(mock,'phone');shelf.ready()")
   page.wait_for_selector('#shelf')
 assert 'Весовая' in page.input_value('#pc-info') and '8 → 16' in page.text_content('#changes')
 assert page.evaluate('document.documentElement.scrollWidth')==360
 page.click('#remove-pc')
 page.wait_for_function("document.getElementById('pc-count').textContent.endsWith('из 0')")
 print("UI OK")
 b.close()
