"""Tests for tools/drift.py. Run from the repository root: python3 -m unittest tests.test_drift"""
import json, subprocess, sys, tempfile, unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
DRIFT = ROOT / "tools" / "drift.py"
TYPES = ["aws_db_instance", "aws_s3_bucket"]


def node(nid, type_="service", runtime=None):
    n = {"unique-id": nid, "node-type": type_, "name": nid, "description": nid}
    if runtime is not None:
        n["metadata"] = [{"runtime": runtime}]
    return n


def link(a, b):
    return {"unique-id": f"r-{a}-{b}",
            "relationship-type": {"connects": {"source": {"node": a}, "destination": {"node": b}}}}


class Case(unittest.TestCase):
    def drift(self, nodes, inventory, *, links=(), flag="--compose", extra=()):
        with tempfile.TemporaryDirectory() as tmp:
            arch, given = Path(tmp, "a.json"), Path(tmp, "input")
            arch.write_text(json.dumps({"nodes": nodes, "relationships": list(links)}))
            given.write_text(inventory if isinstance(inventory, str) else json.dumps(inventory))
            run = subprocess.run([sys.executable, "-B", DRIFT, "--arch", arch, flag, given, "--json", *extra],
                                 capture_output=True, text=True)
            return run

    def findings(self, *args, **kwargs):
        run = self.drift(*args, **kwargs)
        self.assertIn(run.returncode, (0, 1), run.stderr)
        return json.loads(run.stdout)

    def one(self, *args, **kwargs):
        found = [f for f in self.findings(*args, **kwargs) if f["severity"] != "info"]
        self.assertEqual(len(found), 1, found)
        return found[0]


def controlled(control, checks):
    return {"x": {"requirements": [{"config": {"control-id": control, "enforcement": checks}}]}}


def enforce(repo, *args):
    return subprocess.run([sys.executable, "-B", ROOT / "tools/enforce.py", "--arch", Path(repo, "a.json"),
                           "--repo", repo, *args], capture_output=True, text=True)


def compose(**services):
    return {"services": services}


def plan(*resources, key="values"):
    return {key: {"root_module": {"resources": list(resources)}}}


def resource(address, **values):
    return {"address": address, "type": address.split(".")[0], "mode": "managed", "values": values}


