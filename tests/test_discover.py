import json, sys, tempfile, time, unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT / "tools"))
from discover_deploy import compose, dockerfiles, kubernetes, terraform
from discover_code import code
from discover import discover, written
from discover_model import Found, chosen, merge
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


def service(*names):
    return "services:\n" + "".join(f"  {n}: {{image: nginx}}\n" for n in names)


class Included(unittest.TestCase):
    def certainty(self, **files):
        parts, _, _ = drafted({name.replace("__", "/"): text for name, text in files.items()})
        return {key: p.certainty for key, p in parts.items()}

    def test_a_file_the_include_list_leaves_out_is_a_guess(self):
        root = "include:\n  - a/compose.yaml\n  # - b/compose.yaml\n" + service("front")
        self.assertEqual(self.certainty(**{"compose.yaml": root, "a__compose.yaml": service("live"),
                                           "b__compose.yaml": service("gone")}),
                         {"front": "fact", "live": "fact", "gone": "guess"})

    def test_includes_are_followed_through_variables_long_forms_and_other_files(self):
        root = """include:
  - ${STACKS}/a/compose.yaml
  - path: ["${DIR:-b}/compose.yaml"]
    env_file: b/.env
"""
        self.assertEqual(self.certainty(**{"compose.yaml": root, "stacks__a__compose.yaml": "include: [../c/compose.yaml]\n" + service("one"),
                                           "b__compose.yaml": service("two"), "stacks__c__compose.yaml": service("three"),
                                           "d__compose.yaml": service("gone")}),
                         {"one": "fact", "two": "fact", "three": "fact", "gone": "guess"})

    def test_a_project_with_its_own_name_is_still_deployed(self):
        self.assertEqual(self.certainty(**{"compose.yaml": "include: [a/compose.yaml]\n", "a__compose.yaml": service("one"),
                                           "mon__compose.yaml": "name: monitoring\n" + service("two")}),
                         {"one": "fact", "two": "fact"})

    def test_nothing_is_demoted_when_an_include_cannot_be_read(self):
        self.assertEqual(self.certainty(**{"compose.yaml": "include: ['${STACK}']\n" + service("one"),
                                           "a__compose.yaml": service("two")}), {"one": "fact", "two": "fact"})

    def test_a_dockerfile_does_not_bring_back_a_service_left_out(self):
        self.assertEqual(self.certainty(**{"compose.yaml": "include: [a/compose.yaml]\n", "a__compose.yaml": service("one"),
                                           "qr__compose.yaml": "services:\n  qr: {build: .}\n",
                                           "qr__Dockerfile": "FROM alpine\n"}), {"one": "fact", "qr": "guess"})

    def test_a_file_named_for_a_project_is_a_compose_file(self):
        self.assertEqual(self.certainty(**{"autoscale.compose.yaml": service("scaler")}), {"scaler": "fact"})


class Proxy(unittest.TestCase):
    COMPOSE = """services:
  caddy: {image: caddy}
  blog: {image: nginx}
  home: {image: nginx}
  torrent: {image: nginx, container_name: torr}
  login: {image: nginx}
"""

    def links(self, caddyfile):
        _, links, _ = drafted({"compose.yaml": self.COMPOSE, "Caddyfile": caddyfile})
        return links

    def test_each_upstream_of_a_route_is_a_connection(self):
        self.assertEqual(self.links("""{
  email a@example.com
}
a.example.com {
  reverse_proxy blog:4321  # reverse_proxy home:1
  # reverse_proxy home:3000
}
b.example.com {
  forward_auth login:4180 {
    uri /auth
  }
  reverse_proxy @lan https://torr:9091 {
    transport http
  }
}
"""), {("caddy", "blog"): "fact", ("caddy", "login"): "fact", ("caddy", "torrent"): "fact"})

    def test_upstreams_passed_to_a_snippet_are_followed(self):
        self.assertEqual(self.links("""(wake) {
  handle {
    reverse_proxy {args[1]}
  }
}
(page) {
  import wake {args[0]} {args[1]}
}
(unused) {
  reverse_proxy blog:1
}
a.example.com {
  import page home home:3000
}
"""), {("caddy", "home"): "fact"})

    def test_an_address_that_is_no_part_is_a_guess_and_this_machine_is_nothing(self):
        self.assertEqual(self.links("""a.example.com {
  reverse_proxy 10.0.0.9:80
  reverse_proxy localhost:8080
  reverse_proxy {$UPSTREAM}
}
"""), {("caddy", "part-10-0-0-9"): "guess"})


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

