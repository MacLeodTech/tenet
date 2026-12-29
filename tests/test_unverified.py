"""What a check did not search or verify is said, and can be made to fail."""
import json, subprocess, sys, tempfile, unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT / "tools"))
from enforce import run

TLS = json.loads((ROOT / "controls/examples/sec-tls-01.control.json").read_text())
AUTHN = json.loads((ROOT / "controls/examples/sec-authn-01.control.json").read_text())


def arch(control):
    return {"nodes": [{"unique-id": "api", "node-type": "service", "controls": {"c": {"requirements": [control]}}}]}


def project(folder, files):
    for name, text in files.items():
        (Path(folder) / name).parent.mkdir(parents=True, exist_ok=True)
        (Path(folder) / name).write_text(text)
    return Path(folder)


def notes(files, links=()):
    with tempfile.TemporaryDirectory() as folder:
        repo = project(folder, files)
        for name, target in links:
            (repo / name).symlink_to(repo / target, target_is_directory=True)
        # an absolute link target replaces repo in "repo / target"
        _, out = run(arch(TLS), repo)
    return [f for _, f in out.unverified if "not searched" in f["message"]]


class Unsearched(unittest.TestCase):
    def test_folders_and_test_files_left_out_are_named_once(self):
        found = notes({"ok.py": "", "build/a.py": "", "web/node_modules/b.js": "", "x_test.go": "", "test_y.py": ""})
        self.assertEqual(len(found), 1)
        self.assertEqual(found[0]["severity"], "info")
        for part in ["build", "web/node_modules", "2 test files"]:
            self.assertIn(part, found[0]["message"])

    def test_nothing_left_out_says_nothing(self):
        self.assertEqual(notes({"ok.py": "", "build/readme.md": "", ".git/x.py": "", "src/tests/a.py": ""}), [])


class Flag(unittest.TestCase):
    def test_a_not_verified_finding_is_marked(self):
        with tempfile.TemporaryDirectory() as folder:
            _, out = run(arch(AUTHN), Path(folder))
        self.assertEqual([f.get("unverified") for _, f in out.unverified], [True])


class Command(unittest.TestCase):
    def check(self, files, *options):
        with tempfile.TemporaryDirectory() as folder:
            repo = project(folder, {**files, "design.json": json.dumps(arch(AUTHN))})
            return subprocess.run([sys.executable, ROOT / "tools/enforce.py", "--arch", repo / "design.json",
                                   "--repo", repo, *options], capture_output=True, text=True)

    def test_the_summary_says_what_was_not_verified(self):
        r = self.check({})
        self.assertEqual(r.returncode, 0, r.stdout + r.stderr)
        self.assertIn("No violations; 1 not verified", r.stdout)
        self.assertNotIn("checks pass", r.stdout)

    def test_strict_fails_on_not_verified_and_only_then(self):
        self.assertEqual(self.check({}, "--strict").returncode, 1)
        r = self.check({"src/api/a.py": "@require_auth\n"}, "--strict")
        self.assertEqual(r.returncode, 0, r.stdout)
        self.assertIn("All 1 enforcement checks pass", r.stdout)


if __name__ == "__main__":
    unittest.main()
