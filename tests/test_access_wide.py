"""tenet compare: grants through variables, modules and locals, and grants on everything."""
import importlib.util, json, tempfile, unittest
from pathlib import Path

from test_access import AWS, AWS_REFS, BUCKET, POLICY, ROLE, SERVICE, TASK, WEB_FILES, compare, pairs, plan
from drift import check
from follow import Modules

HCL = importlib.util.find_spec("hcl2") is not None
FN, TABLE = "aws_lambda_function.fn", "aws_dynamodb_table.t"
ATTACH = "aws_iam_role_policy_attachment.fn"
PARTS = {"fn": FN, "files": f"{BUCKET}.files", "logs": f"{BUCKET}.logs", "t": TABLE}


def modular(root, resources, values=None):
    """A plan from a hand-written module tree; resources are the planned addresses."""
    from test_access import kind_of
    values = values or {}
    managed = [{"address": a, "type": kind_of(a), "mode": "managed", "values": values.get(a, {})} for a in resources]
    return {"planned_values": {"root_module": {"resources": managed}}, "configuration": {"root_module": root}}


def block(address, args=()):
    kind = address.split(".")[-2]
    expressions = {k: v if isinstance(v, dict) or v and isinstance(v[0], dict) else {"references": v}
                   for k, v in dict(args).items()}
    return {"address": address, "type": kind, "mode": "data" if address.startswith("data.") else "managed",
            "expressions": expressions}


def call(resources=(), outputs=None, calls=None, **inputs):
    return {"source": "./m", "expressions": {k: {"references": v} for k, v in inputs.items()},
            "module": {"resources": list(resources), "module_calls": calls or {},
                       "outputs": {k: {"expression": {"references": v}} for k, v in (outputs or {}).items()}}}


def ref(address, attribute="arn"):
    return [f"{address}.{attribute}", address]


def role_fn():
    return [block(f"{ROLE}.fn"), block(FN, {"role": ref(f"{ROLE}.fn")})]


def policy(target):
    return block(f"{POLICY}.fn", {"role": ref(f"{ROLE}.fn", "id"), "policy": target})


