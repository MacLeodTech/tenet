"""Inputs the Python tests of `drift --terraform` do not have, for record_drift.py: what Python
prints for them is what Rust must print. Not part of the Python suite."""
import json, unittest

import drift

SERVICE, TASK, ROLE = "aws_ecs_service", "aws_ecs_task_definition", "aws_iam_role"
POLICY, BUCKET = "aws_iam_role_policy", "aws_s3_bucket"
# Keys that look like parts of an address.
KEYS = ["a.b", "c[0]", 'd"e', "f g", "module.x"]


def refs(*found):
    return {"references": list(found)}


def block(address, kind, expressions, mode="managed", **more):
    return {"address": address, "type": kind, "mode": mode, "expressions": expressions, **more}


def instance(address, kind, values=None):
    return {"address": address, "type": kind, "mode": "managed", "values": values or {}}


def run(resources, config, parts, calls=None, modules=()):
    arch = {"nodes": [{"unique-id": n, "node-type": "service", "metadata": [{"runtime": {"terraform-address": a}}]}
                      for n, a in parts.items()], "relationships": []}
    plan = {"planned_values": {"root_module": {"resources": resources, "child_modules": list(modules)}},
            "configuration": {"root_module": {"resources": config, **({"module_calls": calls} if calls else {})}}}
    drift.check(arch, {}, "terraform", plan=plan)


def keyed(address, key):
    return f"{address}[{json.dumps(key)}]"


def app(prefix, keys, by):
    """A service, task, role and policy per key, and a bucket per key. `by` is what picks the instance."""
    resources, each = [], []
    for name, kind in (("s", SERVICE), ("t", TASK), ("r", ROLE), ("p", POLICY), ("b", BUCKET)):
        each += [instance(prefix + keyed(f"{kind}.{name}", k), kind) for k in keys]
    resources += each

    def to(kind, name, attribute):
        return refs(f"{kind}.{name}[{by}].{attribute}", f"{kind}.{name}[{by}]", f"{kind}.{name}", by)

    config = [
        block(f"{SERVICE}.s", SERVICE, {"task_definition": to(TASK, "t", "arn")}),
        block(f"{TASK}.t", TASK, {"task_role_arn": to(ROLE, "r", "arn")}),
        block(f"{ROLE}.r", ROLE, {}),
        block(f"{POLICY}.p", POLICY, {"role": to(ROLE, "r", "id"), "policy": to(BUCKET, "b", "arn")}),
        block(f"{BUCKET}.b", BUCKET, {}),
    ]
    return resources, config


class Keys(unittest.TestCase):
    def test_for_each_keys_that_look_like_addresses(self):
        resources, config = app("", KEYS, "each.key")
        parts = {f"s{i}": keyed(f"{SERVICE}.s", k) for i, k in enumerate(KEYS)}
        parts.update({f"b{i}": keyed(f"{BUCKET}.b", k) for i, k in enumerate(KEYS)})
        run(resources, config, parts)

    def test_count(self):
        resources, config = app("", [0, 1, 2, 10], "count.index")
        parts = {f"s{k}": keyed(f"{SERVICE}.s", k) for k in [0, 1, 2, 10]}
        parts.update({f"b{k}": keyed(f"{BUCKET}.b", k) for k in [0, 1, 2, 10]})
        run(resources, config, parts)

    def test_instances_of_a_module(self):
        keys = ["x.y", "z]"]
        modules, parts, config = [], {}, None
        for i, key in enumerate(keys):
            prefix = keyed("module.app", key) + "."
            resources, config = app(prefix, [0, 1], "count.index")
            modules.append({"address": prefix[:-1], "resources": resources})
            parts[f"s{i}"] = prefix + f"{SERVICE}.s[1]"
            parts[f"b{i}"] = prefix + f"{BUCKET}.b[1]"
        run([], [], parts, calls={"app": {"for_each_expression": refs(), "module": {"resources": config}}},
            modules=modules)


