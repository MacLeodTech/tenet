import sys, tempfile, unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT / "tools"))
from discover_deploy import compose, dockerfiles, kubernetes, terraform
from discover_code import code
from discover_model import merge
from discover_config import config, endpoint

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

CODE = ["api/app.py", "api/requirements.txt", "worker/index.ts", "worker/package.json"]


class Code(unittest.TestCase):
    def test_code_gives_a_guessed_part_and_what_it_talks_to(self):
        found = code(FIXTURE, CODE)
        self.assertEqual({p.key: (p.root, p.certainty) for p in found.parts}, {"api": ("api", "guess"), "worker": ("worker", "guess")})
        links = {(l.source, l.target, l.protocol, l.file, l.line, l.certainty) for l in found.links}
        self.assertEqual(links, {("api", "@postgres", "TCP", "api/app.py", 1, "guess"),
                                 ("api", "pay.example.com", "HTTPS", "api/app.py", 6, "guess"),
                                 ("worker", "@rabbitmq", "AMQP", "worker/index.ts", 1, "guess")})

    def test_a_manifest_with_no_code_is_no_part(self):
        with repo(**{"package.json": '{"dependencies": {"pg": "1"}}'}) as d:
            self.assertEqual(code(Path(d), ["package.json"]).parts, [])


class Merge(unittest.TestCase):
    def merged(self):
        return merge([compose(FIXTURE, ["compose.yaml"]), dockerfiles(FIXTURE, ["api/Dockerfile"]), code(FIXTURE, CODE)])

    def test_one_part_however_many_files_show_it(self):
        parts = {p.key: p for p in self.merged().parts}
        self.assertEqual(sorted(parts), ["api", "db", "pay-example-com", "rabbitmq", "web", "worker"])
        self.assertEqual((parts["api"].file, parts["api"].certainty), ("compose.yaml", "fact"))
        self.assertEqual((parts["rabbitmq"].type, parts["rabbitmq"].certainty), ("database", "guess"))

    def test_a_client_library_points_at_the_one_store_of_its_kind(self):
        pairs = [(l.source, l.target) for l in self.merged().links]
        self.assertEqual(pairs.count(("api", "db")), 1)
        self.assertNotIn(("api", "postgres"), pairs)

class Config(unittest.TestCase):
    def test_only_scheme_host_and_port_are_kept(self):
        self.assertEqual(endpoint("postgres://app:hunter2@db:5432/app"), ("postgres", "db", 5432))
        self.assertEqual(endpoint("jdbc:postgresql://db/app?password=hunter2"), ("postgresql", "db", None))
        self.assertEqual(endpoint("Server=tcp:sql.example.net,1433;Password=hunter2"), ("sqlserver", "sql.example.net", 1433))
        self.assertEqual(endpoint("Host=db;Port=5432;Password=hunter2"), ("tcp", "db", 5432))
        self.assertIsNone(endpoint("hunter2"))

    def test_a_password_with_a_slash_is_not_taken_for_a_host(self):
        self.assertIsNone(endpoint("https://hunter2/more@db.example.com/x"))

    def found(self, files=("api/appsettings.json", "compose.yaml", "k8s/api.yaml")):
        known = merge([compose(FIXTURE, ["compose.yaml"]), kubernetes(FIXTURE, ["k8s/api.yaml"])])
        return config(FIXTURE, list(files), known.parts)

    def test_a_setting_that_names_a_part_is_a_fact(self):
        links = {(l.source, l.target, l.protocol, l.file, l.line, l.certainty) for l in self.found().links}
        self.assertEqual(links, {("api", "db", "TCP", "api/appsettings.json", 4, "fact"),
                                 ("api", "db", "TCP", "compose.yaml", 9, "fact"),
                                 ("web", "api", "HTTP", "compose.yaml", 5, "fact"),
                                 ("api", "db", "TCP", "k8s/api.yaml", 13, "fact")})

    def test_no_value_is_kept(self):
        self.assertNotIn("hunter2", repr(self.found()))

    def test_an_unknown_host_is_a_guess(self):
        with repo(**{"compose.yaml": "services:\n  api:\n    environment:\n      - PAY_URL=https://pay.example.com/x\n"}) as d:
            parts = compose(Path(d), ["compose.yaml"]).parts
            [link] = config(Path(d), ["compose.yaml"], parts).links
            self.assertEqual((link.target, link.protocol, link.certainty, link.line), ("pay.example.com", "HTTPS", "guess", 4))

POLICY = """apiVersion: apps/v1
kind: Deployment
metadata: {name: web}
spec: {template: {metadata: {labels: {app: web}}, spec: {containers: [{image: x}]}}}
---
apiVersion: apps/v1
kind: Deployment
metadata: {name: api}
spec: {template: {metadata: {labels: {app: api}}, spec: {containers: [{image: x}]}}}
---
apiVersion: networking.k8s.io/v1
kind: NetworkPolicy
metadata: {name: to-api}
spec:
  podSelector: {matchLabels: {app: api}}
  ingress:
    - from:
        - podSelector: {matchLabels: {app: web}}
        - ipBlock: {cidr: 10.0.0.0/8}
---
apiVersion: networking.k8s.io/v1
kind: NetworkPolicy
metadata: {name: from-api}
spec:
  podSelector: {matchLabels: {app: api}}
  egress:
    - to:
        - podSelector: {matchLabels: {app: web}}
        - namespaceSelector: {}
          podSelector: {matchLabels: {app: web}}
"""


class Gaps(unittest.TestCase):
    def test_a_network_policy_suggests_who_calls_whom(self):
        with repo(**{"k8s/a.yaml": POLICY}) as d:
            links = kubernetes(Path(d), ["k8s/a.yaml"]).links
            self.assertEqual({(l.source, l.target, l.certainty, l.rule) for l in links},
                             {("web", "api", "guess", "network policy allows"), ("api", "web", "guess", "network policy allows")})

    def test_gateways_queues_and_vaults_are_parts(self):
        tf = """resource "azurerm_api_management" "apim" {}
resource "azurerm_servicebus_namespace" "bus" {}
resource "azurerm_key_vault" "vault" {}
"""
        with repo(**{"main.tf": tf}) as d:
            self.assertEqual({p.key: p.type for p in terraform(Path(d), ["main.tf"], None).parts},
                             {"apim": "service", "bus": "database", "vault": "database"})

    def test_a_plan_shows_those_and_what_the_internet_reaches(self):
        found = terraform(FIXTURE, [], ROOT / "examples" / "azure-claims-platform" / "plan.json")
        parts = {p.key: (p.type, p.certainty) for p in found.parts}
        self.assertEqual([parts.get(k) for k in ("apim", "bus", "vault")],
                         [("service", "fact"), ("database", "fact"), ("database", "fact")])
        self.assertEqual(parts["internet-users"], ("actor", "guess"))
        self.assertIn(("internet-users", "edge", "guess"), [(l.source, l.target, l.certainty) for l in found.links])


if __name__ == "__main__":
    unittest.main()