class Traced(unittest.TestCase):
    def test_a_target_from_a_module_output(self):
        root = {"resources": [*role_fn(), policy(["module.store.arn", "module.store"])],
                "module_calls": {"store": call([block(f"{BUCKET}.files")], outputs={"arn": ref(f"{BUCKET}.files")})}}
        inside = f"module.store.{BUCKET}.files"
        given = modular(root, [FN, f"{ROLE}.fn", f"{POLICY}.fn", inside])
        paths, notes = compare(given, {"fn": FN, "files": inside})
        self.assertEqual(pairs(paths), {("fn", "files")})
        self.assertFalse([n for n in notes if "not traced" in n], notes)

    def test_a_target_from_a_module_variable(self):
        inside = [block(f"{ROLE}.fn"), block(FN, {"role": ref(f"{ROLE}.fn")}), policy(["var.store"])]
        root = {"resources": [block(f"{BUCKET}.files")],
                "module_calls": {"app": call(inside, store=ref(f"{BUCKET}.files"))}}
        fn = f"module.app.{FN}"
        given = modular(root, [fn, f"module.app.{ROLE}.fn", f"module.app.{POLICY}.fn", f"{BUCKET}.files"])
        self.assertEqual(pairs(compare(given, {"fn": fn, "files": f"{BUCKET}.files"})[0]), {("fn", "files")})

    def test_a_role_made_in_another_module(self):
        roles = call([block(f"{ROLE}.fn")], outputs={"arn": ref(f"{ROLE}.fn"), "id": ref(f"{ROLE}.fn", "id")})
        grant = block(f"{POLICY}.fn", {"role": ["module.iam.id", "module.iam"], "policy": ref(f"{BUCKET}.files")})
        root = {"resources": [block(f"{BUCKET}.files"), block(FN, {"role": ["module.iam.arn", "module.iam"]}), grant],
                "module_calls": {"iam": roles}}
        given = modular(root, [FN, f"module.iam.{ROLE}.fn", f"{POLICY}.fn", f"{BUCKET}.files"])
        self.assertEqual(pairs(compare(given, {"fn": FN, "files": f"{BUCKET}.files"})[0]), {("fn", "files")})

    def test_each_module_instance_keeps_its_own_target(self):
        inside = [block(f"{ROLE}.fn"), block(FN, {"role": ref(f"{ROLE}.fn")}), policy(ref(f"{BUCKET}.files"))]
        root = {"resources": [], "module_calls": {"app": call(inside)}}
        each = [f'module.app["{k}"].{a}' for k in "ab" for a in (FN, f"{ROLE}.fn", f"{POLICY}.fn", f"{BUCKET}.files")]
        parts = {f"{n}-{k}": f'module.app["{k}"].{a}' for k in "ab" for n, a in (("fn", FN), ("files", f"{BUCKET}.files"))}
        self.assertEqual(pairs(compare(modular(root, each), parts)[0]), {("fn-a", "files-a"), ("fn-b", "files-b")})

    def test_one_named_instance_of_a_module(self):
        store = call([block(f"{BUCKET}.files")], outputs={"arn": ref(f"{BUCKET}.files")})
        root = {"resources": [*role_fn(), policy(['module.store["a"].arn', 'module.store["a"]', "module.store"])],
                "module_calls": {"store": store}}
        a, b = (f'module.store["{k}"].{BUCKET}.files' for k in "ab")
        given = modular(root, [FN, f"{ROLE}.fn", f"{POLICY}.fn", a, b])
        self.assertEqual(pairs(compare(given, {"fn": FN, "a": a, "b": b})[0]), {("fn", "a")})

    @unittest.skipUnless(HCL, "python-hcl2 is not installed")
    def test_a_target_from_a_local(self):
        root = {"resources": [block(f"{BUCKET}.files"), block(f"{BUCKET}.logs"), *role_fn(),
                              policy(["local.ids.files", "local.ids"])]}
        given = modular(root, [FN, f"{ROLE}.fn", f"{POLICY}.fn", f"{BUCKET}.files", f"{BUCKET}.logs"])
        parts = {k: PARTS[k] for k in ("fn", "files", "logs")}
        paths, notes = compare(given, parts)
        self.assertEqual(paths, [])
        self.assertIn(f"{POLICY}.fn", " ".join(notes))
        self.assertIn("--tf-dir", " ".join(notes))
        with tempfile.TemporaryDirectory() as folder:
            (Path(folder) / "main.tf").write_text(
                f"locals {{\n  ids = {{ files = {BUCKET}.files.arn, logs = {BUCKET}.logs.arn }}\n}}\n")
            arch = {"nodes": [{"unique-id": n, "node-type": "service",
                               "metadata": [{"runtime": {"terraform-address": a}}]} for n, a in parts.items()],
                    "relationships": []}
            inventory = {r["address"]: {**r, "sensitive": {}}
                         for r in given["planned_values"]["root_module"]["resources"]}
            found = check(arch, inventory, "terraform", plan=given, tf_dir=folder)
        self.assertEqual(pairs([f["message"] for f in found if f["kind"] == "path"]), {("fn", "files")})


def statements(*given):
    return json.dumps({"Version": "2012-10-17", "Statement": [
        {"Effect": "Allow", "Action": action, "Resource": resource, **extra} for action, resource, extra in given]})


ALL = [FN, f"{ROLE}.fn", f"{BUCKET}.files", f"{BUCKET}.logs", TABLE]


def wide(action, resource="*", connects=(), extra=None, parts=PARTS):
    """fn's role holds an inline policy whose JSON the plan knows."""
    refs = {FN: {"role": ref(f"{ROLE}.fn")}, f"{POLICY}.fn": {"role": ref(f"{ROLE}.fn", "id"), "policy": []}}
    values = {f"{POLICY}.fn": {"policy": statements((action, resource, extra or {}))}}
    return compare(plan([*ALL, f"{POLICY}.fn"], refs, values), parts, connects)


