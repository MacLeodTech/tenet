"""tenet compare: grants written on the resource, inside another resource, or in other forms."""
import json, unittest

from test_access import BUCKET, ROLE, compare, pairs, plan

FN, FILES, TABLE = "aws_lambda_function.fn", f"{BUCKET}.files", "aws_dynamodb_table.t"
QUEUE, TOPIC = "aws_sqs_queue.q", "aws_sns_topic.n"
R = f"{ROLE}.fn"


def ref(address, attribute="arn"):
    return [f"{address}.{attribute}", address]


def found(given, parts):
    paths, notes = compare(given, parts)
    return pairs(paths), " ".join(notes)


def constant(value):
    return {"constant_value": value}


def nested(*blocks):
    """A repeated block of a resource's configuration."""
    return [{name: value if isinstance(value, dict) else {"references": value} for name, value in b.items()}
            for b in blocks]


def aws(extra, parts, refs=None, values=None):
    """fn runs as a role; `extra` are further resources."""
    base = {FN: {"role": ref(R)}, **(refs or {})}
    return found(plan([FN, R, FILES, TABLE, QUEUE, TOPIC, *extra], base, values), {"fn": FN, **parts})


def statement(principals, effect=None):
    out = {"principals": [{"identifiers": {"references": principals}, "type": constant("AWS")}],
           "resources": {"references": ref(FILES)}}
    if effect: out["effect"] = constant(effect)
    return out


DOCUMENT = "data.aws_iam_policy_document.d"


class ResourcePolicies(unittest.TestCase):
    def test_a_bucket_policy_names_a_role_in_a_document(self):
        grant = f"{BUCKET}_policy.files"
        paths, _ = aws([grant], {"files": FILES},
                       {grant: {"bucket": ref(FILES, "id"), "policy": ref(DOCUMENT, "json")},
                        DOCUMENT: {"statement": [statement(ref(R))]}})
        self.assertEqual(paths, {("fn", "files")})

    def test_a_deny_statement_grants_nothing(self):
        grant = f"{BUCKET}_policy.files"
        paths, _ = aws([grant], {"files": FILES},
                       {grant: {"bucket": ref(FILES, "id"), "policy": ref(DOCUMENT, "json")},
                        DOCUMENT: {"statement": [statement(ref(R), "Deny")]}})
        self.assertEqual(paths, set())

    def test_a_policy_that_names_no_role_is_not_a_grant(self):
        grants = [f'{BUCKET}_policy.tls["files"]']
        config = {f"{BUCKET}_policy.tls": {"bucket": ["each.value.id", "each.value"],
                                           "policy": ["each.value.arn", "each.value"]}}
        given = plan([FN, R, FILES, *grants], {FN: {"role": ref(R)}, **config})
        for r in given["configuration"]["root_module"]["resources"]:
            if r["type"] == f"{BUCKET}_policy": r["for_each_expression"] = {"references": ref(FILES)}
        paths, notes = found(given, {"fn": FN, "files": FILES})
        self.assertEqual(paths, set())
        self.assertNotIn("tls", notes)

    def test_queue_and_topic_policies_written_as_json(self):
        for kind, argument, target in (("aws_sqs_queue_policy", "queue_url", QUEUE), ("aws_sns_topic_policy", "arn", TOPIC)):
            grant = f"{kind}.p"
            known = json.dumps({"Statement": [{"Effect": "Allow", "Action": "sqs:*", "Resource": "*"}]})
            paths, _ = aws([grant], {"it": target, "files": FILES},
                           {grant: {argument: ref(target, "id"), "policy": [*ref(R), *ref(target)]}},
                           {grant: {"policy": known}})
            self.assertEqual(paths, {("fn", "it")}, kind)   # its "*" is the queue it is on, not every queue

    def test_the_policy_written_on_the_bucket_itself(self):
        paths, _ = aws([], {"files": FILES}, {FILES: {"policy": ref(R)}})
        self.assertEqual(paths, {("fn", "files")})


PERMISSION = "aws_lambda_permission.p"