class Untraced(unittest.TestCase):
    def base(self, policy, extra=()):
        resources = [instance(f"{SERVICE}.s", SERVICE), instance(f"{TASK}.t", TASK), instance(f"{ROLE}.r", ROLE),
                     instance(f"{POLICY}.p", POLICY), instance(f"{BUCKET}.b", BUCKET)]
        config = [
            block(f"{SERVICE}.s", SERVICE, {"task_definition": refs(f"{TASK}.t.arn", f"{TASK}.t")}),
            block(f"{TASK}.t", TASK, {"task_role_arn": refs(f"{ROLE}.r.arn", f"{ROLE}.r")}),
            block(f"{ROLE}.r", ROLE, {}),
            block(f"{POLICY}.p", POLICY, {"role": refs(f"{ROLE}.r.id", f"{ROLE}.r"), **policy}),
            block(f"{BUCKET}.b", BUCKET, {}), *extra]
        run(resources, config, {"s": f"{SERVICE}.s", "b": f"{BUCKET}.b"})

    def test_a_local_that_cannot_be_read(self):
        self.base({"policy": refs("local.bucket")})

    def test_a_variable_of_the_root(self):
        self.base({"policy": refs("var.arn")})

    def test_a_dynamic_statement(self):
        document = block("data.aws_iam_policy_document.d", "aws_iam_policy_document", {}, mode="data")
        self.base({"policy": refs("data.aws_iam_policy_document.d.json", "data.aws_iam_policy_document.d")},
                  [document])


def holds(values, expressions, statement=None):
    """A role and a bucket a service holds, with these on the role's policy."""
    resources = [instance(f"{SERVICE}.s", SERVICE), instance(f"{TASK}.t", TASK), instance(f"{ROLE}.r", ROLE),
                 instance(f"{POLICY}.p", POLICY, values), instance(f"{BUCKET}.b", BUCKET)]
    config = [
        block(f"{SERVICE}.s", SERVICE, {"task_definition": refs(f"{TASK}.t.arn", f"{TASK}.t")}),
        block(f"{TASK}.t", TASK, {"task_role_arn": refs(f"{ROLE}.r.arn", f"{ROLE}.r")}),
        block(f"{ROLE}.r", ROLE, {}),
        block(f"{POLICY}.p", POLICY, {"role": refs(f"{ROLE}.r.id", f"{ROLE}.r"), **expressions}),
        block(f"{BUCKET}.b", BUCKET, {})]
    if statement is not None:
        config.append(block("data.aws_iam_policy_document.d", "aws_iam_policy_document",
                            {"statement": statement}, mode="data"))
    run(resources, config, {"s": f"{SERVICE}.s", "b": f"{BUCKET}.b"})


def document(text):
    return {"policy": text if isinstance(text, str) else json.dumps(text)}


class Shapes(unittest.TestCase):
    def test_roles_that_is_text(self):
        holds({"roles": "x"}, {"roles": refs(f"{ROLE}.r.name", f"{ROLE}.r")})

    def test_a_statement_that_is_a_map(self):
        holds({}, {"policy": refs("data.aws_iam_policy_document.d.json")}, statement={})

    def test_a_policy_whose_statement_is_text(self):
        holds(document({"Statement": "Allow"}), {})

    def test_a_policy_whose_statement_is_one_map(self):
        holds(document({"Statement": {"Effect": "Allow", "Action": "s3:*", "Resource": "*"}}), {})

    def test_a_policy_that_is_a_list(self):
        holds(document([1, 2]), {})

    def test_a_policy_that_is_not_json(self):
        holds(document("not json {"), {})

    def test_actions_and_resources_of_other_types(self):
        holds(document({"Statement": [{"Effect": "Allow", "Action": 3, "Resource": {"a": 1}}, "x", None]}), {})

    def test_inline_policy_that_is_no_list(self):
        resources = [instance(f"{ROLE}.r", ROLE, {"inline_policy": "x", "managed_policy_arns": "y"}),
                     instance(f"{BUCKET}.b", BUCKET)]
        config = [block(f"{ROLE}.r", ROLE, {"inline_policy": {"references": []},
                                            "managed_policy_arns": {"references": []}}),
                  block(f"{BUCKET}.b", BUCKET, {})]
        run(resources, config, {"r": f"{ROLE}.r", "b": f"{BUCKET}.b"})


class Secrets(unittest.TestCase):
    def test_a_secret_in_a_condition(self):
        text = {"Statement": [{"Effect": "Allow", "Action": "s3:*", "Resource": "*",
                               "Condition": {"StringEquals": {"aws:Referer": "hunter2"}}}]}
        holds(document(text), {"policy": refs(f"{BUCKET}.b.arn", f"{BUCKET}.b")})


def firewalled(tags=("web",), source_tags=("web",), target_id="i2", written=None):
    """Two instances and a firewall rule letting the one tag into the other."""
    vm, wall, net = "google_compute_instance", "google_compute_firewall", "google_compute_network"
    resources = [
        instance(f"{net}.n", net, {"name": "n", "id": "net"}),
        instance(f"{vm}.a", vm, {"tags": tags if isinstance(tags, str) else list(tags), "id": "i1",
                                 "network_interface": [{"network": "n"}]}),
        instance(f"{vm}.b", vm, {"tags": ["db"], "id": target_id, "network_interface": [{"network": "n"}]}),
        instance(f"{wall}.f", wall, {"network": "n", "allow": [{"protocol": "tcp"}],
                                     "source_tags": list(source_tags), "target_tags": ["db"]})]
    config = [block(f"{net}.n", net, {}), block(f"{vm}.a", vm, {}), block(f"{vm}.b", vm, {}),
              block(f"{wall}.f", wall, written or {})]
    run(resources, config, {"a": f"{vm}.a", "b": f"{vm}.b"})


