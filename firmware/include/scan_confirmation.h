#pragma once
#include <stdint.h>

// GPIO0 (BOOT) is active low. A button held when the request arrives cannot approve it.
class ScanConfirmation {
 public:
  enum Result { Waiting, Approved, Cancelled };
  bool pending = false;

  void begin(uint32_t now, uint32_t connection, bool pressed) {
    pending = true;
    started = changed = now;
    session = connection;
    lastPressed = pressed;
    released = false;
  }

  Result poll(uint32_t now, uint32_t connection, bool connected, bool pressed) {
    if (!pending) return Waiting;
    if (!connected || session != connection || now - started >= 30000U) {
      pending = false;
      return Cancelled;
    }
    if (pressed != lastPressed) {
      lastPressed = pressed;
      changed = now;
    }
    if (now - changed < 40U) return Waiting;
    if (!pressed) released = true;
    if (pressed && released) {
      pending = false;
      return Approved;
    }
    return Waiting;
  }

 private:
  bool released = false, lastPressed = false;
  uint32_t started = 0, changed = 0, session = 0;
};