class TestFiles(unittest.TestCase):
    def test_test_files_beside_the_code_and_e2e_folders_are_left_out(self):
        names = ["web/src/links.test.ts", "web/src/links.spec.jsx", "web/e2e/totp.ts", "pkg/store_test.go",
                 "app/test_client.py", "app/client_test.py"]
        found = Found()
        kept = list(chosen(found, names + ["web/src/latest.ts", "app/contest.py", "deploy/compose.test.yaml"],
                           lambda f: True))
        self.assertEqual(kept, ["app/contest.py", "deploy/compose.test.yaml", "web/src/latest.ts"])
        self.assertEqual(sorted(f for f, _ in found.unread), sorted(names))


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


def drafted(files, claims=()):
    """What discover finds in a repository of these files: ({key: part}, {(source, target): certainty}, unread)."""
    with repo(**files) as d:
        found = discover(Path(d), sorted(files), claims=claims)
    return {p.key: p for p in found.parts}, {(l.source, l.target): l.certainty for l in found.links}, dict(found.unread)


def workload(name, kind="Deployment", namespace=None, env="", image="x"):
    where = f", namespace: {namespace}" if namespace else ""
    return (f"apiVersion: apps/v1\nkind: {kind}\nmetadata: {{name: {name}{where}}}\n"
            f"spec: {{template: {{spec: {{containers: [{{image: {image}, env: [{env}]}}]}}}}}}\n")


class Secrets(unittest.TestCase):
    URLS = ("https://hunter2/x@db.example.com/x", "https://hunter2?x@db.example.com/x", "https://hunter2#x@db.example.com/x",
            "https://hunter2 x@db.example.com/x", "https://hunter2'x@db.example.com/x")

    def test_no_piece_of_a_credential_is_kept_whatever_it_holds(self):
        for url in self.URLS:
            for files in ({"api/settings.json": json.dumps({"UPSTREAM_URL": url})}, {"api/settings.ini": f"UPSTREAM_URL={url}\n"},
                          {"api/package.json": "{}", "api/index.js": f'call("{url}")\n'}):
                with self.subTest(url=url, file=[*files][-1]), repo(**{"compose.yaml": "services:\n  api: {build: ./api}\n", **files}) as d:
                    found = discover(Path(d), ["compose.yaml", *files])
                    self.assertNotIn("hunter2", repr(found) + repr(written(found)))