class WideAws(unittest.TestCase):
    def test_a_star_reaches_every_part_of_the_service(self):
        paths, _ = wide("s3:*")
        self.assertEqual(pairs(paths), {("fn", "files"), ("fn", "logs")})
        self.assertIn(f"{POLICY}.fn", paths[0])

    def test_connected_parts_are_not_reported(self):
        self.assertEqual(wide("s3:*", connects=[("fn", "files"), ("fn", "logs")])[0], [])
        self.assertEqual(pairs(wide("s3:*", connects=[("fn", "files")])[0]), {("fn", "logs")})

    def test_every_action(self):
        self.assertEqual(pairs(wide("*")[0]), {("fn", "files"), ("fn", "logs"), ("fn", "t")})

    def test_actions_that_move_no_data(self):
        self.assertEqual(wide(["s3:ListAllMyBuckets", "s3:GetBucketLocation"])[0], [])
        self.assertEqual(wide(["ecr:GetAuthorizationToken", "logs:*"])[0], [])
        self.assertEqual(pairs(wide(["logs:*", "dynamodb:Get*"])[0]), {("fn", "t")})

    def test_wide_arns(self):
        self.assertEqual(pairs(wide("s3:GetObject", "arn:aws:s3:::*")[0]), {("fn", "files"), ("fn", "logs")})
        self.assertEqual(pairs(wide("*", "arn:aws:dynamodb:*:*:table/*")[0]), {("fn", "t")})
        self.assertEqual(wide("s3:GetObject", "arn:aws:s3:::other-bucket/*")[0], [])

    def test_deny_grants_nothing(self):
        self.assertEqual(wide("s3:*", extra={"Effect": "Deny"})[0], [])

    def test_a_statement_with_not_action_is_named(self):
        refs = {FN: {"role": ref(f"{ROLE}.fn")}, f"{POLICY}.fn": {"role": ref(f"{ROLE}.fn", "id")}}
        text = json.dumps({"Statement": [{"Effect": "Allow", "NotAction": "iam:*", "Resource": "*"}]})
        paths, notes = compare(plan([*ALL, f"{POLICY}.fn"], refs, {f"{POLICY}.fn": {"policy": text}}), PARTS)
        self.assertIn(f"{POLICY}.fn", " ".join(notes))

    def test_a_policy_document_not_yet_known(self):
        document = "data.aws_iam_policy_document.d"
        statement = {"actions": {"constant_value": ["s3:GetObject"]}, "resources": {"constant_value": ["*"]}}
        given = plan([*ALL, f"{POLICY}.fn"], {FN: {"role": ref(f"{ROLE}.fn")},
                     f"{POLICY}.fn": {"role": ref(f"{ROLE}.fn", "id"), "policy": ref(document, "json")},
                     document: {"statement": [statement]}})
        self.assertEqual(pairs(compare(given, PARTS)[0]), {("fn", "files"), ("fn", "logs")})

    def managed(self, arn):
        given = plan([*ALL, ATTACH], {FN: {"role": ref(f"{ROLE}.fn")}, ATTACH: {"role": ref(f"{ROLE}.fn", "name")}},
                     {ATTACH: {"policy_arn": arn}})
        return compare(given, PARTS)

    def test_aws_managed_policies(self):
        self.assertEqual(pairs(self.managed("arn:aws:iam::aws:policy/AmazonS3ReadOnlyAccess")[0]),
                         {("fn", "files"), ("fn", "logs")})
        self.assertEqual(len(self.managed("arn:aws:iam::aws:policy/AdministratorAccess")[0]), 3)
        paths, notes = self.managed("arn:aws:iam::aws:policy/service-role/AWSLambdaBasicExecutionRole")
        self.assertEqual(paths, [])
        self.assertNotIn("Basic", " ".join(notes))
        paths, notes = self.managed("arn:aws:iam::aws:policy/SomethingNew")
        self.assertEqual(paths, [])
        self.assertIn("SomethingNew", " ".join(notes))

    def test_a_part_with_no_grant_reaches_nothing(self):
        self.assertEqual(compare(plan(AWS, AWS_REFS), {**WEB_FILES, "t": TABLE})[0].__len__(), 1)


