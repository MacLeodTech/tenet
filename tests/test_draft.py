"""tenet draft: a first design from a Terraform plan."""
import json, re, sys, unittest
from pathlib import Path

import yaml

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT / "tools"))
from draft import draft
from drift import InputError, check

BUCKET, SERVICE, DB = "aws_s3_bucket", "aws_ecs_service", "aws_db_instance"


def resource(address, values=None):
    kind = re.sub(r"^(module\.[^.]+\.)*", "", address).split(".")[0]
    return {"address": address, "type": kind, "mode": "managed", "values": values or {}}


def plan(*resources, refs=None):
    """refs: {block address: [references]}; a list entry that is a dict is used as the expressions."""
    # A real plan's configuration lists every block, whether or not it refers to anything.
    listed = [re.sub(r'\[[^\]]*\]$', "", r if isinstance(r, str) else r["address"]) for r in resources]
    every = {**{a: [] for a in listed}, **(refs or {})}
    config = [{"address": a, "expressions": r if isinstance(r, dict) else {"x": {"references": r}}}
              for a, r in every.items()]
    return {"planned_values": {"root_module": {"resources": [r if isinstance(r, dict) else resource(r)
                                                            for r in resources]}},
            "configuration": {"root_module": {"resources": config}}}


def design(*resources, **more):
    return yaml.safe_load(draft(plan(*resources, **more)))


def addresses(doc):
    return {name: n["runtime"]["terraform-address"] for name, n in doc["nodes"].items() if "runtime" in n}


class Parts(unittest.TestCase):
    def test_one_part_per_block(self):
        doc = design(f'{BUCKET}.files["a"]', f'{BUCKET}.files["b"]', f"{SERVICE}.api")
        self.assertEqual(addresses(doc), {"files": f"{BUCKET}.files", "api": f"{SERVICE}.api"})
        self.assertEqual((doc["nodes"]["files"]["type"], doc["nodes"]["files"]["controls"]), ("database", ["SEC-DATA-01"]))
        self.assertEqual(doc["nodes"]["api"]["type"], "service")
        self.assertEqual(doc["nodes"]["system"], {"type": "system", "name": "System", "contains": ["files", "api"]})
        self.assertEqual(doc["controls"], ["SEC-EXPOSE-01", "SEC-PORT-01"])

    def test_module_instances_stay_apart(self):
        doc = design(f"module.a[0].{BUCKET}.this", f"module.a[1].{BUCKET}.this")
        self.assertEqual(addresses(doc), {"a-0": f"module.a[0].{BUCKET}.this", "a-1": f"module.a[1].{BUCKET}.this"})

    def test_names(self):
        self.assertEqual(set(addresses(design(f"{BUCKET}.files", f"{DB}.files"))), {"files", "files-db-instance"})
        self.assertEqual(set(addresses(design(f"{BUCKET}.this"))), {"s3-bucket"})
        self.assertEqual(set(addresses(design(f"{BUCKET}.system", f"{BUCKET}.user"))),
                         {"system-s3-bucket", "user-s3-bucket"})

    def test_settings_join_their_store(self):
        block, group = f"{BUCKET}_public_access_block.shop", "aws_db_parameter_group.shop"
        doc = design(f"{BUCKET}.files", f"{DB}.db", f'{block}["files"]', group,
                     refs={block: {"bucket": {"references": ["each.value"]},
                                   "for_each_expression": {"references": [f"{BUCKET}.files.id"]}},
                           f"{DB}.db": [f"{group}.name", group]})
        self.assertEqual(addresses(doc), {"files": [f"{BUCKET}.files", block], "db": [f"{DB}.db", group]})

    def test_no_values_and_no_parts(self):
        self.assertNotIn("hunter2", draft(plan(resource(f"{DB}.db", {"password": "hunter2"}))))
        with self.assertRaises(InputError):
            draft(plan("aws_vpc.v"))

    def test_drift_finds_nothing_missing(self):
        given = [f'{BUCKET}.files["a"]', f"module.a[0].{SERVICE}.api"]
        doc = design(*given)
        arch = {"nodes": [{"unique-id": k, "node-type": n["type"], "metadata": [{"runtime": n.get("runtime", {})}]}
                          for k, n in doc["nodes"].items()], "relationships": []}
        inventory = {a: {"type": resource(a)["type"], "mode": "managed", "values": {}, "sensitive": {}} for a in given}
        found = [f for f in check(arch, inventory, "terraform") if f["kind"] in ("missing", "unmodelled")]
        self.assertEqual(found, [])


def suggested(text):
    """{(source, destination): why} of the commented connections."""
    return {(a, b): why for a, b, why in re.findall(r"^#   - (\S+) -> ([^\s:]+): .*?# (.*)$", text, re.M)}


def uncommented(text):
    return yaml.safe_load(re.sub(r"^(# (?=connects:|  - )|  # (?=user:))",
                                 lambda m: "" if m[0] == "# " else "  ", text, flags=re.M))


