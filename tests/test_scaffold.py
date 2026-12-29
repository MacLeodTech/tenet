"""A project made by templates/init.sh runs its own checks. Run: python3 -m unittest tests.test_scaffold"""
import shutil, subprocess, sys, tempfile, unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent


class Scaffold(unittest.TestCase):
    def test_the_copied_tools_run_on_their_own(self):
        with tempfile.TemporaryDirectory() as project:
            # By its full path: Windows would otherwise start the WSL bash in System32.
            subprocess.run([shutil.which("bash"), (ROOT / "templates/init.sh").as_posix(), project], check=True, capture_output=True)
            for tool in ("enforce.py", "drift.py"):
                with self.subTest(tool):
                    run = subprocess.run([sys.executable, "-B", f"tools/{tool}", "--help"], cwd=project,
                                         capture_output=True, text=True)
                    self.assertEqual(run.returncode, 0, run.stderr)
            run = subprocess.run([sys.executable, "-B", "tools/enforce.py", "--arch",
                                  "architecture/architecture.json", "--repo", "."], cwd=project,
                                 capture_output=True, text=True)
            self.assertNotIn("Traceback", run.stderr)
            self.assertEqual(run.returncode, 0, run.stdout + run.stderr)

    def test_the_starter_workflows_bring_their_own_python(self):
        # A runner whose Python the system manages refuses `pip install`.
        for name in ("tenet.yml", "architecture.yml"):
            with self.subTest(name):
                text = (ROOT / "templates/starter/ci" / name).read_text()
                self.assertLess(text.index("actions/setup-python@"), text.index("pip install"))

    def test_the_comparisons_wait_for_the_install(self):
        # They run after a failed check, but without tenet installed they only report a missing package.
        text = (ROOT / "templates/starter/ci/tenet.yml").read_text()
        self.assertIn("id: install", text)
        self.assertEqual(text.count("!cancelled() && steps.install.outcome == 'success'"), 2)


if __name__ == "__main__":
    unittest.main()
