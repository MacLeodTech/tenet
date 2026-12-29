"""tenet compare: access a Terraform plan allows that the design does not have."""
import re, sys, unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT / "tools"))
from drift import check

SERVICE, TASK, ROLE = "aws_ecs_service", "aws_ecs_task_definition", "aws_iam_role"
POLICY, BUCKET = "aws_iam_role_policy", "aws_s3_bucket"


def block(address):
    return re.sub(r'\[[^\]]*\]$', "", address)


def kind_of(address):
    parts = re.sub(r"^(module\.[^.]+\.)*", "", address).split(".")
    return parts[1] if parts[0] == "data" else parts[0]


def plan(resources, refs=None, values=None):
    """resources: addresses. refs: {block: [references] or {argument: [references] or [a nested block]}}."""
    refs, values = refs or {}, values or {}
    managed = [{"address": a, "type": kind_of(a), "mode": "managed", "values": values.get(a, {})}
               for a in resources if not a.startswith("data.")]
    config = []
    for a in dict.fromkeys([block(r) for r in resources] + list(refs)):
        given = refs.get(a, [])
        named = given if isinstance(given, dict) else {"x": given}
        expressions = {k: v if v and isinstance(v[0], dict) else {"references": v} for k, v in named.items()}
        data = a.startswith("data.")
        config.append({"address": a, "type": kind_of(a), "mode": "data" if data else "managed",
                       "expressions": expressions})
    return {"planned_values": {"root_module": {"resources": managed}},
            "configuration": {"root_module": {"resources": config}}}


def compare(given, parts, connects=()):
    """(the path messages, the notes) for a design with these parts: {node: address or list}."""
    arch = {"nodes": [{"unique-id": n, "node-type": "service", "metadata": [{"runtime": {"terraform-address": a}}]}
                      for n, a in parts.items()],
            "relationships": [{"unique-id": f"{a}-{b}", "relationship-type":
                               {"connects": {"source": {"node": a}, "destination": {"node": b}}}} for a, b in connects]}
    inventory = {r["address"]: {**r, "sensitive": {}} for r in given["planned_values"]["root_module"]["resources"]}
    found = check(arch, inventory, "terraform", plan=given)
    return ([f["message"] for f in found if f["kind"] == "path"],
            [f["message"] for f in found if f["kind"] == "skipped"])


def pairs(paths):
    return {re.match(r"'([^']+)' is given access to '([^']+)'", m).groups() for m in paths}


# web (ECS) takes a task role; the role's policy names a bucket.
AWS = [f"{SERVICE}.web", f"{TASK}.web", f"{ROLE}.web", f"{POLICY}.web", f"{BUCKET}.files"]
AWS_REFS = {f"{SERVICE}.web": [f"{TASK}.web.arn", f"{TASK}.web"],
            f"{TASK}.web": {"task_role_arn": [f"{ROLE}.web.arn", f"{ROLE}.web"]},
            f"{POLICY}.web": {"role": [f"{ROLE}.web.id", f"{ROLE}.web"], "policy": [f"{BUCKET}.files.arn", f"{BUCKET}.files"]}}
WEB_FILES = {"web": f"{SERVICE}.web", "files": f"{BUCKET}.files"}


