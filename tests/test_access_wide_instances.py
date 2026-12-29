"""tenet compare: a grant on everything belongs to one instance, one cloud and one scope."""
import json, unittest

from test_access import BUCKET, POLICY, ROLE, compare, pairs, plan
from test_access_wide import FN, TABLE, block, call, modular, policy, ref, role_fn, statements
from access import agrees

ATTACH, MANAGED_POLICY = "aws_iam_role_policy_attachment", "aws_iam_policy"
LAMBDA, BKT = "aws_lambda_function.f", f"{BUCKET}.files"
EACH = {"references": ["var.roles"]}


def looped(given, **loops):
    """Marks the named blocks of a plan's root module as for_each."""
    for r in given["configuration"]["root_module"]["resources"]:
        if r["address"] in loops.values(): r["for_each_expression"] = EACH
    return given


def found(given, parts, **kwargs):
    paths, notes = compare(given, parts, **kwargs)
    return pairs(paths), " ".join(notes)


def inline(action, resource="*"):
    return {"policy": statements((action, resource, {}))}


class ModuleOfTheHolder(unittest.TestCase):
    def test_a_grant_to_one_module_instance(self):
        inside = [block(f"{ROLE}.fn"), block(FN, {"role": ref(f"{ROLE}.fn")})]
        grant = block(f"{POLICY}.g", {"role": ['module.fn["a"].role_id', 'module.fn["a"]', "module.fn"], "policy": []})
        root = {"resources": [block(BKT), grant],
                "module_calls": {"fn": call(inside, outputs={"role_id": ref(f"{ROLE}.fn", "id")})}}
        a, b = (f'module.fn["{k}"].{FN}' for k in "ab")
        given = modular(root, [a, b, f'module.fn["a"].{ROLE}.fn', f'module.fn["b"].{ROLE}.fn', BKT, f"{POLICY}.g"],
                        {f"{POLICY}.g": inline("s3:*")})
        self.assertEqual(found(given, {"a": a, "b": b, "files": BKT})[0], {("a", "files")})

    def test_a_grant_to_the_role_of_another_instance(self):
        roles = call([block(f"{ROLE}.r")], outputs={"arn": ref(f"{ROLE}.r"), "id": ref(f"{ROLE}.r", "id")})
        one = lambda k, a: [f'module.iam["{k}"].{a}', f'module.iam["{k}"]', "module.iam"]
        root = {"resources": [block(BKT), block(FN, {"role": one("a", "arn")}),
                              block(f"{POLICY}.g", {"role": one("b", "id"), "policy": []})],
                "module_calls": {"iam": roles}}
        given = modular(root, [FN, BKT, f"{POLICY}.g", f'module.iam["a"].{ROLE}.r', f'module.iam["b"].{ROLE}.r'],
                        {f"{POLICY}.g": inline("s3:*")})
        self.assertEqual(found(given, {"fn": FN, "files": BKT})[0], set())

    def test_modules_of_the_same_name_under_different_parents(self):
        self.assertTrue(agrees('module.x.module.c["2"].a.b', 'module.y.module.c["1"].a.b'))
        self.assertFalse(agrees('module.x.module.c["2"].a.b', 'module.x.module.c["1"].a.b'))


class PolicyOfTheGrant(unittest.TestCase):
    def test_the_policy_instance_the_attachment_names(self):
        per = f"{MANAGED_POLICY}.per"
        given = plan([FN, f"{ROLE}.fn", f"{ATTACH}.g", BKT, f'{per}["x"]', f'{per}["y"]'],
                     {FN: {"role": ref(f"{ROLE}.fn")},
                      f"{ATTACH}.g": {"role": ref(f"{ROLE}.fn", "name"),
                                      "policy_arn": [f'{per}["y"].arn', f'{per}["y"]', per]}},
                     {f'{per}["x"]': inline("s3:*"), f'{per}["y"]': inline("logs:*")})
        self.assertEqual(found(given, {"fn": FN, "files": BKT})[0], set())

    def test_each_module_instance_has_its_own_policy(self):
        inside = [block(f"{ROLE}.fn"), block(FN, {"role": ref(f"{ROLE}.fn")}), block(f"{MANAGED_POLICY}.p"),
                  block(f"{ATTACH}.g", {"role": ref(f"{ROLE}.fn", "name"), "policy_arn": ref(f"{MANAGED_POLICY}.p")})]
        root = {"resources": [block(BKT)], "module_calls": {"own": call(inside)}}
        each = [f'module.own["{k}"].{a}' for k in "xy"
                for a in (FN, f"{ROLE}.fn", f"{MANAGED_POLICY}.p", f"{ATTACH}.g")]
        given = modular(root, [BKT, *each], {f'module.own["x"].{MANAGED_POLICY}.p': inline("s3:*"),
                                             f'module.own["y"].{MANAGED_POLICY}.p': inline("logs:*")})
        parts = {"x": f'module.own["x"].{FN}', "y": f'module.own["y"].{FN}', "files": BKT}
        self.assertEqual(found(given, parts)[0], {("x", "files")})


