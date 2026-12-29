"""Ways a public or unencrypted data store got through, found in review."""
import json, sys, tempfile, unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT / "tools"))
from drift import InputError, load_plan, terraform_inventory
from enforce import run

CONTROL = json.loads((ROOT / "controls/examples/sec-data-01.control.json").read_text())
PRIVATE = {"publicly_accessible": False, "storage_encrypted": True}
PUBLIC = {"publicly_accessible": True, "storage_encrypted": False}


def res(address, values, **extra):
    return {"address": address, "type": address.split(".")[0], "mode": "managed", "values": values, **extra}


def judge(*given, runtime=None, files=None, unknown=None, **options):
    """(violations, not-verified notes), each as one string."""
    node = {"unique-id": "db", "node-type": "database", "controls": {"data": {"requirements": [CONTROL]}}}
    if runtime:
        node["metadata"] = [{"runtime": runtime}]
    with tempfile.TemporaryDirectory() as folder:
        repo = Path(folder)
        for name, text in (files or {}).items():
            (repo / name).write_text(text)
        if given:
            plan = {"planned_values": {"root_module": {"resources": list(given)}}, "resource_changes": [
                {"address": a, "change": {"after_unknown": u}} for a, u in (unknown or {}).items()]}
            (repo / "plan.json").write_text(json.dumps(plan))
            options["tfshow"] = str(repo / "plan.json")
        _, out = run({"nodes": [node]}, repo, **options)
    return tuple(" | ".join(f["message"] for _, f in found) for found in (out, out.unverified))


def compose(body, top=""):
    return {"compose.yaml": f"services:\n  db:\n    image: x:1\n{body}{top}"}


class Plan(unittest.TestCase):
    def test_a_wrong_address_does_not_hide_the_others(self):
        found, _ = judge(res("aws_db_instance.x", PUBLIC), files=compose(""),
                         runtime={"terraform-address": ["aws_db_instance.x", "aws_db_instance.gone"]})
        for said in ("publicly_accessible = True", "storage_encrypted = False", "aws_db_instance.gone is not in"):
            self.assertIn(said, found)

    def test_a_deposed_object_does_not_replace_the_current_one(self):
        given = (res("aws_db_instance.x", PUBLIC), res("aws_db_instance.x", PRIVATE, deposed_key="0a1b"))
        found, _ = judge(*given, runtime={"terraform-address": "aws_db_instance.x"})
        self.assertIn("publicly_accessible = True", found)
        with tempfile.TemporaryDirectory() as folder:
            plan = Path(folder) / "p.json"
            plan.write_text(json.dumps({"values": {"root_module": {"resources": list(given)}}}))
            self.assertIs(terraform_inventory(plan)["aws_db_instance.x"]["values"]["publicly_accessible"], True)

    def test_a_written_value_not_yet_known_is_not_assumed_private(self):
        found, _ = judge(res("google_alloydb_instance.a", {}),
                         unknown={"google_alloydb_instance.a": {"network_config": [{"enable_public_ip": True}]}})
        self.assertIn("not known until apply", found)
        found, _ = judge(res("google_alloydb_instance.a", {}),
                         unknown={"google_alloydb_instance.a": {"network_config": True}})
        self.assertEqual(found, "")
        found, _ = judge(res("azurerm_cosmosdb_postgresql_cluster.c", {"node_public_ip_access_enabled": False}),
                         unknown={"azurerm_cosmosdb_postgresql_cluster.c": {"coordinator_public_ip_access_enabled": True}})
        self.assertIn("coordinator_public_ip_access_enabled is not known", found)

    def test_storage_account_still_takes_either_name(self):
        found, _ = judge(res("azurerm_storage_account.s", {"public_network_access_enabled": False}),
                         unknown={"azurerm_storage_account.s": {"public_network_access": True}})
        self.assertEqual(found, "")

    def test_opensearch_outside_a_vpc_is_public(self):
        on = {"encrypt_at_rest": [{"enabled": True}]}
        found, _ = judge(res("aws_opensearch_domain.d", {**on, "vpc_options": []}))
        self.assertIn("vpc_options", found)
        found, _ = judge(res("aws_opensearch_domain.d", {**on, "vpc_options": [{}]}))
        self.assertEqual(found, "")

    def test_encryption_that_cannot_be_told_is_said(self):
        _, notes = judge(res("aws_elasticache_cluster.c", {}), res("aws_db_instance.x", PRIVATE))
        self.assertIn("aws_elasticache_cluster.c: encryption at rest cannot be told", notes)

    def test_read_replica_takes_encryption_from_its_source(self):
        replica = res("aws_db_instance.r", {"publicly_accessible": False, "replicate_source_db": "src"})
        found, notes = judge(replica)
        self.assertEqual(found, "")
        self.assertIn("aws_db_instance.r: storage_encrypted comes from replicate_source_db", notes)
        found, _ = judge(res("aws_db_instance.r", {"publicly_accessible": False, "storage_encrypted": False,
                                                   "replicate_source_db": "src"}))
        self.assertIn("storage_encrypted = False", found)


class Compose(unittest.TestCase):
    def test_override_file_is_read(self):
        files = {**compose(""), "compose.override.yaml": "services:\n  db:\n    ports: ['5432:5432']\n"}
        self.assertIn("publishes", judge(files=files)[0])

    def test_other_default_names(self):
        files = {"docker-compose.yml": "services:\n  db: {image: x, ports: ['1:1']}\n"}
        self.assertIn("publishes", judge(files=files)[0])

    def test_variable_network_mode_is_not_a_pass(self):
        self.assertIn("could not be judged", judge(files=compose("    network_mode: ${MODE:-host}\n"))[0])

    def test_networks_that_give_an_address(self):
        lan = "    networks: [lan]\n"
        self.assertIn("macvlan", judge(files=compose(lan, "networks:\n  lan: {driver: macvlan}\n"))[0])
        found, notes = judge(files=compose(lan, "networks:\n  lan: {external: true}\n"))
        self.assertEqual(found, "")
        self.assertIn("external network 'lan'", notes)


class BadInput(unittest.TestCase):
    def test_no_tracebacks(self):
        self.assertIn("one service name", judge(files=compose(""), runtime={"compose-service": ["db"]})[0])
        self.assertIn("publishes", judge(files=compose("    ports: 5432\n"))[0])
        judge({"address": "aws_db_instance.x", "type": "aws_db_instance"})
        with tempfile.TemporaryDirectory() as folder:
            plan = Path(folder) / "p.json"
            plan.write_text("[]")
            self.assertRaises(InputError, load_plan, plan)


if __name__ == "__main__":
    unittest.main()
