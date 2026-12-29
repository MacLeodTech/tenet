"""tenet compare: which module instance, or for_each entry, holds which role."""
import json, tempfile, unittest
from pathlib import Path

from test_access import BUCKET, POLICY, ROLE, pairs, plan
from test_access_wide import HCL, block, call, modular, ref, statements
from drift import check
from access import fits

FN, BKT = "aws_lambda_function.f", f"{BUCKET}.files"
R, P, ATTACH = f"{ROLE}.r", f"{POLICY}.p", "aws_iam_role_policy_attachment.g"


def found(given, parts, tf_dir=None):
    arch = {"nodes": [{"unique-id": n, "node-type": "service", "metadata": [{"runtime": {"terraform-address": at}}]}
                      for n, at in parts.items()], "relationships": []}
    inventory = {r["address"]: {**r, "sensitive": {}} for r in given["planned_values"]["root_module"]["resources"]}
    out = check(arch, inventory, "terraform", plan=given, tf_dir=tf_dir)
    return (pairs([f["message"] for f in out if f["kind"] == "path"]),
            " ".join(f["message"] for f in out if f["kind"] == "skipped"))


def inline(action, resource="*"):
    return {"policy": statements((action, resource, {}))}


def one(address, key, attribute="id"):
    return [f'{address}["{key}"].{attribute}', f'{address}["{key}"]', address]


def each_of(given, name):
    """Marks a module call of the root module as for_each."""
    given["configuration"]["root_module"]["module_calls"][name]["for_each_expression"] = {"references": ["var.apps"]}
    return given


class FollowedEntries(unittest.TestCase):
    def test_a_module_instance_reads_its_own_entry(self):
        holder = 'module.app["a"].aws_lambda_function.f'
        self.assertTrue(fits(holder, "aws_s3_bucket.b", '@aws_s3_bucket.b|app="a"'))
        self.assertFalse(fits(holder, "aws_s3_bucket.b", '@aws_s3_bucket.b|app="b"'))


class NestedModules(unittest.TestCase):
    def test_a_role_made_in_a_module_inside_a_for_each_module(self):
        iam = call([block(R)], outputs={"arn": ref(R), "id": ref(R, "id")})
        inside = [block(FN, {"role": ["module.iam.arn", "module.iam"]}),
                  block(P, {"role": ["module.iam.id", "module.iam"], "policy": []})]
        root = {"resources": [block(BKT)], "module_calls": {"app": call(inside, calls={"iam": iam})}}
        each = {k: f'module.app["{k}"].' for k in "ab"}
        given = modular(root, [BKT, *(each[k] + x for k in "ab" for x in (FN, P, f"module.iam.{R}"))],
                        {each[k] + P: inline("s3:*") for k in "ab"})
        self.assertEqual(found(each_of(given, "app"), {"a": each["a"] + FN, "b": each["b"] + FN, "files": BKT})[0],
                         {("a", "files"), ("b", "files")})


class RolesPassedToModules(unittest.TestCase):
    def shared(self, passed, grant_key="b", tf_dir=None, loop=("var.apps",), inside=None, extra=()):
        inside = inside or [block(FN, {"role": ["var.role"]})]
        root = {"resources": [block(BKT), block(R), block(P, {"role": one(R, grant_key), "policy": []})],
                "module_calls": {"app": call(inside, role=passed)}}
        fns = {k: f'module.app["{k}"].{FN}' for k in "ab"}
        given = modular(root, [BKT, f'{R}["a"]', f'{R}["b"]', P, *fns.values(), *extra], {P: inline("s3:*")})
        given["configuration"]["root_module"]["module_calls"]["app"]["for_each_expression"] = {"references": list(loop)}
        return found(given, {**fns, "files": BKT}, tf_dir)

    def test_by_each_key(self):
        self.assertEqual(self.shared([R, "each.key"])[0], {("b", "files")})

    @unittest.skipUnless(HCL, "python-hcl2 is not installed")
    def test_by_a_local_map(self):
        with tempfile.TemporaryDirectory() as folder:
            (Path(folder) / "main.tf").write_text(
                f'locals {{\n  apps = {{ a = {{ role = {R}["a"].name }}, b = {{ role = {R}["b"].name }} }}\n}}\n')
            paths, _ = self.shared(["each.value.role", "each.value"], tf_dir=folder, loop=("local.apps",))
        self.assertEqual(paths, {("b", "files")})

    def test_by_a_value_that_cannot_be_read(self):
        paths, notes = self.shared([R, "each.value.role", "each.value"])
        self.assertEqual(paths, set())
        self.assertIn(P, notes)


