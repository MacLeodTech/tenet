"""A search of the whole repository leaves out folders Git ignores: build output, installed packages."""
import json, os, subprocess, sys, tempfile, unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT / "tools"))
from enforce import run

CONTROL = json.loads((ROOT / "controls/examples/sec-secret-01.control.json").read_text())
ARCH = {"nodes": [], "relationships": [], "controls": {"secrets": {"requirements": [CONTROL]}}}
KEY = "AKIA" + "ABCDEFGHIJKLMNOP"


def judge(files, git=True, tracked=(), inside=None):
    """(violations, notes) of a repository holding these files."""
    with tempfile.TemporaryDirectory() as folder:
        for name, text in files.items():
            path = Path(folder) / name
            path.parent.mkdir(parents=True, exist_ok=True)
            path.write_text(text)
        if git:
            subprocess.run(["git", "init", "-q", folder], check=True)
            if tracked: subprocess.run(["git", "-C", folder, "add", "-f", *tracked], check=True)
        _, out = run(ARCH, Path(folder) / (inside or ""))
    found = " | ".join(f["message"] for _, f in out)
    noted = " | ".join(f["message"] for part in (out.unverified, getattr(out, "notes", [])) for _, f in part) \
        + " | " + " | ".join(map(str, getattr(out, "assumptions", [])))
    return found, noted


class Ignored(unittest.TestCase):
    FILES = {".gitignore": "target/\n.env\n", "target/out.txt": KEY, "target/key.pem": "x", "src.txt": "ok"}

    def test_an_ignored_folder_is_not_searched(self):
        self.assertEqual(judge(self.FILES)[0], "")

    def test_without_git_every_folder_is_searched(self):
        found = judge(self.FILES, git=False)[0]
        self.assertIn("target/out.txt", found)
        self.assertIn("target/key.pem", found)

    def test_a_tracked_file_in_an_ignored_folder_is_searched(self):
        self.assertIn("target/out.txt", judge(self.FILES, tracked=["target/out.txt"])[0])

    def test_a_single_ignored_file_is_still_read(self):
        self.assertIn(".env", judge({**self.FILES, ".env": "A=1"})[0])

    def test_an_ignored_file_alone_in_its_folder_is_still_read(self):
        files = {".gitignore": ".env\n*.pem\n", "config/.env": "A=1", "certs/s.pem": "x"}
        found = judge(files)[0]
        self.assertIn("config/.env", found)
        self.assertIn("certs/s.pem", found)

    def test_a_git_dir_from_outside_does_not_change_what_is_read(self):
        with tempfile.TemporaryDirectory() as other:
            subprocess.run(["git", "init", "-q", other], check=True)
            old = os.environ.get("GIT_DIR")
            os.environ["GIT_DIR"] = f"{other}/.git"
            try:
                with tempfile.TemporaryDirectory() as folder:
                    (Path(folder) / "build").mkdir()
                    (Path(folder) / "build/k").write_text(KEY)
                    (Path(folder) / ".gitignore").write_text("build/\n")
                    clean = {k: v for k, v in os.environ.items() if k != "GIT_DIR"}
                    for command in (["init", "-q"], ["add", "-f", "build/k"]):
                        subprocess.run(["git", "-C", folder, *command], check=True, env=clean)
                    _, out = run(ARCH, Path(folder))
                self.assertIn("build/k", " ".join(f["message"] for _, f in out))
            finally:
                os.environ.pop("GIT_DIR") if old is None else os.environ.update(GIT_DIR=old)

    def test_a_hostile_git_directory_runs_nothing(self):
        # A missing ignore file makes git fetch it from a "promisor" remote, which may be any command.
        with tempfile.TemporaryDirectory() as folder, tempfile.TemporaryDirectory() as outside:
            marker = Path(outside) / "ran"
            git = lambda *args: subprocess.run(["git", "-C", folder, *args], check=True, capture_output=True, text=True).stdout
            git("init", "-q")
            (Path(folder) / "sub").mkdir()
            (Path(folder) / "sub/.gitignore").write_text("x\n")
            git("add", "sub/.gitignore")
            blob = git("rev-parse", ":sub/.gitignore").strip()
            git("update-index", "--skip-worktree", "sub/.gitignore")
            (Path(folder) / "sub/.gitignore").unlink()
            (Path(folder) / "sub/untracked").write_text("")
            stored = Path(folder) / ".git/objects" / blob[:2] / blob[2:]
            stored.chmod(0o600)   # git writes it read-only, which Windows will not delete
            stored.unlink()
            for key, value in (("core.repositoryformatversion", "1"), ("extensions.partialClone", "origin"),
                               ("remote.origin.promisor", "true"), ("remote.origin.url", f"ext::sh -c touch% {marker}"),
                               ("protocol.ext.allow", "always")):
                git("config", key, value)
            run(ARCH, Path(folder))
            self.assertFalse(marker.exists())

    def test_untracked_files_elsewhere_are_searched(self):
        self.assertIn("new.txt", judge({**self.FILES, "new.txt": KEY})[0])

    def test_a_repository_that_is_itself_an_ignored_folder(self):
        self.assertIn("out.txt", judge(self.FILES, inside="target")[0])


if __name__ == "__main__":
    unittest.main()