class Grants(unittest.TestCase):
    def test_aws_role_policy(self):
        given = plan(AWS, AWS_REFS)
        paths, _ = compare(given, WEB_FILES)
        self.assertEqual(paths, [f"'web' is given access to 'files' ({POLICY}.web), but the design has no "
                                 "connection web -> files"])
        self.assertEqual(compare(given, WEB_FILES, [("web", "files")])[0], [])
        reverse, _ = compare(given, WEB_FILES, [("files", "web")])
        self.assertIn("only files -> web", reverse[0])

    def test_execution_role_is_not_counted(self):
        refs = {**AWS_REFS, f"{TASK}.web": {"execution_role_arn": [f"{ROLE}.web.arn", f"{ROLE}.web"]}}
        self.assertEqual(compare(plan(AWS, refs), WEB_FILES)[0], [])

    def test_managed_policy_and_document(self):
        attach, policy, document = f"{POLICY}_attachment.web", "aws_iam_policy.web", "data.aws_iam_policy_document.web"
        given = [f"{SERVICE}.web", f"{TASK}.web", f"{ROLE}.web", attach, policy, f"{BUCKET}.files"]
        refs = {**{k: AWS_REFS[k] for k in (f"{SERVICE}.web", f"{TASK}.web")},
                attach: {"role": [f"{ROLE}.web.name", f"{ROLE}.web"], "policy_arn": [f"{policy}.arn", policy]},
                policy: [f"{document}.json", document],
                document: [f"{BUCKET}.files.arn", f"{BUCKET}.files"]}
        self.assertEqual(pairs(compare(plan(given, refs), WEB_FILES)[0]), {("web", "files")})

    def test_for_each_roles_keep_their_key(self):
        given = [f"{SERVICE}.web", f"{SERVICE}.api", f'{TASK}.app["web"]', f'{TASK}.app["api"]',
                 f'{ROLE}.tasks["web"]', f'{ROLE}.tasks["api"]', f"{POLICY}.api", f"{BUCKET}.files"]
        task = lambda key: [f'{TASK}.app["{key}"].arn', f'{TASK}.app["{key}"]', f"{TASK}.app"]
        refs = {f"{SERVICE}.web": task("web"), f"{SERVICE}.api": task("api"),
                f"{TASK}.app": {"task_role_arn": [f"{ROLE}.tasks", "each.key"]},
                f"{POLICY}.api": {"role": [f'{ROLE}.tasks["api"].id', f'{ROLE}.tasks["api"]', f"{ROLE}.tasks"],
                                  "policy": [f"{BUCKET}.files"]}}
        parts = {**WEB_FILES, "api": f"{SERVICE}.api"}
        self.assertEqual(pairs(compare(plan(given, refs), parts)[0]), {("api", "files")})

    def test_azure_identity_and_storage_container(self):
        app, account = "azurerm_linux_web_app.web", "azurerm_storage_account.files"
        container, grant = "azurerm_storage_container.up", "azurerm_role_assignment.web"
        given = plan([app, account, container, grant], {
            container: [f"{account}.id", account],
            grant: {"principal_id": [f"{app}.identity[0].principal_id", f"{app}.identity", app],
                    "scope": [f"{container}.id", container]}})
        self.assertEqual(pairs(compare(given, {"web": app, "files": account})[0]), {("web", "files")})

    def test_google_invoker_and_bucket_member(self):
        web, api = "google_cloud_run_v2_service.web", "google_cloud_run_v2_service.api"
        sa, files = "google_service_account.web", "google_storage_bucket.files"
        invoke, member = "google_cloud_run_v2_service_iam_member.web", "google_storage_bucket_iam_member.web"
        principal = [f"{sa}.member", sa]
        given = plan([web, api, sa, files, invoke, member], {
            web: [f"{sa}.email", sa],
            invoke: {"member": principal, "name": [f"{api}.name", api]},
            member: {"member": principal, "bucket": [f"{files}.name", files]}})
        paths, _ = compare(given, {"web": web, "api": api, "files": files})
        self.assertEqual(pairs(paths), {("web", "api"), ("web", "files")})

    def test_a_mention_is_not_access(self):
        worker, logs = "aws_lambda_function.worker", "aws_cloudwatch_log_group.worker"
        refs = {**AWS_REFS, logs: [f"{worker}.function_name", worker],
                f"{POLICY}.web": {"role": [f"{ROLE}.web"], "policy": [f"{logs}.arn", logs]}}
        given = plan([*AWS, worker, logs], refs)
        self.assertEqual(compare(given, {**WEB_FILES, "worker": worker})[0], [])

    def test_within_one_node_is_nothing(self):
        both = {"web": [f"{SERVICE}.web", f"{BUCKET}.files"]}
        self.assertEqual(compare(plan(AWS, AWS_REFS), both)[0], [])

    def test_shared_block_is_approved_by_either_node(self):
        given = [*AWS[:-1], f'{BUCKET}.files["a"]', f'{BUCKET}.files["b"]']
        parts = {"web": f"{SERVICE}.web", "a": f'{BUCKET}.files["a"]', "b": f'{BUCKET}.files["b"]'}
        self.assertEqual(compare(plan(given, AWS_REFS), parts, [("web", "b")])[0], [])
        paths, _ = compare(plan(given, AWS_REFS), parts)
        self.assertEqual(len(paths), 1)
        self.assertIn("'a' or 'b'", paths[0])


