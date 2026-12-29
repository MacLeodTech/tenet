"""SEC-TLS-01 judges how the deployment is set, not only the source."""
import json, sys, tempfile, unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT / "tools"))
from enforce import run
from drift import TF_TYPES

CONTROL = json.loads((ROOT / "controls/examples/sec-tls-01.control.json").read_text())


def judge(*given, runtime=None, control=CONTROL, on="relationship", source=None, unknown=None, written=None):
    """(violations, not-verified notes), each as one string."""
    controls = {"transport": {"requirements": [control]}}
    db = {"unique-id": "db", "node-type": "database"}
    if runtime:
        db["metadata"] = [{"runtime": runtime}]
    arch = {"nodes": [{"unique-id": "api", "node-type": "service"}, db]}
    if on == "relationship":
        arch["relationships"] = [{"unique-id": "r", "controls": controls, "relationship-type": {
            "connects": {"source": {"node": "api"}, "destination": {"node": "db"}}}}]
    else:
        db["controls"] = controls
    found = [{"address": a, "type": t, "mode": "managed", "values": v} for a, t, v in given]
    changes = [{"address": a, "change": {"after_unknown": u}} for a, u in (unknown or {}).items()]
    with tempfile.TemporaryDirectory() as folder:
        repo = Path(folder)
        for name, text in (source or {"src/app.py": "pass"}).items():
            (repo / name).parent.mkdir(parents=True, exist_ok=True)
            (repo / name).write_text(text)
        (repo / "plan.json").write_text(json.dumps(
            {"planned_values": {"root_module": {"resources": found}}, "resource_changes": changes,
             "configuration": {"root_module": written or {}}}))
        _, out = run(arch, repo, tfshow=str(repo / "plan.json"))
    return tuple(" | ".join(f["message"] for _, f in part) for part in (out, out.unverified))


# (type, values that are safe, values that are not)
CASES = [
    ("azurerm_mssql_server", {"minimum_tls_version": "1.2"}, {"minimum_tls_version": "1.0"}),
    ("azurerm_mssql_managed_instance", {}, {"minimum_tls_version": "1.1"}),
    ("azurerm_cosmosdb_account", {"minimal_tls_version": "Tls12"}, {"minimal_tls_version": "Tls"}),
    ("azurerm_redis_cache", {"minimum_tls_version": "1.2"}, {"minimum_tls_version": "1.2", "non_ssl_port_enabled": True}),
    ("azurerm_managed_redis", {"default_database": [{}]}, {"default_database": [{"client_protocol": "Plaintext"}]}),
    ("azurerm_storage_account", {"min_tls_version": "TLS1_2"}, {"https_traffic_only_enabled": False}),
    ("azurerm_linux_web_app", {"https_only": True}, {"https_only": False}),
    ("azurerm_windows_function_app", {"https_only": True}, {"https_only": True, "site_config": [{"minimum_tls_version": "1.0"}]}),
    ("azurerm_function_app_flex_consumption", {"https_only": True}, {"https_only": True, "site_config": [{"minimum_tls_version": "1.0"}]}),
    ("azurerm_container_app", {"ingress": [{}]}, {"ingress": [{"allow_insecure_connections": True}]}),
    ("google_sql_database_instance", {"settings": [{"ip_configuration": [{"ssl_mode": "ENCRYPTED_ONLY"}]}]},
     {"settings": [{"ip_configuration": [{}]}]}),
    ("google_alloydb_instance", {}, {"client_connection_config": [{"ssl_config": [{"ssl_mode": "ALLOW_UNENCRYPTED_AND_ENCRYPTED"}]}]}),
    ("google_redis_instance", {"transit_encryption_mode": "SERVER_AUTHENTICATION"}, {"transit_encryption_mode": "DISABLED"}),
    ("google_redis_cluster", {"transit_encryption_mode": "TRANSIT_ENCRYPTION_MODE_SERVER_AUTHENTICATION"}, {}),
    ("google_memorystore_instance", {"transit_encryption_mode": "SERVER_AUTHENTICATION"}, {}),
    ("aws_elasticache_replication_group", {"transit_encryption_enabled": True}, {"transit_encryption_enabled": True, "transit_encryption_mode": "preferred"}),
    ("aws_elasticache_cluster", {"transit_encryption_enabled": True}, {}),
    ("aws_memorydb_cluster", {}, {"tls_enabled": False}),
    ("aws_opensearch_domain", {"domain_endpoint_options": [{"enforce_https": True, "tls_security_policy": "Policy-Min-TLS-1-2-2019-07"}]},
     {"domain_endpoint_options": [{"enforce_https": True, "tls_security_policy": "Policy-Min-TLS-1-0-2019-07"}]}),
]