class Network(unittest.TestCase):
    def test_tags_that_are_text(self):
        firewalled(tags="web", source_tags=("w",))

    def test_an_id_that_is_a_map(self):
        firewalled(target_id={"a": 1})

    def test_a_tag_that_is_a_list(self):
        firewalled(tags=(["web"],))

    def test_a_block_written_as_null(self):
        run_v2 = "google_cloud_run_v2_service"
        run([instance(f"{run_v2}.a", run_v2, {"template": [{"vpc_access": [{}]}]})],
            [block(f"{run_v2}.a", run_v2, {"template": [None]})], {"a": f"{run_v2}.a"})

    def restricted(self, expression):
        app = "azurerm_linux_web_app"
        values = {"site_config": [{"ip_restriction": [{"ip_address": "1.2.3.4/32"}]}]}
        run([instance(f"{app}.a", app, values)],
            [block(f"{app}.a", app, {"site_config": [{"ip_restriction": expression}]})], {"a": f"{app}.a"})

    def test_a_restriction_written_as_null(self):
        self.restricted([None])

    def test_a_group_id_that_is_a_list(self):
        group = "aws_security_group"
        run([instance(f"{group}.g", group, {"id": ["sg-1"]})], [block(f"{group}.g", group, {})],
            {"g": f"{group}.g"})


def written_as(resources, document=None, effect=None):
    """A function, its role and a bucket, with these blocks beside them: (address, type, expressions, values)."""
    fn, role, bucket = "aws_lambda_function.fn", "aws_iam_role.r", "aws_s3_bucket.files"
    held = [instance(fn, "aws_lambda_function"), instance(role, "aws_iam_role"), instance(bucket, "aws_s3_bucket")]
    config = [block(fn, "aws_lambda_function", {"role": refs(f"{role}.arn", role)}),
              block(role, "aws_iam_role", {}), block(bucket, "aws_s3_bucket", {})]
    for address, kind, expressions in resources:
        held = [r for r in held if r["address"] != address] + [instance(address, kind)]
        config = [c for c in config if c["address"] != address] + [block(address, kind, expressions)]
    if document is not None:
        config.append(block("data.aws_iam_policy_document.d", "aws_iam_policy_document",
                            {"statement": document}, mode="data"))
    run(held, config, {"fn": fn, "files": bucket})


BUCKET_POLICY = ("aws_s3_bucket_policy.p", "aws_s3_bucket_policy",
                 {"bucket": refs("aws_s3_bucket.files.id", "aws_s3_bucket.files"),
                  "policy": refs("data.aws_iam_policy_document.d.json", "data.aws_iam_policy_document.d")})


class NullBlocks(unittest.TestCase):
    """A block written as null in a list of blocks."""

    def test_a_statement(self):
        written_as([BUCKET_POLICY], document=[None])

    def test_a_principal(self):
        written_as([BUCKET_POLICY], document=[{"principals": [None]}])

    def test_an_inline_policy(self):
        written_as([("aws_iam_role.r", "aws_iam_role", {"inline_policy": [None]})])

    def test_an_access_policy(self):
        written_as([("azurerm_key_vault.v", "azurerm_key_vault", {"access_policy": [None]})])

    def test_an_access(self):
        written_as([("google_bigquery_dataset.d", "google_bigquery_dataset", {"access": [None]})])

    def test_a_binding(self):
        resources = [instance("google_project_iam_policy.p", "google_project_iam_policy")]
        config = [block("google_project_iam_policy.p", "google_project_iam_policy",
                        {"policy_data": refs("data.google_iam_policy.d.policy_data", "data.google_iam_policy.d")}),
                  block("data.google_iam_policy.d", "google_iam_policy", {"binding": [None]}, mode="data")]
        run(resources, config, {"p": "google_project_iam_policy.p"})

    def test_a_statement_of_a_grant_on_everything(self):
        written_as([("aws_iam_role_policy.p", "aws_iam_role_policy",
                     {"role": refs("aws_iam_role.r.id", "aws_iam_role.r"),
                      "policy": refs("data.aws_iam_policy_document.d.json", "data.aws_iam_policy_document.d")})],
                   document=[None])
