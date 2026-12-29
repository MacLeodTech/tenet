"""SEC-TLS-01: a setting held apart from its database server counts for that server's connections."""
import importlib.util, json, sys, tempfile, unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT / "tools"))
from enforce import run

CONTROL = json.loads((ROOT / "controls/examples/sec-tls-01.control.json").read_text())
SERVER, SETTING = "azurerm_postgresql_flexible_server", "azurerm_postgresql_flexible_server_configuration"
BOTH = [f"{SERVER}.db", "each.key"]
HCL = importlib.util.find_spec("hcl2") is not None
needs_hcl = unittest.skipUnless(HCL, "python-hcl2 is not installed")
PAIRED = f"{SERVER}.db[each.key].id"


def faults(server_id=BOTH, named=("a", "b"), values=None, source=PAIRED, on=None, kind=SERVER, written="server_id"):
    """The connections reported: api to each database and to a part tied to no resource. Server b's setting is off."""
    nodes = [{"unique-id": n, "node-type": "service"} for n in ("api", "ext")]
    nodes += [{"unique-id": k, "node-type": "database",
               "metadata": [{"runtime": {"terraform-address": f'{SERVER}.db["{k}"]'}}]} for k in named]
    arch = {"nodes": nodes, "relationships": [
        {"unique-id": to, "controls": {"transport": {"requirements": [(on or {}).get(to, CONTROL)]}},
         "relationship-type": {"connects": {"source": {"node": "api"}, "destination": {"node": to}}}}
        for to in (*named, "ext")]}
    found = [{"address": f'{SERVER}.db["{k}"]', "type": SERVER, "mode": "managed", "values": {"id": f"/servers/{k}"}}
             for k in "ab"]
    found += [{"address": f'{SETTING}.tls["{k}"]', "type": SETTING, "mode": "managed",
               "values": {"name": "require_secure_transport", "value": value, **(values or {}).get(k, {})}}
              for k, value in (("a", "on"), ("b", "off"))]
    config = [{"address": f"{SETTING}.tls", "type": SETTING,
               "expressions": {written: {"references": server_id}} if server_id else {}}]
    with tempfile.TemporaryDirectory() as folder:
        (Path(folder) / "plan.json").write_text(json.dumps(
            {"planned_values": {"root_module": {"resources": found}},
             "configuration": {"root_module": {"resources": config}}}))
        if source:
            (Path(folder) / "main.tf").write_text(
                f'resource "{SETTING}" "tls" {{\n  {written} = {source}\n}}\n')
        _, out = run(arch, Path(folder), tfshow=str(Path(folder) / "plan.json"), tf_dir=folder if source else None)
    return sorted(f["element"] for _, f in out)


def control(**config):
    return {**CONTROL, "config": {**CONTROL["config"], **config}}


ALL = ["a", "b", "ext"]


class ServerSettings(unittest.TestCase):
    @needs_hcl
    def test_a_loop_of_settings_is_paired_with_its_servers(self):
        self.assertEqual(faults(), ["b"])

    def test_without_the_source_a_loop_counts_for_all(self):
        self.assertEqual(faults(source=None), ALL)

    @needs_hcl
    def test_a_server_picked_by_arithmetic_or_a_condition_counts_for_all(self):
        for source in (f"{SERVER}.db[1 - count.index].id", f'{SERVER}.db[each.key == "a" ? "b" : "a"].id',
                       f'{SERVER}.db["${{each.key}}-x"].id'):
            with self.subTest(source):
                self.assertEqual(faults(source=source), ALL)

    def test_a_setting_that_names_one_server(self):
        self.assertEqual(faults([f'{SERVER}.db["b"].id', f'{SERVER}.db["b"]', f"{SERVER}.db"], source=None), ["b"])

    @needs_hcl
    def test_a_server_no_part_names_is_still_reported(self):
        self.assertEqual(faults(named=("a",)), ["ext"])

    def test_the_server_id_a_deployed_setting_holds(self):
        self.assertEqual(faults(None, values={"a": {"server_id": "/servers/a"}, "b": {"server_id": "/servers/b"}},
                                source=None), ["b"])

    def test_a_server_that_cannot_be_told_counts_for_all(self):
        self.assertEqual(faults(["var.pick", f"{SERVER}.db", "each.key"], source=None), ALL)

    @needs_hcl
    def test_a_part_that_judges_nothing_silences_no_other(self):
        unrelated = [c for c in CONTROL["config"]["enforcement"] if c["check"] == "forbid-pattern"]
        without = json.loads(json.dumps(CONTROL["config"]["enforcement"]))
        for check in without:
            if "resources" in check:
                check["resources"] = [r for r in check["resources"] if r["resource-type"] != SETTING]
        for enforcement in ([], unrelated, without):
            with self.subTest(checks=len(enforcement)):
                self.assertIn("ext", faults(on={"b": control(enforcement=enforcement)}))


class MySql(unittest.TestCase):
    def test_a_setting_names_its_server(self):
        server, setting = "azurerm_mysql_flexible_server", "azurerm_mysql_flexible_server_configuration"
        nodes = [{"unique-id": "api", "node-type": "service"}]
        nodes += [{"unique-id": k, "node-type": "database",
                   "metadata": [{"runtime": {"terraform-address": f"{server}.{k}"}}]} for k in "ab"]
        arch = {"nodes": nodes, "relationships": [
            {"unique-id": k, "controls": {"transport": {"requirements": [CONTROL]}},
             "relationship-type": {"connects": {"source": {"node": "api"}, "destination": {"node": k}}}} for k in "ab"]}
        found = [{"address": f"{server}.{k}", "type": server, "mode": "managed", "values": {"name": f"db-{k}"}}
                 for k in "ab"]
        found.append({"address": f"{setting}.tls", "type": setting, "mode": "managed",
                      "values": {"name": "require_secure_transport", "value": "OFF", "server_name": "db-b"}})
        with tempfile.TemporaryDirectory() as folder:
            (Path(folder) / "plan.json").write_text(json.dumps({"planned_values": {"root_module": {"resources": found}}}))
            _, out = run(arch, Path(folder), tfshow=str(Path(folder) / "plan.json"))
        self.assertEqual([f["element"] for _, f in out], ["b"])


if __name__ == "__main__":
    unittest.main()
