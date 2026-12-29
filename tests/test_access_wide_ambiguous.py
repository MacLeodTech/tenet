"""tenet compare: where the configuration does not say which role or bucket is meant, it is listed, not guessed."""
import tempfile, unittest
from pathlib import Path

from test_access import BUCKET, ROLE
from test_access_wide import HCL, block, call, modular, ref
from test_access_wide_modules import FN, P, R, inline, one, found

A, B = f"{ROLE}.a", f"{ROLE}.b"
BKT, TWO = f"{BUCKET}.files", f"{BUCKET}.two"


def looping(given, name, *refs):
    """Marks a module call of the root module as for_each."""
    given["configuration"]["root_module"]["module_calls"][name]["for_each_expression"] = {"references": list(refs)}
    return given


def output(module_call, **outputs):
    module_call["module"]["outputs"] = {k: {"expression": {"references": v}} for k, v in outputs.items()}
    return module_call


def picked_entry(name, output_name, key):
    return [f'module.{name}.{output_name}["{key}"]', f"module.{name}.{output_name}", f"module.{name}"]


class EachValue(unittest.TestCase):
    def test_a_module_over_a_set(self):
        root = {"resources": [block(BKT), block(R), block(P, {"role": one(R, "b"), "policy": []})],
                "module_calls": {"app": call([block(FN, {"role": ["var.role"]})], role=[R, "each.value"])}}
        fns = {k: f'module.app["{k}"].{FN}' for k in "ab"}
        given = modular(root, [BKT, f'{R}["a"]', f'{R}["b"]', P, *fns.values()], {P: inline("s3:*")})
        looping(given, "app", "var.apps")
        self.assertEqual(found(given, {**fns, "files": BKT})[0], {("b", "files")})

    def test_a_value_that_is_not_the_functions_key_is_named(self):
        uses = [R, "each.value"]
        roles, fns = [f'{R}["shared"]', f'{R}["other"]'], [f'{FN}["web"]', f'{FN}["api"]']
        root = {"resources": [block(BKT), block(R), block(FN, {"role": uses}),
                              block(P, {"role": one(R, "shared"), "policy": []})]}
        given = modular(root, [BKT, *roles, *fns, P], {P: inline("s3:*")})
        paths, notes = found(given, {"web": fns[0], "api": fns[1], "files": BKT})
        self.assertEqual(paths, set())
        self.assertIn(P, notes)


class TwoLevels(unittest.TestCase):
    def test_a_role_passed_down_twice(self):
        inner = call([block(FN, {"role": ["var.role"]})], role=["var.role"])
        outer = call([], calls={"inner": inner}, role=[R, "each.key"])
        root = {"resources": [block(BKT), block(R), block(P, {"role": one(R, "b"), "policy": []})],
                "module_calls": {"app": outer}}
        fns = {k: f'module.app["{k}"].module.inner.{FN}' for k in "ab"}
        given = modular(root, [BKT, f'{R}["a"]', f'{R}["b"]', P, *fns.values()], {P: inline("s3:*")})
        looping(given, "app", "var.apps")
        self.assertEqual(found(given, {**fns, "files": BKT})[0], {("b", "files")})


