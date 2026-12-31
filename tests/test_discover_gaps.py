import json, tempfile, unittest, warnings
from pathlib import Path

from test_discover import drafted
from test_discover_arm import module, res, template

from discover import discover
from discover_code import code


class Settings(unittest.TestCase):
    COMPOSE = "services:\n  api: {image: x, environment: {%s: 'http://store:80'}}\n  store: {image: x}\n"

    def linked(self, key):
        _, links, _ = drafted({"compose.yaml": self.COMPOSE % key})
        return ("api", "store") in links

    def test_a_setting_about_documents_or_a_schema_registry_is_an_address(self):
        for key in ("DOCUMENTS_URL", "SCHEMA_REGISTRY_URL", "documentServiceUrl", "DOCKER_HOST"):
            self.assertTrue(self.linked(key), key)

    def test_a_setting_that_only_describes_is_not(self):
        for key in ("DOCS_URL", "DOCUMENTATION_URL", "REPOSITORY_URL", "OIDC_ISSUER", "homepage", "schemaUrl",
                    "XML_NAMESPACE_URI", "LICENSE_URL"):
            self.assertFalse(self.linked(key), key)


class Folders(unittest.TestCase):
    def test_a_development_container_is_not_deployed(self):
        parts, _, unread = drafted({"compose.yaml": "services:\n  api: {image: x}\n",
                                    ".devcontainer/Dockerfile": "FROM alpine\n"})
        self.assertEqual(list(parts), ["api"])
        self.assertEqual(unread, {".devcontainer/Dockerfile": "development container"})

    def test_each_skipped_folder_says_what_it_is(self):
        compose = "services:\n  other: {image: x}\n"
        _, _, unread = drafted({"compose.yaml": "services:\n  api: {image: x}\n", "vendor/a/compose.yaml": compose,
                                "node_modules/b/compose.yaml": compose, "examples/compose.yaml": compose,
                                "tests/compose.yaml": compose})
        self.assertEqual(unread, {"vendor/a/compose.yaml": "third-party code", "node_modules/b/compose.yaml": "third-party code",
                                  "examples/compose.yaml": "example folder", "tests/compose.yaml": "test folder"})


class Images(unittest.TestCase):
    def parts(self, files, folder="shop"):
        with tempfile.TemporaryDirectory() as top:
            for name, text in files.items():
                path = Path(top) / folder / name
                path.parent.mkdir(parents=True, exist_ok=True)
                path.write_text(text)
            return sorted(p.key for p in discover(Path(top) / folder, sorted(files)).parts)

    def test_a_service_running_the_image_of_the_root_dockerfile_is_one_part(self):
        files = {"deploy/compose.yaml": "services:\n  web: {image: 'shop:dev'}\n", "Dockerfile": "FROM alpine\n"}
        self.assertEqual(self.parts(files), ["web"])

    def test_a_published_image_is_matched_to_the_folder_that_builds_it(self):
        files = {"compose.yaml": "services:\n  web: {image: 'ghcr.io/org/api:1.2@sha256:0'}\n", "api/Dockerfile": "FROM alpine\n"}
        self.assertEqual(self.parts(files), ["web"])

    def test_another_image_leaves_two_parts(self):
        files = {"compose.yaml": "services:\n  web: {image: nginx}\n", "api/Dockerfile": "FROM alpine\n"}
        self.assertEqual(self.parts(files), ["api", "web"])


class Modules(unittest.TestCase):
    def test_two_templates_with_a_module_of_one_name_are_two_groups(self):
        def file(one, two):
            return json.dumps(template([module("data", [res("Microsoft.Web/sites", one), res("Microsoft.Web/sites", two)])]))
        with tempfile.TemporaryDirectory() as top:
            (Path(top) / "a.json").write_text(file("one", "two"))
            (Path(top) / "b.json").write_text(file("three", "four"))
            from discover_groups import grouped
            groups = grouped(discover(Path(top), ["a.json", "b.json"]).parts)
        self.assertEqual([(g.name, len(g.parts)) for g in groups], [("data", 2), ("data", 2)])


class Warnings(unittest.TestCase):
    def test_python_that_warns_when_parsed_says_nothing(self):
        with tempfile.TemporaryDirectory() as top:
            (Path(top) / "requirements.txt").write_text("redis\n")
            (Path(top) / "app.py").write_text('import redis\nPATTERN = "\\d"\n')
            with warnings.catch_warnings(record=True) as seen:
                warnings.simplefilter("always")
                code(Path(top), ["app.py", "requirements.txt"])
        self.assertEqual([str(w.message) for w in seen], [])


if __name__ == "__main__":
    unittest.main()
