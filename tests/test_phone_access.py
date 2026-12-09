from pathlib import Path
import shutil
import subprocess
import tempfile
import unittest

ROOT = Path(__file__).resolve().parents[1]

class PhonePolicy(unittest.TestCase):
    @unittest.skipUnless(shutil.which("c++"), "host compiler required")
    def test_owner_policy(self):
        source = """
#include "phone_access.h"
#include <cassert>
int main() {
    for (int mask=0; mask<16; ++mask) {
        bool secure=mask&1, bound=mask&2, same=mask&4, code=mask&8;
        auto access=checkPhone(secure,bound,same,code);
        assert((access==PhoneAccess::Resume)==(secure && bound && same));
        assert((access==PhoneAccess::Enroll)==(secure && !bound && code));
    }
}
"""
        with tempfile.TemporaryDirectory() as tmp:
            exe = Path(tmp) / "owner"
            subprocess.run(["c++", "-std=c++11", "-I", str(ROOT/"firmware/include"),
                            "-x", "c++", "-", "-o", str(exe)], input=source, text=True, check=True)
            subprocess.run([exe], check=True)

    def test_security_and_usb_recovery_contract(self):
        main = (ROOT/"firmware/src/main.cpp").read_text()
        rx = main.split("class RxEvents", 1)[1].split("void notifyBytes", 1)[0]
        self.assertLess(rx.index("!sameOwner("), rx.index("c->getValue()"))
        self.assertNotIn("PAIR|RESET", rx)
        for flag in ["READ_ENC", "WRITE_ENC", "READ_AUTHEN", "WRITE_AUTHEN"]:
            self.assertIn("NIMBLE_PROPERTY::" + flag, main)
        self.assertIn("info.isBonded()", main)
        self.assertIn("info.getSecKeySize() == 16", main)
        self.assertNotIn("digitalRead(", main)
