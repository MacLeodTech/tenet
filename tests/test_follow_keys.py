"""Keys are kept while following, and nothing a local holds is printed. Cases found in review."""
import re, tempfile, unittest
from pathlib import Path

from test_follow import API, BUCKET, DB, FN, HCL, block, call, module, plan, suggested
from draft import draft


def used(address, key):
    quoted = f'"{key}"' if isinstance(key, str) else key
    return f"{address}[{quoted}].arn", f"{address}[{quoted}]", address


def keyed(address, args=(), each=None):
    """A block with several arguments, and optionally for_each written from these references."""
    kind = address.split(".")[0]
    out = {"address": address, "type": kind, "mode": "managed",
           "expressions": {k: {"references": list(v)} for k, v in dict(args).items()}}
    if each: out["for_each_expression"] = {"references": list(each)}
    return out


def instances(planned, address, *keys):
    planned["planned_values"]["root_module"]["resources"] += [
        {"address": f'{address}["{k}"]', "type": address.split(".")[0], "mode": "managed", "values": {}} for k in keys]


def pairs(text):
    return {(a, b) for a, b in re.findall(r"^#   - ([\w-]+) -> ([\w-]+):", text, re.M) if a != "user"}


def with_files(root, main, prepare=lambda planned: None):
    with tempfile.TemporaryDirectory() as folder:
        (Path(folder) / "main.tf").write_text(main)
        planned = plan(root)
        prepare(planned)
        return draft(planned, tf_dir=folder)


ONE, TWO = "aws_s3_bucket.one", "aws_s3_bucket.two"
BOTH = """locals {
  ids  = { one = aws_s3_bucket.one.id, "a-b" = aws_s3_bucket.two.id }
  list = [aws_s3_bucket.one.arn, aws_s3_bucket.two.arn]
  pick = local.ids["a-b"]
  role = aws_iam_role.r["web"].arn
}
"""


@unittest.skipUnless(HCL, "python-hcl2 is not installed")
class LocalKeys(unittest.TestCase):
    def reads(self, *names):
        return pairs(with_files(module(block(ONE), block(TWO), block(FN, *names)), BOTH))

    def test_a_bracketed_key_is_followed_alone(self):
        self.assertEqual(self.reads('local.ids["one"]', "local.ids"), {("fn", "one")})
        self.assertEqual(self.reads('local.ids["a-b"]', "local.ids"), {("fn", "two")})
        self.assertEqual(self.reads("local.list[1]", "local.list"), {("fn", "two")})
        self.assertEqual(self.reads("local.pick"), {("fn", "two")})

    def test_an_instance_key_survives_a_local(self):
        role, one, two = "aws_iam_role.r", "aws_iam_role_policy.web", "aws_iam_role_policy.api"
        root = module(block(ONE), block(TWO), block(role), block(FN, "local.role"),
                      block(one, *used(role, "web"), f"{ONE}.arn", ONE), block(two, *used(role, "api"), f"{TWO}.arn", TWO))
        self.assertEqual(pairs(with_files(root, BOTH)), {("fn", "one")})

    def test_only_the_attributes_an_instance_reads(self):
        root = module(block(BUCKET), keyed(FN, {"x": ["each.key", "each.value.port", "each.value"]}, ["local.services"]))
        main = 'locals {\n  services = { a = { port = 80, store = aws_s3_bucket.files.arn } }\n}\n'
        self.assertEqual(pairs(with_files(root, main, lambda p: instances(p, FN, "a"))), set())

    def test_nothing_of_a_value_is_printed(self):
        main = """locals {
  url  = "https://local.Sup3rSecret/${aws_s3_bucket.one.id}"
  text = "aws_s3_bucket.two ${aws_s3_bucket.one.id}"
  esc  = "$${aws_s3_bucket.two.id}"
}
"""
        text = with_files(module(block(ONE), block(TWO), block(FN, "local.url", "local.text", "local.esc",
                                                               'local.gone["hunter2"]')), main)
        self.assertNotIn("Sup3rSecret", text)
        self.assertNotIn("hunter2", text)
        self.assertEqual(pairs(text), {("fn", "one")})

    def test_a_module_for_each_over_a_local(self):
        child = module(block(FN, "var.store"))
        calls = call(child, store=["each.value.store", "each.value"])
        calls["for_each_expression"] = {"references": ["local.fns"]}
        root = module(block(ONE), block(TWO), calls={"m": calls})
        main = "locals {\n  fns = { a = { store = aws_s3_bucket.one.arn, other = aws_s3_bucket.two.arn } }\n}\n"
        self.assertEqual(pairs(with_files(root, main)), {("fn", "one")})

    def test_each_module_instance_reads_its_own_entry(self):
        child = module(block(FN, "var.store"))
        calls = call(child, store=["each.value.store", "each.value"])
        calls["for_each_expression"] = {"references": ["local.fns"]}
        root = module(block(ONE), block(TWO), calls={"m": calls})
        main = ("locals {\n  fns = { a = { store = aws_s3_bucket.one.arn }, "
                "b = { store = aws_s3_bucket.two.arn } }\n}\n")
        a, b = f'module.m["a"].{FN}', f'module.m["b"].{FN}'

        def two_instances(planned):
            planned["planned_values"]["root_module"]["resources"] = [
                {"address": x, "type": x.split(".")[-2], "mode": "managed", "values": {}} for x in (ONE, TWO, a, b)]

        text = with_files(root, main, two_instances)
        self.assertEqual(pairs(text), {("fn", "one"), ("m-b-fn", "two")}, text)

    def test_a_very_long_chain_of_locals_is_named_not_a_crash(self):
        chain = "".join(f"  l{i} = local.l{i - 1}\n" for i in range(1, 1500))
        text = with_files(module(block(ONE), block(FN, "local.l1499")),
                          f"locals {{\n  l0 = aws_s3_bucket.one.id\n{chain}}}\n")
        self.assertIn("# Not followed: local.", text)


