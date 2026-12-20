#pragma once
// Private GATT mailbox. Only the loop accesses FAT, never the BLE callback.
// Each request: op, nonce, slot, little endian uint32 argument, optional bytes.
// Response: nonce, status, optional bytes. The browser verifies the staged file.
namespace vault {
constexpr size_t limit = 98304;
constexpr char folder[] = "/ATK10";
NimBLECharacteristic *channel = nullptr;
struct Packet { uint32_t epoch; uint16_t size, mtu; uint8_t bytes[512]; };
QueueHandle_t inbox = nullptr;
uint8_t pending = 0;
uint32_t expected = 0, offset = 0, epoch = 0;
uint32_t crc = 0xffffffffU;
bool initialized = false;

bool allowed(NimBLEConnInfo &i) {
  return bleConnected && !resetPending && i.getConnHandle()==activeHandle &&
         i.isEncrypted() && i.isAuthenticated() && sameOwner(i.getIdAddress());
}
class Mailbox : public NimBLECharacteristicCallbacks {
  void onRead(NimBLECharacteristic *c, NimBLEConnInfo &i) override {
    if (!allowed(i)) c->setValue("");
  }
  void onWrite(NimBLECharacteristic *c, NimBLEConnInfo &i) override {
    auto v = c->getValue();
    c->setValue("");
    if (!allowed(i) || !inbox || v.size()<7 || v.size()>512) return;
    Packet p{};
    p.epoch=connectionNumber;
    p.size=v.size();
    p.mtu=i.getMTU();
    memcpy(p.bytes,v.data(),p.size);
    xQueueSend(inbox,&p,0);
  }
};
void setupChannel(NimBLEService *svc) {
  inbox=xQueueCreate(1,sizeof(Packet));
  channel=svc->createCharacteristic("6e400004-b5a3-f393-e0a9-e50e24dcca9e",
    NIMBLE_PROPERTY::READ | NIMBLE_PROPERTY::READ_ENC | NIMBLE_PROPERTY::READ_AUTHEN |
    NIMBLE_PROPERTY::WRITE | NIMBLE_PROPERTY::WRITE_ENC | NIMBLE_PROPERTY::WRITE_AUTHEN,512);
  channel->setCallbacks(new Mailbox());
}
String path(uint8_t id, const char* ext) {
  char name[32];
  snprintf(name,sizeof(name),"/ATK10/P%03u.%s",unsigned(id),ext);
  return String(name);
}
// Recover the last committed passport when power failed between renames.
bool recover(uint8_t id) {
  String live=path(id,"ATK"), old=path(id,"BAK");
  if (!SD_MMC.exists(old)) return true;
  return SD_MMC.exists(live) ? SD_MMC.remove(old) : SD_MMC.rename(old,live);
}
int process(const Packet& p,uint8_t *out) {
  if (card::state.load()!=card::Ready) return -1;
  if (!initialized) {
    if (!SD_MMC.exists(folder) && !SD_MMC.mkdir(folder)) return -2;
    initialized=true;
  }
  const char op=p.bytes[0];
  const uint8_t id=p.bytes[2];
  uint32_t arg;
  memcpy(&arg,p.bytes+3,4);
  if (op=='L') {
    File dir=SD_MMC.open(folder);
    if (!dir || !dir.isDirectory()) return -2;
    memset(out,0,32);
    while (File f=dir.openNextFile()) {
      unsigned n=0;
      const String name=f.name();
      if (sscanf(name.c_str(),"P%3u.",&n)==1 && n>0 && n<=255 &&
          (name==path(n,"ATK").substring(7) || name==path(n,"BAK").substring(7)))
        out[n/8]|=1U<<(n%8);
    }
    memcpy(out+32,&p.mtu,2);
    return 34;
  }
  if (!id) return -2;
  const String live=path(id,"ATK"), tmp=path(id,"TMP"), old=path(id,"BAK");
  if (op=='R' || op=='V') {
    if (arg>=limit || (op=='V' && pending!=id)) return -2;
    if (arg==0 && !recover(id)) return -2;
    File f=SD_MMC.open(op=='R'?live:tmp,FILE_READ);
    if (!f || f.size()>limit || arg>=f.size() || !f.seek(arg)) return -2;
    uint32_t size=f.size();
    memcpy(out,&size,4);
    size_t take=std::min(std::min(size_t(480),size_t(std::max(23,int(p.mtu))-8)),size_t(size-arg));
    return f.read(out+4,take)==take ? int(4+take) : -2;
  }
  if (op=='B' || op=='U' || op=='X') {
    pending=0;
    if (!recover(id) || SD_MMC.exists(live)!=(op!='B')) return -3;
    if (op=='X') return SD_MMC.remove(live)?0:-2;
    if (arg<48 || arg>limit) return -2;
    File f=SD_MMC.open(tmp,FILE_WRITE);
    if (!f || f.size()) return -2;
    pending=id; expected=arg; offset=0; crc=0xffffffffU;
    return 0;
  }
  if (pending!=id) return -3;
  if (op=='W' && arg==offset && p.size>7 && offset+p.size-7<=expected) {
    File f=SD_MMC.open(tmp,FILE_APPEND);
    size_t n=p.size-7;
    if (!f || f.size()!=offset || f.write(p.bytes+7,n)!=n) return -2;
    crc=crcUpdate(crc,p.bytes+7,n);
    offset+=n;
    return 0;
  }
  if (op!='C' || offset!=expected || arg!=(crc^0xffffffffU)) return -3;
  pending=0;
  if (SD_MMC.exists(live) && !SD_MMC.rename(live,old)) return -2;
  if (!SD_MMC.rename(tmp,live)) { recover(id); return -2; }
  if (SD_MMC.exists(old)) SD_MMC.remove(old);
  return 0;
}
void poll() {
  if (epoch!=connectionNumber) { pending=0; epoch=connectionNumber; }
  static Packet p;
  static uint8_t reply[512];
  if (!inbox || !xQueueReceive(inbox,&p,0) || !bleConnected || p.epoch!=epoch || resetPending) return;
  int n=process(p,reply+2);
  reply[0]=p.bytes[1]; reply[1]=n<0 ? -n : 0;
  if (bleConnected && connectionNumber==epoch && !resetPending)
    channel->setValue(reply,2+(n<0?0:n));
}
}