APP, RG, ASSIGN = "azurerm_linux_web_app.app", "azurerm_resource_group.rg", "azurerm_role_assignment.a"
STORE, SQL = "azurerm_storage_account.files", "azurerm_mssql_database.db"
SERVER, FAR = "azurerm_mssql_server.sql", "azurerm_storage_account.far"
AZURE_PARTS = {"app": APP, "files": STORE, "sql": SERVER, "far": FAR}


def azure(role, scope, scope_refs=()):
    given = plan([APP, RG, ASSIGN, STORE, SERVER, FAR], {
        ASSIGN: {"principal_id": [f"{APP}.identity[0].principal_id", APP], "scope": list(scope_refs)}},
        {ASSIGN: {"role_definition_name": role, **({"scope": scope} if scope else {})}, RG: {"name": "shop"},
         STORE: {"resource_group_name": "shop"}, SERVER: {"resource_group_name": "shop"},
         FAR: {"resource_group_name": "elsewhere"}})
    return compare(given, AZURE_PARTS)


class WideAzure(unittest.TestCase):
    SUB = "/subscriptions/00000000-0000-0000-0000-000000000000"

    def test_a_role_on_a_resource_group(self):
        self.assertEqual(pairs(azure("Storage Blob Data Reader", None, [f"{RG}.id", RG])[0]), {("app", "files")})
        self.assertEqual(pairs(azure("Contributor", None, [f"{RG}.id", RG])[0]), {("app", "files"), ("app", "sql")})
        self.assertEqual(pairs(azure("Contributor", f"{self.SUB}/resourceGroups/shop")[0]),
                         {("app", "files"), ("app", "sql")})

    def test_a_role_on_the_subscription(self):
        data = "data.azurerm_subscription.current"
        self.assertEqual(pairs(azure("Storage Blob Data Contributor", None, [f"{data}.id", data])[0]),
                         {("app", "files"), ("app", "far")})
        self.assertEqual(len(azure("Owner", self.SUB)[0]), 3)

    def test_reader_covers_none_and_unknown_is_named(self):
        self.assertEqual(azure("Reader", self.SUB)[0], [])
        paths, notes = azure("Some Custom Role", self.SUB)
        self.assertEqual(paths, [])
        self.assertIn("Some Custom Role", " ".join(notes))

    def test_a_role_on_one_resource_is_not_wide(self):
        self.assertEqual(pairs(azure("Contributor", None, [f"{FAR}.id", FAR])[0]), {("app", "far")})


def unnamed(role, written, parts=AZURE_PARTS):
    """A role on a group whose name is not known until apply. `written`: what names each resource's group."""
    other = "azurerm_resource_group.other"
    refs = {ASSIGN: {"principal_id": [f"{APP}.identity[0].principal_id", APP], "scope": [f"{RG}.id", RG]},
            RG: {"name": ["random_id.suffix.hex", "random_id.suffix"]},
            other: {"name": ["random_id.suffix.hex", "random_id.suffix"]},
            **{resource: {"resource_group_name": some} for resource, some in written.items()}}
    given = plan([APP, RG, other, ASSIGN, *parts.values(), *written], refs, {ASSIGN: {"role_definition_name": role}})
    return compare(given, parts)


IN_RG = [f"{RG}.name", RG]
IN_OTHER = ["azurerm_resource_group.other.name", "azurerm_resource_group.other"]