class NamedTargetOfAnUnpairedHolder(unittest.TestCase):
    def test_it_is_listed_not_guessed(self):
        inside = [block(FN, {"role": ["var.role"]}), block(P, {"role": ["var.role"], "policy": ["var.bucket"]})]
        root = {"resources": [block(BKT), block(R)], "module_calls": {
            "app": call(inside, role=[R, "each.value.role", "each.value"], bucket=ref(BKT))}}
        fn = 'module.app["g1"].' + FN
        given = modular(root, [BKT, f'{R}["a"]', f'{R}["b"]', fn, 'module.app["g1"].' + P])
        paths, notes = found(each_of(given, "app"), {"fn": fn, "files": BKT})
        self.assertEqual(paths, set())
        self.assertIn(P, notes)


class KeysOfModulesAndResources(unittest.TestCase):
    def test_a_module_index_is_not_a_resource_index(self):
        uses = [R, "count.index"]
        inside = [block(R), block(FN, {"role": uses}), block(P, {"role": uses, "policy": []})]
        root = {"resources": [block(BKT)], "module_calls": {"app": call(inside)}}
        at = "module.app[0]."
        given = modular(root, [BKT, *(f"{at}{x}[{i}]" for x in (R, FN, P) for i in (0, 1))],
                        {f"{at}{P}[0]": inline("logs:*"), f"{at}{P}[1]": inline("s3:*")})
        parts = {"zero": f"{at}{FN}[0]", "one": f"{at}{FN}[1]", "files": BKT}
        self.assertEqual(found(given, parts)[0], {("one", "files")})


def by_key(policies, parts, extra=()):
    uses = [R, "each.key"]
    keys = [f'["{k}"]' for k in "ab"]
    grants = [P + f'["{k}"]' for k in policies]
    given = plan([BKT, *(R + k for k in keys), *(FN + k for k in keys), *grants, *extra],
                 {FN: {"role": uses}, P: {"role": uses, "policy": []}},
                 {P + f'["{k}"]': inline(action) for k, action in policies.items()})
    return found(given, {**parts, "files": BKT})


class Identities(unittest.TestCase):
    def test_a_part_that_lists_its_role_beside_its_function(self):
        paths, _ = by_key({"a": "logs:*", "b": "s3:*"}, {"a": [FN + '["a"]', R + '["a"]']})
        self.assertEqual(paths, set())

    def test_a_grant_keyed_by_something_else_is_named(self):
        uses = [R, "each.key"]
        grant = ATTACH + '["a/AmazonS3FullAccess"]'
        given = plan([BKT, R + '["a"]', R + '["b"]', FN + '["a"]', FN + '["b"]', grant],
                     {FN: {"role": uses}, ATTACH: {"role": uses}},
                     {grant: {"policy_arn": "arn:aws:iam::aws:policy/AmazonS3FullAccess"}})
        paths, notes = found(given, {"a": FN + '["a"]', "b": FN + '["b"]', "files": BKT})
        self.assertEqual(paths, set())
        self.assertIn(ATTACH, notes)


class GroupOfAResource(unittest.TestCase):
    def test_not_taken_from_an_unrelated_reference(self):
        app, store = "azurerm_linux_web_app.app", "azurerm_storage_account.files"
        net, assign = "azurerm_virtual_network.net", "azurerm_role_assignment.a"
        group = "azurerm_resource_group.network"
        given = plan([app, store, net, assign, group], {
            store: {"resource_group_name": ["random_pet.n.id", "random_pet.n"],
                    "network_rules": [{"virtual_network_subnet_ids": {"references": [f"{net}.id", net]}}]},
            assign: {"principal_id": [f"{app}.identity[0].principal_id", app], "scope": [f"{group}.id", group]}},
            {assign: {"role_definition_name": "Contributor"}, group: {"name": "network"},
             net: {"resource_group_name": "network"}})
        paths, notes = found(given, {"app": app, "files": store})
        self.assertEqual(paths, set())
        self.assertIn(store, notes)


if __name__ == "__main__":
    unittest.main()
