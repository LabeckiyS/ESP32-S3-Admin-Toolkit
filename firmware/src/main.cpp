/*
 * ESP32-S3 Admin Toolkit, firmware 0.10.1
 * Original implementation. Bonded phone controls BLE input. No background script execution
 * or unattended HID keystrokes. BLE RUN explicitly triggers a read-only PowerShell collector on an unlocked workstation.
 *
 * USB: Arduino TinyUSB CDC (Serial) plus active HID keyboard and mouse.
 * BLE: Nordic-style UART service, RX writes and TX notifications.
 * Storage: single latest report in LittleFS, limited to 64 KiB.
 */
#include <Arduino.h>
#include <USB.h>
#include <USBHIDKeyboard.h>
#include <USBHIDMouse.h>
#include <freertos/FreeRTOS.h>
#include <freertos/queue.h>
#include <NimBLEDevice.h>
#include <Preferences.h>
#include "phone_access.h"
#include "card_check.h"
#include <algorithm>
#include <LittleFS.h>
#include <Adafruit_GFX.h>
#include <Adafruit_ST7735.h>
#include "cyber_star_v8_splash.h"


namespace cfg {
constexpr char kName[] = "AdminToolkit-S3";
constexpr char kService[] = "6E400001-B5A3-F393-E0A9-E50E24DCCA9E";
constexpr char kRx[] = "6E400002-B5A3-F393-E0A9-E50E24DCCA9E";
constexpr char kTx[] = "6E400003-B5A3-F393-E0A9-E50E24DCCA9E";
constexpr char kReport[] = "/report.json";
constexpr char kTemp[] = "/incoming.part";
constexpr size_t kMaxReport = 65536;
constexpr size_t kChunk = 64;         // USB payload bytes per stop-and-wait line
constexpr size_t kBleChunk = 16;      // 1(type)+2(seq)+16(payload) <= ATT MTU 23
constexpr uint32_t kAckTimeout = 1600;
constexpr uint8_t kBleWindow = 4; // Cumulative ACK once per four 16-byte notifications
constexpr uint32_t kBleInterval = 35; // Pace BLE notifications in a window
constexpr uint8_t kMaxRetries = 8;

constexpr int kTftCs = 4, kTftDc = 2, kTftRst = 1;
constexpr int kTftMosi = 3, kTftSclk = 5, kTftBl = 38;
}

Adafruit_ST7735 display(cfg::kTftCs, cfg::kTftDc, cfg::kTftMosi, cfg::kTftSclk, cfg::kTftRst);
USBHIDKeyboard keyboard;
USBHIDMouse mouse;
struct InputPacket { uint8_t size; uint8_t data[20]; };
QueueHandle_t hidQueue = nullptr;
uint8_t utf8Lead = 0;
bool russianContext = false;
NimBLECharacteristic *bleTx = nullptr;
NimBLEAdvertising *advertising = nullptr;
volatile bool bleConnected = false;
volatile bool needAdvertise = false;
volatile uint32_t bleDisconnectedAtMs = 0;
volatile uint8_t bleAdvertiseAttempts = 0;
uint32_t lastAdvertiseAttemptMs = 0;
volatile bool requestGet = false;
volatile bool requestStart = false;
volatile bool requestStop = false;
volatile int32_t ackedSeq = -1;
volatile bool requestCard = false;
volatile bool requestStatus = false;
Preferences phonePrefs;
bool prefsReady = false;
ble_addr_t ownerId{};
bool hasOwner = false;
volatile bool linkOpen = false;
volatile bool resetPending = false;
volatile uint16_t activeHandle = BLE_HS_CONN_HANDLE_NONE;
volatile uint32_t displayCode = 0;

bool sameOwner(const NimBLEAddress& addr) {
  return hasOwner && (ownerId.type & 1) == (addr.getType() & 1) &&
         memcmp(ownerId.val, addr.getVal(), sizeof(ownerId.val)) == 0;
}
volatile uint32_t connectionNumber = 0;
volatile uint32_t requestedConnection = 0;
volatile bool requestRun = false;
volatile bool requestRunFull = false;
volatile bool requestEnglishRequired = false;
bool hidBusy = false;