SA, RUN, MEMBER = "google_service_account.svc", "google_cloud_run_v2_service", "google_project_iam_member.g"
BUCKET_G = "google_storage_bucket.files"


def google(role_by_grant, member_refs):
    """Two services, each with its own instance of one service account block, and grants looping over a map."""
    grants = [f'{MEMBER}["{k}"]' for k in role_by_grant]
    refs = {f"{RUN}.{k}": {"service_account": [f'{SA}["{k}"].email', f'{SA}["{k}"]', SA]} for k in ("api", "web")}
    refs[MEMBER] = {"member": member_refs, "role": ["each.value"]}
    given = plan([f"{RUN}.api", f"{RUN}.web", f'{SA}["api"]', f'{SA}["web"]', BUCKET_G, *grants], refs,
                 {f'{MEMBER}["{k}"]': {"role": role} for k, role in role_by_grant.items()})
    return found(looped(given, member=MEMBER), {"api": f"{RUN}.api", "web": f"{RUN}.web", "files": BUCKET_G})


class HolderPickedByEach(unittest.TestCase):
    def test_each_value_that_cannot_be_paired_is_named_not_guessed(self):
        paths, notes = google({"api_files": "roles/storage.objectAdmin", "web_logs": "roles/logging.logWriter"},
                              [SA, "each.value.sa"])
        self.assertEqual(paths, set())
        self.assertIn(MEMBER, notes)

    def test_each_key_picks_the_holder_of_that_key(self):
        paths, _ = google({"api": "roles/storage.objectAdmin", "web": "roles/logging.logWriter"}, [SA, "each.key"])
        self.assertEqual(paths, {("api", "files")})

    def test_a_set_of_keys_with_the_same_role(self):
        paths, _ = google({"api": "roles/storage.objectAdmin", "web": "roles/storage.objectAdmin"}, [SA, "each.value"])
        self.assertEqual(paths, {("api", "files"), ("web", "files")})

    def test_the_key_of_a_module_call(self):
        inside = [block(f"{POLICY}.p", {"role": ["var.role"], "policy": ["var.action"]})]
        grant = call(inside, role=[f"{ROLE}.r", "each.key"], action=["each.value"])
        fn = {k: f'{LAMBDA}["{k}"]' for k in "ab"}
        uses = [f"{ROLE}.r", "each.key"]
        root = {"resources": [block(BKT), block(f"{ROLE}.r"), block(LAMBDA, {"role": uses})],
                "module_calls": {"grant": grant}}
        grants = {k: f'module.grant["{k}"].{POLICY}.p' for k in "ab"}
        given = modular(root, [BKT, *fn.values(), f'{ROLE}.r["a"]', f'{ROLE}.r["b"]', *grants.values()],
                        {grants["a"]: inline("s3:*"), grants["b"]: inline("logs:*")})
        paths, _ = found(given, {"a": fn["a"], "b": fn["b"], "files": BKT})
        self.assertEqual(paths, {("a", "files")})

    def test_roles_looped_over_for_a_fixed_member(self):
        given = google({"a": "roles/storage.objectAdmin", "b": "roles/logging.logWriter"},
                       [f'{SA}["api"].email', f'{SA}["api"]', SA])
        self.assertEqual(given[0], {("api", "files")})


APP, ASSIGN, RG = "azurerm_linux_web_app.app", "azurerm_role_assignment.a", "azurerm_resource_group.rg"
STORE, SERVER = "azurerm_storage_account.files", "azurerm_mssql_server.sql"
DB, OTHER = "azurerm_mssql_database.db", "aws_s3_bucket.x"
SUB = "/subscriptions/00000000-0000-0000-0000-000000000000"
SUB_DATA = ["data.azurerm_subscription.x.id", "data.azurerm_subscription.x"]


def azure(role, scope=None, scope_refs=(), parts=None):
    parts = parts or {"files": STORE, "other": OTHER}
    given = plan([APP, RG, ASSIGN, STORE, SERVER, DB, OTHER], {
        ASSIGN: {"principal_id": [f"{APP}.identity[0].principal_id", APP], "scope": list(scope_refs)},
        DB: {"server_id": [f"{SERVER}.id", SERVER]}},
        {ASSIGN: {"role_definition_name": role, **({"scope": scope} if scope else {})}, RG: {"name": "shop"},
         STORE: {"resource_group_name": "shop"}, SERVER: {"resource_group_name": "elsewhere"}})
    return found(given, {"app": APP, **parts})


