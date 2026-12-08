"""Exercise the production confirmation state machine using a native compiler."""
from pathlib import Path
import shutil
import subprocess
import tempfile
import unittest

class Confirmation(unittest.TestCase):
    @unittest.skipUnless(shutil.which("c++"), "host C++ compiler required")
    def test_physical_press(self):
        include = Path(__file__).resolve().parents[1] / "firmware" / "include"
        source = """
#include <cassert>
#include "scan_confirmation.h"
int main() {
    ScanConfirmation c;
    c.begin(10, 7, true);
    assert(c.poll(100,7,true,true)==c.Waiting);
    c.poll(110,7,true,false);
    c.poll(151,7,true,false);
    c.poll(160,7,true,true);
    assert(c.poll(180,7,true,true)==c.Waiting);
    assert(c.poll(201,7,true,true)==c.Approved);
    assert(c.poll(250,7,true,true)==c.Waiting);
    c.begin(0,7,false);
    assert(c.poll(30000,7,true,true)==c.Cancelled);
    c.begin(0,7,false);
    assert(c.poll(45,8,true,true)==c.Cancelled);
    c.begin(0,7,false);
    assert(c.poll(45,7,false,true)==c.Cancelled);
}
"""
        with tempfile.TemporaryDirectory() as tmp:
            exe = str(Path(tmp) / "confirm")
            subprocess.run(["c++", "-std=c++11", "-I", str(include), "-x", "c++",
                            "-", "-o", exe], input=source, text=True, check=True)
            subprocess.run([exe], check=True)
