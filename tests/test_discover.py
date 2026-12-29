import sys, tempfile, unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT / "tools"))
from discover_deploy import compose, dockerfiles, kubernetes, terraform

FIXTURE = ROOT / "tests" / "discover" / "fixture"


def repo(**files):
    """A temporary folder holding these files; `__` in a name is `/`."""
    folder = tempfile.TemporaryDirectory()
    for name, text in files.items():
        path = Path(folder.name) / name
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(text)
    return folder


class Compose(unittest.TestCase):
    def test_compose_parts_and_their_lines(self):
        found = compose(FIXTURE, ["compose.yaml"])
        self.assertEqual({p.key: p.type for p in found.parts}, {"web": "service", "api": "service", "db": "database"})
        self.assertEqual({p.key: p.line for p in found.parts}, {"web": 2, "api": 6, "db": 11})
        self.assertTrue(all(p.certainty == "fact" and p.file == "compose.yaml" for p in found.parts))
        self.assertEqual({p.key: p.root for p in found.parts}, {"web": "web", "api": "api", "db": None})

    def test_depends_on_is_a_guess(self):
        links = compose(FIXTURE, ["compose.yaml"]).links
        self.assertIn(("api", "db", "guess", 10), [(l.source, l.target, l.certainty, l.line) for l in links])

    def test_two_compose_files_give_one_part_each(self):
        with repo(**{"compose.yaml": "services:\n  api: {image: x}\n",
                     "compose.prod.yaml": "services:\n  api: {restart: always}\n"}) as d:
            self.assertEqual([p.key for p in compose(Path(d), ["compose.prod.yaml", "compose.yaml"]).parts], ["api"])

    def test_a_file_that_does_not_parse_is_named(self):
        with repo(**{"bad/compose.yaml": "services: [\n", "compose.yaml": "services:\n  api: {image: x}\n"}) as d:
            found = compose(Path(d), ["bad/compose.yaml", "compose.yaml"])
            self.assertEqual(found.unread, [("bad/compose.yaml", "not YAML")])
            self.assertEqual([p.key for p in found.parts], ["api"])

    def test_compose_under_tests_is_left_out(self):
        with repo(**{"tests/compose.yaml": "services:\n  fake: {image: x}\n"}) as d:
            found = compose(Path(d), ["tests/compose.yaml"])
            self.assertEqual((found.parts, found.unread), ([], [("tests/compose.yaml", "test folder")]))

class Deploy(unittest.TestCase):
    def test_a_dockerfile_is_a_part_built_from_its_folder(self):
        [part] = dockerfiles(FIXTURE, ["api/Dockerfile"]).parts
        self.assertEqual((part.key, part.type, part.root, part.line, part.certainty), ("api", "service", "api", 1, "fact"))

    def test_a_workload_answers_to_its_service_name(self):
        [part] = kubernetes(FIXTURE, ["compose.yaml", "k8s/api.yaml"]).parts
        self.assertEqual((part.key, part.type, part.line, part.runtime), ("api", "service", 2, {"kubernetes-workload": "Deployment/api"}))
        self.assertIn("api-internal", part.hosts)

    def test_a_templated_manifest_is_named(self):
        with repo(**{"chart/t.yaml": "apiVersion: v1\nkind: Service\nmetadata: {{ include \"x\" . }}\n"}) as d:
            self.assertEqual(kubernetes(Path(d), ["chart/t.yaml"]).unread, [("chart/t.yaml", "templated")])

    def test_terraform_text_gives_parts_and_a_guessed_link(self):
        found = terraform(FIXTURE, ["infra/main.tf"], None)
        self.assertEqual({p.key: (p.type, p.line, p.runtime["terraform-address"]) for p in found.parts},
                         {"db": ("database", 2, "azurerm_postgresql_flexible_server.db"),
                          "api": ("service", 6, "azurerm_linux_web_app.api")})
        self.assertEqual([(l.source, l.target, l.certainty) for l in found.links], [("api", "db", "guess")])
        self.assertEqual({p.key: p.hosts for p in found.parts}, {"db": {"shop-db"}, "api": {"shop-api"}})

    def test_a_plan_gives_the_parts_tenet_draft_gives(self):
        import json
        import draft
        plan_file = ROOT / "examples" / "terraform" / "plan.json"
        plan = json.loads(plan_file.read_text())
        inventory = draft.inventory_of(plan)
        links, _ = draft.followed(plan, draft.arguments(plan), inventory, None)
        expected, _ = draft.parts(inventory, {b: {t: l.ref for t, l in ts.items()} for b, ts in links.items()})
        found = terraform(FIXTURE, ["infra/main.tf"], plan_file)
        self.assertEqual([p.key for p in found.parts], [p["id"] for p in expected])
        self.assertEqual({p.file for p in found.parts}, {"plan.json"})


if __name__ == "__main__":
    unittest.main()