class Odd(unittest.TestCase):
    """One odd file is named, and neither stops the draft nor holds it up."""
    GOOD = {"compose.yaml": "services:\n  api: {build: ./api}\n  db: {image: postgres}\n"}

    def test_a_file_that_cannot_be_read_is_named_and_the_rest_is_drafted(self):
        deep = '{"a":' * 60000 + "1" + "}" * 60000
        for name, text in {"k8s/x.yaml": 'apiVersion: v1\nkind: "\\UFFFFFFFF"\n', "x/compose.yaml": 'services: "\\UFFFFFFFF"\n',
                           "api/x.yaml": 'a: "\\UFFFFFFFF"\n', "api/package.json": "[]", "api/pyproject.toml": "a = " + "[" * 60000,
                           "api/x.json": deep}.items():
            with self.subTest(name):
                files = {**self.GOOD, "api/index.js": "x\n", name: text}
                parts, _, unread = drafted(files)
                self.assertLessEqual({"api", "db"}, set(parts))
                self.assertIn(name, unread)

    def test_a_deeply_nested_manifest_does_not_stop_the_draft(self):
        # Some versions of Python can read this and some cannot, so whether it is named is not checked.
        parts, _, _ = drafted({**self.GOOD, "api/index.js": "x\n", "api/package.json": '{"a":' * 60000 + "1" + "}" * 60000})
        self.assertLessEqual({"api", "db"}, set(parts))

    def test_deep_python_is_named(self):
        parts, _, unread = drafted({**self.GOOD, "api/requirements.txt": "x\n", "api/a.py": "x = " + "-" * 200000 + "1\n"})
        self.assertIn("api", parts)
        self.assertIn("api/a.py", unread)

    def test_yaml_that_holds_itself_is_read(self):
        parts, links, _ = drafted({**self.GOOD, "api/x.yaml": "a: &a [*a]\nDB_URL: postgres://db/x\n",
                                   "y/compose.yaml": "services: &s\n  <<: *s\n  solo: {image: x}\n"})
        self.assertIn("solo", parts)
        self.assertEqual(links["api", "db"], "fact")

    def test_an_impossible_port_is_no_port(self):
        self.assertEqual(endpoint("Host=db;Port=\u00b2"), ("tcp", "db", None))
        self.assertEqual(endpoint("Host=db;Port=" + "9" * 5000), ("tcp", "db", None))
        self.assertIsNone(endpoint("tcp://db:" + "9" * 5000))

    def test_a_missing_plan_is_named(self):
        with self.assertRaisesRegex(Exception, "nowhere.json"):
            terraform(FIXTURE, [], Path("/nowhere.json"))

    def test_small_files_do_not_hold_it_up(self):
        aliases = "a0: &a0 [x, x]\n" + "".join(f"a{n}: &a{n} [{', '.join([f'*a{n - 1}'] * 9)}]\n" for n in range(1, 25))
        merges = "x0: &x0 {image: x}\n" + "".join(f"x{n}: &x{n} {{<<: [{', '.join([f'*x{n - 1}'] * 9)}]}}\n" for n in range(1, 25))
        for label, name, text in (("aliases", "api/x.yaml", aliases), ("merges", "m/compose.yaml", merges + "services:\n  big: *x24\n"),
                                  ("blank yaml", "k8s/x.yaml", "apiVersion: v1\n" + "\n" * 400000), ("blank tf", "x.tf", "\n" * 400000),
                                  ("blank body", "x.tf", 'resource "aws_db_instance" "a" {\n' + "\n" * 400000 + "}\n"),
                                  ("unclosed blocks", "x.tf", 'resource "aws_db_instance" "a" {\n' * 12000),
                                  ("unclosed comments", "x.tf", "/*\n" * 150000), ("unclosed heredocs", "x.tf", "a = <<A\n" * 50000),
                                  ("json comments", "api/x.json", "/*\n" * 150000), ("spaces", "api/x.ini", "a=" + " " * 400000 + "x\n"),
                                  ("quotes", "x.tf", '\\"' * 200000), ("requirements", "api/requirements.txt", "pkg\n" * 100000)):
            with self.subTest(label):
                start = time.monotonic()
                parts, _, _ = drafted({**self.GOOD, "api/a.py": "x = 1\n", name: text})
                self.assertLess(time.monotonic() - start, 20)
                self.assertIn("api", parts)


