import json, sys, tempfile, unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT / "tools"))
from discover import discover, written
import yaml

from test_discover import repo, service, workload


def draft(files, plan=None):
    """(the parsed design, its text, the evidence) of a repository of these files."""
    files = {name.replace("__", "/"): text for name, text in files.items()}
    with repo(**files) as d:
        if plan:
            (Path(d) / "plan.json").write_text(json.dumps(plan))
        text, items = written(discover(Path(d), sorted(files), plan=plan and Path(d) / "plan.json"))
    return yaml.safe_load(text), text, items


def groups(design):
    return {key: node["contains"] for key, node in design["nodes"].items() if "contains" in node}


class Groups(unittest.TestCase):
    def test_each_compose_folder_is_a_group(self):
        design, text, items = draft({"media__compose.yaml": service("player", "index"),
                                     "stacks__mon__compose.yaml": service("graph", "store")})
        self.assertEqual(groups(design), {"media": ["index", "player"], "mon": ["graph", "store"]})
        self.assertEqual(design["nodes"]["media"]["type"], "system")
        self.assertIn("compose folder stacks/mon", text)
        self.assertIn({"id": "mon", "kind": "group", "certainty": "fact", "file": "stacks/mon", "line": 0,
                       "rule": "compose folder", "by": "script"}, items)

    def test_no_group_for_the_top_folder_one_part_or_a_single_group(self):
        design, _, _ = draft({"compose.yaml": service("front", "other"), "a__compose.yaml": service("one", "two"),
                              "b__compose.yaml": service("alone")})
        self.assertEqual(groups(design), {})
        design, _, _ = draft({"a__compose.yaml": service("one", "two"), "compose.yaml": service("front")})
        self.assertEqual(groups(design), {})

    def test_a_group_named_like_a_part_or_another_group(self):
        design, _, _ = draft({"web__compose.yaml": service("web", "cache"),
                              "x__db__compose.yaml": service("one", "two"), "y__db__compose.yaml": service("three", "four")})
        self.assertEqual(groups(design), {"web-stack": ["cache", "web"], "x-db": ["one", "two"], "y-db": ["four", "three"]})
        self.assertEqual(design["nodes"]["web-stack"]["name"], "web")

    def test_a_kubernetes_namespace_is_a_group_and_no_namespace_is_none(self):
        design, _, _ = draft({"k8s__a.yaml": workload("api", namespace="shop") + "---\n" + workload("cart", namespace="shop"),
                              "k8s__b.yaml": workload("mail", namespace="ops") + "---\n" + workload("log", namespace="ops")
                              + "---\n" + workload("loose")})
        self.assertEqual(groups(design), {"ops": ["log", "mail"], "shop": ["api", "cart"]})

    def test_a_terraform_folder_is_a_group(self):
        def tf(*names):
            return "".join(f'resource "azurerm_linux_web_app" "{n}" {{\n}}\n' for n in names)
        design, _, _ = draft({"modules__network__main.tf": tf("a", "b"), "app__main.tf": tf("c", "d"), "top.tf": tf("e")})
        self.assertEqual(sorted(groups(design)), ["app", "network"])
        self.assertEqual(len(groups(design)["network"]), 2)

    def test_a_plan_groups_by_module_address(self):
        def web(address):
            return {"address": address, "mode": "managed", "type": "azurerm_linux_web_app", "name": address[-1],
                    "values": {}}
        def module(name, *kids):
            return {"address": name, "resources": [web(f"{name}.azurerm_linux_web_app.{k}") for k in kids]}
        plan = {"format_version": "1.2", "planned_values": {"root_module": {
            "resources": [web("azurerm_linux_web_app.z")],
            "child_modules": [module("module.shop", "a", "b"), module("module.ops", "c", "d")]}}}
        design, _, _ = draft({"readme.txt": ""}, plan=plan)
        self.assertEqual(sorted(groups(design)), ["ops", "shop"])

    def test_compose_wins_over_a_namespace(self):
        design, _, _ = draft({"web__compose.yaml": service("api", "db"), "k8s__a.yaml": workload("api", namespace="shop"),
                              "o__compose.yaml": service("x", "y")})
        self.assertEqual(groups(design)["web"], ["api", "db"])
        self.assertNotIn("shop", design["nodes"])

    def test_guesses_stay_out_and_a_stack_of_guesses_is_commented_out(self):
        root = "include: [a/compose.yaml, b/compose.yaml]\n"
        design, text, items = draft({"compose.yaml": root, "a__compose.yaml": service("one", "two"),
                                     "b__compose.yaml": service("three", "four"),
                                     "old__compose.yaml": service("five", "six")})
        self.assertEqual(sorted(groups(design)), ["a", "b"])
        self.assertRegex(text, r"\n  # old: \{type: system, contains: \[five, six\]\} +# compose folder old\n")
        self.assertEqual([i["certainty"] for i in items if i["kind"] == "group"], ["fact", "fact", "guess"])


if __name__ == "__main__":
    unittest.main()
