"""SEC-DATA-01: data is encrypted at rest."""
import json, sys, tempfile, unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT / "tools"))
from enforce import run

CONTROL = json.loads((ROOT / "controls/examples/sec-data-01.control.json").read_text())
SCHEMA = json.loads((ROOT / "controls/schemas/sec-data-01.requirement.json").read_text())
ARCH = {"nodes": [{"unique-id": "db", "node-type": "database",
                   "controls": {"data": {"requirements": [CONTROL]}}}]}
ENCRYPTION = "Data must be encrypted at rest"


def judge(*resources, compose=None, **options):
    """(violations, not-verified notes) about encryption."""
    found = [{"address": f"{t}.r{i}", "type": t, "values": v} for i, (t, v) in enumerate(resources)]
    with tempfile.TemporaryDirectory() as folder:
        repo = Path(folder)
        if compose:
            (repo / "compose.yaml").write_text(compose)
        if resources:
            (repo / "plan.json").write_text(json.dumps({"values": {"root_module": {"resources": found}}}))
            options["tfshow"] = str(repo / "plan.json")
        _, out = run(ARCH, repo, **options)
    return ([f["message"] for _, f in out if ENCRYPTION in f["message"]],
            [f["message"] for _, f in out.unverified
                 if ENCRYPTION in f["message"] and "not tied" not in f["message"]])


class Encryption(unittest.TestCase):
    def passes(self, *resources):
        self.assertEqual(judge(*resources), ([], []))

    def fails(self, *resources, saying):
        found, _ = judge(*resources)
        self.assertEqual(len(found), 1, found)
        self.assertIn(saying, found[0])

    def unverified(self, *resources, **options):
        found, notes = judge(*resources, **options)
        self.assertEqual(found, [])
        self.assertEqual(len(notes), 1, notes)

    def test_services_that_always_encrypt(self):
        for kind in ("azurerm_postgresql_flexible_server", "azurerm_mysql_flexible_server",
                     "azurerm_cosmosdb_account", "azurerm_storage_account", "google_sql_database_instance",
                     "google_storage_bucket", "google_bigquery_dataset", "aws_s3_bucket", "aws_dynamodb_table",
                     "aws_memorydb_cluster"):
            self.passes((kind, {}))

    def test_azure_sql_database_can_be_switched_off(self):
        self.passes(("azurerm_mssql_database", {"transparent_data_encryption_enabled": True}))
        self.fails(("azurerm_mssql_database", {"transparent_data_encryption_enabled": False}), saying="= False")

    def test_aws(self):
        self.passes(("aws_db_instance", {"storage_encrypted": True}),
                    ("aws_redshift_cluster", {"encrypted": "true"}),
                    ("aws_opensearch_domain", {"encrypt_at_rest": [{"enabled": True}]}),
                    ("aws_elasticache_replication_group", {"at_rest_encryption_enabled": "true"}))
        self.fails(("aws_db_instance", {"storage_encrypted": False}), saying="storage_encrypted = False")
        self.fails(("aws_rds_cluster", {}), saying="storage_encrypted is not set")
        self.fails(("aws_opensearch_domain", {}), saying="not set")

    def test_nothing_to_judge_is_reported_not_passed(self):
        self.unverified()
        self.unverified(compose="services:\n  db: {image: x}\n")
        self.unverified(("azurerm_redis_cache", {"public_network_access_enabled": False}))
        self.unverified(compose="services:\n  db: {image: x}\n", only="compose")

    def test_encryption_does_not_answer_for_public_access(self):
        with tempfile.TemporaryDirectory() as folder:
            plan = Path(folder) / "plan.json"
            plan.write_text(json.dumps({"values": {"root_module": {"resources": [
                {"address": "aws_dynamodb_table.a", "type": "aws_dynamodb_table", "values": {}}]}}}))
            _, out = run(ARCH, Path(folder), tfshow=str(plan))
        self.assertTrue(any("could not be judged" in f["message"] for _, f in out))

    def test_schema_pins_the_list(self):
        pinned = [c["contains"]["properties"] for c in SCHEMA["properties"]["enforcement"]["allOf"]]
        listed = next(c for c in CONTROL["config"]["enforcement"] if c["check"] == "tf-encrypted")
        self.assertIn({"const": listed["resources"]},
                      [p.get("resources") for p in pinned if p["check"]["const"] == "tf-encrypted"])


if __name__ == "__main__":
    unittest.main()