class Distinct(unittest.TestCase):
    """Two things stay two parts, however alike their names."""

    def test_a_queue_is_not_the_service_of_the_same_name(self):
        for resource in ('resource "aws_sqs_queue" "orders" {}\n', 'resource "aws_db_instance" "main" {\n  name = "orders"\n}\n'):
            with self.subTest(resource):
                parts, links, _ = drafted({"compose.yaml": "services:\n  orders: {image: x}\n  api:\n    image: x\n"
                                                           "    environment: {ORDERS_URL: 'http://orders:80'}\n", "main.tf": resource})
                self.assertEqual((parts["orders"].type, parts["orders"].runtime), ("service", {}))
                self.assertEqual(sorted(p.type for p in parts.values()), ["database", "service", "service"])
                self.assertEqual(links["api", "orders"], "fact")

    def test_two_folders_of_one_name(self):
        parts, _, _ = drafted({"compose.yaml": "services:\n  api: {build: ./shop/api}\n", "shop/api/Dockerfile": "FROM x\n",
                               "billing/api/Dockerfile": "FROM x\n"})
        self.assertEqual({k: p.root for k, p in parts.items()}, {"api": "shop/api", "api-2": "billing/api"})

    def test_code_in_another_folder_of_that_name(self):
        parts, _, _ = drafted({"compose.yaml": "services:\n  api: {build: ./shop/api}\n",
                               "billing/api/package.json": "{}", "billing/api/a.js": "x\n"})
        self.assertEqual({k: (p.root, p.certainty) for k, p in parts.items()},
                         {"api": ("shop/api", "fact"), "api-2": ("billing/api", "guess")})

    def test_a_dockerfile_other_than_the_one_named(self):
        parts, _, _ = drafted({"compose.yaml": "services:\n  api: {build: {context: ., dockerfile: Dockerfile.x}}\n", "api/Dockerfile": "FROM x\n"})
        self.assertEqual({k: p.build for k, p in parts.items()}, {"api": "Dockerfile.x", "api-2": "api/Dockerfile"})

    def test_a_workload_that_could_be_either_of_two_is_neither(self):
        project = "services:\n  api: {image: x}\n"
        parts, _, _ = drafted({"a/compose.yaml": project, "b/compose.yaml": project, "k.yaml": workload("api")})
        self.assertEqual(sorted(parts), ["api", "api-2", "b-api"])

    def test_a_service_reaches_only_its_own_namespace(self):
        labels = "spec: {template: {metadata: {labels: {app: b}}, spec: {containers: [{image: x}]}}}\n"
        pods = "---\n".join(f"apiVersion: apps/v1\nkind: Deployment\nmetadata: {{name: {n}, namespace: {n}}}\n{labels}" for n in ("one", "two"))
        service = "---\napiVersion: v1\nkind: Service\nmetadata: {name: front, namespace: two}\nspec: {selector: {app: b}}\n"
        parts, _, _ = drafted({"k.yaml": pods + service})
        self.assertEqual({k: p.hosts for k, p in parts.items()}, {"one": {"one"}, "two": {"two", "front"}})

    def test_a_resource_inside_another_is_not_one(self):
        self.assertEqual(sorted(drafted({"x.tf": 'resource "aws_db_instance" "a" {\n  resource "aws_db_instance" "b" {}\n}\n'})[0]), ["a"])

    def test_two_compose_projects(self):
        project = "services:\n  api:\n    image: x\n    depends_on: [cache]\n    environment: {DB_URL: 'postgres://db/x'}\n  db: {image: postgres}\n  cache: {image: redis}\n"
        parts, links, _ = drafted({"shop/compose.yaml": project, "billing/compose.yaml": project})
        self.assertEqual(sorted(parts), ["api", "cache", "db", "shop-api", "shop-cache", "shop-db"])
        self.assertEqual(links, {("api", "db"): "fact", ("shop-api", "shop-db"): "fact",
                                 ("api", "cache"): "guess", ("shop-api", "shop-cache"): "guess"})

    def test_workloads_of_one_name(self):
        env = "{name: DB_URL, value: 'postgres://db/x'}"
        parts, links, _ = drafted({"a.yaml": workload("web", namespace="one") + "---\n" + workload("web", namespace="two", env=env),
                                   "b.yaml": workload("web", "StatefulSet", "one") + "---\n" + workload("db", image="postgres")})
        self.assertEqual(sorted(parts), ["db", "two-web", "web", "web-statefulset"])
        self.assertEqual(links, {("two-web", "db"): "fact"})

    def test_an_overlay_is_the_same_workload(self):
        parts, _, _ = drafted({"base/a.yaml": workload("web"), "prod/a.yaml": workload("web", namespace="prod")})
        self.assertEqual(sorted(parts), ["web"])

    def test_one_compose_part_does_not_take_in_two_workloads(self):
        parts, _, _ = drafted({"compose.yaml": "services:\n  web: {image: x}\n",
                               "a.yaml": workload("web", namespace="one") + "---\n" + workload("web", namespace="two")})
        self.assertEqual(sorted(parts), ["two-web", "web"])


