"""tenet draft follows variables, module outputs, data sources, locals and load balancers."""
import importlib.util, re, sys, tempfile, unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT / "tools"))
from draft import draft

HCL = importlib.util.find_spec("hcl2") is not None


def refs(*names):
    return {"x": {"references": list(names)}}


def block(address, *names):
    mode = "data" if address.startswith("data.") else "managed"
    return {"address": address, "type": address.split(".")[1 if mode == "data" else 0], "mode": mode,
            "expressions": refs(*names)}


def module(*blocks, outputs=None, calls=None):
    return {"resources": list(blocks), "outputs": {k: {"expression": {"references": v}} for k, v in (outputs or {}).items()},
            "module_calls": calls or {}}


def call(child, source="./m", **inputs):
    return {"source": source, "expressions": {k: {"references": v} for k, v in inputs.items()}, "module": child}


def plan(root):
    def managed(config, prefix):
        for r in config["resources"]:
            if r["mode"] == "managed":
                yield {"address": prefix + r["address"], "type": r["type"], "mode": "managed", "values": {}}
        for name, c in config["module_calls"].items():
            yield from managed(c["module"], f"{prefix}module.{name}.")
    return {"planned_values": {"root_module": {"resources": list(managed(root, ""))}},
            "configuration": {"root_module": root}}


def suggested(root, **options):
    text = draft(plan(root), **options)
    pairs = re.findall(r"^#   - ([\w-]+) -> ([\w-]+):", text, re.M)
    return {(a, b) for a, b in pairs if a != "user"}, text


API, DB, BUCKET, FN = "aws_ecs_service.api", "aws_db_instance.db", "aws_s3_bucket.files", "aws_lambda_function.fn"


class Plan(unittest.TestCase):
    def test_a_module_variable_leads_to_what_the_caller_wrote(self):
        root = module(block(BUCKET), calls={"m": call(module(block(FN, "var.bucket")), bucket=[f"{BUCKET}.arn", BUCKET])})
        self.assertEqual(suggested(root)[0], {("fn", "files")})

    def test_a_module_output_leads_to_what_it_is_built_from(self):
        root = module(block(API, "module.m.host", "module.m"),
                      calls={"m": call(module(block(DB), outputs={"host": [f"{DB}.address", DB]}))})
        self.assertEqual(suggested(root)[0], {("api", "db")})

    def test_a_variable_through_two_modules(self):
        inner = module(block(FN, "var.b"))
        outer = module(calls={"in": call(inner, b=["var.a"])})
        root = module(block(BUCKET), calls={"out": call(outer, a=[f"{BUCKET}.id", BUCKET])})
        self.assertEqual(suggested(root)[0], {("fn", "files")})

    def test_a_policy_document_leads_to_what_it_names(self):
        document = "data.aws_iam_policy_document.p"
        root = module(block(BUCKET), block(document, f"{BUCKET}.arn", BUCKET),
                      block("aws_iam_role.r"), block("aws_iam_role_policy.p", "aws_iam_role.r.id", "aws_iam_role.r",
                                                     f"{document}.json", document),
                      block("aws_lambda_function.fn", "aws_iam_role.r.arn", "aws_iam_role.r"))
        self.assertEqual(suggested(root)[0], {("fn", "files")})

    def test_a_local_that_cannot_be_read_is_named(self):
        found, text = suggested(module(block(BUCKET), block(API, "local.store.bucket", "local.store")))
        self.assertEqual(found, set())
        self.assertIn("# Not followed: local.store.bucket", text)


@unittest.skipUnless(HCL, "python-hcl2 is not installed")
class Locals(unittest.TestCase):
    MAIN = """locals {
  store = { bucket = aws_s3_bucket.files.bucket, db = "${aws_db_instance.db.address}:5432" }
  both  = [local.store.bucket, "aws_db_instance.db is only text"]
  loop  = local.loop
}
"""

    def follow(self, root, files=None, **options):
        with tempfile.TemporaryDirectory() as folder:
            for name, text in (files or {"main.tf": self.MAIN}).items():
                (Path(folder) / name).parent.mkdir(parents=True, exist_ok=True)
                (Path(folder) / name).write_text(text)
            return suggested(root, tf_dir=folder)

    def root(self, *used):
        return module(block(BUCKET), block(DB), block(API, *used))

    def test_only_the_key_used_is_followed(self):
        found, text = self.follow(self.root("local.store.bucket", "local.store"))
        self.assertEqual(found, {("api", "files")})
        self.assertNotIn("Not followed", text)

    def test_a_whole_local_and_one_that_uses_another(self):
        self.assertEqual(self.follow(self.root("local.store"))[0], {("api", "files"), ("api", "db")})
        self.assertEqual(self.follow(self.root("local.both"))[0], {("api", "files")})

    def test_a_local_that_refers_to_itself_ends(self):
        self.assertEqual(self.follow(self.root("local.loop"))[0], set())

    def test_a_local_in_a_local_module(self):
        root = module(calls={"m": call(module(block(BUCKET), block(API, "local.b")), source="./m")})
        found, _ = self.follow(root, {"main.tf": "", "m/main.tf": "locals {\n  b = aws_s3_bucket.files.id\n}\n"})
        self.assertEqual(found, {("api", "files")})

    def test_a_file_that_cannot_be_parsed_is_named(self):
        _, text = self.follow(self.root("local.store"), {"main.tf": self.MAIN, "bad.tf": "locals {{{\n"})
        self.assertIn("bad.tf", text)

    def test_no_value_is_printed(self):
        _, text = self.follow(self.root("local.secret"), {"main.tf": 'locals {\n  secret = "hunter2"\n}\n'})
        self.assertNotIn("hunter2", text)