class MapOutputs(unittest.TestCase):
    def roles(self, outputs, resources, planned):
        inside = output(call(resources), **outputs)
        fns = {k: f"module.use{k}.{FN}" for k in "ab"}
        uses = {f"use{k}": call([block(FN, {"role": ["var.role"]})], role=picked_entry("roles", "arns", k)) for k in "ab"}
        root = {"resources": [block(BKT), block(P, {"role": picked_entry("roles", "names", "b"), "policy": []})],
                "module_calls": {"roles": inside, **uses}}
        given = modular(root, [BKT, P, *fns.values(), *planned], {P: inline("s3:*")})
        return found(given, {**fns, "files": BKT})

    def test_a_map_of_roles_written_one_by_one(self):
        paths, notes = self.roles({"arns": [f"{A}.arn", A, f"{B}.arn", B], "names": [f"{A}.name", A, f"{B}.name", B]},
                                  [block(A), block(B)], [f"module.roles.{A}", f"module.roles.{B}"])
        self.assertEqual(paths, set())
        self.assertIn("module.roles", notes)

    def test_a_map_built_from_roles_made_with_for_each(self):
        paths, notes = self.roles({"arns": [R], "names": [R]}, [block(R)],
                                  [f'module.roles.{R}["a"]', f'module.roles.{R}["b"]'])
        self.assertEqual(paths, set())
        self.assertIn("module.roles", notes)

    def test_a_map_output_passed_to_a_module_beside_a_role_named_outright(self):
        inside = output(call([block(A), block(B)]), arns=[f"{A}.arn", A, f"{B}.arn", B],
                        b=[f"{B}.name", B])
        uses = {f"use{k}": call([block(FN, {"role": ["var.role"]})], role=picked_entry("roles", "arns", k)) for k in "ab"}
        root = {"resources": [block(BKT), block(P, {"role": ["module.roles.b", "module.roles"], "policy": []})],
                "module_calls": {"roles": inside, **uses}}
        fns = {k: f"module.use{k}.{FN}" for k in "ab"}
        given = modular(root, [BKT, P, *fns.values(), f"module.roles.{A}", f"module.roles.{B}"], {P: inline("s3:*")})
        paths, notes = found(given, {**fns, "files": BKT})
        self.assertEqual(paths, set())
        self.assertIn("module.usea.var.role", notes)

    def test_a_bucket_picked_out_of_a_map(self):
        stores = output(call([block(BKT), block(TWO)]), arns=[f"{BKT}.arn", BKT, f"{TWO}.arn", TWO])
        root = {"resources": [block(R), block(FN, {"role": ref(R)}),
                              block(P, {"role": ref(R, "id"), "policy": picked_entry("stores", "arns", "files")})],
                "module_calls": {"stores": stores}}
        parts = {"fn": FN, "files": f"module.stores.{BKT}", "two": f"module.stores.{TWO}"}
        given = modular(root, [FN, R, P, parts["files"], parts["two"]])
        paths, notes = found(given, parts)
        self.assertEqual(paths, set())
        self.assertIn(P, notes)


@unittest.skipUnless(HCL, "python-hcl2 is not installed")
class LocalMaps(unittest.TestCase):
    def read(self, text, given, parts):
        with tempfile.TemporaryDirectory() as folder:
            (Path(folder) / "main.tf").write_text(text)
            return found(given, parts, folder)

    def test_indexed_by_each_key(self):
        fns = [f'{FN}["a"]', f'{FN}["b"]']
        root = {"resources": [block(BKT), block(A), block(B), block(FN, {"role": ["local.arns", "each.key"]}),
                              block(P, {"role": ref(B, "id"), "policy": []})]}
        given = modular(root, [BKT, A, B, P, *fns], {P: inline("s3:*")})
        paths, notes = self.read(f"locals {{\n  arns = {{ a = {A}.arn, b = {B}.arn }}\n}}\n", given,
                                 {"a": fns[0], "b": fns[1], "files": BKT})
        self.assertEqual(paths, set())
        self.assertIn("local.arns", notes)

    def test_a_grant_module_over_a_local_map(self):
        inside = [block(P, {"role": ["var.role"], "policy": ["var.action"]})]
        grant = call(inside, role=["each.value.role", "each.value"], action=["each.value.action", "each.value"])
        fn_a, fn_b = "aws_lambda_function.a", "aws_lambda_function.b"
        root = {"resources": [block(BKT), block(A), block(B), block(fn_a, {"role": ref(A)}),
                              block(fn_b, {"role": ref(B)})],
                "module_calls": {"grant": grant}}
        grants = {k: f'module.grant["{k}"].{P}' for k in "ab"}
        given = modular(root, [BKT, A, B, fn_a, fn_b, *grants.values()],
                        {grants["a"]: inline("logs:*"), grants["b"]: inline("s3:*")})
        looping(given, "grant", "local.grants")
        text = f'locals {{\n  grants = {{ a = {{ role = {A}.name, action = "logs:*" }}, b = {{ role = {B}.name, action = "s3:*" }} }}\n}}\n'
        self.assertEqual(self.read(text, given, {"a": fn_a, "b": fn_b, "files": BKT})[0], {("b", "files")})


if __name__ == "__main__":
    unittest.main()
