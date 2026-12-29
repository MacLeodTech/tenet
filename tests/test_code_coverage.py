"""A code check never passes without having read the code."""
import copy, json, sys, tempfile, unittest
from pathlib import Path
from unittest import mock

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT / "tools"))
import enforce
from enforce import run

EXAMPLES = ROOT / "controls/examples"
TLS = json.loads((EXAMPLES / "sec-tls-01.control.json").read_text())
AUTHN = json.loads((EXAMPLES / "sec-authn-01.control.json").read_text())
BAD = "requests.get(url, verify=False)\n"


def judge(files, control=TLS, under=""):
    """(violations, not-verified notes), as lists of (file, message)."""
    arch = {"nodes": [{"unique-id": "api", "node-type": "service", "controls": {"c": {"requirements": [control]}}}]}
    with tempfile.TemporaryDirectory() as folder:
        repo = Path(folder) / under
        repo.mkdir(parents=True, exist_ok=True)
        for name, text in files.items():
            (repo / name).parent.mkdir(parents=True, exist_ok=True)
            (repo / name).write_text(text)
        _, out = run(arch, repo)
    # the Terraform part of SEC-TLS-01 has no plan here and is not what these tests are about
    return tuple([(f["file"], f["message"]) for _, f in part if "tfshow" not in f["message"]]
                 for part in (out, out.unverified))


class SourceAnywhere(unittest.TestCase):
    def test_source_outside_src_is_read(self):
        for name in ["dashboard/app.py", "latest.py", "lib/contest.go", "APP.PY"]:
            with self.subTest(name):
                found, unread = judge({name: BAD})
                self.assertEqual([f for f, _ in found], [name])
                self.assertEqual(unread, [])

    def test_a_repository_inside_a_skipped_directory_is_still_read(self):
        found, _ = judge({"app.py": BAD}, under="build/.hidden/repo")
        self.assertEqual([f for f, _ in found], ["app.py"])

    def test_vendored_hidden_and_test_code_is_skipped(self):
        for name in ["node_modules/x.py", "vendor/x.go", ".claude/w.py", "tests/x.py", "a/__tests__/x.js",
                     "x_test.go", "test_x.py", "x.test.ts", "x.spec.js"]:
            with self.subTest(name):
                found, _ = judge({name: BAD, "ok.py": "pass\n"})
                self.assertEqual(found, [])

    def test_a_file_under_src_is_reported_once(self):
        found, _ = judge({"src/app.py": BAD})
        self.assertEqual([f for f, _ in found], ["src/app.py"])

    def test_exclude_covers_files_found_by_extension(self):
        control = copy.deepcopy(TLS)
        control["config"]["enforcement"][0]["exclude"] = ["legacy/*"]
        found, _ = judge({"legacy/a.py": BAD, "ok.py": "pass\n"}, control=control)
        self.assertEqual(found, [])

    def test_compose_alone_is_not_verified(self):
        found, unread = judge({"compose.yaml": "services: {}\n"})
        self.assertEqual(found, [])
        self.assertEqual(len(unread), 1)
        self.assertIn("no source files", unread[0][1])

    def test_compose_is_still_searched_when_there_is_no_source(self):
        found, unread = judge({"compose.yaml": "services:\n  a:\n    environment: {VERIFY: false}\n"})
        self.assertEqual([f for f, _ in found], ["compose.yaml"])
        self.assertIn("no source files", unread[0][1])

    def test_an_old_copy_of_the_control_does_not_validate(self):
        schema = json.loads((ROOT / "controls/schemas/sec-tls-01.requirement.json").read_text())
        rules = schema["properties"]["enforcement"]["allOf"]
        pattern = next(r["contains"] for r in rules if r["contains"]["properties"]["check"]["const"] == "forbid-pattern")
        self.assertIn("code-extensions", pattern["required"])


CHECKER = {f"tools/{p.name}": p.read_text() for p in (ROOT / "tools").glob("*.py")}