class LambdaPermissions(unittest.TestCase):
    def test_the_source_may_invoke_the_function(self):
        given = aws([PERMISSION], {"topic": TOPIC},
                    {PERMISSION: {"function_name": ref(FN, "function_name"), "source_arn": ref(TOPIC)}})
        self.assertEqual(given[0], {("topic", "fn")})

    def test_a_role_as_principal(self):
        other = "aws_lambda_function.other"
        given = aws([PERMISSION, other], {"other": other},
                    {PERMISSION: {"function_name": ref(other, "function_name"), "principal": ref(R)}})
        self.assertEqual(given[0], {("fn", "other")})

    def test_a_service_alone_names_no_part(self):
        given = aws([PERMISSION], {"topic": TOPIC},
                    {PERMISSION: {"function_name": ref(FN, "function_name"), "principal": [],}})
        self.assertEqual(given[0], set())

    def test_one_of_several_sources_is_named_not_guessed(self):
        topics = [f'{TOPIC}["a"]', f'{TOPIC}["b"]']
        given = plan([FN, *topics, PERMISSION],
                     {PERMISSION: {"function_name": ref(FN, "function_name"),
                                   "source_arn": [TOPIC, "each.value"]}, FN: []})
        paths, notes = found(given, {"fn": FN, "a": topics[0], "b": topics[1]})
        self.assertEqual(paths, set())
        self.assertIn(PERMISSION, notes)


class InTheRole(unittest.TestCase):
    def test_inline_policies(self):
        known = json.dumps({"Statement": [{"Effect": "Allow", "Action": "sqs:SendMessage", "Resource": "*"}]})
        refs = {R: {"inline_policy": nested({"name": constant("orders"), "policy": ref(TABLE)},
                                            {"name": constant("queues"), "policy": {}})}}
        # A plan lists the values in an order of its own, and only the known text.
        values = {R: {"inline_policy": [{"name": "queues", "policy": known}, {"name": "orders"}]}}
        paths, notes = aws([], {"t": TABLE, "q": QUEUE}, refs, values)
        self.assertEqual(paths, {("fn", "t"), ("fn", "q")})
        self.assertNotIn("~", notes)

    def test_managed_policy_arns(self):
        refs = {R: {"managed_policy_arns": []}}
        values = {R: {"managed_policy_arns": ["arn:aws:iam::aws:policy/AmazonSQSFullAccess"]}}
        self.assertEqual(aws([], {"q": QUEUE, "files": FILES}, refs, values)[0], {("fn", "q")})

    def test_the_evidence_is_the_role(self):
        refs = {R: {"inline_policy": nested({"name": constant("orders"), "policy": ref(TABLE)})}}
        paths, _ = compare(plan([FN, R, TABLE], {FN: {"role": ref(R)}, **refs}), {"fn": FN, "t": TABLE})
        self.assertIn(f"({R})", paths[0])

    def test_each_instance_keeps_its_own(self):
        fns, roles = [f'{FN}["a"]', f'{FN}["b"]'], [f'{R}["a"]', f'{R}["b"]']
        sqs, s3 = (["arn:aws:iam::aws:policy/AmazonSQSFullAccess"], ["arn:aws:iam::aws:policy/AmazonS3FullAccess"])
        given = plan([*fns, *roles, FILES, QUEUE],
                     {FN: {"role": [R, "each.key"]}, R: {"managed_policy_arns": ["each.value"]}},
                     {roles[0]: {"managed_policy_arns": sqs}, roles[1]: {"managed_policy_arns": s3}})
        paths, _ = found(given, {"a": fns[0], "b": fns[1], "files": FILES, "q": QUEUE})
        self.assertEqual(paths, {("a", "q"), ("b", "files")})


RUN, SA = "google_cloud_run_v2_service.api", "google_service_account.api"
GCS, DATASET = "google_storage_bucket.files", "google_bigquery_dataset.sales"
POLICY_DATA = "data.google_iam_policy.p"


def google(extra, parts, refs, values=None):
    base = {RUN: {"service_account": ref(SA, "email")}, **refs}
    return found(plan([RUN, SA, GCS, DATASET, *extra], base, values), {"api": RUN, **parts})