class TargetGroups(unittest.TestCase):
    GROUP = "aws_lb_target_group.app"

    def root(self, keys=("web", "api"), rule=(), inside=False):
        g = self.GROUP
        blocks = [block("aws_lb.front"), block("aws_lb.inner"), block(g),
                  block("aws_ecs_service.web", *used(g, keys[0])), block(API, *used(g, keys[1])),
                  block("aws_lb_listener.a", "aws_lb.front.arn", "aws_lb.front", *used(g, keys[0])),
                  block("aws_lb_listener.b", "aws_lb.inner.arn", "aws_lb.inner", *used(g, keys[1])), *rule]
        return module(calls={"m": call(module(*blocks))}) if inside else module(*blocks)

    WANTED = {("front", "web"), ("inner", "api")}

    def test_inside_a_module_and_with_count(self):
        self.assertEqual(suggested(self.root(inside=True))[0], self.WANTED)
        self.assertEqual(suggested(self.root(keys=(0, 1)))[0], self.WANTED)

    def test_a_group_passed_to_a_module(self):
        g = self.GROUP
        root = module(block("aws_lb.front"), block("aws_lb.inner"), block(g),
                      block("aws_lb_listener.a", "aws_lb.front.arn", "aws_lb.front", *used(g, "web")),
                      block("aws_lb_listener.b", "aws_lb.inner.arn", "aws_lb.inner", *used(g, "api")),
                      calls={name: call(module(block("aws_ecs_service.s", "var.tg")), tg=list(used(g, name)))
                             for name in ("web", "api")})
        self.assertEqual(suggested(root)[0], {("front", "s"), ("inner", "api-s")})

    def test_a_reference_without_a_key_means_all(self):
        rule = block("aws_lb_listener_rule.r", "aws_lb_listener.a.arn", "aws_lb_listener.a", self.GROUP, "each.key")
        self.assertEqual(suggested(self.root(rule=(rule,)))[0], self.WANTED | {("front", "api")})

    def test_azure_machines_by_interface_key(self):
        pool, nic = "azurerm_lb_backend_address_pool.p", "azurerm_network_interface.n"
        root = module(block("azurerm_lb.front"), block(pool, "azurerm_lb.front.id", "azurerm_lb.front"), block(nic),
                      block("azurerm_linux_virtual_machine.web", *used(nic, "web")),
                      block("azurerm_linux_virtual_machine.db", *used(nic, "db")),
                      block("azurerm_network_interface_backend_address_pool_association.a", *used(nic, "web"),
                            f"{pool}.id", pool))
        self.assertEqual(suggested(root)[0], {("front", "web")})


class Others(unittest.TestCase):
    def test_a_google_endpoint_puts_its_machine_behind_the_balancer(self):
        rule, service = "google_compute_global_forwarding_rule.front", "google_compute_backend_service.b"
        group, vm = "google_compute_network_endpoint_group.n", "google_compute_instance.vm"
        root = module(block(rule, f"{service}.id", service), block(service, f"{group}.id", group), block(group), block(vm),
                      block("google_compute_network_endpoint.e", f"{group}.name", group, f"{vm}.name", vm))
        self.assertEqual(suggested(root)[0], {("front", "vm")})

    def test_a_helper_picked_by_each_key_leads_to_all_of_them(self):
        task = "aws_ecs_task_definition.app"
        root = module(block(BUCKET), keyed(task, {"x": [f"{BUCKET}.arn", BUCKET]}),
                      keyed(API, {"task_definition": [task, "each.key"]}, ["var.names"]))
        self.assertEqual(suggested(root)[0], {("api", "files")})

    def test_a_policy_document_naming_another_role_gives_it_nothing(self):
        document, mine, other = "data.aws_iam_policy_document.p", "aws_iam_role.deploy", "aws_iam_role.app"
        root = module(block(BUCKET), block(mine), block(other),
                      block(document, f"{BUCKET}.arn", BUCKET, f"{other}.arn", other),
                      keyed("aws_iam_role_policy.p", {"role": [f"{mine}.id", mine], "policy": [f"{document}.json", document]}),
                      block(FN, f"{other}.arn", other))
        self.assertEqual(suggested(root)[0], set())

    def test_one_instance_of_a_module(self):
        child = module(block(BUCKET), outputs={"arn": [f"{BUCKET}.arn", BUCKET]})
        root = module(block(FN, 'module.db["orders"].arn', 'module.db["orders"]', "module.db"), calls={"db": call(child)})
        planned = plan(root)
        planned["planned_values"]["root_module"]["resources"] = [
            {"address": a, "type": a.split(".")[-2], "mode": "managed", "values": {}}
            for a in (FN, f'module.db["orders"].{BUCKET}', f'module.db["users"].{BUCKET}')]
        self.assertEqual(pairs(draft(planned)), {("fn", "files")})

    def test_a_whole_module_that_cannot_be_followed_is_named(self):
        root = module(block(FN, "module.db", "each.key"), calls={"db": call(module(block(DB)))})
        self.assertIn("# Not followed: module.db", suggested(root)[1])


if __name__ == "__main__":
    unittest.main()