class Compose(Case):
    def test_missing_service(self):
        f = self.one([node("api"), node("db", "database")], compose(api={}))
        self.assertEqual((f["severity"], f["source"], f["element"]), ("error", "drift", "db"))
        self.assertIn("not deployed", f["message"])
        self.assertEqual(set(f), {"severity", "source", "element", "control", "message", "file", "line"})

    def test_declared_service_name(self):
        self.assertEqual(self.findings([node("api", runtime={"compose-service": "orders"})], compose(orders={})), [])
        found = self.findings([node("web", "webclient", {"compose-service": "nginx"})], compose(other={}))
        self.assertEqual([x["element"] for x in found if x["severity"] == "error"], ["web"])

    def test_actors_and_external_parts_are_not_expected(self):
        nodes = [node("customer", "actor"), node("shop", "system"), node("pay", runtime={"external": True}), node("api")]
        self.assertEqual(self.findings(nodes, compose(api={})), [])

    def test_part_deployed_by_terraform_is_not_missing_from_compose(self):
        found = self.findings([node("api"), node("db", "database", {"terraform-address": "aws_db_instance.db"})],
                              compose(api={}))
        self.assertEqual([(f["severity"], f["element"]) for f in found], [("info", "db")])

    def test_property_drift(self):
        f = self.one([node("api", runtime={"mounts-docker-socket": False})],
                     compose(api={"volumes": ["/var/run/docker.sock:/var/run/docker.sock"]}))
        self.assertEqual((f["severity"], f["element"]), ("error", "api"))
        self.assertIn("mounts-docker-socket", f["message"])

    def test_unknown_runtime_property_is_reported(self):
        f = self.one([node("api", runtime={"mount-docker-socket": False})], compose(api={}))
        self.assertEqual((f["severity"], f["element"]), ("warning", "api"))
        self.assertIn("mount-docker-socket", f["message"])

    def test_unmodelled_service(self):
        f = self.one([node("api")], compose(api={}, cache={}))
        self.assertEqual(f["severity"], "warning")
        self.assertIn("cache", f["message"])

    def test_unreachable(self):
        f = self.one([node("web"), node("api")], compose(web={"networks": ["a"]}, api={"networks": {"b": None}}),
                     links=[link("web", "api")])
        self.assertEqual((f["severity"], f["element"]), ("error", "r-web-api"))

    def test_no_networks_means_the_default_network(self):
        services = compose(web={}, api={"networks": ["default"]}, db={"networks": {"default": {}}})
        nodes = [node("web"), node("api"), node("db")]
        self.assertEqual(self.findings(nodes, services, links=[link("web", "api"), link("api", "db")]), [])

    def reach(self, networks, joined, want=False):
        services = {"services": {"web": {"networks": joined}}, "networks": networks}
        return self.findings([node("web", runtime={"reaches-external-network": want})], services)

    def test_a_network_the_file_does_not_settle_is_not_verified(self):
        for networks in ({}, {"other": {"external": True}}, {"other": {"external": {"name": "x"}}}):
            with self.subTest(networks):
                found = self.reach({"back": {"internal": True}, **networks}, ["back", "other"])
                self.assertEqual([f["severity"] for f in found], ["info"], found)
                self.assertIn("not verified", found[0]["message"])
                self.assertIn("other", found[0]["message"])

    def test_a_known_open_network_still_counts_beside_an_unknown_one(self):
        self.assertEqual(self.reach({"front": None}, ["front", "other"], want=True), [])
        self.assertEqual(self.reach({"front": None}, ["front", "other"])[0]["severity"], "error")

    def test_internal_networks_are_not_judged_beside_an_unknown_one(self):
        services = {"services": {"web": {"networks": ["back", "other"]}}, "networks": {"back": {"internal": True}}}
        found = self.findings([node("web", runtime={"internal-networks": ["back", "other"]})], services)
        self.assertEqual([f["severity"] for f in found], ["info"], found)

    def test_a_shared_unknown_network_is_said_not_to_be_judged(self):
        services = compose(web={"networks": ["other"]}, db={"networks": ["other"]})
        nodes = [node("web"), node("db", "database")]
        found = self.findings(nodes, services)
        self.assertEqual([f["severity"] for f in found], ["info"], found)
        self.assertIn("other", found[0]["message"])
        self.assertEqual(self.findings(nodes, services, links=[link("web", "db")]), [])

    def test_network_mode(self):
        nodes = [node("web"), node("api")]
        shared = compose(web={"network_mode": "service:api"}, api={"networks": ["b"]})
        self.assertEqual(self.findings(nodes, shared, links=[link("web", "api")]), [])
        host = self.findings(nodes, compose(web={"network_mode": "host"}, api={"networks": ["b"]}),
                             links=[link("web", "api")])
        self.assertEqual([(f["severity"], f["element"]) for f in host], [("info", "r-web-api")])

    def test_undocumented_path(self):
        services = {"services": {"web": {"networks": ["back"]}, "db": {"networks": ["back"]}},
                    "networks": {"back": {"internal": True}}}
        f = self.one([node("web"), node("db", "database")], services)
        self.assertEqual((f["severity"], f["element"]), ("error", "web"))
        self.assertIn("db", f["message"])

    def test_empty_or_wrong_input_is_not_a_clean_result(self):
        for content in ["", "services: {}", "name: x", "KEY=1", "include: [a.yaml]\nservices: {api: {}}",
                        "services: {api: {extends: {service: base}}}"]:
            run = self.drift([node("api")], content)
            self.assertEqual(run.returncode, 2, content)
            self.assertEqual(run.stdout, "", content)

    def test_broken_yaml_does_not_quote_the_file(self):
        run = self.drift([node("api")], "services:\n  api:\n    environment: {TOKEN: s3cr3t\n")
        self.assertEqual(run.returncode, 2)
        self.assertIn("line", run.stderr)
        self.assertNotIn("s3cr3t", run.stdout + run.stderr)

    def test_env_file_is_refused(self):
        with tempfile.TemporaryDirectory() as tmp:
            Path(tmp, "a.json").write_text('{"nodes": [], "relationships": []}')
            Path(tmp, ".env").write_text("services: {api: {}}\n")
            run = subprocess.run([sys.executable, "-B", DRIFT, "--arch", Path(tmp, "a.json"),
                                  "--compose", Path(tmp, ".env"), "--json"], capture_output=True, text=True)
            self.assertEqual(run.returncode, 2, run.stdout)


