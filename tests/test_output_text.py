"""What a repository or a design says must not command the build server that prints it."""
import re, sys, unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "tools"))
import drift, enforce

HOSTILE = "x\n::error::forged \x1b[2J ##[error]also\u202e"


class Shown(unittest.TestCase):
    def test_one_harmless_line(self):
        for tool in (drift, enforce):
            for text in (HOSTILE, "::error::forged"):
                said = tool.shown(text)
                self.assertNotRegex(said, re.compile(r"^\s*::|##\[|[\n\x1b\u202e]"), tool.__name__)
            self.assertEqual(tool.shown("api: port ::1 is open"), "api: port ::1 is open")


if __name__ == "__main__":
    unittest.main()
