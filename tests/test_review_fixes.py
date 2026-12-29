"""Ways past the transit and data checks, found in review."""
import json, sys, tempfile, unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT / "tools"))
sys.path.insert(0, str(ROOT / "tests"))
from enforce import run
from test_transit import judge

DATA = json.loads((ROOT / "controls/examples/sec-data-01.control.json").read_text())
PG = "aws_db_parameter_group"
GOOD = ("good.x", PG, {"parameter": [{"name": "rds.force_ssl", "value": "1"}]})


def group(name, value, kind=PG):
    return judge(("p.x", kind, {"parameter": [{"name": name, "value": value}]}))


class Parameters(unittest.TestCase):
    def test_old_tls_versions_in_parameter_groups(self):
        for kind in (PG, "aws_rds_cluster_parameter_group"):
            for name in ("tls_version", "ssl_min_protocol_version"):
                with self.subTest(kind=kind, name=name):
                    self.assertIn("p.x", group(name, "TLSv1", kind)[0])
                    self.assertEqual(group(name, "TLSv1.2", kind)[0], "")

    def test_documentdb_enabled_allows_old_versions(self):
        self.assertIn("p.x", group("tls", "enabled", "aws_docdb_cluster_parameter_group")[0])
        self.assertEqual(group("tls", "tls1.2+", "aws_docdb_cluster_parameter_group")[0], "")

    def test_a_parameter_that_cannot_be_seen(self):
        for values, unknown in (({}, {"parameter": True}),
                                ({"parameter": [{"value": "0"}]}, {"parameter": [{"name": True}]})):
            found, _ = judge(("p.x", PG, values), GOOD, unknown={"p.x": unknown})
            self.assertIn("p.x: ", found)
            self.assertIn("not known until apply", found)
        found, _ = judge(("c.x", "azurerm_mysql_flexible_server_configuration", {"value": "OFF"}),
                         unknown={"c.x": {"name": True}})
        self.assertEqual(found.count("not known until apply"), 1)

    def test_a_parameter_group_does_not_hide_that_no_store_was_judged(self):
        _, notes = judge(("aws_instance.web", "aws_instance", {}), GOOD,
                         runtime={"terraform-address": "aws_instance.web"})
        self.assertIn("no listed data store in the node's resources", notes)


class Source(unittest.TestCase):
    def test_more_ways_to_turn_tls_off(self):
        for name, text in (("src/c.json", '{"rejectUnauthorized": false}'),
                           ("src/d.json", '{"sslmode": "disable"}'),
                           ("compose.yaml", 'environment:\n  NODE_TLS_REJECT_UNAUTHORIZED: "0"'),
                           ("src/a.go", "cfg.InsecureSkipVerify = true"),
                           ("src/a.js", 'process.env["NODE_TLS_REJECT_UNAUTHORIZED"] = "0"'),
                           ("src/a.cs", '"Trust Server Certificate=True"'),
                           ("src/a.py", "ssl._create_unverified_context()"),
                           ("src/b.py", "Client(verify_ssl=False)"),
                           ("src/b.toml", "insecure_skip_verify = true")):
            with self.subTest(text):
                self.assertIn("must not be disabled", judge(source={name: text})[0])

    def test_secure_or_unrelated_settings_pass(self):
        found, _ = judge(source={"src/a.toml": "insecure_skip_verify = false", "src/a.py": "email_verify = False"})
        self.assertEqual(found, "")


class Blocks(unittest.TestCase):
    def test_a_block_that_cannot_be_seen_is_said(self):
        for kind, block in (("google_alloydb_instance", "client_connection_config"),
                            ("azurerm_container_app", "ingress")):
            found, notes = judge((f"{kind}.x", kind, {}), unknown={f"{kind}.x": {block: True}})
            self.assertEqual(found, "", kind)
            self.assertIn("cannot be told", notes, kind)

    def test_a_member_takes_tls_from_its_group(self):
        for kind, source in (("aws_elasticache_cluster", "replication_group_id"),
                             ("aws_elasticache_replication_group", "global_replication_group_id")):
            found, notes = judge(("m.x", kind, {source: "g"}), unknown={"m.x": {
                "transit_encryption_enabled": True, "transit_encryption_mode": True}})
            self.assertEqual(found, "", kind)
            self.assertIn(f"comes from {source}", notes, kind)

    def test_an_unwritten_group_id_excuses_nothing(self):
        # The provider marks these ids unknown whether or not anyone wrote them.
        for kind, source in (("aws_elasticache_cluster", "replication_group_id"),
                             ("aws_elasticache_replication_group", "global_replication_group_id")):
            unknown = {"m.x": {source: True, "transit_encryption_enabled": True}}
            found, _ = judge(("m.x", kind, {}), unknown=unknown)
            self.assertIn("transit_encryption_enabled is not known until apply", found, kind)
            said = {"resources": [{"address": "m.x", "expressions": {source: {"references": ["a.b.id"]}}}]}
            for address, block in (("m.x", said), ('module.c.m.x[0]', {"module_calls": {"c": {"module": said}}})):
                found, notes = judge((address, kind, {}), unknown={address: unknown["m.x"]}, written=block)
                self.assertNotIn("transit_encryption_enabled", found, address)
                self.assertIn(f"comes from {source}", notes, address)

    def test_app_slots(self):
        for kind in ("azurerm_linux_web_app_slot", "azurerm_windows_web_app_slot",
                     "azurerm_linux_function_app_slot", "azurerm_windows_function_app_slot"):
            self.assertIn("s.x", judge(("s.x", kind, {"https_only": False}))[0], kind)

    def test_event_and_bus_namespaces(self):
        for kind in ("azurerm_eventhub_namespace", "azurerm_servicebus_namespace"):
            self.assertIn("n.x", judge(("n.x", kind, {"minimum_tls_version": "1.0"}))[0], kind)


def compose(base, override):
    """Violations of SEC-DATA-01 for a base and an override Compose file."""
    arch = {"nodes": [{"unique-id": "db", "node-type": "database", "controls": {"d": {"requirements": [DATA]}}}]}
    with tempfile.TemporaryDirectory() as folder:
        (Path(folder) / "compose.yaml").write_text(base)
        (Path(folder) / "compose.override.yaml").write_text(override)
        _, out = run(arch, Path(folder))
    return " | ".join(f["message"] for _, f in out)


BASE = "services:\n  db: {image: x}\n"


class Override(unittest.TestCase):
    def test_extends_and_include_are_refused(self):
        for override in ("services:\n  db: {extends: {file: b.yaml, service: db}}\n", "include: [b.yaml]\n"):
            self.assertIn("uses include or extends", compose(BASE, override))

    def test_a_partial_network_entry_keeps_the_driver(self):
        base = "services:\n  db: {image: x, networks: [lan]}\nnetworks:\n  lan: {driver: macvlan}\n"
        for entry in ("{labels: [a=b]}", ""):
            self.assertIn("macvlan", compose(base, f"networks:\n  lan: {entry}\n"))

    def test_a_malformed_override_is_a_finding_not_a_crash(self):
        for override in ("- a\n", "services:\n  db: [a]\n", "services: [a]\n", "networks: [a]\n"):
            with self.subTest(override):
                self.assertIn("compose.override.yaml: not a Compose file", compose(BASE, override))


if __name__ == "__main__":
    unittest.main()