File upload;
File sendFile;
bool fsReady = false;
bool uploading = false;
size_t expectedSize = 0, receivedSize = 0;
uint32_t expectedCrc = 0, runningCrc = 0xFFFFFFFFU;
uint32_t reportCrc = 0;
size_t reportSize = 0;
uint32_t expectedUploadSeq = 0;
String usbLine;
bool transferActive = false;
bool waitingAck = false;
uint16_t nextBleSeq = 0;
uint16_t pendingSeq = 0;
uint8_t pendingFrame[20];
size_t pendingLen = 0;
uint8_t retries = 0;
uint32_t lastSend = 0;
size_t sendRemaining = 0;
uint8_t windowFrames[cfg::kBleWindow][20]{};
uint8_t windowLens[cfg::kBleWindow]{};
uint8_t windowCount = 0;
uint8_t windowSent = 0;
uint16_t windowLastSeq = 0;
uint32_t lastDraw = 0;
String diagnosticStage = "READY";
#include "generated_collector.h"

uint32_t crcUpdate(uint32_t value, const uint8_t *data, size_t len) {
  for (size_t i = 0; i < len; ++i) {
    value ^= data[i];
    for (int j = 0; j < 8; ++j) value = (value >> 1) ^ ((value & 1U) ? 0xEDB88320U : 0U);
  }
  return value;
}

bool hexNibble(char c, uint8_t &out) {
  if (c >= '0' && c <= '9') out = c - '0';
  else if (c >= 'a' && c <= 'f') out = c - 'a' + 10;
  else if (c >= 'A' && c <= 'F') out = c - 'A' + 10;
  else return false;
  return true;
}

bool parseU32(const String &text, uint32_t &n, int base = 10) {
  if (text.length() == 0 || text.length() > 10) return false;
  char *end = nullptr;
  unsigned long value = strtoul(text.c_str(), &end, base);
  if (*end != '\0' || value > 0xFFFFFFFFUL || text[0] == '-') return false;
  n = static_cast<uint32_t>(value);
  return true;
}

void notifyText(const String &s);
#include "archive.h"
void usbReply(const String &message) { Serial.println(message); }

void closeUpload(bool removePartial) {
  if (upload) upload.close();
  uploading = false;
  if (removePartial && fsReady) LittleFS.remove(cfg::kTemp);
}

void usbCommand(const String &line) {
  if (line == "PING") { usbReply("PONG|0.10.1"); return; }
  if (line == "PAIR|RESET") {
    if (!prefsReady || phonePrefs.putBool("reset", true) != 1) {
      usbReply("ERR|PAIR_STORE"); return;
    }
    resetPending = true;
    bleConnected = false;
    usbReply("OK|PAIR_RESET");
    Serial.flush();
    delay(150);
    ESP.restart();
    return;
  }
  if (line == "SCRIPT") {
    diagnosticStage = "COLLECTOR";
    // Explicitly requested after a BLE RUN; collector payload is build-time pinned.
    for (size_t i = 0; i < sizeof(kCollectorBase64) - 1; i += 128) {
      size_t n = std::min(static_cast<size_t>(128), sizeof(kCollectorBase64) - 1 - i);
      Serial.write(reinterpret_cast<const uint8_t *>(kCollectorBase64 + i), n);
      Serial.print("\n");
      delay(1);
    }
    usbReply("ENDSCRIPT");
    return;
  }
  if (line == "INFO") {
    usbReply(String("INFO|") + (fsReady ? "READY" : "NOFS") + "|" + String(cfg::kMaxReport));
    return;
  }
  if (!fsReady) { usbReply("ERR|NOFS"); return; }
  if (line.startsWith("BEGIN|")) {
    int bar = line.indexOf('|', 6);
    if (bar < 0) { usbReply("ERR|FORMAT"); return; }
    uint32_t len = 0, crc = 0;
    if (!parseU32(line.substring(6, bar), len) ||
        !parseU32(line.substring(bar + 1), crc, 16) ||
        len == 0 || len > cfg::kMaxReport) { usbReply("ERR|SIZE_OR_CRC"); return; }
    closeUpload(true);
    upload = LittleFS.open(cfg::kTemp, FILE_WRITE);
    if (!upload) { usbReply("ERR|STORAGE"); return; }
    expectedSize = len; expectedCrc = crc;
    receivedSize = 0; expectedUploadSeq = 0; runningCrc = 0xFFFFFFFFU;
    uploading = true;
    diagnosticStage = "RECEIVING";
    notifyText("P|RECEIVING");
    usbReply("READY");
    return;
  }
  if (line.startsWith("DATA|")) {
    if (!uploading) { usbReply("ERR|NO_BEGIN"); return; }
    int bar = line.indexOf('|', 5);
    if (bar < 0) { usbReply("ERR|FORMAT"); return; }
    uint32_t seq = 0;
    if (!parseU32(line.substring(5, bar), seq)) { usbReply("ERR|SEQ"); return; }
    if (seq + 1 == expectedUploadSeq) { usbReply("ACK|" + String(seq)); return; }
    if (seq != expectedUploadSeq) { usbReply("ERR|SEQ"); return; }
    String hex = line.substring(bar + 1);
    if (hex.isEmpty() || hex.length() > cfg::kChunk * 2 || hex.length() % 2 != 0 ||
        receivedSize + hex.length() / 2 > expectedSize) { usbReply("ERR|CHUNK"); return; }
    uint8_t data[cfg::kChunk];
    for (size_t i = 0; i < hex.length() / 2; ++i) {
      uint8_t hi = 0, lo = 0;
      if (!hexNibble(hex[i * 2], hi) || !hexNibble(hex[i * 2 + 1], lo)) {
        usbReply("ERR|HEX"); return;
      }
      data[i] = (hi << 4) | lo;
    }
    size_t len = hex.length() / 2;
    if (upload.write(data, len) != len) { closeUpload(true); usbReply("ERR|WRITE"); return; }
    runningCrc = crcUpdate(runningCrc, data, len);
    receivedSize += len;
    expectedUploadSeq++;
    usbReply("ACK|" + String(seq));
    return;
  }
  if (line == "END") {
    if (!uploading) { usbReply("ERR|NO_BEGIN"); return; }
    bool valid = receivedSize == expectedSize && (~runningCrc) == expectedCrc;
    closeUpload(false);
    if (!valid) { LittleFS.remove(cfg::kTemp); usbReply("ERR|CRC_OR_LENGTH"); return; }
    // Preserve last valid report until a complete replacement is available.
    // LittleFS atomically replaces the old file on rename.
    if (sendFile) sendFile.close();
    transferActive = false;
    if (!LittleFS.rename(cfg::kTemp, cfg::kReport)) {
      usbReply("ERR|RENAME"); return;
    }
    reportSize = expectedSize;
    reportCrc = expectedCrc;
    usbReply("DONE|" + String(reportSize));
    diagnosticStage = "DONE";
    notifyText("P|DONE");
    return;
  }
  if (line == "ABORT") { closeUpload(true); usbReply("ABORTED"); return; }
  usbReply("ERR|UNKNOWN_COMMAND");
}