class Suggestions(unittest.TestCase):
    def text(self, *resources, **refs):
        return draft(plan(*resources, refs={k.replace("__", "."): v for k, v in refs.items()}))

    def test_direct_reference(self):
        found = suggested(self.text(f"{SERVICE}.api", f"{DB}.db", aws_ecs_service__api=[f"{DB}.db.address"]))
        self.assertEqual(list(found), [("api", "db")])
        self.assertIn(f"{SERVICE}.api", found["api", "db"])
        self.assertIn(f"{DB}.db", found["api", "db"])

    def test_through_helpers_and_grants_on_a_shared_role(self):
        task, role, policy = "aws_ecs_task_definition.app", "aws_iam_role.tasks", "aws_iam_role_policy.api"
        text = draft(plan(
                f"{SERVICE}.api", f"{SERVICE}.web", f"{BUCKET}.files", task, role, policy,
                refs={f"{SERVICE}.api": [f"{task}.arn"], f"{SERVICE}.web": [f"{task}.arn"], task: [f"{role}.arn"],
                      policy: [f"{role}.id", f"{BUCKET}.files.arn"]}))
        self.assertEqual(set(suggested(text)), {("api", "files"), ("web", "files")})

    def test_google_grant(self):
        run, account = "google_cloud_run_v2_service", "google_service_account.web"
        grant = "google_cloud_run_v2_service_iam_member.calls"
        closed = {"ingress": "INGRESS_TRAFFIC_INTERNAL_ONLY"}
        text = draft(plan(resource(f"{run}.web", closed), resource(f"{run}.api", closed), account, grant,
                          refs={f"{run}.web": [f"{account}.email"], grant: [f"{run}.api.name", f"{account}.email"]}))
        self.assertEqual(set(suggested(text)), {("web", "api")})

    def test_azure_grant(self):
        app, store = "azurerm_linux_function_app.worker", "azurerm_storage_account.files"
        grant = "azurerm_role_assignment.worker_files"
        text = draft(plan(resource(app, {"public_network_access_enabled": False}), store, grant, refs={grant: [f"{app}.identity[0].principal_id", f"{store}.id"]}))
        self.assertEqual(set(suggested(text)), {("worker", "files")})

    def test_network_is_not_followed(self):
        group = "aws_security_group.shared"
        text = draft(plan(f"{SERVICE}.api", f"{DB}.db", group,
                          refs={f"{SERVICE}.api": [f"{group}.id"], f"{DB}.db": [f"{group}.id"],
                                group: [f"{DB}.db.id"]}))
        self.assertEqual(suggested(text), {})

    def test_public_part(self):
        public = draft(plan(resource("aws_lb.lb", {"internal": False})))
        self.assertIn("# user: {type: actor", public)
        self.assertIn("looks public: aws_lb.lb", suggested(public)["user", "lb"])
        self.assertNotIn("user", yaml.safe_load(public)["nodes"])
        self.assertNotIn("user", draft(plan(resource("aws_lb.lb", {"internal": True}))))
        url = resource("aws_lambda_function_url.f", {"authorization_type": "NONE"})
        text = draft(plan("aws_lambda_function.f", url))
        self.assertRegex(text, r"(?m)^# Public and not drafted: aws_lambda_function_url\.f")

    def test_uncommented_is_valid(self):
        text = draft(plan(resource("aws_lb.lb", {"internal": False}), f"{DB}.db",
                          refs={"aws_lb.lb": [f"{DB}.db.id"]}))
        doc = uncommented(text)
        self.assertEqual(doc["nodes"]["user"], {"type": "actor", "name": "User"})
        self.assertEqual([next(iter(c)) for c in doc["connects"]], ["user -> lb", "lb -> db"])

    def test_for_each_keys_keep_one_services_grants_to_itself(self):
        task, role, policy = "aws_ecs_task_definition.app", "aws_iam_role.tasks", "aws_iam_role_policy.api"
        text = draft(plan(
            f"{SERVICE}.api", f"{SERVICE}.web", f"{BUCKET}.files", task, role, policy,
            refs={f"{SERVICE}.api": [f'{task}["api"].arn', f'{task}["api"]', task],
                  f"{SERVICE}.web": [f'{task}["web"].arn', f'{task}["web"]', task],
                  task: [f'{role}["execution"].arn', role, "each.key"],
                  policy: [f'{role}["api"].id', f'{role}["api"]', role, f"{BUCKET}.files.arn"]}))
        self.assertEqual(set(suggested(text)), {("api", "files")})