class GoogleForms(unittest.TestCase):
    def binding(self, role, members):
        return {"role": constant(role), "members": members}

    def test_a_bucket_iam_policy(self):
        grant = "google_storage_bucket_iam_policy.p"
        bindings = [self.binding("roles/storage.objectViewer", {"references": ref(SA, "email")}),
                    self.binding("roles/storage.admin", constant(["user:someone@example.com"]))]
        paths, _ = google([grant], {"files": GCS}, {grant: {"bucket": ref(GCS, "name"),
                          "policy_data": ref(POLICY_DATA, "policy_data")}, POLICY_DATA: {"binding": bindings}})
        self.assertEqual(paths, {("api", "files")})

    def test_a_project_iam_policy_reaches_by_role(self):
        grant = "google_project_iam_policy.p"
        bindings = [self.binding("roles/storage.objectViewer", {"references": ref(SA, "email")})]
        paths, _ = google([grant], {"files": GCS, "sales": DATASET},
                          {grant: {"policy_data": ref(POLICY_DATA, "policy_data")}, POLICY_DATA: {"binding": bindings}})
        self.assertEqual(paths, {("api", "files")})

    def test_bigquery_dataset_access(self):
        grant = "google_bigquery_dataset_access.a"
        paths, _ = google([grant], {"sales": DATASET}, {grant: {
            "dataset_id": ref(DATASET, "dataset_id"), "user_by_email": ref(SA, "email")}})
        self.assertEqual(paths, {("api", "sales")})

    def test_access_written_in_the_dataset(self):
        paths, _ = google([], {"sales": DATASET}, {DATASET: {"access": nested(
            {"role": constant("READER"), "user_by_email": ref(SA, "email")})}})
        self.assertEqual(paths, {("api", "sales")})

    def test_an_account_on_a_resources_list_does_not_become_its_identity(self):
        grant = "google_storage_bucket_iam_member.m"
        paths, _ = google([grant], {"sales": DATASET, "files": GCS}, {
            DATASET: {"access": nested({"role": constant("READER"), "user_by_email": ref(SA, "email")})},
            grant: {"bucket": ref(GCS, "name"), "member": ref(SA, "email")}})
        self.assertEqual(paths, {("api", "sales"), ("api", "files")})


class OwnPolicies(unittest.TestCase):
    def test_a_role_named_in_a_buckets_policy_does_not_become_the_buckets(self):
        grant = f"{ROLE}_policy.g"
        paths, _ = aws([grant], {"files": FILES, "t": TABLE},
                       {FILES: {"policy": ref(R)}, grant: {"role": ref(R, "id"), "policy": ref(TABLE)}})
        self.assertEqual(paths, {("fn", "files"), ("fn", "t")})


APP, ID ="azurerm_linux_web_app.app", ["azurerm_linux_web_app.app.identity[0].principal_id", "azurerm_linux_web_app.app"]
VAULT, REDIS = "azurerm_key_vault.v", "azurerm_redis_cache.r"


def azure(resources, parts, refs):
    return found(plan(resources, refs), parts)


class AzureForms(unittest.TestCase):
    def test_a_key_vault_access_policy(self):
        grant = "azurerm_key_vault_access_policy.p"
        paths, _ = azure([APP, VAULT, grant], {"app": APP, "vault": VAULT},
                         {grant: {"key_vault_id": ref(VAULT, "id"), "object_id": ID,
                                  "tenant_id": ["data.azurerm_client_config.c.tenant_id", "data.azurerm_client_config.c"]}})
        self.assertEqual(paths, {("app", "vault")})

    def test_an_access_policy_written_in_the_vault(self):
        paths, _ = azure([APP, VAULT], {"app": APP, "vault": VAULT},
                         {VAULT: {"access_policy": nested({"object_id": ID})}})
        self.assertEqual(paths, {("app", "vault")})

    def test_redis_access_policy_assignments(self):
        for grant, argument, cache in (
                ("azurerm_redis_cache_access_policy_assignment.a", "redis_cache_id", REDIS),
                ("azurerm_managed_redis_access_policy_assignment.a", "managed_redis_id", "azurerm_managed_redis.m")):
            paths, _ = azure([APP, cache, grant], {"app": APP, "cache": cache},
                             {grant: {argument: ref(cache, "id"), "object_id": ID}})
            self.assertEqual(paths, {("app", "cache")}, grant)

    def test_the_identity_the_kubelet_uses(self):
        aks, store, grant = "azurerm_kubernetes_cluster.aks", "azurerm_storage_account.s", "azurerm_role_assignment.a"
        paths, _ = azure([aks, store, grant], {"aks": aks, "store": store},
                         {grant: {"scope": ref(store, "id"),
                                  "principal_id": [f"{aks}.kubelet_identity[0].object_id", f"{aks}.kubelet_identity", aks]}})
        self.assertEqual(paths, {("aks", "store")})


if __name__ == "__main__":
    unittest.main()
