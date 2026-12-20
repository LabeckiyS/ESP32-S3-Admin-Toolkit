#pragma once
#include <SD_MMC.h>
#include <ff.h>
#include <esp_system.h>
#include <atomic>

namespace card {
enum State : uint8_t { Checking, Ready, Mount, Info, Write, Read, Mismatch, Cleanup, Worker };
const char *const labels[] = {"CHECK", "OK", "MOUNT", "INFO", "WRITE", "READ", "MISMATCH", "CLEANUP", "TASK"};
std::atomic<State> state{Checking};
uint32_t totalMiB = 0, freeMiB = 0;
uint8_t fat = 0;

State verifyFile() {
  char name[24];
  snprintf(name, sizeof(name), "0:/%08lX.TMP", (unsigned long)esp_random());
  FIL file{};
  // Never truncate or remove an existing file, even on a name collision.
  if (f_open(&file, name, FA_CREATE_NEW | FA_WRITE) != FR_OK) return Write;
  uint8_t expected[512], actual[512];
  esp_fill_random(expected, sizeof(expected));
  UINT count = 0;
  bool written = f_write(&file, expected, sizeof(expected), &count) == FR_OK && count == sizeof(expected);
  State result = Write;
  if (f_close(&file) == FR_OK && written) {
    result = Read;
    if (f_open(&file, name, FA_READ) == FR_OK) {
      bool complete = f_read(&file, actual, sizeof(actual), &count) == FR_OK && count == sizeof(actual);
      if (f_close(&file) == FR_OK && complete)
        result = memcmp(expected, actual, sizeof(expected)) == 0 ? Ready : Mismatch;
    }
  }
  return f_unlink(name) == FR_OK ? result : Cleanup;
}

bool mount(int clockPin, int commandPin, int dataPin) {
  // 1-bit SDMMC, 10 MHz. Never format a failed mount.
  return SD_MMC.setPins(clockPin, commandPin, dataPin) &&
         SD_MMC.begin("/sdcard", true, false, 10000, 2);
}

State probe() {
  // Published LILYGO mapping and the alternative marked on the PCB.
  if (!mount(12, 16, 14) && !mount(13, 14, 18)) return Mount;
  FATFS *fs = nullptr;
  DWORD available = 0;
  // SD is the only FatFs volume. LittleFS uses a separate driver.
  if (f_getfree("0:", &available, &fs) != FR_OK || !fs || fs->n_fatent < 3) return Info;
  fat = fs->fs_type == FS_FAT32 ? 32 : fs->fs_type == FS_FAT16 ? 16 : fs->fs_type == FS_FAT12 ? 12 : 0;
  const uint64_t cluster = uint64_t(fs->csize) * 512ULL;
  totalMiB = (fs->n_fatent - 2) * cluster >> 20;
  freeMiB = available * cluster >> 20;
  if (!totalMiB || freeMiB > totalMiB) return Info;
  return verifyFile();
}
void worker(void *) {
  State result = probe();
  if (result != Ready) SD_MMC.end();
  state.store(result);
  vTaskDelete(nullptr);
}
void start() {
  if (xTaskCreate(worker, "sd-test", 8192, nullptr, 1, nullptr) != pdPASS) state.store(Worker);
}
String frame() {
  const State result = state.load();
  if (result == Checking) return "SD|0";
  char data[21];
  snprintf(data, sizeof(data), "SD|%u|%u|%lX|%lX", unsigned(result), unsigned(fat),
           (unsigned long)totalMiB, (unsigned long)freeMiB);
  return String(data);
}
}
