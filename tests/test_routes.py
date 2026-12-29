"""SEC-AUTHN-01 with `routes`: each route must hold the marker, wherever in the part's code it is."""
import sys
import unittest

from test_part_code import judge

ASK = {"code": "api", "marker": "requireAuth(", "handlers": "routes/*.js", "routes": ["app.get(", "app.delete("]}
GOOD = "const {requireAuth} = require('auth');\napp.get('/a', requireAuth(), h);\n"
OPEN = "app.delete('/a', h);\n"
PY = {"code": "api", "marker": "@require_auth", "routes": ["@app.get(", "@app.post("]}


class Routes(unittest.TestCase):
    def test_a_second_route_without_the_marker_fails(self):
        failed, unverified, said = judge({"api/routes/a.js": GOOD + OPEN}, **ASK)
        self.assertEqual(len(failed), 1, failed)
        self.assertIn("no 'requireAuth(' for app.delete( in api/routes/a.js:3", failed[0])
        self.assertEqual(unverified, [])
        self.assertTrue(any("each route" in m for m in said), said)

    def test_every_route_holding_it_passes(self):
        self.assertEqual(judge({"api/routes/a.js": GOOD}, **ASK)[:2], ([], []))

    def test_a_route_outside_the_pattern_is_judged(self):
        failed = judge({"api/routes/a.js": GOOD, "api/routes/admin/purge.js": OPEN}, **ASK)[0]
        self.assertEqual(len(failed), 1, failed)
        self.assertIn("api/routes/admin/purge.js:1", failed[0])

    def test_a_file_outside_the_pattern_without_a_route_is_left_alone(self):
        self.assertEqual(judge({"api/routes/a.js": GOOD, "api/db.js": "query();"}, **ASK)[:2], ([], []))

    def test_a_handler_file_without_a_route_still_needs_the_marker(self):
        failed = judge({"api/routes/a.js": GOOD, "api/routes/b.js": "router.patch(h);"}, **ASK)[0]
        self.assertEqual(len(failed), 1, failed)
        self.assertIn("api/routes/b.js", failed[0])

    def test_without_handlers_every_route_in_the_folder_is_judged(self):
        ask = {k: v for k, v in ASK.items() if k != "handlers"}
        failed = judge({"api/a.js": GOOD, "api/deep/b.js": OPEN}, **ask)[0]
        self.assertEqual(len(failed), 1, failed)
        self.assertIn("api/deep/b.js:1", failed[0])

    def test_without_code_only_the_files_named_are_judged(self):
        ask = {**ASK, "handlers": "api/routes/*.js"}
        del ask["code"]
        files = {"api/routes/a.js": GOOD + OPEN, "other/b.js": OPEN}
        failed = judge(files, **ask)[0]
        self.assertEqual(len(failed), 1, failed)
        self.assertIn("api/routes/a.js", failed[0])

    def test_a_decorator_above_or_below_the_route_counts(self):
        below = "@app.get('/a')\n@require_auth\ndef a(): pass\n"
        above = "@require_auth\n@app.post('/b')\ndef b(): pass\n"
        self.assertEqual(judge({"api/a.py": below + above}, **PY)[:2], ([], []))

    def test_a_decorator_of_the_next_route_does_not_count_for_this_one(self):
        text = "@app.get('/a')\ndef a(): pass\n\n@require_auth\n@app.post('/b')\ndef b(): pass\n"
        failed = judge({"api/a.py": text}, **PY)[0]
        self.assertEqual(len(failed), 1, failed)
        self.assertIn("api/a.py:1", failed[0])

    def test_stacked_routes_are_one(self):
        for text in ("@app.get('/a')\n@app.post('/a')\n@require_auth\ndef a(): pass\n",
                     "@require_auth\n@app.get('/a')\n@app.post('/a')\ndef a(): pass\n"):
            with self.subTest(text):
                self.assertEqual(judge({"api/a.py": text}, **PY)[:2], ([], []))

    def test_a_line_that_holds_code_is_not_a_decorator_of_the_next_route(self):
        nest = {"code": "api", "marker": "@UseGuards(", "routes": ["@Get(", "@Delete("]}
        for text in ("  @Get() @UseGuards(A) list() {}\n  @Delete() remove() {}\n",
                     "  @Get() @UseGuards(A) list() {}\n  @Delete()\n  remove() {}\n",
                     "  @Get()\n  @UseGuards(A) list() {}\n  @Delete() remove() {}\n",
                     "  @UseGuards(A) helper() {}\n  @Delete() remove() {}\n"
                     "  @Get() @UseGuards(A) list() {}\n"):
            with self.subTest(text):
                failed = judge({"api/a.ts": text}, **nest)[0]
                self.assertEqual(len(failed), 1, failed)
                self.assertIn("@Delete(", failed[0])

    def test_a_decorator_with_brackets_and_a_comment_is_still_one(self):
        text = "@require_auth(scope=f(')'))  # (\n@app.get('/a')\ndef a(): pass\n"
        self.assertEqual(judge({"api/a.py": text}, **PY)[:2], ([], []))

    def test_an_upper_case_extension_is_read(self):
        failed = judge({"api/routes/a.js": GOOD, "api/B.JS": OPEN}, **ASK)[0]
        self.assertEqual(len(failed), 1, failed)

    def test_a_link_out_of_the_repository_is_said_once(self):
        for more in ({}, {"routes": None}):
            with self.subTest(more):
                ask = {k: v for k, v in ASK.items() if not (k in more)}
                unverified = judge({"api/routes/a.js": GOOD}, links={"api/routes/x.js": sys.executable}, **ask)[1]
                self.assertEqual(sum("outside the repository" in m for m in unverified), 1, unverified)

    def test_two_routes_on_one_line_are_two(self):
        failed = judge({"api/routes/a.js": "app.get('/a', requireAuth(), h); app.delete('/a', h);"}, **ASK)[0]
        self.assertEqual(len(failed), 1, failed)

    def test_a_commented_route_is_judged(self):
        self.assertEqual(len(judge({"api/routes/a.js": GOOD + "// " + OPEN}, **ASK)[0]), 1)

    def test_a_route_in_a_test_file_is_only_noted(self):
        failed, unverified, _ = judge({"api/routes/a.js": GOOD, "api/routes/a.test.js": OPEN,
                                       "api/tests/b.js": OPEN}, **ASK)
        self.assertEqual((failed, unverified), ([], []))

    def test_a_route_in_a_build_folder_is_not_verified(self):
        failed, unverified, _ = judge({"api/routes/a.js": GOOD, "api/build/b.js": GOOD + OPEN}, **ASK)
        self.assertEqual(failed, [])
        self.assertTrue(any("api/build/b.js" in m for m in unverified), unverified)

    def test_no_route_found_anywhere_is_not_verified(self):
        failed, unverified, _ = judge({"api/routes/a.js": "requireAuth("}, **ASK)
        self.assertEqual(failed, [])
        self.assertTrue(any("app.get(" in m for m in unverified), unverified)

    def test_no_route_without_handlers_says_so(self):
        ask = {k: v for k, v in ASK.items() if k != "handlers"}
        failed, unverified, _ = judge({"api/a.js": "requireAuth("}, **ask)
        self.assertEqual(failed, [])
        self.assertTrue(any("app.get(" in m for m in unverified), unverified)
        self.assertFalse(any("no source files" in m for m in unverified), unverified)

    def test_a_single_text_and_a_wrong_shape(self):
        self.assertEqual(len(judge({"api/routes/a.js": GOOD + OPEN}, **{**ASK, "routes": "app.delete("})[0]), 1)
        for routes in (3, "", [], ["a", 1]):
            with self.subTest(routes):
                failed = judge({"api/routes/a.js": GOOD}, **{**ASK, "routes": routes})[0]
                self.assertEqual(len(failed), 1, failed)
                self.assertIn("routes", failed[0])

    def test_routes_alone_judges_the_default_files(self):
        failed = judge({"src/api/a.py": "@app.get('/a')\ndef a(): pass\n@require_auth\ndef helper(): pass\n"
                                        "@app.get('/b')\ndef b(): pass\n"}, routes="@app.get(")[0]
        self.assertEqual(len(failed), 1, failed)


if __name__ == "__main__":
    unittest.main()