class SharedForEach(unittest.TestCase):
    """One for_each block used by several parts: each gets only what its own key names."""
    MAIN = """locals {
  services = {
    web = {}
    api = { DB = aws_db_instance.db.address }
  }
}
"""
    TASK = "aws_ecs_task_definition.app"

    def root(self):
        task = {"address": self.TASK, "type": "aws_ecs_task_definition", "mode": "managed",
                "expressions": {"container_definitions": {"references": ["each.key", "each.value"]}},
                "for_each_expression": {"references": ["local.services"]}}
        used = lambda key: (f'{self.TASK}["{key}"].arn', f'{self.TASK}["{key}"]', self.TASK)
        return module(block(DB), task, block("aws_ecs_service.web", *used("web")), block(API, *used("api")))

    @unittest.skipUnless(HCL, "python-hcl2 is not installed")
    def test_a_for_each_over_a_local_map(self):
        with tempfile.TemporaryDirectory() as folder:
            (Path(folder) / "main.tf").write_text(self.MAIN)
            planned = plan(self.root())
            for key in ("web", "api"):
                planned["planned_values"]["root_module"]["resources"].append(
                    {"address": f'{self.TASK}["{key}"]', "type": "aws_ecs_task_definition", "mode": "managed", "values": {}})
            text = draft(planned, tf_dir=folder)
        self.assertEqual(set(re.findall(r"^#   - ([\w-]+) -> ([\w-]+):", text, re.M)), {("api", "db")})

    def test_a_listener_forwards_to_one_instance_of_a_target_group(self):
        group = "aws_lb_target_group.app"
        used = lambda key: (f'{group}["{key}"].arn', f'{group}["{key}"]', group)
        root = module(block("aws_lb.front"), block("aws_lb.inner"), block(group),
                      block("aws_ecs_service.web", *used("web")), block(API, *used("api")),
                      block("aws_lb_listener.a", "aws_lb.front.arn", "aws_lb.front", *used("web")),
                      block("aws_lb_listener.b", "aws_lb.inner.arn", "aws_lb.inner", *used("api")))
        self.assertEqual(suggested(root)[0], {("front", "web"), ("inner", "api")})


class LoadBalancers(unittest.TestCase):
    def test_aws_listener_to_a_service(self):
        group = "aws_lb_target_group.api"
        root = module(block("aws_lb.front"), block(group), block(API, f"{group}.arn", group),
                      block("aws_lb_listener.l", "aws_lb.front.arn", "aws_lb.front", f"{group}.arn", group))
        self.assertEqual(suggested(root)[0], {("front", "api")})

    def test_aws_listener_rule_and_attachment(self):
        group = "aws_lb_target_group.fn"
        root = module(block("aws_lb.front"), block("aws_lb_listener.l", "aws_lb.front.arn", "aws_lb.front"),
                      block("aws_lb_listener_rule.r", "aws_lb_listener.l.arn", "aws_lb_listener.l", f"{group}.arn", group),
                      block(group), block(FN),
                      block("aws_lb_target_group_attachment.a", f"{group}.arn", group, f"{FN}.arn", FN))
        self.assertEqual(suggested(root)[0], {("front", "fn")})

    def test_azure_backend_pool_to_a_machine_through_its_interface(self):
        pool, nic = "azurerm_lb_backend_address_pool.p", "azurerm_network_interface.n"
        root = module(block("azurerm_lb.front"), block(pool, "azurerm_lb.front.id", "azurerm_lb.front"), block(nic),
                      block("azurerm_linux_virtual_machine.vm", f"{nic}.id", nic),
                      block("azurerm_network_interface_backend_address_pool_association.a", f"{nic}.id", nic,
                            f"{pool}.id", pool))
        self.assertEqual(suggested(root)[0], {("front", "vm")})

    def test_azure_application_gateway_to_a_machine(self):
        gateway, nic = "azurerm_application_gateway.front", "azurerm_network_interface.n"
        association = "azurerm_network_interface_application_gateway_backend_address_pool_association.a"
        root = module(block(gateway), block(nic), block("azurerm_windows_virtual_machine.vm", f"{nic}.id", nic),
                      block(association, f"{nic}.id", nic, f"{gateway}.backend_address_pool", gateway))
        self.assertEqual(suggested(root)[0], {("front", "vm")})

    def test_each_module_instance_keeps_its_own_target(self):
        child = module(block(BUCKET), block(FN, f"{BUCKET}.id", BUCKET))
        root = module(calls={"a": call(child), "b": call(child)})
        self.assertEqual(suggested(root)[0], {("fn", "files"), ("b-fn", "b-files")})

    def test_google_backend_to_cloud_run(self):
        run, neg = "google_cloud_run_v2_service.api", "google_compute_region_network_endpoint_group.n"
        service, url_map = "google_compute_backend_service.b", "google_compute_url_map.m"
        proxy = "google_compute_target_https_proxy.p"
        root = module(block("google_compute_global_forwarding_rule.front", f"{proxy}.id", proxy),
                      block(proxy, f"{url_map}.id", url_map), block(url_map, f"{service}.id", service),
                      block(service, f"{neg}.id", neg), block(neg, f"{run}.name", run), block(run))
        self.assertEqual(suggested(root)[0], {("front", "api")})


if __name__ == "__main__":
    unittest.main()