void pollUsb() {
  size_t budget = 300;
  while (Serial.available() && budget--) {
    char c = static_cast<char>(Serial.read());
    if (c == '\r') continue;
    if (c == '\n') {
      if (!usbLine.isEmpty()) usbCommand(usbLine);
      usbLine = "";
    } else {
      if (usbLine.length() >= 256) { usbLine = ""; usbReply("ERR|LINE_TOO_LONG"); }
      else usbLine += c;
    }
  }
}

class ServerEvents : public NimBLEServerCallbacks {
  void onConnect(NimBLEServer *server, NimBLEConnInfo& info) override {
    linkOpen = true;
    activeHandle = info.getConnHandle();
    needAdvertise = false;
    bleAdvertiseAttempts = 0;
    if (!prefsReady || resetPending || (hasOwner && !sameOwner(info.getIdAddress()))) {
      server->disconnect(info);
      return;
    }
    NimBLEDevice::startSecurity(info.getConnHandle());
  }
  uint32_t onPassKeyDisplay() override {
    uint32_t code = 100000 + esp_random() % 900000;
    if (prefsReady && !hasOwner && !resetPending) displayCode = code;
    return code;
  }
  void onConfirmPassKey(NimBLEConnInfo& info, uint32_t) override {
    NimBLEDevice::injectConfirmPasskey(info, false);
  }
  void onAuthenticationComplete(NimBLEConnInfo& info) override {
    bool enrollment = displayCode != 0;
    displayCode = 0;
    const auto id = info.getIdAddress();
    bool secure = prefsReady && !resetPending && info.getConnHandle() == activeHandle &&
                  info.isEncrypted() && info.isAuthenticated() && info.isBonded() &&
                  info.getSecKeySize() == 16 && !id.isNull() && NimBLEDevice::isBonded(id);
    const auto access = checkPhone(secure, hasOwner, sameOwner(id), enrollment);
    if (access == PhoneAccess::Enroll) {
      ownerId = *id.getBase();
      hasOwner = phonePrefs.putBytes("owner", &ownerId, sizeof(ownerId)) == sizeof(ownerId);
    }
    bleConnected = access == PhoneAccess::Resume || (access == PhoneAccess::Enroll && hasOwner);
    bleTx->setValue(bleConnected ? "LINK|0.10.1" : "LOCKED");
    if (!bleConnected) NimBLEDevice::getServer()->disconnect(info);
  }
  void onDisconnect(NimBLEServer *, NimBLEConnInfo&, int) override {
    bleTx->setValue("LOCKED");
    activeHandle = BLE_HS_CONN_HANDLE_NONE;
    displayCode = 0;
    linkOpen = false;
    requestCard = false;
    requestGet = requestStart = requestStop = requestStatus = requestEnglishRequired = false;
    ackedSeq = -1;
    ++connectionNumber;
    requestRun = false;
    bleConnected = false;
    // Restart after GAP disconnect settles; keep callback non-blocking.
    bleDisconnectedAtMs = millis();
    bleAdvertiseAttempts = 0;
    needAdvertise = true;
    if (hidQueue) xQueueReset(hidQueue);
    utf8Lead = 0;
  }
};
class TxAccess : public NimBLECharacteristicCallbacks {
  void onRead(NimBLECharacteristic *c, NimBLEConnInfo& info) override {
    if (!bleConnected || resetPending || info.getConnHandle()!=activeHandle ||
        !info.isEncrypted() || !info.isAuthenticated() || !sameOwner(info.getIdAddress()))
      c->setValue("LOCKED");
  }
};
class RxEvents : public NimBLECharacteristicCallbacks {
  void onWrite(NimBLECharacteristic *c, NimBLEConnInfo& info) override {
    if (!bleConnected || resetPending || info.getConnHandle() != activeHandle ||
        !info.isEncrypted() || !info.isAuthenticated() || !sameOwner(info.getIdAddress())) return;
    std::string bytes = c->getValue();
    if (bytes.empty()) return;
    if (bytes.size()==1 && uint8_t(bytes[0])==0xa5) { bleTx->setValue("LINK|0.10.1"); return; }
    if (uint8_t(bytes[0])==0xa5) { vault::receive(bytes,info); return; }
    if (bytes.size()>32) return;
    const uint8_t first = static_cast<uint8_t>(bytes[0]);
    // All HID work occurs in the application loop, never the BLE callback.
    // Acknowledgment is emitted only after a text chunk has actually been typed.
    if (first == 0x10 || first == 0x02 || bytes.rfind("K|", 0) == 0) {
      if (!hidQueue || bytes.size() > 20) return;
      InputPacket item{};
      item.size = static_cast<uint8_t>(bytes.size());
      memcpy(item.data, bytes.data(), bytes.size());
      if (xQueueSend(hidQueue, &item, 0) != pdTRUE) {
        // For text, the browser also has a timeout and can report failure.
        if (bleConnected && bleTx) {
          notifyText("Q|FULL");
        }
      }
      return;
    }
    String s(bytes.c_str());
    if (s == "GET") requestGet = true;
    else if (s == "START") requestStart = true;
    else if (s == "STOP") requestStop = true;
    else if (s == "SD?") requestCard = true;
    else if (s == "STATUS") requestStatus = true;
    else if (s == "RUN|RU") {
      // Never toggle the Windows input layout, even for legacy browser clients.
      requestEnglishRequired = true;
    }
    else if (s == "RUN|EN|FULL") { requestedConnection = connectionNumber; requestRunFull = true; requestRun = true; }
    else if (s == "RUN" || s == "RUN|EN" || s == "RUN|EN|FAST") {
      // Caller confirms Windows ENG. Default to the compact report.
      requestedConnection = connectionNumber; requestRunFull = false; requestRun = true;
    }
    else if (s.startsWith("A|")) {
      uint32_t seq = 0;
      if (parseU32(s.substring(2), seq) && seq <= 65535U) ackedSeq = (int32_t)seq;
    }
  }
};

