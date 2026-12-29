"""SEC-AUTHN-01 and SEC-LOG-01: a part says where its code is and what shows it is protected."""
import os
import json, sys, tempfile, unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT / "tools"))
from enforce import run

AUTHN = json.loads((ROOT / "controls/examples/sec-authn-01.control.json").read_text())


def judge(files, links=None, **settings):
    """(failures, what was not verified, what was assumed), each as messages."""
    requirements = [{**AUTHN, "config": {**AUTHN["config"], **settings}}]
    arch = {"nodes": [{"unique-id": "api", "node-type": "service",
                       "controls": {"authn": {"requirements": requirements}}}]}
    with tempfile.TemporaryDirectory() as folder:
        for name, text in files.items():
            (Path(folder) / name).parent.mkdir(parents=True, exist_ok=True)
            (Path(folder) / name).write_text(text)
        for name, target in (links or {}).items():
            (Path(folder) / name).parent.mkdir(parents=True, exist_ok=True)
            link = Path(folder) / name
            # Windows needs its own separators in a link, and to be told when it is to a folder.
            link.symlink_to(os.path.normpath(target), target_is_directory=(link.parent / target).is_dir())
        _, out = run(arch, Path(folder))
    return ([f["message"] for _, f in out], [f["message"] for _, f in out.unverified if f.get("unverified")],
            [f["message"] for _, f in out.unverified if not f.get("unverified")])


RUST = {"crates/api/src/main.rs": "fn main() { router.layer(require_auth()) }"}


class PartCode(unittest.TestCase):
    def test_the_default_stays(self):
        self.assertEqual(judge({"src/api/a.py": "@require_auth\ndef a(): pass"})[:2], ([], []))
        self.assertEqual(len(judge({"src/api/a.py": "def a(): pass"})[0]), 1)
        self.assertEqual(len(judge(RUST)[1]), 1)

    def test_code_and_marker_in_any_language(self):
        failed, unverified, said = judge(RUST, code="crates/api", marker="require_auth(")
        self.assertEqual((failed, unverified), ([], []))
        self.assertTrue(any("require_auth(" in m and "crates/api" in m for m in said), said)

    def test_a_marker_that_is_not_there_fails(self):
        failed = judge(RUST, code="crates/api", marker="verify_token(")[0]
        self.assertEqual(len(failed), 1)
        self.assertIn("verify_token(", failed[0])

    def test_the_marker_is_plain_text(self):
        self.assertEqual(len(judge(RUST, code="crates/api", marker="require.auth")[0]), 1)

    def test_several_folders_each_need_it(self):
        files = {**RUST, "crates/admin/src/lib.rs": "fn open() {}"}
        failed = judge(files, code=["crates/api", "crates/admin"], marker="require_auth(")[0]
        self.assertEqual(len(failed), 1, failed)
        self.assertIn("crates/admin", failed[0])

    def test_tests_and_documents_do_not_count(self):
        files = {"crates/api/src/main.rs": "fn main() {}", "crates/api/tests/t.rs": "require_auth(",
                 "crates/api/README.md": "require_auth(", "crates/api/target/x.rs": "require_auth("}
        self.assertEqual(len(judge(files, code="crates/api", marker="require_auth(")[0]), 1)

    def test_a_folder_with_no_source_is_not_verified(self):
        for code in ("nowhere", "docs"):
            with self.subTest(code):
                failed, unverified, _ = judge({"docs/a.md": "x"}, code=code, marker="require_auth(")
                self.assertEqual(failed, [])
                self.assertEqual(len(unverified), 1)

    def test_a_folder_outside_the_repository_is_refused(self):
        for code in ("..", "/etc", "crates/../.."):
            with self.subTest(code):
                failed = judge(RUST, code=code, marker="require_auth(")[0]
                self.assertEqual(len(failed), 1, failed)
                self.assertIn("inside the repository", failed[0])

    def test_code_alone_keeps_the_marker_of_the_control(self):
        self.assertEqual(judge({"app/a.py": "@require_auth\ndef a(): pass"}, code="app")[:2], ([], []))

    def test_marker_alone_keeps_the_folders_of_the_control(self):
        self.assertEqual(judge({"src/api/a.py": "@login_required"}, marker="@login_required")[:2], ([], []))

    def test_a_wrong_shape_is_said(self):
        for settings in ({"code": 3}, {"marker": ""}, {"code": []}):
            with self.subTest(settings):
                failed = judge(RUST, **settings)[0]
                self.assertEqual(len(failed), 1, failed)

    def test_a_link_to_a_file_outside_the_repository_is_not_read(self):
        with tempfile.TemporaryDirectory() as outside:
            (Path(outside) / "secret.py").write_text("require_auth(")
            for settings in ({"code": "api", "marker": "require_auth("}, {"marker": "require_auth("}):
                with self.subTest(settings):
                    failed, unverified, _ = judge({"src/api/ok.py": "", "api/ok.py": ""},
                                                  links={"api/x.py": f"{outside}/secret.py",
                                                         "src/api/x.py": f"{outside}/secret.py"}, **settings)
                    self.assertEqual(len(failed), 1, failed)
                    self.assertTrue(any("outside the repository" in m for m in unverified), unverified)

    def test_a_folder_whose_files_never_count_cannot_be_named(self):
        for code in ("api/tests", ".hidden", "node_modules/x", "crates/api/target"):
            with self.subTest(code):
                failed = judge({f"{code}/a.rs": "require_auth("}, code=code, marker="require_auth(")[0]
                self.assertEqual(len(failed), 1, failed)
                self.assertIn("never counted", failed[0])

    def test_text_that_is_not_one_line(self):
        for settings in ({"code": "a\0b"}, {"marker": "x\nall checks pass"}, {"marker": "a\x1b[2K"}):
            with self.subTest(settings):
                self.assertEqual(len(judge(RUST, **settings)[0]), 1)

    def test_the_note_names_the_part(self):
        said = judge(RUST, code="crates/api", marker="require_auth(")[2]
        self.assertTrue(any("api" in m.split(":")[0] and "node" in m for m in said), said)

    def test_a_control_with_two_patterns_cannot_be_redirected(self):
        two = AUTHN["config"]["enforcement"] + [{**AUTHN["config"]["enforcement"][0], "regex": "csrf_protect"}]
        failed = judge(RUST, code="crates/api", marker="require_auth(", enforcement=two)[0]
        self.assertTrue(failed and all("one require-pattern" in m for m in failed), failed)

    def test_another_control_keeps_its_own_meaning_of_code(self):
        own = {"control-id": "ORG-1", "code": 7}
        self.assertEqual(judge({"src/api/a.py": "@require_auth"}, **own)[:2], ([], []))


if __name__ == "__main__":
    unittest.main()
