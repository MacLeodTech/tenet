"""SEC-DATA-01 judges the resources a node names, not everything in the plan."""
import json, sys, tempfile, unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT / "tools"))
from drift import check
from enforce import run

CONTROL = json.loads((ROOT / "controls/examples/sec-data-01.control.json").read_text())
GOOD = ("aws_db_instance.mine", "aws_db_instance", {"publicly_accessible": False, "storage_encrypted": True})
BAD = ("aws_db_instance.other", "aws_db_instance", {"publicly_accessible": True, "storage_encrypted": False})
STORE = ("azurerm_storage_account.logs", "azurerm_storage_account", {"public_network_access_enabled": False})


def resources(*given):
    return [{"address": a, "type": t, "mode": "managed", "values": v} for a, t, v in given]


def node(runtime=None):
    made = {"unique-id": "db", "node-type": "database", "controls": {"data": {"requirements": [CONTROL]}}}
    if runtime:
        made["metadata"] = [{"runtime": runtime}]
    return made


def judge(runtime, *given, compose=None):
    """(violations, not-verified notes), each as one string."""
    with tempfile.TemporaryDirectory() as folder:
        repo = Path(folder)
        if compose:
            (repo / "compose.yaml").write_text(compose)
        (repo / "plan.json").write_text(json.dumps({"values": {"root_module": {"resources": resources(*given)}}}))
        _, out = run({"nodes": [node(runtime)]}, repo, tfshow=str(repo / "plan.json"))
    return tuple(" | ".join(f["message"] for _, f in found) for found in (out, out.unverified))


class Targets(unittest.TestCase):
    def test_only_the_named_resource_is_judged(self):
        found, _ = judge({"terraform-address": "aws_db_instance.mine"}, GOOD, BAD)
        self.assertEqual(found, "")
        found, _ = judge({"terraform-address": "aws_db_instance.other"}, GOOD, BAD)
        self.assertIn("aws_db_instance.other", found)
        self.assertNotIn("aws_db_instance.mine", found)

    def test_every_instance_of_a_counted_resource(self):
        found, _ = judge({"terraform-address": "aws_db_instance.other"},
                         ("aws_db_instance.other[0]", "aws_db_instance", BAD[2]))
        self.assertIn("aws_db_instance.other[0]", found)

    def test_several_addresses(self):
        found, _ = judge({"terraform-address": ["aws_db_instance.mine", "aws_db_instance.other"]}, GOOD, BAD)
        self.assertIn("aws_db_instance.other", found)

    def test_address_not_in_the_plan_is_not_a_pass(self):
        for address in ("aws_db_instance.gone", ["aws_db_instance.mine", "aws_db_instance.gone"]):
            found, _ = judge({"terraform-address": address}, GOOD)
            self.assertIn("aws_db_instance.gone is not in the plan", found)

    def test_a_compose_node_borrows_nothing_from_the_plan(self):
        found, notes = judge({"compose-service": "pg"}, STORE, compose="services:\n  pg: {image: x}\n")
        self.assertEqual(found, "")
        self.assertIn("runs in Compose", notes)
        self.assertIn("encrypted", notes)
        found, _ = judge({"compose-service": "pg"}, STORE)
        self.assertIn("could not be judged", found)

    def test_an_untied_pass_says_so(self):
        found, notes = judge(None, STORE)
        self.assertEqual(found, "")
        self.assertIn("not tied to a resource", notes)
        _, notes = judge({"terraform-address": "aws_db_instance.mine"}, GOOD)
        self.assertNotIn("not tied", notes)

    def test_every_data_store_left_out_of_the_design_is_noticed(self):
        parts = {"aws_rds_cluster_instance", "aws_neptune_cluster_instance", "aws_docdb_cluster_instance",
                 "aws_s3_bucket_public_access_block", "azurerm_mssql_database"}   # reported by their parent
        listed = {r["resource-type"] for c in CONTROL["config"]["enforcement"] for r in c.get("resources", [])}
        compute = {"google_compute_instance", "google_container_cluster", "google_cloud_run_v2_service",
                   "google_cloudfunctions2_function", "google_compute_forwarding_rule", "aws_lambda_function",
                   "aws_eks_cluster", "azurerm_linux_virtual_machine", "azurerm_linux_function_app",
                   "azurerm_container_app"}
        wanted = sorted(listed - parts | compute)
        inv = {f"{t}.x": {"type": t, "mode": "managed", "values": {}, "sensitive": {}} for t in wanted}
        noticed = {f["message"].split(".x")[0] for f in check({"nodes": []}, inv, "terraform")
                   if f["kind"] == "unmodelled"}
        self.assertEqual(sorted(set(wanted) - noticed), [])

    def test_comparison_takes_a_list_of_addresses(self):
        inv = {a: {"type": t, "mode": "managed", "values": v, "sensitive": {}} for a, t, v in
               (GOOD, ("aws_s3_bucket.b", "aws_s3_bucket", {}))}
        arch = {"nodes": [node({"terraform-address": ["aws_db_instance.mine", "aws_s3_bucket.b"],
                                "publicly_accessible": False})]}
        self.assertEqual([f for f in check(arch, inv, "terraform") if f["severity"] != "info"], [])
        arch = {"nodes": [node({"terraform-address": ["aws_db_instance.mine", "aws_s3_bucket.gone"]})]}
        self.assertEqual([(f["kind"], "aws_s3_bucket.gone" in f["message"]) for f in check(arch, inv, "terraform")
                          if f["kind"] == "missing"], [("missing", True)])
        arch = {"nodes": [node({"terraform-address": ["aws_s3_bucket.b"], "publicly_accessible": False})]}
        self.assertIn("drift", [f["kind"] for f in check(arch, inv, "terraform", ["aws_db_instance"])])


if __name__ == "__main__":
    unittest.main()