class GroupNamedAtApply(unittest.TestCase):
    """The group's name ends in something random, so only the references say what is in it."""

    def test_what_names_the_group_is_in_it(self):
        paths, notes = unnamed("Contributor", {STORE: IN_RG, SERVER: IN_RG, FAR: IN_OTHER})
        self.assertEqual(pairs(paths), {("app", "files"), ("app", "sql")})
        self.assertNotIn("not judged", " ".join(notes))

    def test_a_group_taken_from_another_resource(self):
        paths, _ = unnamed("Contributor", {STORE: IN_RG, SERVER: [f"{STORE}.resource_group_name", STORE], FAR: IN_OTHER})
        self.assertEqual(pairs(paths), {("app", "files"), ("app", "sql")})

    def test_a_group_that_cannot_be_followed_is_said(self):
        paths, notes = unnamed("Contributor", {STORE: IN_RG, SERVER: ["var.group"], FAR: IN_OTHER})
        self.assertEqual(pairs(paths), {("app", "files")})
        self.assertIn(f"resource group not known, so a grant on a group was not judged for: {SERVER}", " ".join(notes))

    def test_a_choice_between_groups_is_not_guessed(self):
        paths, notes = unnamed("Contributor", {STORE: [*IN_RG, *IN_OTHER], SERVER: IN_RG, FAR: IN_OTHER})
        self.assertEqual(pairs(paths), {("app", "sql")})
        self.assertIn(STORE, " ".join(notes))

    def test_only_the_group_of_another_resource_is_taken_from_it(self):
        paths, notes = unnamed("Contributor", {STORE: IN_RG, SERVER: [f"{STORE}.node_resource_group", STORE]})
        self.assertEqual(pairs(paths), {("app", "files")})
        self.assertIn(SERVER, " ".join(notes))

    def test_a_choice_with_what_is_not_followed_is_not_guessed(self):
        for other in ("local.other", "data.azurerm_resource_group.net.name"):
            paths, notes = unnamed("Contributor", {STORE: ["var.c", *IN_RG, other], SERVER: IN_RG})
            self.assertEqual(pairs(paths), {("app", "sql")})
            self.assertIn(STORE, " ".join(notes))

    def test_a_scope_that_is_a_choice_of_groups_is_not_guessed(self):
        other = "azurerm_resource_group.other"
        random = ["random_id.suffix.hex", "random_id.suffix"]
        given = plan([APP, RG, other, ASSIGN, STORE, FAR], {
            ASSIGN: {"principal_id": [f"{APP}.identity[0].principal_id", APP],
                     "scope": ["var.one", f"{RG}.id", RG, f"{other}.id", other]},
            RG: {"name": random}, other: {"name": random},
            STORE: {"resource_group_name": IN_RG}, FAR: {"resource_group_name": IN_OTHER}},
            {ASSIGN: {"role_definition_name": "Contributor"}})
        paths, notes = compare(given, {"app": APP, "files": STORE, "far": FAR})
        self.assertEqual(paths, [])
        self.assertIn(ASSIGN, " ".join(notes))

    def test_a_resource_in_a_group_already_named_is_not_in_this_one(self):
        given = plan([APP, RG, ASSIGN, STORE, FAR, SERVER], {
            ASSIGN: {"principal_id": [f"{APP}.identity[0].principal_id", APP], "scope": [f"{RG}.id", RG]},
            RG: {"name": ["random_id.suffix.hex", "random_id.suffix"]}, STORE: {"resource_group_name": IN_RG},
            FAR: {"resource_group_name": ["data.azurerm_resource_group.net.name", "data.azurerm_resource_group.net"]},
            SERVER: {"resource_group_name": []}},
            {ASSIGN: {"role_definition_name": "Contributor"}, FAR: {"resource_group_name": "network"},
             SERVER: {"resource_group_name": "network"}})
        paths, notes = compare(given, {"app": APP, "files": STORE, "far": FAR, "sql": SERVER})
        self.assertEqual(pairs(paths), {("app", "files")})
        self.assertNotIn("not known", " ".join(notes))

    def test_one_group_of_a_loop(self):
        key = lambda k: [f'{RG}["{k}"].name', f'{RG}["{k}"]', RG]
        given = plan([APP, f'{RG}["a"]', f'{RG}["b"]', ASSIGN, STORE, FAR], {
            ASSIGN: {"principal_id": [f"{APP}.identity[0].principal_id", APP],
                     "scope": [f'{RG}["a"].id', f'{RG}["a"]', RG]},
            STORE: {"resource_group_name": key("a")}, FAR: {"resource_group_name": key("b")}},
            {ASSIGN: {"role_definition_name": "Contributor"}})
        self.assertEqual(pairs(compare(given, {"app": APP, "files": STORE, "far": FAR})[0]), {("app", "files")})