class Terraform(Case):
    db = node("db", "database", {"terraform-address": "aws_db_instance.db", "publicly_accessible": False})

    def check(self, nodes, inventory, **kwargs):
        return self.findings(nodes, inventory, flag="--terraform", extra=("--tf-types", ",".join(TYPES)), **kwargs)

    def errors(self, *args, **kwargs):
        return [f for f in self.check(*args, **kwargs) if f["severity"] != "info"]

    def test_attribute_drift(self):
        [f] = self.errors([self.db], plan(resource("aws_db_instance.db", publicly_accessible=True)))
        self.assertEqual((f["severity"], f["element"]), ("error", "db"))
        self.assertIn("publicly_accessible", f["message"])

    def test_missing_resource(self):
        found = self.errors([self.db], plan(resource("aws_s3_bucket.files")))
        self.assertEqual([(f["severity"], f["element"]) for f in found], [("error", "db"), ("warning", None)])

    def test_planned_values_are_read(self):
        inventory = plan(resource("aws_db_instance.db", publicly_accessible=False), key="planned_values")
        self.assertEqual(self.errors([self.db], inventory), [])

    def test_counted_resource(self):
        inventory = plan(resource("aws_db_instance.db[0]", publicly_accessible=False),
                         resource("aws_db_instance.db[1]", publicly_accessible=True))
        [f] = self.errors([self.db], inventory)
        self.assertIn("aws_db_instance.db[1]", f["message"])

    def test_child_module(self):
        inventory = {"planned_values": {"root_module": {"child_modules": [
            {"resources": [resource("aws_db_instance.db", publicly_accessible=False)]}]}}}
        self.assertEqual(self.errors([self.db], inventory), [])

    def test_helpers_and_data_sources_are_not_unmodelled(self):
        data = dict(resource("aws_s3_bucket.existing"), mode="data")
        inventory = plan(resource("random_id.suffix"), data,
                         resource("aws_db_instance.db", publicly_accessible=False))
        self.assertEqual(self.errors([self.db], inventory), [])

    def test_part_without_an_address_is_said_not_to_be_compared(self):
        found = self.check([node("api")], plan(resource("random_id.suffix")))
        self.assertEqual({f["severity"] for f in found}, {"info"})
        self.assertIn("api", [f["element"] for f in found])

    def test_connections_are_said_not_to_be_compared(self):
        found = self.check([node("a", "actor"), node("b", "actor")], plan(resource("random_id.x")),
                           links=[link("a", "b")])
        self.assertTrue(any("connections" in f["message"] for f in found), found)

    def test_sensitive_value_is_not_printed(self):
        secret = resource("aws_db_instance.db", password="s3cr3t")
        secret["sensitive_values"] = {"password": True}
        nodes = [node("db", "database", {"terraform-address": "aws_db_instance.db", "password": "expected"})]
        run = self.drift(nodes, plan(secret), flag="--terraform")
        self.assertEqual(run.returncode, 1, run.stderr)
        self.assertIn("(sensitive)", run.stdout)
        self.assertNotIn("s3cr3t", run.stdout)

    def test_empty_or_wrong_input_is_not_a_clean_result(self):
        for content in ["", "[]", "{}", '{"values": {"root_module": {}}}', "not json"]:
            run = self.drift([self.db], content, flag="--terraform")
            self.assertEqual(run.returncode, 2, content)


class Enforce(unittest.TestCase):
    def test_socket_holder_named_by_its_node_id(self):
        holder = node("guard", runtime={"mounts-docker-socket": True})
        holder["controls"] = {"x": {"requirements": [{"config": {"control-id": "SEC-SOCK", "enforcement": [
            {"check": "compose-socket-holders", "message": "socket"}]}}]}}
        with tempfile.TemporaryDirectory() as tmp:
            Path(tmp, "a.json").write_text(json.dumps({"nodes": [holder], "relationships": []}))
            Path(tmp, "compose.yaml").write_text("services: {guard: {volumes: ['/var/run/docker.sock:/s']}}")
            run = subprocess.run([sys.executable, "-B", ROOT / "tools/enforce.py", "--arch", Path(tmp, "a.json"),
                                  "--repo", tmp], capture_output=True, text=True)
            self.assertEqual(run.returncode, 0, run.stdout + run.stderr)