class Same(unittest.TestCase):
    """One thing is one part, whatever each file calls it."""

    def test_a_compose_dockerfile_elsewhere(self):
        parts, _, _ = drafted({"compose.yaml": "services:\n  backend: {build: {context: ., dockerfile: services/api/Dockerfile}}\n",
                               "services/api/Dockerfile": "FROM x\n", "services/api/package.json": "{}", "services/api/a.js": "x\n"})
        self.assertEqual({k: p.certainty for k, p in parts.items()}, {"backend": "fact"})

    def test_a_folder_built_under_another_name(self):
        parts, links, _ = drafted({"compose.yaml": "services:\n  backend: {build: ./api}\n  store: {image: postgres}\n",
                                   "api/Dockerfile": "FROM x\n", "api/requirements.txt": "psycopg\n", "api/a.py": "import psycopg\n"})
        self.assertEqual((sorted(parts), links), (["backend", "store"], {("backend", "store"): "guess"}))

    def test_a_workload_and_its_dockerfile_share_only_a_service_name(self):
        service = "---\napiVersion: v1\nkind: Service\nmetadata: {name: api}\nspec: {selector: {app: b}}\n"
        body = "apiVersion: apps/v1\nkind: Deployment\nmetadata: {name: backend}\nspec: {template: {metadata: {labels: {app: b}}, spec: {containers: [{image: x}]}}}\n"
        parts, _, _ = drafted({"k.yaml": body + service, "src/api/Dockerfile": "FROM x\n"})
        self.assertEqual({k: p.root for k, p in parts.items()}, {"backend": "src/api"})

    def test_code_in_two_folders_of_one_program(self):
        parts, _, _ = drafted({"compose.yaml": "services:\n  shop: {build: {context: ., dockerfile: api/Dockerfile}}\n",
                               "requirements.txt": "x\n", "a.py": "x = 1\n", "api/requirements.txt": "x\n", "api/a.py": "x = 1\n"})
        self.assertEqual({k: p.hosts for k, p in parts.items()}, {"shop": {"shop"}})

    def test_a_resource_written_twice_is_one(self):
        block = 'resource "aws_db_instance" "a" {}\n'
        self.assertEqual(sorted(drafted({"x.tf": block * 2, "y.tf": block, "other/x.tf": block})[0]), ["a", "a-db-instance"])

    def test_a_dockerfile_deployed_in_two_namespaces(self):
        parts, _, _ = drafted({"k.yaml": workload("web", namespace="one") + "---\n" + workload("web", namespace="two"), "web/Dockerfile": "FROM x\n"})
        self.assertEqual(sorted(parts), ["two-web", "web"])

    def test_two_compose_files_that_build_one_dockerfile(self):
        parts, _, _ = drafted({"compose.yaml": "services:\n  api: {build: ./api}\n", "deploy/compose.yaml": "services:\n  api: {build: ../api}\n"})
        self.assertEqual(sorted(parts), ["api"])

    def test_a_part_keeps_what_each_file_says_of_it(self):
        parts, links, _ = drafted({"compose.yaml": "services:\n  api: {image: x}\n  db: {image: mssql}\n", "k.yaml": workload("api"),
                                   "api/package.json": '{"dependencies": {"pg": "1"}}', "api/a.js": "x\n",
                                   "main.tf": 'resource "aws_db_instance" "x" {}\nresource "azurerm_postgresql_flexible_server" "db" {}\n'})
        self.assertEqual(parts["api"].runtime, {"kubernetes-workload": "Deployment/api"})
        self.assertEqual(links, {("api", "db"): "guess"})

    def test_two_dockerfiles_in_one_folder(self):
        parts, _, _ = drafted({"Dockerfile.api": "FROM x\n", "Dockerfile.worker": "FROM x\n"})
        self.assertEqual(sorted(parts), ["api", "worker"])

    def test_a_dockerfile_for_development_is_not_another_part(self):
        parts, _, unread = drafted({"compose.yaml": "services:\n  web: {build: {context: api, dockerfile: Dockerfile.dev}}\n",
                                    "api/Dockerfile": "FROM x\n", "api/Dockerfile.dev": "FROM x\n"})
        self.assertEqual(sorted(parts), ["web"])
        self.assertIn("api/Dockerfile.dev", unread)

    def test_what_is_deployed_makes_a_guessed_part_a_fact(self):
        claim = {"kind": "part", "id": "worker", "type": "service", "file": "x", "line": 3}
        files = {"compose.yaml": "services:\n  db: {image: postgres}\n", "worker/package.json": "{}", "worker/a.js": "x\n"}
        self.assertEqual(drafted(files)[0]["worker"].certainty, "guess")
        part = drafted(files, [claim])[0]["worker"]
        self.assertEqual((part.certainty, part.file, part.line), ("fact", "x", 3))

    def test_several_stores_of_a_kind_leave_the_choice_open(self):
        parts, links, _ = drafted({"compose.yaml": "services:\n  api: {build: ./api}\n  one: {image: postgres}\n  two: {image: postgres}\n",
                                   "api/package.json": '{"dependencies": {"pg": "1"}}', "api/a.js": "x\n"})
        self.assertEqual((parts["postgres"].certainty, links), ("guess", {("api", "postgres"): "guess"}))