def with_source(body, given, parts, source):
    """compare, with the root .tf files: `source` is main.tf, and `body` further files by path."""
    with tempfile.TemporaryDirectory() as folder:
        for name, text in {"main.tf": source, **body}.items():
            (Path(folder) / name).parent.mkdir(parents=True, exist_ok=True)
            (Path(folder) / name).write_text(text)
        arch = {"nodes": [{"unique-id": n, "node-type": "service",
                           "metadata": [{"runtime": {"terraform-address": a}}]} for n, a in parts.items()],
                "relationships": []}
        inventory = {r["address"]: {**r, "sensitive": {}} for r in given["planned_values"]["root_module"]["resources"]}
        found = check(arch, inventory, "terraform", plan=given, tf_dir=folder)
    return ([f["message"] for f in found if f["kind"] == "path"], [f["message"] for f in found if f["kind"] == "skipped"])


def stored(written, scope=f"{RG}.id"):
    """main.tf where the storage account's group is written this way."""
    return (f'resource "azurerm_role_assignment" "a" {{\n  scope = {scope}\n}}\n'
            f'resource "azurerm_storage_account" "files" {{\n  resource_group_name = {written}\n}}\n')


def judged_by_source(source, count=""):
    refs = {ASSIGN: {"principal_id": [f"{APP}.identity[0].principal_id", APP], "scope": [f"{RG}.id", RG]},
            RG: {"name": ["random_id.suffix.hex", "random_id.suffix"]}, STORE: {"resource_group_name": IN_RG}}
    given = plan([APP, RG, ASSIGN, STORE], refs, {ASSIGN: {"role_definition_name": "Contributor"}})
    return with_source({}, given, {"app": APP, "files": STORE}, source)


ASSUMED = "the plan does not show how the name is written"


@unittest.skipUnless(HCL, "python-hcl2 is not installed")
class GroupNameAsWritten(unittest.TestCase):
    """With the .tf files, how a name is written is read, not assumed."""

    def test_the_name_itself(self):
        for written in (f"{RG}.name", f'"${{{RG}.name}}"'):
            paths, notes = judged_by_source(stored(written))
            self.assertEqual(pairs(paths), {("app", "files")})
            self.assertNotIn(ASSUMED, " ".join(notes))

    def test_other_ways_of_naming_the_one_group(self):
        for written in (f'azurerm_resource_group.rg[each.value["g"]].name', f"one(azurerm_resource_group.rg[*].name)"):
            with self.subTest(written):
                self.assertEqual(pairs(judged_by_source(stored(written))[0]), {("app", "files")})

    def test_a_name_built_from_it_is_another_group(self):
        for written in (f'"${{{RG}.name}}-data"', f'"MC_${{{RG}.name}}_x"', f'format("%s-x", {RG}.name)',
                        f"azurerm_resource_group.rg[1 - count.index].name"):
            with self.subTest(written):
                paths, notes = judged_by_source(stored(written))
                self.assertEqual(paths, [])
                self.assertIn(f"resource group not known, so a grant on a group was not judged for: {STORE}",
                              " ".join(notes))

    def test_a_name_built_in_a_local(self):
        paths, _ = judged_by_source(stored("local.group") + f'locals {{\n  group = "${{{RG}.name}}-data"\n}}\n')
        self.assertEqual(paths, [])

    def test_a_scope_picked_by_arithmetic(self):
        paths, notes = judged_by_source(stored(f"{RG}.name", scope="azurerm_resource_group.rg[1 - count.index].id"))
        self.assertEqual(paths, [])
        self.assertIn(ASSIGN, " ".join(notes))