class Settings(unittest.TestCase):
    def test_each_data_store_and_app(self):
        for kind, safe, unsafe in CASES:
            with self.subTest(kind):
                self.assertEqual(judge((f"{kind}.x", kind, safe))[0], "")
                self.assertIn(f"{kind}.x", judge((f"{kind}.x", kind, unsafe))[0])

    def test_server_configuration_turning_tls_off(self):
        for kind, name, good, bad in (
                ("azurerm_postgresql_flexible_server_configuration", "require_secure_transport", "on", "off"),
                ("azurerm_postgresql_flexible_server_configuration", "ssl_min_protocol_version", "TLSv1.2", "TLSv1.1"),
                ("azurerm_mysql_flexible_server_configuration", "require_secure_transport", "ON", "OFF"),
                ("azurerm_mysql_flexible_server_configuration", "tls_version", "TLSv1.2,TLSv1.3", "TLSv1.1,TLSv1.2")):
            with self.subTest(name):
                self.assertEqual(judge(("c.x", kind, {"name": name, "value": good}))[0], "")
                self.assertIn(name, CONTROL["config"]["enforcement"][-1]["resources"].__repr__())
                self.assertIn("c.x", judge(("c.x", kind, {"name": name, "value": bad}))[0])

    def test_an_unrelated_configuration_is_not_judged(self):
        found, notes = judge(("c.x", "azurerm_postgresql_flexible_server_configuration", {"name": "max_connections", "value": "1"}))
        self.assertEqual(found, "")
        self.assertIn("no listed", notes)

    def test_parameter_groups(self):
        for kind, name, good, bad in (
                ("aws_db_parameter_group", "rds.force_ssl", "1", "0"),
                ("aws_rds_cluster_parameter_group", "require_secure_transport", "ON", "OFF"),
                ("aws_docdb_cluster_parameter_group", "tls", "tls1.2+", "disabled"),
                ("aws_neptune_cluster_parameter_group", "neptune_enforce_ssl", "1", "0"),
                ("aws_redshift_parameter_group", "require_ssl", "true", "false")):
            with self.subTest(kind):
                other = {"name": "max_connections", "value": "0"}
                self.assertEqual(judge(("p.x", kind, {"parameter": [other, {"name": name, "value": good}]}))[0], "")
                self.assertIn(f"p.x: {name}", judge(("p.x", kind, {"parameter": [other, {"name": name, "value": bad}]}))[0])

    def test_settings_resources_count_even_when_the_part_names_its_server(self):
        found, _ = judge(("aws_db_instance.db", "aws_db_instance", {}),
                         ("aws_db_parameter_group.db", "aws_db_parameter_group", {"parameter": [{"name": "rds.force_ssl", "value": "0"}]}),
                         runtime={"terraform-address": "aws_db_instance.db"})
        self.assertIn("aws_db_parameter_group.db", found)

    def test_opensearch_must_write_that_it_requires_https(self):
        found, _ = judge(("o.x", "aws_opensearch_domain", {}), unknown={"o.x": {"domain_endpoint_options": True}})
        self.assertIn("enforce_https is not set", found)

    def test_one_setting_passing_does_not_excuse_another(self):
        for kind, values, missing in (
                ("azurerm_linux_web_app", {"site_config": [{"minimum_tls_version": "1.2"}]}, "https_only"),
                ("azurerm_redis_cache", {"non_ssl_port_enabled": False}, "minimum_tls_version"),
                ("aws_elasticache_replication_group", {"transit_encryption_mode": "required"}, "transit_encryption_enabled")):
            with self.subTest(kind):
                self.assertIn(f"{missing} is not set", judge((f"{kind}.x", kind, values))[0])

    def test_a_value_not_known_until_apply(self):
        found, _ = judge(("c.x", "azurerm_mssql_server", {}), unknown={"c.x": {"minimum_tls_version": True}})
        self.assertIn("not known until apply", found)

    def test_what_cannot_be_told_is_said(self):
        for kind in ("aws_db_instance", "aws_dynamodb_table", "google_memcache_instance"):
            found, notes = judge((f"{kind}.x", kind, {}))
            self.assertEqual(found, "", kind)
            self.assertIn("in transit cannot be told", notes, kind)