SG, INGRESS = "aws_security_group", "aws_vpc_security_group_ingress_rule"
DB = "aws_db_instance.db"
NET = [f"{SERVICE}.web", DB, f'{SG}.shop["web"]', f'{SG}.shop["db"]']
NET_PARTS = {"web": f"{SERVICE}.web", "db": DB}


def group(key):
    return [f'{SG}.shop["{key}"].id', f'{SG}.shop["{key}"]', f"{SG}.shop"]


HELD = {f"{SERVICE}.web": {"network_configuration": [{"security_groups": {"references": group("web")},
                                                     "subnets": {"references": ["aws_subnet.private"]}}]},
        DB: {"vpc_security_group_ids": group("db")}}
RULE = {"security_group_id": group("db"), "referenced_security_group_id": group("web")}


class SecurityGroups(unittest.TestCase):
    def test_rule_naming_groups_directly(self):
        given = plan([*NET, f"{INGRESS}.db"], {**HELD, f"{INGRESS}.db": RULE})
        paths, notes = compare(given, NET_PARTS)
        self.assertEqual(paths, [f"'web' is given access to 'db' ({INGRESS}.db), but the design has no "
                                 "connection web -> db"])
        self.assertFalse(any("not traced" in n for n in notes), notes)
        self.assertEqual(compare(given, NET_PARTS, [("web", "db")])[0], [])

    def test_security_group_rule_and_inline_ingress(self):
        old = "aws_security_group_rule.db"
        rule = {"security_group_id": group("db"), "source_security_group_id": group("web")}
        given = plan([*NET, old], {**HELD, old: rule}, values={old: {"type": "ingress"}})
        self.assertEqual(pairs(compare(given, NET_PARTS)[0]), {("web", "db")})
        given = plan([*NET, old], {**HELD, old: rule}, values={old: {"type": "egress"}})
        self.assertEqual(compare(given, NET_PARTS)[0], [])
        inline = ["aws_instance.web", DB, f"{SG}.web", f"{SG}.db"]
        refs = {"aws_instance.web": {"vpc_security_group_ids": [f"{SG}.web.id", f"{SG}.web"]},
                DB: {"vpc_security_group_ids": [f"{SG}.db.id", f"{SG}.db"]},
                f"{SG}.db": {"ingress": [{"security_groups": {"references": [f"{SG}.web.id", f"{SG}.web"]}}]}}
        parts = {"web": "aws_instance.web", "db": DB}
        self.assertEqual(pairs(compare(plan(inline, refs), parts)[0]), {("web", "db")})

    def test_rule_traced_by_ids_in_state(self):
        values = {f'{SG}.shop["web"]': {"id": "sg-web"}, f'{SG}.shop["db"]': {"id": "sg-db"},
                  f"{SERVICE}.web": {"network_configuration": [{"security_groups": ["sg-web"]}]},
                  DB: {"vpc_security_group_ids": ["sg-db"]},
                  f'{INGRESS}.inside["a"]': {"security_group_id": "sg-db", "referenced_security_group_id": "sg-web"}}
        given = plan([*NET, f'{INGRESS}.inside["a"]'], values=values)
        del given["configuration"]
        self.assertEqual(pairs(compare(given, NET_PARTS)[0]), {("web", "db")})

    def test_rule_through_each_value_is_listed_not_traced(self):
        rules = f'{INGRESS}.inside["db-from-web"]'
        each = [f"{SG}.shop", "each.value.to", "each.value"]
        given = plan([*NET, rules], {**HELD, f"{INGRESS}.inside":
                     {"security_group_id": each, "referenced_security_group_id": each}})
        paths, notes = compare(given, NET_PARTS)
        self.assertEqual(paths, [])
        self.assertIn(f"security group rules not traced: {rules}", notes)

    def test_address_range_rules_are_ignored(self):
        rule = {"security_group_id": group("db"), "cidr_ipv4": []}
        given = plan([*NET, f"{INGRESS}.db"], {**HELD, f"{INGRESS}.db": rule},
                     values={f"{INGRESS}.db": {"cidr_ipv4": "10.0.0.0/16"}})
        paths, notes = compare(given, NET_PARTS)
        self.assertEqual(paths, [])
        self.assertFalse(any("not traced" in n for n in notes), notes)

    def test_group_through_a_variable_is_said(self):
        held = {**HELD, DB: {"vpc_security_group_ids": ["var.db_groups"]}}
        given = plan([*NET, f"{INGRESS}.db"], {**held, f"{INGRESS}.db": RULE})
        paths, notes = compare(given, NET_PARTS)
        self.assertEqual(paths, [])
        self.assertIn(f"security groups not determined for: {DB}", notes)

    def test_security_groups_are_named_in_what_was_looked_for(self):
        _, notes = compare(plan(NET, HELD), NET_PARTS)
        self.assertTrue(any("identity grants, security groups and network rules" in n for n in notes), notes)