class Owners(unittest.TestCase):
    """A connection is a fact only when it is certain which part makes it and which it reaches."""

    def test_a_setting_makes_a_guessed_connection_a_fact(self):
        _, links, _ = drafted({"compose.yaml": "services:\n  api:\n    image: x\n    depends_on: [db]\n    environment: {DB_HOST: db, MODE: db}\n"
                                               "  db: {image: postgres}\n"})
        self.assertEqual(links, {("api", "db"): "fact"})

    def test_a_policy_for_pods_of_another_namespace_says_nothing_of_these(self):
        policy = POLICY.split("---\n")
        policy[2] = policy[2].replace("        - podSelector: {matchLabels: {app: web}}\n        - ip", "        - namespaceSelector: {}\n          podSelector: {matchLabels: {app: web}}\n        - ip")
        self.assertIn("namespaceSelector", policy[2])
        self.assertEqual(drafted({"k.yaml": "---\n".join(policy[:3])})[1], {})

    def test_a_part_s_own_name_comes_before_another_s_host_name(self):
        _, links, _ = drafted({"compose.yaml": "services:\n  app: {image: x, container_name: web}\n  web:\n    image: x\n"
                                               "    environment: {DB_URL: 'postgres://db/x'}\n  db: {image: postgres}\n"})
        self.assertEqual(links, {("web", "db"): "fact"})

    def test_settings_below_a_part_built_from_the_root_are_a_guess(self):
        _, links, _ = drafted({"compose.yaml": "services:\n  web: {build: .}\n  api: {image: x}\n  db: {image: postgres}\n",
                               "api/settings.yaml": "DB_URL: postgres://db/x\n"})
        self.assertEqual(links, {("web", "db"): "guess"})

    def test_settings_of_a_shared_folder_are_a_guess_for_each(self):
        _, links, _ = drafted({"compose.yaml": "services:\n  api: {build: ./src}\n  worker: {build: ./src}\n  db: {image: postgres}\n",
                               "src/settings.yaml": "DB_URL: postgres://db/x\n"})
        self.assertEqual(links, {("api", "db"): "guess", ("worker", "db"): "guess"})

    def test_the_closest_folder_owns_a_setting(self):
        _, links, _ = drafted({"compose.yaml": "services:\n  web: {build: ./src}\n  api: {build: ./src/api}\n  db: {image: postgres}\n",
                               "src/api/settings.yaml": "DB_URL: postgres://db/x\n"})
        self.assertEqual(links, {("api", "db"): "fact"})

    def test_a_host_two_parts_answer_to_is_a_guess(self):
        _, links, _ = drafted({"a/compose.yaml": "services:\n  db: {image: postgres}\n", "b/compose.yaml": "services:\n  db: {image: postgres}\n",
                               "k.yaml": workload("api", env="{name: DB_URL, value: 'postgres://db/x'}")})
        self.assertEqual(links, {("api", "db"): "guess"})