class Review(unittest.TestCase):
    """Cases found in review."""

    def test_a_copy_of_the_checker_is_not_the_projects_source(self):
        found, unread = judge({**CHECKER, "compose.yaml": "services: {}\n"})
        self.assertEqual(found, [])
        self.assertIn("no source files", unread[0][1])

    def test_the_projects_own_files_beside_the_checker_are_read(self):
        found, _ = judge({**CHECKER, "tools/deploy.py": BAD})
        self.assertEqual([f for f, _ in found], ["tools/deploy.py"])

    def test_everything_under_src_is_still_read(self):
        for name in ["src/build/a.py", "src/vendor/a.py", "src/tests/a.py", "src/.hidden/a.py", "src/test_connection.py"]:
            with self.subTest(name):
                found, _ = judge({name: BAD, "ok.py": "pass\n"})
                self.assertEqual([f for f, _ in found], [name])

    def test_more_kinds_of_source(self):
        for ext in ["mts", "cts", "vue", "svelte", "kts", "scala", "swift"]:
            with self.subTest(ext):
                found, _ = judge({f"web/a.{ext}": "rejectUnauthorized: false\n"})
                self.assertEqual([f for f, _ in found], [f"web/a.{ext}"])

    def test_installed_third_party_code_is_skipped(self):
        for files in [{"env/pyvenv.cfg": "", "env/lib/a.py": BAD}, {"x/site-packages/a.py": BAD},
                      {"third_party/a.py": BAD}, {"web/bower_components/a.js": "rejectUnauthorized: false\n"},
                      {"Tests/A.cs": BAD}]:
            with self.subTest(list(files)[-1]):
                found, _ = judge({**files, "ok.py": "pass\n"})
                self.assertEqual(found, [])

    def test_a_folder_that_cannot_be_read_is_not_verified(self):
        with mock.patch("os.walk", side_effect=lambda top, onerror=None: onerror(PermissionError(13, "denied", "secret")) or iter(())):
            _, unread = judge({"ok.py": "pass\n"})
        self.assertTrue(any("cannot read" in message for _, message in unread), unread)

    def test_exclude_of_a_folder_covers_what_is_inside_it(self):
        control = copy.deepcopy(TLS)
        control["config"]["enforcement"][0]["exclude"] = ["legacy/**"]
        found, _ = judge({"legacy/a/b.py": BAD, "legacy/c.py": BAD, "ok.py": "pass\n"}, control=control)
        self.assertEqual(found, [])

    def test_source_is_listed_once_however_many_parts_carry_the_control(self):
        nodes = [{"unique-id": i, "node-type": "service", "controls": {"c": {"requirements": [TLS]}}} for i in "abc"]
        with tempfile.TemporaryDirectory() as folder:
            (Path(folder) / "a.py").write_text(BAD)
            with mock.patch("enforce.source_files", side_effect=enforce.source_files) as walked:
                _, out = run({"nodes": nodes}, Path(folder))
        self.assertEqual(walked.call_count, 1)
        self.assertEqual(len([1 for _, f in out if f["file"] == "a.py"]), 3)

    def test_the_schema_holds_the_list_of_languages(self):
        schema = json.loads((ROOT / "controls/schemas/sec-tls-01.requirement.json").read_text())
        rules = schema["properties"]["enforcement"]["allOf"]
        pattern = next(r["contains"] for r in rules if r["contains"]["properties"]["check"]["const"] == "forbid-pattern")
        required = [r["contains"]["const"] for r in pattern["properties"]["code-extensions"]["allOf"]]
        self.assertEqual(required, TLS["config"]["enforcement"][0]["code-extensions"])


class RequiredPattern(unittest.TestCase):
    def test_no_files_is_not_verified(self):
        found, unread = judge({"app.py": "pass\n"}, control=AUTHN)
        self.assertEqual(found, [])
        self.assertEqual(len(unread), 1)
        self.assertIn("no files match", unread[0][1])

    def test_files_without_the_line_still_fail(self):
        found, _ = judge({"src/api/a.py": "pass\n"}, control=AUTHN)
        self.assertEqual(len(found), 1)

    def test_files_with_the_line_pass(self):
        self.assertEqual(judge({"src/api/a.py": "@require_auth\n"}, control=AUTHN), ([], []))


if __name__ == "__main__":
    unittest.main()