class Review(unittest.TestCase):
    def test_settings_stay_in_their_module_instance(self):
        orders, payroll = 'module.svc["orders"]', 'module.svc["pay]roll"]'
        block = f"{BUCKET}_public_access_block.files"
        p = plan(f"{orders}.{BUCKET}.files", f"{payroll}.{BUCKET}.files", f"{orders}.{block}")
        p["configuration"]["root_module"] = {"module_calls": {"svc": {"module": {"resources": [
            {"address": f"{BUCKET}.files", "expressions": {}},
            {"address": block, "expressions": {"bucket": {"references": [f"{BUCKET}.files.id"]}}}]}}}}
        given = addresses(yaml.safe_load(draft(p))).values()
        self.assertEqual(sorted(map(str, given)), sorted(map(str, [
            [f"{orders}.{BUCKET}.files", f"{orders}.{block}"], f"{payroll}.{BUCKET}.files"])))

    def test_no_connection_across_module_instances(self):
        p = plan('module.svc["orders"].aws_ecs_service.fn', 'module.svc["payroll"].aws_ecs_service.fn',
                 f'module.svc["orders"].{DB}.db')
        p["configuration"]["root_module"] = {"module_calls": {"svc": {"module": {"resources": [
            {"address": f"{SERVICE}.fn", "expressions": {"x": {"references": [f"{DB}.db.address"]}}},
            {"address": f"{DB}.db", "expressions": {}}]}}}}
        self.assertEqual(list(suggested(draft(p))), [("fn", "db")])

    def test_a_grant_does_not_pass_on_another_identity(self):
        run, account = "google_cloud_run_v2_service", "google_service_account"
        closed = {"ingress": "INGRESS_TRAFFIC_INTERNAL_ONLY"}
        binding, grant = "google_cloud_run_v2_service_iam_binding.all", "google_storage_bucket_iam_member.secret"
        bucket = "google_storage_bucket.secret"
        text = draft(plan(resource(f"{run}.web", closed), resource(f"{run}.worker", closed), bucket,
                          f"{account}.web", f"{account}.worker", binding, grant, refs={
            f"{run}.web": [f"{account}.web.email"], f"{run}.worker": [f"{account}.worker.email"],
            binding: [f"{account}.web.email", f"{account}.worker.email"],
            grant: [f"{account}.worker.email", f"{bucket}.name"]}))
        self.assertEqual(set(suggested(text)), {("worker", "secret")})

    def test_a_shared_key_does_not_lend_its_roles(self):
        key, role, policy = "aws_kms_key.k", "aws_iam_role.payroll", "aws_iam_role_policy.payroll"
        text = draft(plan(f"{DB}.db", f"{BUCKET}.files", key, role, policy, refs={
            f"{DB}.db": [f"{key}.arn"], key: [f"{role}.arn"], policy: [f"{role}.id", f"{BUCKET}.files.arn"]}))
        self.assertEqual(suggested(text), {})

    def test_a_role_named_outright_replaces_the_instance_key(self):
        task, role, policy = "aws_ecs_task_definition.app", "aws_iam_role.tasks", "aws_iam_role_policy.api"
        text = draft(plan(f"{SERVICE}.api", f"{BUCKET}.files", task, role, policy, refs={
            f"{SERVICE}.api": [f'{task}["api"].arn'], task: [f'{role}["execution"].arn'],
            policy: [f'{role}["api"].id', f"{BUCKET}.files.arn"]}))
        self.assertEqual(suggested(text), {})

    def test_every_public_instance_is_named(self):
        text = draft(plan(resource('aws_lb.edge["www"]', {"internal": False}),
                          resource('aws_lb.edge["a: b"]', {"internal": False})))
        why = suggested(text)["user", "edge"]
        for expected in ('aws_lb.edge["www"]', 'aws_lb.edge["a: b"]', "every instance"):
            self.assertIn(expected, why)
        self.assertNotIn("Public and not drafted", text)

    def test_no_values_reach_a_comment(self):
        rule = {"name": "hunter2\nevil: [1", "action": "Allow", "ip_address": "0.0.0.0/0"}
        app = {"site_config": [{"ip_restriction_default_action": "Deny", "ip_restriction": [rule]}]}
        text = draft(plan(resource("azurerm_linux_web_app.web", app)))
        self.assertIn(("user", "web"), suggested(text))
        self.assertNotIn("hunter2", text)
        self.assertNotIn("evil", text)
        yaml.safe_load(text)

    def test_ids_that_yaml_would_not_read_as_text(self):
        names = ("null", "true", "off", "_1", "_1e3", "_0x1f")
        doc = design(*[f"{BUCKET}.{n}" for n in names], f"module.null.{BUCKET}.this")
        ids = list(addresses(doc))
        self.assertEqual(len(ids), 7)
        for name in ids:
            self.assertIsInstance(name, str)
            self.assertFalse(name in ("null", "true", "false", "yes", "no", "on", "off") or name[0].isdigit(), name)

    def test_a_state_file_is_said_to_have_no_connections(self):
        state = {"values": {"root_module": {"resources": [resource(f"{DB}.db")]}}}
        self.assertIn("no configuration", draft(state))