class Scopes(unittest.TestCase):
    def test_everything_stays_in_its_own_cloud(self):
        self.assertEqual(azure("Owner", SUB)[0], {("app", "files")})

    def test_a_database_is_in_the_group_of_its_server(self):
        parts = {"files": STORE, "db": DB}
        self.assertEqual(azure("Contributor", f"{SUB}/resourceGroups/shop", parts=parts)[0], {("app", "files")})
        self.assertEqual(azure("Contributor", f"{SUB}/resourceGroups/elsewhere", parts=parts)[0], {("app", "db")})

    def test_the_resource_group_instance_named(self):
        a, b = (f"azurerm_storage_account.{k}" for k in "ab")
        given = plan([APP, ASSIGN, f'{RG}["a"]', f'{RG}["b"]', a, b], {
            ASSIGN: {"principal_id": [f"{APP}.identity[0].principal_id", APP],
                     "scope": [f'{RG}["b"].id', f'{RG}["b"]', RG]}},
            {ASSIGN: {"role_definition_name": "Contributor"}, f'{RG}["a"]': {"name": "rg-a"},
             f'{RG}["b"]': {"name": "rg-b"}, a: {"resource_group_name": "rg-a"}, b: {"resource_group_name": "rg-b"}})
        self.assertEqual(found(given, {"app": APP, "a": a, "b": b})[0], {("app", "b")})

    def test_a_subscription_scope_narrowed_by_something_unknown_is_named(self):
        paths, notes = azure("Contributor", None, [*SUB_DATA, "random_pet.n.id", "random_pet.n"])
        self.assertEqual(paths, set())
        self.assertIn(ASSIGN, notes)

    def test_a_resource_group_made_in_a_module(self):
        inside = [block(f"{RG}")]
        root = {"resources": [block(APP), block(STORE), block(ASSIGN, {
                    "principal_id": [f"{APP}.identity[0].principal_id", APP], "scope": ["module.rg.id", "module.rg"]})],
                "module_calls": {"rg": call(inside, outputs={"id": ref(RG, "id")})}}
        inner = f"module.rg.{RG}"
        given = modular(root, [APP, STORE, ASSIGN, inner],
                        {ASSIGN: {"role_definition_name": "Contributor"}, inner: {"name": "shop"},
                         STORE: {"resource_group_name": "shop"}})
        self.assertEqual(found(given, {"app": APP, "files": STORE})[0], {("app", "files")})

    def test_the_blob_delegator_role_reads_nothing(self):
        self.assertEqual(azure("Storage Blob Delegator", SUB)[0], set())

    def test_another_google_project(self):
        run, account = f"{RUN}.api", "google_service_account.api"
        given = plan([run, account, "google_project_iam_member.g", BUCKET_G],
                     {run: {"service_account": ref(account, "email")},
                      "google_project_iam_member.g": {"member": ref(account, "email")}},
                     {"google_project_iam_member.g": {"role": "roles/storage.admin", "project": "other"},
                      BUCKET_G: {"project": "shop"}})
        self.assertEqual(found(given, {"api": run, "files": BUCKET_G})[0], set())

    def test_a_project_the_provider_sets(self):
        run, account = f"{RUN}.api", "google_service_account.api"
        for project, expected in (("other", set()), ("shop", {("api", "files")})):
            given = plan([run, account, "google_project_iam_member.g", BUCKET_G],
                         {run: {"service_account": ref(account, "email")},
                          "google_project_iam_member.g": {"member": ref(account, "email")}},
                         {"google_project_iam_member.g": {"role": "roles/storage.admin", "project": project}})
            given["configuration"]["provider_config"] = {"google": {"expressions": {"project": {"constant_value": "shop"}}}}
            for r in given["configuration"]["root_module"]["resources"]: r["provider_config_key"] = "google"
            self.assertEqual(found(given, {"api": run, "files": BUCKET_G})[0], expected, project)


def aws(action, resource="*", types=(BKT, TABLE), values=None):
    refs = {FN: {"role": ref(f"{ROLE}.fn")}, f"{POLICY}.fn": {"role": ref(f"{ROLE}.fn", "id"), "policy": []}}
    given = plan([FN, f"{ROLE}.fn", f"{POLICY}.fn", *types], refs,
                 {f"{POLICY}.fn": inline(action, resource), **(values or {})})
    return found(given, {"fn": FN, **{a.split(".")[0]: a for a in types}})


