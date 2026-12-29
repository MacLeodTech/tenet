"""SEC-AUTHN-01: a part names its handler files, and each must hold the marker."""
import os, tempfile, unittest
from pathlib import Path
from unittest import mock

from test_part_code import judge

FILES = {"api/routes/orders.rs": "require_auth();", "api/routes/users.rs": "fn open() {}",
         "api/routes/health.rs": "require_auth();", "api/model.rs": "struct Order;",
         "api/routes/tests/t.rs": "fn t() {}", "api/routes/orders_test.rs": "fn t() {}"}
ASK = {"code": "api", "marker": "require_auth(", "handlers": "routes/**/*.rs"}


class Handlers(unittest.TestCase):
    def test_each_handler_file_must_hold_the_marker(self):
        failed, unverified, said = judge(FILES, **ASK)
        self.assertEqual(len(failed), 1, failed)
        self.assertIn("api/routes/users.rs", failed[0])
        self.assertTrue(any("each file" in m and "routes/**/*.rs" in m for m in said), said)

    def test_all_of_them_holding_it_passes(self):
        self.assertEqual(judge({**FILES, "api/routes/users.rs": "require_auth();"}, **ASK)[:2], ([], []))

    def test_without_code_the_pattern_starts_at_the_top(self):
        failed = judge(FILES, marker="require_auth(", handlers=["api/routes/*.rs"])[0]
        self.assertEqual(len(failed), 1, failed)

    def test_the_message_names_the_marker_asked_for(self):
        failed = judge(FILES, **ASK)[0]
        self.assertIn("must use require_auth(", failed[0])
        self.assertNotIn("@require_auth", failed[0])

    def test_the_marker_of_the_control_stays_without_one(self):
        files = {"h/a.py": "@require_auth\ndef a(): pass", "h/b.py": "def b(): pass"}
        failed = judge(files, handlers="h/*.py")[0]
        self.assertEqual(len(failed), 1, failed)
        self.assertIn("h/b.py", failed[0])

    def test_a_pattern_that_matches_nothing_is_not_verified(self):
        failed, unverified, _ = judge(FILES, code="api", marker="x", handlers="handlers/*.rs")
        self.assertEqual(failed, [])
        self.assertEqual(len(unverified), 1, unverified)

    def test_a_pattern_cannot_leave_the_folder(self):
        for handlers in ("../*.rs", "/etc/*", "routes/../../*"):
            with self.subTest(handlers):
                failed = judge(FILES, code="api", marker="x", handlers=handlers)[0]
                self.assertEqual(len(failed), 1, failed)
                self.assertIn("handlers", failed[0])

    def test_a_wrong_shape_is_said(self):
        for handlers in (3, "", [], ["a", 1]):
            with self.subTest(handlers):
                self.assertEqual(len(judge(FILES, marker="x", handlers=handlers)[0]), 1)

    def test_a_link_out_of_the_repository_is_not_read(self):
        with tempfile.TemporaryDirectory() as outside:
            (Path(outside) / "x.rs").write_text("require_auth(")
            failed, unverified, _ = judge({"api/routes/a.rs": "require_auth("},
                                          links={"api/routes/z.rs": f"{outside}/x.rs"}, **ASK)
            self.assertEqual(failed, [])
            self.assertTrue(any("outside the repository" in m for m in unverified), unverified)


class NothingSlipsBy(unittest.TestCase):
    OK = {"api/routes/a.rs": "require_auth("}

    def test_an_unreadable_folder_is_not_verified(self):
        real = os.walk
        def walk(top, onerror=None, **more):
            onerror(OSError(13, "denied", str(Path(top) / "routes" / "admin")))
            return real(top, onerror=onerror, **more)
        with mock.patch("os.walk", walk):
            unverified = judge(self.OK, **ASK)[1]
        self.assertTrue(any("routes/admin" in m for m in unverified), unverified)

    def test_a_linked_folder_the_pattern_reaches_is_not_verified(self):
        unverified = judge({**self.OK, "api/shared/x.rs": "fn x() {}"}, links={"api/routes/admin": "../shared"}, **ASK)[1]
        self.assertTrue(any("routes/admin" in m for m in unverified), unverified)
        self.assertEqual(judge({**self.OK, "api/shared/x.rs": ""}, links={"api/other": "shared"}, **ASK)[1], [])

    def test_a_link_to_a_folder_outside_names_nothing_there(self):
        with tempfile.TemporaryDirectory() as outside:
            (Path(outside) / "secretname.rs").write_text("x")
            failed, unverified, _ = judge(self.OK, links={"api/routes/etc": outside}, **ASK)
            self.assertNotIn("secretname", str(failed + unverified))

    def test_a_left_out_file_without_the_marker_is_not_verified(self):
        for name in ("build/x.rs", "test/x.rs", "vendor/x.rs", "test_connection.py", ".hidden/x.rs"):
            with self.subTest(name):
                failed, unverified, _ = judge({**self.OK, f"api/routes/{name}": "fn x() {}"},
                                              code="api", marker="require_auth(", handlers="routes/**/*")
                self.assertEqual(failed, [])
                self.assertTrue(any(name in m for m in unverified), unverified)

    def test_a_file_that_is_clearly_a_test_is_only_noted(self):
        for name in ("x.spec.rs", "x_test.rs", "__tests__/x.rs"):
            with self.subTest(name):
                failed, unverified, said = judge({**self.OK, f"api/routes/{name}": "fn x() {}"}, **ASK)
                self.assertEqual((failed, unverified), ([], []))
                self.assertTrue(any(name in m for m in said), said)

    def test_each_pattern_must_match_something(self):
        unverified = judge(self.OK, code="api", marker="require_auth(", handlers=["routes/*.rs", "admn/*.rs"])[1]
        self.assertTrue(any("admn/*.rs" in m for m in unverified), unverified)

    def test_only_source_files_are_handlers(self):
        failed, unverified, _ = judge({**self.OK, "api/README.md": "require_auth("}, code="api",
                                      marker="require_auth(", handlers="README.md")
        self.assertEqual(len(unverified), 1, unverified)
        self.assertEqual(judge({**self.OK, "api/routes/__pycache__/a.pyc": "x"}, code="api",
                               marker="require_auth(", handlers="routes/**/*")[:2], ([], []))

    def test_a_trailing_double_star_takes_every_file_below(self):
        failed = judge({**self.OK, "api/routes/v1/b.rs": "fn b() {}"}, code="api",
                       marker="require_auth(", handlers="./routes/**")[0]
        self.assertEqual(len(failed), 1, failed)

    def test_odd_patterns_do_not_stop_the_run(self):
        for handlers in (".", "./", "*/" * 2000 + "x", "**/" * 30 + "x"):
            with self.subTest(handlers[:20]):
                failed, unverified, _ = judge(self.OK, code="api", marker="x", handlers=handlers)
                self.assertEqual(len(failed) + len(unverified), 1, (failed, unverified))


if __name__ == "__main__":
    unittest.main()