def role(name, key=None):
    one = f"{ROLE}.{name}" + (f"[{key}]" if key is not None else "")
    return [f"{one}.id", one] + ([f"{ROLE}.{name}"] if key is not None else [])


def bucket(name):
    return [f"{BUCKET}.{name}.arn", f"{BUCKET}.{name}"]


FN = "aws_lambda_function"


def untraced(notes):
    return [n for n in notes if n.startswith("grants not traced")]


class Review(unittest.TestCase):
    """Cases a second review found on real plans."""

    def inline(self, ingress, values=None):
        given = plan(["aws_instance.web", DB, f"{SG}.web", f"{SG}.db"],
                     {"aws_instance.web": {"vpc_security_group_ids": [f"{SG}.web.id", f"{SG}.web"]},
                      DB: {"vpc_security_group_ids": [f"{SG}.db.id", f"{SG}.db"]},
                      f"{SG}.db": ingress}, values=values)
        return compare(given, {"web": "aws_instance.web", "db": DB})

    def test_inline_ingress_as_a_real_plan_writes_it(self):
        paths, _ = self.inline({"ingress": [f"{SG}.web.id", f"{SG}.web", "var.ranges"]})
        self.assertEqual(pairs(paths), {("web", "db")})

    def test_inline_ingress_that_cannot_be_read_is_listed(self):
        _, notes = self.inline({"ingress": ["var.rules"]})
        self.assertIn(f"security group rules not traced: {SG}.db", notes)

    def test_inline_self_rule(self):
        given = plan(["aws_instance.web", DB, f"{SG}.all"],
                     {"aws_instance.web": {"vpc_security_group_ids": [f"{SG}.all"]},
                      DB: {"vpc_security_group_ids": [f"{SG}.all"]}},
                     values={f"{SG}.all": {"ingress": [{"self": True, "security_groups": []}]}})
        paths, _ = compare(given, {"web": "aws_instance.web", "db": DB})
        self.assertEqual(pairs(paths), {("web", "db"), ("db", "web")})

    def test_a_role_in_the_address_list_still_gives_its_grants(self):
        given = plan(AWS, AWS_REFS)
        parts = {"web": [f"{SERVICE}.web", f"{TASK}.web", f"{ROLE}.web"], "files": f"{BUCKET}.files"}
        self.assertEqual(pairs(compare(given, parts)[0]), {("web", "files")})

    def test_a_shared_role_named_outright_beside_each_key(self):
        given = [f"{SERVICE}.web", f'{TASK}.app["web"]', f'{ROLE}.tasks["shared"]', f"{POLICY}.s", f"{BUCKET}.files"]
        refs = {f"{SERVICE}.web": [f'{TASK}.app["web"]', f"{TASK}.app"],
                f"{TASK}.app": {"family": ["each.key"],
                                "task_role_arn": [f'{ROLE}.tasks["shared"].arn', f'{ROLE}.tasks["shared"]']},
                f"{POLICY}.s": {"role": role("tasks", '"shared"'), "policy": bucket("files")}}
        self.assertEqual(pairs(compare(plan(given, refs), WEB_FILES)[0]), {("web", "files")})

    def functions(self, grant_refs, grants, key=('"k1"', '"k2"')):
        one, two = key
        given = [f"{FN}.f[{one}]", f"{FN}.f[{two}]", f"{ROLE}.r[{one}]", f"{ROLE}.r[{two}]", *grants,
                 f"{BUCKET}.a", f"{BUCKET}.b"]
        refs = {f"{FN}.f": {"role": [f"{ROLE}.r", "each.key"]}, f"{POLICY}.p": grant_refs}
        parts = {"one": f"{FN}.f[{one}]", "two": f"{FN}.f[{two}]", "a": f"{BUCKET}.a", "b": f"{BUCKET}.b"}
        return compare(plan(given, refs), parts)

    def test_grants_that_pair_by_for_each_are_not_crossed(self):
        paths, notes = self.functions(
            {"role": [f"{ROLE}.r", "each.key"], "policy": ["each.value"],
             "(x)": [*bucket("a"), *bucket("b")]}, [f'{POLICY}.p["k1"]', f'{POLICY}.p["k2"]'])
        self.assertEqual(paths, [])
        self.assertEqual(untraced(notes), [f'grants not traced: {POLICY}.p["k1"], {POLICY}.p["k2"]'])

    def test_a_grant_for_one_key_charges_only_that_part(self):
        paths, _ = self.functions({"role": [f"{ROLE}.r", "each.key"], "policy": bucket("a")}, [f'{POLICY}.p["k1"]'])
        self.assertEqual(pairs(paths), {("one", "a")})

    def test_a_grant_with_no_instance_is_not_a_grant(self):
        given = plan(AWS[:3] + [f"{BUCKET}.files"], AWS_REFS)
        self.assertEqual(compare(given, WEB_FILES)[0], [])

    def test_count_instances_are_told_apart(self):
        paths, _ = self.functions({"role": role("r", 0), "policy": bucket("a")}, [f"{POLICY}.p"], key=(0, 1))
        self.assertEqual(pairs(paths), {("one", "a")})

    def test_keyed_roles_in_a_module_are_told_apart(self):
        m = "module.m."
        given = plan([])
        resources = [f'{FN}.f["q"]', f'{FN}.f["w"]', f'{ROLE}.r["q"]', f'{ROLE}.r["w"]', f"{POLICY}.p", f"{BUCKET}.a"]
        inner = plan(resources, {f"{FN}.f": {"role": [f"{ROLE}.r", "each.key"]},
                                 f"{POLICY}.p": {"role": role("r", '"q"'), "policy": bucket("a")}})
        for r in inner["planned_values"]["root_module"]["resources"]:
            given["planned_values"]["root_module"]["resources"].append({**r, "address": m + r["address"]})
        given["configuration"]["root_module"]["module_calls"] = {"m": {"module": inner["configuration"]["root_module"]}}
        paths, _ = compare(given, {"q": f'{m}{FN}.f["q"]', "w": f'{m}{FN}.f["w"]', "a": f"{m}{BUCKET}.a"})
        self.assertEqual(pairs(paths), {("q", "a")})

    def test_azure_app_instances_are_told_apart(self):
        app, account, grant = "azurerm_linux_web_app.app", "azurerm_storage_account.files", "azurerm_role_assignment.g"
        given = plan([f'{app}["api"]', f'{app}["web"]', account, grant], {
            grant: {"principal_id": [f'{app}["api"].identity[0].principal_id', f'{app}["api"].identity',
                                     f'{app}["api"]', app], "scope": [f"{account}.id", account]}})
        parts = {"api": f'{app}["api"]', "web": f'{app}["web"]', "files": account}
        self.assertEqual(pairs(compare(given, parts)[0]), {("api", "files")})

    def test_a_grant_to_whoever_each_names_is_listed(self):
        for principal in (["each.value"], ["var.role"], ["local.role"]):
            refs = {**AWS_REFS, f"{POLICY}.web": {"role": principal, "policy": bucket("files")}}
            paths, notes = compare(plan(AWS, refs), WEB_FILES)
            self.assertEqual((paths, untraced(notes)), ([], [f"grants not traced: {POLICY}.web"]), principal)

    def test_a_grant_on_whatever_a_variable_names_is_listed(self):
        refs = {**AWS_REFS, f"{POLICY}.web": {"role": role("web"), "policy": ["local.statements"]}}
        _, notes = compare(plan(AWS, refs), WEB_FILES)
        self.assertEqual(untraced(notes), [f"grants not traced: {POLICY}.web"])

    def test_the_examples_shapes_are_not_listed(self):
        self.assertEqual(untraced(compare(plan(AWS, AWS_REFS), WEB_FILES)[1]), [])

    def test_a_name_or_condition_is_not_what_is_granted(self):
        refs = {**AWS_REFS, f"{POLICY}.web": {"role": role("web"), "name": bucket("files"),
                                              "condition": bucket("files")}}
        self.assertEqual(compare(plan(AWS, refs), WEB_FILES)[0], [])

    def test_a_condition_in_a_policy_document_is_not_what_is_granted(self):
        document = "data.aws_iam_policy_document.web"
        refs = {**AWS_REFS, f"{POLICY}.web": {"role": role("web"), "policy": [f"{document}.json", document]},
                document: {"statement": [{"condition": [{"values": {"references": bucket("files")}}]}]}}
        self.assertEqual(compare(plan([*AWS, document], refs), WEB_FILES)[0], [])

    def test_accounts_the_running_code_does_not_hold(self):
        fn, other = "google_cloudfunctions2_function.web", "google_cloudfunctions2_function.other"
        sa, files, grant = "google_service_account.b", "google_storage_bucket.files", "google_storage_bucket_iam_member.g"
        for written in ({"build_config": [{"service_account": {"references": [f"{sa}.id", sa]}}]},
                        {"service_config": [{"environment_variables": {"references": [f"{sa}.email", sa]}}]}):
            given = plan([fn, sa, files, grant], {
                fn: written, grant: {"member": [f"{sa}.member", sa], "bucket": [f"{files}.name", files]}})
            self.assertEqual(compare(given, {"web": fn, "files": files})[0], [], written)

    def test_role_name_names_who_gets_it(self):
        grant = "aws_iam_role_policy_attachments_exclusive.web"
        given = [*AWS[:3], grant, "aws_iam_policy.web", f"{BUCKET}.files"]
        refs = {**AWS_REFS, grant: {"role_name": role("web"), "policy_arns": ["aws_iam_policy.web.arn", "aws_iam_policy.web"]},
                "aws_iam_policy.web": bucket("files")}
        del refs[f"{POLICY}.web"]
        self.assertEqual(pairs(compare(plan(given, refs), WEB_FILES)[0]), {("web", "files")})


class Notes(unittest.TestCase):
    def test_always_says_what_was_looked_for(self):
        _, notes = compare(plan(AWS, AWS_REFS), WEB_FILES, [("web", "files")])
        self.assertTrue(any("only access the plan allows" in n for n in notes), notes)
        self.assertFalse(any("Azure and Google" in n for n in notes), notes)

    def test_no_configuration(self):
        given = plan(AWS, AWS_REFS)
        del given["configuration"]
        paths, notes = compare(given, WEB_FILES)
        self.assertEqual(paths, [])
        self.assertTrue(any("state file" in n for n in notes), notes)

    def test_no_values_in_messages(self):
        given = plan(AWS, AWS_REFS, values={f"{BUCKET}.files": {"bucket": "hunter2"}})
        paths, notes = compare(given, WEB_FILES)
        self.assertTrue(paths)
        self.assertNotIn("hunter2", " ".join(paths + notes))


if __name__ == "__main__":
    unittest.main()