void notifyBytes(const uint8_t *data, size_t len) {
  if (!bleConnected || bleTx == nullptr || len == 0 || len > 20) return;
  const uint16_t handle = activeHandle;
  if (handle != BLE_HS_CONN_HANDLE_NONE) bleTx->notify(data, len, handle);
}
void notifyText(const String &s) { notifyBytes(reinterpret_cast<const uint8_t *>(s.c_str()), s.length()); }

void stopTransfer() {
  if (sendFile) sendFile.close();
  transferActive = false; waitingAck = false;
  pendingLen = 0; sendRemaining = 0;
  windowCount = 0; windowSent = 0;
}

void beginTransfer() {
  stopTransfer();
  if (!fsReady || !LittleFS.exists(cfg::kReport) || reportSize == 0) {
    notifyText("N|NO_REPORT"); return;
  }
  notifyText(String("M|") + reportSize + "|" + String(reportCrc, HEX) + "|W4");
}

void startTransfer() {
  stopTransfer();
  if (!bleConnected || reportSize == 0 || !LittleFS.exists(cfg::kReport)) return;
  sendFile = LittleFS.open(cfg::kReport, FILE_READ);
  if (!sendFile || sendFile.size() != reportSize) { stopTransfer(); notifyText("N|READ"); return; }
  transferActive = true;
  sendRemaining = reportSize;
  nextBleSeq = 0;
  ackedSeq = -1;
}


