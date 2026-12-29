"""Cases found in review of --strict and the unsearched-source note."""
import json, os, sys, tempfile, unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT / "tools"))
from enforce import run
from test_unverified import arch, notes, project

EXAMPLES = ROOT / "controls/examples"
DATA = json.loads((EXAMPLES / "sec-data-01.control.json").read_text())
SECRET = json.loads((EXAMPLES / "sec-secret-01.control.json").read_text())


class OneInput(unittest.TestCase):
    def test_a_compose_comparison_does_not_ask_for_a_plan(self):
        with tempfile.TemporaryDirectory() as folder:
            repo = project(folder, {"compose.yaml": "services:\n  api:\n    image: x:1\n"})
            _, out = run(arch(DATA), repo, only="compose")
        missing = [f for _, f in out.unverified if "no --tfshow" in f["message"]]
        self.assertEqual([(f["severity"], f.get("unverified")) for f in missing], [("warning", None)])


@unittest.skipIf(sys.platform == "win32" or os.geteuid() == 0, "chmod cannot make a folder unreadable here")
class Unreadable(unittest.TestCase):
    def locked(self, control, files, name):
        with tempfile.TemporaryDirectory() as folder:
            repo = project(folder, files)
            (repo / name).chmod(0)
            try:
                return run(arch(control), repo)[1].unverified
            finally:
                (repo / name).chmod(0o755)

    def test_a_folder_a_secret_check_cannot_list_is_not_verified(self):
        out = self.locked(SECRET, {"priv/.env": "A=1\n", "ok.py": ""}, "priv")
        self.assertTrue(any(f.get("unverified") and "priv" in f["message"] for _, f in out), out)


class Links(unittest.TestCase):
    def test_a_link_to_what_was_searched_is_not_named(self):
        self.assertEqual(notes({"lib/a.py": ""}, links=[("current", "lib"), ("build", "lib")]), [])

    def test_a_link_without_source_is_not_named(self):
        with tempfile.TemporaryDirectory() as outside:
            project(outside, {"readme.md": ""})
            self.assertEqual(notes({"ok.py": ""}, links=[("manual", outside)]), [])

    def test_a_link_to_source_outside_is_named(self):
        with tempfile.TemporaryDirectory() as outside:
            project(outside, {"a.py": ""})
            found = notes({"ok.py": ""}, links=[("shared", outside)])
        self.assertIn("linked folders shared", found[0]["message"])

    @unittest.skipIf(sys.platform == "win32" or os.geteuid() == 0, "chmod cannot make a folder unreadable here")
    def test_a_skipped_folder_that_cannot_be_read_is_named(self):
        with tempfile.TemporaryDirectory() as folder:
            repo = project(folder, {"ok.py": "", "build/x.py": ""})
            (repo / "build").chmod(0)
            try:
                _, out = run(arch(json.loads((EXAMPLES / "sec-tls-01.control.json").read_text())), repo)
            finally:
                (repo / "build").chmod(0o755)
        self.assertTrue(any("folders build" in f["message"] for _, f in out.unverified))


if __name__ == "__main__":
    unittest.main()
