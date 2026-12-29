"""SEC-DATA-01 judges whichever data store a plan holds."""
import json, sys, tempfile, unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT / "tools"))
from enforce import run

CONTROL = json.loads((ROOT / "controls/examples/sec-data-01.control.json").read_text())
SCHEMA = json.loads((ROOT / "controls/schemas/sec-data-01.requirement.json").read_text())
ARCH = {"nodes": [{"unique-id": "db", "node-type": "database",
                   "controls": {"data": {"requirements": [CONTROL]}}}]}


def judge(*resources):
    """The messages SEC-DATA-01 gives for a plan of (type, values[, extra]) resources."""
    found = [{"address": f"{t}.r{i}", "type": t, "values": v, **(e[0] if e else {})}
             for i, (t, v, *e) in enumerate(resources)]
    with tempfile.TemporaryDirectory() as folder:
        plan = Path(folder) / "plan.json"
        plan.write_text(json.dumps({"values": {"root_module": {"resources": found}}}))
        _, violations = run(ARCH, Path(folder), tfshow=str(plan), only="terraform")
    # Encryption is the other question of this control: tests/test_encryption.py.
    return [finding["message"] for _, finding in violations if "encrypted" not in finding["message"].split("[")[0]]


def sql(**ip):
    return ("google_sql_database_instance", {"settings": [{"ip_configuration": [ip] if ip else []}]})


class DataStores(unittest.TestCase):
    def passes(self, *resources):
        self.assertEqual(judge(*resources), [])

    def fails(self, *resources, saying=""):
        found = judge(*resources)
        self.assertEqual(len(found), 1, found)
        self.assertIn(saying, found[0])

    def test_azure(self):
        self.passes(("azurerm_postgresql_flexible_server", {"public_network_access_enabled": False}),
                    ("azurerm_mssql_server", {"public_network_access_enabled": False}),
                    ("azurerm_mysql_flexible_server", {"public_network_access": "Disabled"}),
                    ("azurerm_cosmosdb_account", {"public_network_access_enabled": False}))
        self.fails(("azurerm_mssql_server", {"public_network_access_enabled": True}), saying="= True")
        self.fails(("azurerm_mysql_flexible_server", {"public_network_access": "Enabled"}), saying="Enabled")

    def test_storage_account_old_and_new_setting(self):
        self.passes(("azurerm_storage_account", {"public_network_access_enabled": False}))
        self.passes(("azurerm_storage_account", {"public_network_access": "Disabled"}))
        self.fails(("azurerm_storage_account", {"public_network_access": "Enabled",
                                                "public_network_access_enabled": False}))
        self.fails(("azurerm_storage_account", {}), saying="not set")

    def test_google_nested_setting(self):
        self.passes(sql(ipv4_enabled=False))
        self.fails(sql(ipv4_enabled=True), saying="settings.ip_configuration.ipv4_enabled = True")
        self.fails(sql(), saying="not set")
        self.passes(("google_storage_bucket", {"public_access_prevention": "enforced"}))
        self.fails(("google_storage_bucket", {}), saying="not set")

    def test_absent_means_private_only_where_listed(self):
        self.passes(("google_alloydb_instance", {}))
        self.fails(("google_alloydb_instance", {"network_config": [{"enable_public_ip": True}]}))
        self.fails(("aws_db_instance", {}), saying="not set")

    def test_aws(self):
        self.passes(("aws_db_instance", {"publicly_accessible": False}),
                    ("aws_rds_cluster_instance", {"publicly_accessible": False}))
        self.fails(("aws_rds_cluster_instance", {"publicly_accessible": True}))
        block = dict.fromkeys(("block_public_acls", "block_public_policy", "ignore_public_acls",
                               "restrict_public_buckets"), True)
        self.passes(("aws_s3_bucket_public_access_block", block))
        self.fails(("aws_s3_bucket_public_access_block", {**block, "block_public_policy": False}))

    def test_service_with_no_public_option(self):
        self.passes(("google_redis_instance", {}))
        self.passes(("aws_elasticache_replication_group", {}))

    def test_every_resource_is_judged_across_clouds(self):
        self.fails(("azurerm_postgresql_flexible_server", {"public_network_access_enabled": False}),
                   ("aws_db_instance", {"publicly_accessible": True}), saying="aws_db_instance.r1")

    def test_no_data_store_is_not_a_pass(self):
        self.fails(("azurerm_linux_web_app", {}), saying="no listed data store in plan")
        self.fails(("aws_db_instance", {"publicly_accessible": True}, {"mode": "data"}),
                   saying="no listed data store in plan")

    def test_sensitive_value_is_not_printed(self):
        self.fails(("azurerm_mysql_flexible_server", {"public_network_access": "hunter2"},
                    {"sensitive_values": {"public_network_access": True}}), saying="(sensitive)")

    def test_schema_pins_the_whole_list(self):
        pinned = SCHEMA["properties"]["enforcement"]["allOf"][0]["contains"]["properties"]
        self.assertEqual(pinned["resources"]["const"], CONTROL["config"]["enforcement"][0]["resources"])


class EveryRule(unittest.TestCase):
    def test_one_setting_passing_does_not_excuse_another(self):
        control = json.loads((ROOT / "controls/examples/sec-data-01.control.json").read_text())
        arch = {"nodes": [{"unique-id": "db", "node-type": "database", "controls": {"d": {"requirements": [control]}}}]}
        plan = {"values": {"root_module": {"resources": [{"address": "c.x", "mode": "managed",
            "type": "azurerm_cosmosdb_postgresql_cluster", "values": {"node_public_ip_access_enabled": False}}]}}}
        with tempfile.TemporaryDirectory() as folder:
            (Path(folder) / "plan.json").write_text(json.dumps(plan))
            _, out = run(arch, Path(folder), tfshow=str(Path(folder) / "plan.json"))
        self.assertIn("coordinator_public_ip_access_enabled is not set", " | ".join(f["message"] for _, f in out))


if __name__ == "__main__":
    unittest.main()