// Deliberate operator-triggered HID workflow (no automatic action on USB insert).
// Prerequisites: unlocked Windows session, permitted scripts, and known host layout.
void hidTap(uint8_t code, bool modifier = false) {
  if (modifier) keyboard.press(KEY_LEFT_GUI);
  keyboard.press(code);
  delay(8);
  keyboard.releaseAll();
  delay(8);
}
void typeAscii(const char *s) {
  for (; *s; ++s) { hidTap(static_cast<uint8_t>(*s)); }
}
// Physical key positions for the Russian JCUKEN layout. The PC must have RUS
// selected for Cyrillic text; ESP32 never changes the host layout silently.
bool cyrillicPosition(uint16_t code, char &physical, bool &upper) {
  upper = false;
  if (code == 0x0401) { code = 0x0451; upper = true; }
  else if (code >= 0x0410 && code <= 0x042F) { code += 0x20; upper = true; }
  const char *russian = u8"ёйцукенгшщзхъфывапролджэячсмитьбю";
  const char *physicalKeys = "`qwertyuiop[]asdfghjkl;'zxcvbnm,.";
  // These two strings enumerate physical positions in the same order.
  const uint8_t *p = reinterpret_cast<const uint8_t *>(russian);
  size_t index = 0;
  while (*p && physicalKeys[index]) {
    if ((p[0] & 0xE0) != 0xC0 || (p[1] & 0xC0) != 0x80) break;
    uint16_t c = (uint16_t(p[0] & 0x1F) << 6) | (p[1] & 0x3F);
    if (c == code) { physical = physicalKeys[index]; return true; }
    p += 2;
    ++index;
  }
  return false;
}

void tapPhysical(uint8_t key, bool shift = false) {
  if (shift) keyboard.press(KEY_LEFT_SHIFT);
  keyboard.press(key);
  delay(8);
  keyboard.releaseAll();
  delay(8);
}

void typePcChar(uint8_t c) {
  if (c == '\r') return;
  if (c == '\n') { tapPhysical(KEY_RETURN); return; }
  if (c == '\t') { tapPhysical(KEY_TAB); return; }
  if (russianContext) {
    switch (c) {
      case '.': tapPhysical('/'); return;
      case ',': tapPhysical('/', true); return;
      case ':': tapPhysical('6', true); return;
      case ';': tapPhysical('4', true); return;
      case '?': tapPhysical('7', true); return;
      case '"': tapPhysical('2', true); return;
    }
  }
  tapPhysical(c);
}

void typeUtf8Chunk(const uint8_t *data, size_t len) {
  for (size_t i = 0; i < len; ++i) {
    uint8_t b = data[i];
    if (utf8Lead != 0) {
      uint8_t lead = utf8Lead;
      utf8Lead = 0;
      if ((b & 0xC0) == 0x80) {
        const uint16_t c = (uint16_t(lead & 0x1F) << 6) | (b & 0x3F);
        char physical = 0;
        bool upper = false;
        if (cyrillicPosition(c, physical, upper)) {
          russianContext = true;
          tapPhysical(static_cast<uint8_t>(physical), upper);
        }
      }
      continue;
    }
    if (b == 0xD0 || b == 0xD1) { utf8Lead = b; continue; }
    if (b < 128) {
      if ((b >= 'A' && b <= 'Z') || (b >= 'a' && b <= 'z')) russianContext = false;
      typePcChar(b);
    }
  }
}

void tapShortcut(uint8_t modifier, uint8_t key) {
  keyboard.press(modifier);
  keyboard.press(key);
  delay(80);
  keyboard.releaseAll();
  delay(8);
}