class Scope(unittest.TestCase):
    BAD = ("azurerm_mssql_server.other", "azurerm_mssql_server", {"minimum_tls_version": "1.0"})
    MINE = ("azurerm_mssql_server.mine", "azurerm_mssql_server", {"minimum_tls_version": "1.2"})

    def test_a_connection_is_judged_at_its_destination(self):
        found, _ = judge(self.BAD, self.MINE, runtime={"terraform-address": "azurerm_mssql_server.mine"})
        self.assertEqual(found, "")
        found, _ = judge(self.MINE, runtime={"terraform-address": "azurerm_mssql_server.gone"})
        self.assertIn("is not in the plan", found)
        _, notes = judge(self.MINE, runtime={"compose-service": "pg"})
        self.assertIn("runs in Compose", notes)

    def test_untied_says_so(self):
        self.assertIn("not tied to a resource", judge(self.MINE)[1])

    def test_on_a_node(self):
        found, _ = judge(self.BAD, on="node", runtime={"terraform-address": "azurerm_mssql_server.other"})
        self.assertIn("azurerm_mssql_server.other", found)

    def test_nothing_to_judge_is_not_a_violation(self):
        found, notes = judge()
        self.assertEqual(found, "")
        self.assertIn("no listed", notes)

    def test_asking_for_1_3_is_told_only_1_2_is_checked(self):
        control = json.loads(json.dumps(CONTROL))
        control["config"]["minimum-tls-version"] = "1.3"
        self.assertIn("only TLS 1.2", judge(self.MINE, control=control)[1])
        self.assertNotIn("only TLS 1.2", judge(self.MINE)[1])


class Source(unittest.TestCase):
    def test_every_common_language_and_setting(self):
        for name, text in (("src/a.py", "get(u, verify=False)"),
                           ("src/a.go", "tls.Config{InsecureSkipVerify: true}"),
                           ("src/a.ts", "{ rejectUnauthorized: false }"),
                           ("src/a.js", "process.env.NODE_TLS_REJECT_UNAUTHORIZED = '0'"),
                           ("src/a.yaml", "url: postgres://u@h/db?sslmode=disable"),
                           ("src/a.properties", "url=jdbc:sqlserver://h;TrustServerCertificate=true"),
                           ("src/a.java", 'url = "jdbc:mysql://h/db?useSSL=false";'),
                           ("src/a.cs", '"Server=h;Ssl Mode=Disable"')):
            with self.subTest(name):
                self.assertIn("must not be disabled", judge(source={name: text})[0])

    def test_safe_settings_pass(self):
        found, _ = judge(source={"src/a.yaml": "sslmode=require\nTrustServerCertificate=false\nverify=True"})
        self.assertEqual(found, "")


if __name__ == "__main__":
    unittest.main()


class ServerSettings(unittest.TestCase):
    """A server setting belongs to the parts that are that kind of server."""
    APP = ("azurerm_linux_web_app.web", "azurerm_linux_web_app", {"https_only": True})
    OFF = ("azurerm_postgresql_flexible_server_configuration.tls", "azurerm_postgresql_flexible_server_configuration",
           {"name": "require_secure_transport", "value": "off"})

    def test_not_reported_against_a_part_that_is_something_else(self):
        found, notes = judge(self.APP, self.OFF, runtime={"terraform-address": self.APP[0]})
        self.assertEqual((found, notes), ("", ""))

    def test_reported_against_the_server_and_an_untied_part(self):
        server = ("azurerm_postgresql_flexible_server.db", "azurerm_postgresql_flexible_server", {})
        for address in (server[0], self.OFF[0]):
            with self.subTest(address):
                self.assertIn(self.OFF[0], judge(server, self.OFF, runtime={"terraform-address": address})[0])
        self.assertIn(self.OFF[0], judge(self.APP, self.OFF)[0])

    def test_each_kind_of_settings_resource_and_its_servers(self):
        off = {"aws_db_parameter_group": ("rds.force_ssl", "0", ("aws_db_instance", "aws_rds_cluster", "aws_rds_cluster_instance")),
               "aws_rds_cluster_parameter_group": ("rds.force_ssl", "0", ("aws_rds_cluster", "aws_rds_cluster_instance")),
               "aws_docdb_cluster_parameter_group": ("tls", "disabled", ("aws_docdb_cluster", "aws_docdb_cluster_instance")),
               "aws_neptune_cluster_parameter_group": ("neptune_enforce_ssl", "0", ("aws_neptune_cluster", "aws_neptune_cluster_instance")),
               "aws_redshift_parameter_group": ("require_ssl", "false", ("aws_redshift_cluster",)),
               "azurerm_mysql_flexible_server_configuration": ("require_secure_transport", "OFF", ("azurerm_mysql_flexible_server",))}
        for kind, (name, value, servers) in off.items():
            values = {"name": name, "value": value}
            setting = (f"{kind}.s", kind, {"parameter": [values]} if kind.startswith("aws_") else values)
            for server in servers:
                with self.subTest(kind=kind, server=server):
                    found, _ = judge((f"{server}.db", server, {}), setting, runtime={"terraform-address": f"{server}.db"})
                    self.assertIn(f"{kind}.s", found)


class LeftOut(unittest.TestCase):
    def test_a_flex_consumption_function_left_out_of_the_design_is_reported(self):
        self.assertIn("azurerm_function_app_flex_consumption", TF_TYPES)