class Encodings(unittest.TestCase):
    """PowerShell writes `>` redirects as UTF-16, and other Windows tools add a byte-order mark."""
    PLAN = json.dumps(plan(resource("aws_db_instance.db", publicly_accessible=False)))
    CODECS = ("utf-8-sig", "utf-16", "utf-16-be")

    def encode(self, text, codec):
        return (b"\xfe\xff" if codec == "utf-16-be" else b"") + text.encode(codec)

    def test_drift_reads_them(self):
        inputs = [("--terraform", self.PLAN, [node("db", "database", {"terraform-address": "aws_db_instance.db"})]),
                  ("--compose", "services: {api: {}}\n", [node("api")])]
        for codec in self.CODECS:
            for flag, text, nodes in inputs:
                with self.subTest(codec=codec, flag=flag), tempfile.TemporaryDirectory() as tmp:
                    Path(tmp, "a.json").write_text(json.dumps({"nodes": nodes, "relationships": []}))
                    Path(tmp, "input").write_bytes(self.encode(text, codec))
                    run = subprocess.run([sys.executable, "-B", DRIFT, "--arch", Path(tmp, "a.json"),
                                          flag, Path(tmp, "input")], capture_output=True, text=True)
                    self.assertEqual(run.returncode, 0, run.stdout + run.stderr)

    def test_control_checks_read_them(self):
        checks = [{"check": "tf-attribute", "resource-type": "aws_db_instance", "attribute": "publicly_accessible",
                   "equals": False, "message": "private"},
                  {"check": "compose-images-pinned", "message": "pin"}]
        db = node("db", "database")
        db["controls"] = controlled("SEC-X", checks)
        for codec in self.CODECS:
            with self.subTest(codec=codec), tempfile.TemporaryDirectory() as tmp:
                Path(tmp, "a.json").write_text(json.dumps({"nodes": [db], "relationships": []}))
                Path(tmp, "plan.json").write_bytes(self.encode(self.PLAN, codec))
                Path(tmp, "compose.yaml").write_bytes(self.encode("services: {db: {image: 'pg:17'}}\n", codec))
                run = enforce(tmp, "--tfshow", Path(tmp, "plan.json"))
                self.assertEqual(run.returncode, 0, run.stdout + run.stderr)


class DesignControls(unittest.TestCase):
    """Controls on the design as a whole, not on one part."""

    def run_on(self, checks, *extra):
        with tempfile.TemporaryDirectory() as tmp:
            Path(tmp, "a.json").write_text(json.dumps(
                {"nodes": [], "relationships": [], "controls": controlled("SEC-X", checks)}))
            Path(tmp, ".env").write_text("x")
            run = enforce(tmp, "--json", *extra)
            return run.returncode, json.loads(run.stdout)

    def test_their_checks_run(self):
        code, [f] = self.run_on([{"check": "forbid-file", "paths": [".env"], "message": "no env"}])
        self.assertEqual((code, f["severity"], f["element"], f["control"]), (1, "error", None, "SEC-X"))

    def test_said_not_verified_when_nothing_reads_the_input(self):
        code, [f] = self.run_on([], "--only", "terraform")
        self.assertEqual((code, f["severity"], f["element"], f["control"]), (0, "info", None, "SEC-X"))
        self.assertIn("not verified", f["message"])


class Text(unittest.TestCase):
    def test_sample_still_prints_its_findings(self):
        run = subprocess.run([sys.executable, "-B", DRIFT, "--arch", ROOT / "models/drift/az.architecture.json",
                              "--terraform", ROOT / "models/drift/fixture.tfshow.json"], capture_output=True, text=True)
        self.assertEqual(run.returncode, 1, run.stderr)
        self.assertRegex(run.stdout, r"(?m)^DRIFT    node ")


if __name__ == "__main__":
    unittest.main()