void keyboardCommand(const String &cmd) {
  if (cmd == "ENTER") tapPhysical(KEY_RETURN);
  else if (cmd == "TAB") tapPhysical(KEY_TAB);
  else if (cmd == "ESC") tapPhysical(KEY_ESC);
  else if (cmd == "BACKSPACE") tapPhysical(KEY_BACKSPACE);
  else if (cmd == "DELETE") tapPhysical(KEY_DELETE);
  else if (cmd == "COPY") tapShortcut(KEY_LEFT_CTRL, 'c');
  else if (cmd == "PASTE") tapShortcut(KEY_LEFT_CTRL, 'v');
  else if (cmd == "CUT") tapShortcut(KEY_LEFT_CTRL, 'x');
  else if (cmd == "SELECT_ALL") tapShortcut(KEY_LEFT_CTRL, 'a');
  else if (cmd == "UNDO") tapShortcut(KEY_LEFT_CTRL, 'z');
  else if (cmd == "CONTEXT_MENU") tapShortcut(KEY_LEFT_SHIFT, KEY_F10);
  else if (cmd == "PROPERTIES") tapShortcut(KEY_LEFT_ALT, KEY_RETURN);
  else if (cmd == "WIN") tapShortcut(KEY_LEFT_GUI, ' ');
  else if (cmd == "CTRL_ALT_DEL") {
    // Sent by the ESP32's physical USB HID keyboard, not through Windows APIs.
    keyboard.press(KEY_LEFT_CTRL);
    keyboard.press(KEY_LEFT_ALT);
    keyboard.press(KEY_DELETE);
    delay(100);
    keyboard.releaseAll();
    delay(8);
  }
}

void applyMouse(const InputPacket &item) {
  if (item.size < 3) return;
  const uint8_t *b = item.data;
  if (b[1] == 'm' && item.size == 4)
    mouse.move(static_cast<int>(b[2]) - 128, static_cast<int>(b[3]) - 128, 0);
  else if (b[1] == 'c' && item.size == 3)
    mouse.click(b[2]);
  else if (b[1] == 's' && item.size == 3)
    mouse.move(0, 0, static_cast<int>(b[2]) - 128);
}

void pollHid() {
  if (!hidQueue || !bleConnected || hidBusy || requestRun) return;
  InputPacket item{};
  if (xQueueReceive(hidQueue, &item, 0) != pdTRUE || !item.size) return;
  if (item.data[0] == 0x10) {
    typeUtf8Chunk(item.data + 1, item.size - 1);
    notifyText("Q|OK");
  } else if (item.data[0] == 0x02) {
    applyMouse(item);
  } else if (item.size > 2 && item.data[0] == 'K' && item.data[1] == '|') {
    char cmd[20]{};
    memcpy(cmd, item.data + 2, item.size - 2);
    keyboardCommand(String(cmd));
  }
}

// No automatic input-language switching: Win+Space would cycle layouts and
// could leave the user in the wrong language. Only explicit RUN|EN proceeds.
void launchCollector(bool full) {
  if (!bleConnected || hidBusy) return;
  hidBusy = true;
  diagnosticStage = "LAUNCHING";
  notifyText("P|LAUNCHING");
  // Host layout must already be ENG (selected manually by the operator).
  keyboard.press(KEY_LEFT_GUI);
  keyboard.press('r');
  delay(90);
  keyboard.releaseAll();
  delay(900);
  typeAscii("powershell.exe -NoProfile -NoLogo -NoExit");
  hidTap(KEY_RETURN);
  delay(5000);
  // Build script is read from the device's CDC port, SHA-256 checked, written
  // to local TEMP, then run as a file. No execution-policy bypass or elevation.
  typeAscii(full ? kBootstrapFull : kBootstrapFast);
  hidTap(KEY_RETURN);
  diagnosticStage = "BOOTSTRAP";
  notifyText("P|BOOTSTRAP");
  hidBusy = false;
}

void pollAdvertisingRecovery() {
  if (linkOpen || resetPending || !needAdvertise) return;
  const uint32_t now = millis();
  const uint8_t attempt = bleAdvertiseAttempts;
  // The first retry is delayed by 500 ms; subsequent retries run every
  // 3 and 10 seconds. An already-active advertising request can log a
  // benign warning in the Arduino-ESP32 2.0 BLE stack.
  const uint32_t waitMs = (attempt == 0) ? 500UL :
                          (attempt == 1) ? 3000UL : 10000UL;
  const uint32_t sinceMs = (attempt == 0) ? bleDisconnectedAtMs : lastAdvertiseAttemptMs;
  if (static_cast<uint32_t>(now - sinceMs) < waitMs) return;
  if (attempt == 0) stopTransfer();
  if (advertising) advertising->start();
  lastAdvertiseAttemptMs = now;
  if (bleAdvertiseAttempts < 3) ++bleAdvertiseAttempts;
}