class Agent(unittest.TestCase):
    FILES = {"compose.yaml": "services:\n  api: {image: x}\n"}
    MAILER = {"kind": "part", "id": "mailer", "type": "service", "file": "a", "line": 1}

    def test_two_quotes_for_a_part_are_one_part(self):
        self.assertEqual(sorted(drafted(self.FILES, [self.MAILER, {**self.MAILER, "line": 9}])[0]), ["api", "mailer"])

    def test_a_part_is_not_linked_to_itself_nor_retyped(self):
        link = {"kind": "link", "from": "api", "to": "api", "protocol": "TCP", "file": "a", "line": 1}
        parts, links, _ = drafted(self.FILES, [{**self.MAILER, "id": "api", "type": "database"}, link])
        self.assertEqual((parts["api"].type, links), ("service", {}))

    def test_a_link_to_no_part_adds_none(self):
        link = {"kind": "link", "from": "api", "to": "ghost", "protocol": "TCP", "file": "a", "line": 1}
        parts, links, _ = drafted(self.FILES, [link])
        self.assertEqual((sorted(parts), links), (["api"], {}))


class NotDeployed(unittest.TestCase):
    def sure(self, **files):
        with repo(**files) as d:
            found = discover(Path(d), sorted(files))
        return {p.key: p.certainty for p in found.parts}

    def test_a_service_behind_a_profile_is_a_guess(self):
        self.assertEqual(self.sure(**{"compose.yaml": "services:\n  app: {image: a}\n  debug: {image: b, profiles: [tools]}\n"}),
                         {"app": "fact", "debug": "guess"})

    def test_lab_and_benchmark_stacks_are_guesses(self):
        one = "services:\n  {}: {{image: a}}\n"
        self.assertEqual(self.sure(**{"compose.yaml": one.format("app"), "lab/compose.yaml": one.format("target"),
                                      "x/bench/compose.yaml": one.format("load")}),
                         {"app": "fact", "target": "guess", "load": "guess"})

    def test_a_repository_that_is_only_a_demo_is_drawn(self):
        self.assertEqual(self.sure(**{"demo/compose.yaml": "services:\n  app: {image: a}\n"}), {"app": "fact"})

    def test_conformance_data_is_test_data(self):
        with repo(**{"compose.yaml": "services:\n  app: {build: .}\n",
                     "spec/conformance/case.json": '{"API_URL": "https://made-up.example.org"}'}) as d:
            found = discover(Path(d), ["compose.yaml", "spec/conformance/case.json"])
        self.assertEqual([p.key for p in found.parts], ["app"])

if __name__ == "__main__":
    unittest.main()