class WhatAnActionReaches(unittest.TestCase):
    def targets(self, *args, **kwargs):
        return {b for _, b in aws(*args, **kwargs)[0]}

    def test_another_region(self):
        arn = "arn:aws:dynamodb:eu-west-1:999999999999:table/*"
        self.assertEqual(self.targets("dynamodb:*", arn, values={TABLE: {"region": "ca-central-1"}}), set())
        self.assertEqual(self.targets("dynamodb:*", arn, values={TABLE: {"region": "eu-west-1"}}), {"aws_dynamodb_table"})

    def test_read_only_access_invokes_nothing(self):
        given = plan([FN, f"{ROLE}.fn", f"{ATTACH}.g", BKT, "aws_lambda_function.other", "aws_db_instance.db"],
                     {FN: {"role": ref(f"{ROLE}.fn")}, f"{ATTACH}.g": {"role": ref(f"{ROLE}.fn", "name")}},
                     {f"{ATTACH}.g": {"policy_arn": "arn:aws:iam::aws:policy/ReadOnlyAccess"}})
        parts = {"fn": FN, "files": BKT, "other": "aws_lambda_function.other", "db": "aws_db_instance.db"}
        self.assertEqual(found(given, parts)[0], {("fn", "files")})

    def test_actions_the_first_table_missed(self):
        for action, resource, part in (
                ("s3:GetObjectVersion", "*", BKT), ("dynamodb:PartiQLSelect", "*", TABLE),
                ("lambda:InvokeFunctionUrl", "*", "aws_lambda_function.other"),
                ("es:*", "arn:aws:es:*:*:domain/*", "aws_opensearch_domain.d"),
                ("rds-data:*", "arn:aws:rds:*:*:cluster:*", "aws_rds_cluster.c"),
                ("sqs:SendMessage", "*", "aws_sqs_queue.q"), ("sns:Publish", "arn:aws:sns:*:*:*", "aws_sns_topic.t"),
                ("elasticache:Connect", "*", "aws_elasticache_replication_group.r"),
                ("secretsmanager:GetSecretValue", "arn:aws:secretsmanager:*:*:secret:*", "aws_secretsmanager_secret.s"),
                ("kinesis:PutRecord", "arn:aws:kinesis:*:*:stream/*", "aws_kinesis_stream.s"),
                ("kafka-cluster:ReadData", "*", "aws_msk_cluster.m")):
            with self.subTest(action):
                self.assertEqual(self.targets(action, resource, types=(part,)), {part.split(".")[0]})

    def test_a_service_the_table_does_not_know_is_named(self):
        self.assertIn("madeup:Read", aws("madeup:Read")[1])
        for action in ("logs:PutLogEvents", "ec2:CreateNetworkInterface", "s3:ListAllMyBuckets", "kms:Decrypt"):
            self.assertNotIn(action, aws(action)[1])

    def test_google_and_azure_data_roles(self):
        run, account, topic = f"{RUN}.api", "google_service_account.api", "google_pubsub_topic.t"
        secret = "google_secret_manager_secret.s"
        for role, part in (("roles/pubsub.publisher", topic), ("roles/secretmanager.secretAccessor", secret)):
            given = plan([run, account, "google_project_iam_member.g", part],
                         {run: {"service_account": ref(account, "email")},
                          "google_project_iam_member.g": {"member": ref(account, "email")}},
                         {"google_project_iam_member.g": {"role": role}})
            self.assertEqual(found(given, {"api": run, "it": part})[0], {("api", "it")}, role)
        for role, part in (("Key Vault Secrets User", "azurerm_key_vault.v"),
                           ("Azure Service Bus Data Sender", "azurerm_servicebus_namespace.n"),
                           ("Azure Event Hubs Data Receiver", "azurerm_eventhub_namespace.n")):
            given = plan([APP, ASSIGN, part], {ASSIGN: {"principal_id": [f"{APP}.identity[0].principal_id", APP]}},
                         {ASSIGN: {"role_definition_name": role, "scope": SUB}})
            self.assertEqual(found(given, {"app": APP, "it": part})[0], {("app", "it")}, role)


class DocumentThroughAVariable(unittest.TestCase):
    def test_every_statement_is_read(self):
        document = "data.aws_iam_policy_document.mixed"
        statement = lambda resources: {"actions": {"constant_value": ["s3:GetObject"]}, "resources": resources}
        inside = [block(f"{ROLE}.fn"), block(FN, {"role": ref(f"{ROLE}.fn")}), policy(["var.policy"])]
        mixed = {"address": document, "type": "aws_iam_policy_document", "mode": "data", "expressions": {
            "statement": [statement({"references": [f"{TABLE}.arn", TABLE]}), statement({"constant_value": ["*"]})]}}
        root = {"resources": [block(TABLE), block(BKT), mixed],
                "module_calls": {"app": call(inside, policy=ref(document, "json"))}}
        fn = f"module.app.{FN}"
        given = modular(root, [fn, f"module.app.{ROLE}.fn", f"module.app.{POLICY}.fn", TABLE, BKT])
        self.assertIn(("fn", "files"), found(given, {"fn": fn, "files": BKT, "t": TABLE})[0])


if __name__ == "__main__":
    unittest.main()