void pollTransfer() {
  if (!bleConnected) { if (transferActive) stopTransfer(); return; }
  if (requestStop) { requestStop = false; stopTransfer(); }
  if (requestGet) { requestGet = false; beginTransfer(); }
  if (requestCard) {
    requestCard = false;
    notifyText(card::frame());
  }
  if (requestStatus) {
    requestStatus = false;
    notifyText(reportSize ? String("S|") + reportSize : "S|0");
    notifyText(String("P|") + diagnosticStage);
  }
  if (requestStart) { requestStart = false; startTransfer(); }
  if (!transferActive) return;
  // Fill a four-frame window once, then send with pacing. CRC32 checks the
  // complete report; a missing notify triggers go-back-N window retransmission.
  if (windowCount == 0) {
    if (sendRemaining == 0) { notifyText("E"); stopTransfer(); return; }
    windowSent = 0;
    retries = 0;
    waitingAck = false;
    while (windowCount < cfg::kBleWindow && sendRemaining) {
      uint8_t *frame = windowFrames[windowCount];
      size_t len = std::min(cfg::kBleChunk, sendRemaining);
      frame[0] = 'D';
      frame[1] = static_cast<uint8_t>(nextBleSeq & 0xff);
      frame[2] = static_cast<uint8_t>((nextBleSeq >> 8) & 0xff);
      if (sendFile.read(&frame[3], len) != (int)len) {
        notifyText("N|READ"); stopTransfer(); return;
      }
      windowLens[windowCount] = len + 3;
      windowLastSeq = nextBleSeq++;
      sendRemaining -= len;
      windowCount++;
    }
  }
  if (waitingAck) {
    if (ackedSeq == windowLastSeq) {
      ackedSeq = -1;
      waitingAck = false;
      windowCount = 0;
      windowSent = 0;
    } else if (millis() - lastSend >= cfg::kAckTimeout) {
      if (retries >= cfg::kMaxRetries) {
        notifyText("N|TIMEOUT"); stopTransfer(); return;
      }
      // Go back and resend the whole window; browser discards duplicates.
      ++retries;
      windowSent = 0;
      waitingAck = false;
    }
    return;
  }
  if (windowSent < windowCount &&
      (windowSent == 0 || millis() - lastSend >= cfg::kBleInterval)) {
    notifyBytes(windowFrames[windowSent], windowLens[windowSent]);
    ++windowSent;
    lastSend = millis();
    if (windowSent == windowCount) waitingAck = true;
  }
}

// Draw a real graphical splash once, rather than briefly flashing a text line.
// Original 80x160 RGB565 star from Wireless Keyboard v11.1.
// Preserve the source image and its 4-second startup hold.
void drawBootSplash() {
  display.fillScreen(ST77XX_BLACK);
  display.drawRGBBitmap(0, 0, cyberStarSplash,
                        CYBER_STAR_SPLASH_WIDTH, CYBER_STAR_SPLASH_HEIGHT);
}

// Only repaint a status line when its text changes: no full-screen flash.
void drawChangedLine(int16_t y, const String &value, uint16_t color, String &cached) {
  if (cached == value) return;
  cached = value;
  display.fillRect(0, y, display.width(), 10, ST77XX_BLACK);
  display.setTextColor(color);
  display.setCursor(2, y);
  display.print(value);
}

void renderDisplay(bool force = false) {
  if (!force && millis() - lastDraw < 150) return;
  lastDraw = millis();
  static bool drawn = false;
  static String cachedBle, cachedJson, cachedStatus;
  if (!drawn || force) {
    display.fillScreen(ST77XX_BLACK);
    display.setTextSize(1);
    display.setTextWrap(false);
    display.setTextColor(ST77XX_CYAN);
    display.setCursor(2, 12);
    display.print("ADMIN TOOLKIT");
    display.setCursor(2, 22);
    display.print("  v0.10.1");
    display.setTextColor(ST77XX_WHITE);
    display.setCursor(2, 37);
    display.print("USB: CDC");
    cachedBle = "";
    cachedJson = "";
    cachedStatus = "";
    drawn = true;
  }
  drawChangedLine(49, String("BLE: ") + (bleConnected ? "linked" : "waiting"),
                  ST77XX_WHITE, cachedBle);
  static String cachedCard, cachedSize, cachedTest;
  const auto sd = card::state.load();
  drawChangedLine(106, String("SD: ") + card::labels[sd],
                  sd == card::Ready ? ST77XX_GREEN : ST77XX_YELLOW, cachedCard);
  if (sd != card::Checking && card::totalMiB) {
    drawChangedLine(119, String(card::totalMiB / 1024.0, 1) + " GiB", ST77XX_WHITE, cachedSize);
    String type = card::fat ? String("FAT") + card::fat : String("FS ?");
    drawChangedLine(132, type + (sd == card::Ready ? " R/W OK" : ""), ST77XX_WHITE, cachedTest);
  }
  static String cachedCode;
  const uint32_t code = displayCode;
  drawChangedLine(94, code ? String("PIN ") + String(code) : String(""),
                  ST77XX_YELLOW, cachedCode);
  drawChangedLine(61, String("JSON: ") + String(reportSize),
                  ST77XX_WHITE, cachedJson);
  drawChangedLine(75, uploading ? "Receiving USB" :
                  (transferActive ? "Sending BLE" : diagnosticStage),
                  ST77XX_GREEN, cachedStatus);
}