@unittest.skipUnless(HCL, "python-hcl2 is not installed")
class GroupNameThroughALoop(unittest.TestCase):
    def looped(self, held):
        source = (f'locals {{\n  m = {{ x = {{ rg = {held} }} }}\n}}\n'
                  'module "s" {\n  source = "./s"\n  for_each = local.m\n  g = each.value.rg\n}\n')
        child = 'resource "azurerm_storage_account" "files" {\n  resource_group_name = var.g\n}\n'
        return Modules({"configuration": {"root_module": {"module_calls": {"s": {"source": "./s", "module": {}}}}}},
                       self.folder(source, child)).plainly("module.s.", STORE, "resource_group_name")

    def folder(self, source, child):
        kept = tempfile.TemporaryDirectory()
        self.addCleanup(kept.cleanup)
        (Path(kept.name) / "s").mkdir()
        (Path(kept.name) / "main.tf").write_text(source)
        (Path(kept.name) / "s/main.tf").write_text(child)
        return kept.name

    def test_what_the_loop_holds_is_read(self):
        self.assertTrue(self.looped(f"{RG}.name"))
        self.assertIs(self.looped(f'"${{{RG}.name}}-data"'), False)


class GroupNameNotSeen(unittest.TestCase):
    def test_without_the_source_it_is_said(self):
        paths, notes = unnamed("Contributor", {STORE: IN_RG, SERVER: IN_RG, FAR: IN_OTHER})
        self.assertIn(f"{ASSUMED} (--tf-dir checks it): {SERVER}, {STORE}", " ".join(notes))
        self.assertNotIn(FAR, " ".join(notes))

    def test_what_is_kept_in_such_a_resource_is_said_too(self):
        database = "azurerm_mssql_database.db"
        refs = {ASSIGN: {"principal_id": [f"{APP}.identity[0].principal_id", APP], "scope": [f"{RG}.id", RG]},
                RG: {"name": ["random_id.suffix.hex", "random_id.suffix"]}, SERVER: {"resource_group_name": IN_RG},
                database: {"server_id": [f"{SERVER}.id", SERVER]}}
        given = plan([APP, RG, ASSIGN, SERVER, database], refs, {ASSIGN: {"role_definition_name": "Contributor"}})
        paths, notes = compare(given, {"app": APP, "db": database})
        self.assertEqual(pairs(paths), {("app", "db")})
        self.assertIn(f"{ASSUMED} (--tf-dir checks it): {database}", " ".join(notes))


RUN, SA = "google_cloud_run_v2_service.api", "google_service_account.api"
DB, FILES = "google_sql_database_instance.db", "google_storage_bucket.files"
MEMBER = "google_project_iam_member.api"


def google(role):
    given = plan([RUN, SA, MEMBER, DB, FILES], {
        RUN: {"service_account": [f"{SA}.email", SA]},
        MEMBER: {"member": [f"{SA}.email", SA]}}, {MEMBER: {"role": role}})
    return compare(given, {"api": RUN, "db": DB, "files": FILES})


class WideGoogle(unittest.TestCase):
    def test_a_role_on_the_project(self):
        self.assertEqual(pairs(google("roles/storage.objectViewer")[0]), {("api", "files")})
        self.assertEqual(pairs(google("roles/cloudsql.client")[0]), {("api", "db")})
        self.assertEqual(pairs(google("roles/editor")[0]), {("api", "db"), ("api", "files")})

    def test_harmless_and_unknown_roles(self):
        self.assertEqual(google("roles/logging.logWriter"), ([], google("roles/logging.logWriter")[1]))
        self.assertNotIn("logWriter", " ".join(google("roles/logging.logWriter")[1]))
        paths, notes = google("projects/p/roles/custom")
        self.assertEqual(paths, [])
        self.assertIn("projects/p/roles/custom", " ".join(notes))


if __name__ == "__main__":
    unittest.main()