void setup() {
  pinMode(cfg::kTftBl, OUTPUT);
  digitalWrite(cfg::kTftBl, LOW);
  display.initR(INITR_MINI160x80_PLUGIN);
  display.setRotation(0);
  drawBootSplash();
  delay(4000);  // Match the original v11.1 star splash: 4 seconds after draw.

  fsReady = LittleFS.begin(true);
  if (fsReady && LittleFS.exists(cfg::kReport)) {
    File existing = LittleFS.open(cfg::kReport, FILE_READ);
    if (existing) {
      reportSize = existing.size();
      uint32_t check = 0xFFFFFFFFU;
      uint8_t block[64];
      while (existing.available()) {
        size_t n = existing.read(block, sizeof(block));
        check = crcUpdate(check, block, n);
      }
      reportCrc = ~check;
      existing.close();
      if (reportSize > cfg::kMaxReport) { LittleFS.remove(cfg::kReport); reportSize = 0; }
    }
  }
  hidQueue = xQueueCreate(48, sizeof(InputPacket));
  keyboard.begin();
  mouse.begin();
  // Windows can toggle CDC DTR/RTS while disposing the open COM port.
  // Prevent TinyUSB from interpreting that handshake as a reboot command.
  // Manual BOOT + reconnect still enters the USB firmware downloader.
  Serial.enableReboot(false);
  USB.begin();
  Serial.begin(115200);
  usbLine.reserve(280);

  NimBLEDevice::init(cfg::kName);
  prefsReady = phonePrefs.begin("phone-access", false);
  if (prefsReady && phonePrefs.getBool("reset", false)) {
    if (!NimBLEDevice::deleteAllBonds() || !phonePrefs.clear()) resetPending = true;
  }
  if (prefsReady && phonePrefs.isKey("owner")) {
    hasOwner = phonePrefs.getBytes("owner", &ownerId, sizeof(ownerId)) == sizeof(ownerId);
    if (!hasOwner) resetPending = true;
  }
  NimBLEDevice::setSecurityAuth(true, true, true);
  NimBLEDevice::setSecurityIOCap(BLE_HS_IO_DISPLAY_ONLY);
  NimBLEServer *bleServer = NimBLEDevice::createServer();
  bleServer->advertiseOnDisconnect(false);
  bleServer->setCallbacks(new ServerEvents());
  NimBLEService *service = bleServer->createService(cfg::kService);
  NimBLECharacteristic *rx = service->createCharacteristic(
    cfg::kRx, NIMBLE_PROPERTY::WRITE | NIMBLE_PROPERTY::WRITE_NR | NIMBLE_PROPERTY::WRITE_ENC | NIMBLE_PROPERTY::WRITE_AUTHEN);
  rx->setCallbacks(new RxEvents());
  bleTx = service->createCharacteristic(cfg::kTx, NIMBLE_PROPERTY::NOTIFY | NIMBLE_PROPERTY::READ | NIMBLE_PROPERTY::READ_ENC | NIMBLE_PROPERTY::READ_AUTHEN);
  bleTx->setValue("LOCKED");
  bleTx->setCallbacks(new TxAccess());
  vault::setupChannel();
  service->start();
  advertising = NimBLEDevice::getAdvertising();
  advertising->addServiceUUID(cfg::kService);
  advertising->enableScanResponse(true);
  advertising->setName(cfg::kName);
  advertising->start();
  card::start();
  renderDisplay(true);
}

void loop() {
  pollUsb();
  pollHid();
  if (requestEnglishRequired) {
    requestEnglishRequired = false;
    diagnosticStage = "SELECT ENG";
    notifyText("N|ENG_REQUIRED");
  }
  if (requestRun) {
    requestRun = false;
    bool full = requestRunFull;
    requestRunFull = false;
    if (bleConnected && requestedConnection == connectionNumber && !requestStop)
      launchCollector(full);
  }
  pollAdvertisingRecovery();
  pollTransfer();
  vault::poll();
  renderDisplay();
  delay(2);
}
