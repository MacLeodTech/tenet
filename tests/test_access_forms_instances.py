"""tenet compare: the other forms of grant, in loops, modules and dynamic blocks."""
import json, unittest

from test_access import BUCKET, ROLE, plan
from test_access_forms import DATASET, DOCUMENT, FILES, FN, GCS, PERMISSION, QUEUE, R, RUN, SA, TABLE, TOPIC, constant, found, nested, ref, statement
from test_access_wide import block, call, modular


def looping(given, address, *refs):
    for r in given["configuration"]["root_module"]["resources"]:
        if r["address"] == address: r["for_each_expression"] = {"references": list(refs)}
    return given


def permission(function, source):
    return {"function_name": function, "source_arn": source}


class PermissionEnds(unittest.TestCase):
    def test_one_module_instance_of_a_counted_function(self):
        inside = [block("aws_lambda_function.this")]
        grant = block(PERMISSION, permission(['module.fn["a"].name', 'module.fn["a"]', "module.fn"], ref(TOPIC)))
        root = {"resources": [block(TOPIC), grant], "module_calls": {
            "fn": call(inside, outputs={"name": ["aws_lambda_function.this[0].function_name",
                                                 "aws_lambda_function.this[0]", "aws_lambda_function.this"]})}}
        a, b = (f'module.fn["{k}"].aws_lambda_function.this[0]' for k in "ab")
        given = modular(root, [TOPIC, PERMISSION, a, b])
        self.assertEqual(found(given, {"topic": TOPIC, "a": a, "b": b})[0], {("topic", "a")})

    def test_each_value_is_listed(self):
        topics, grants = [f'{TOPIC}["a"]', f'{TOPIC}["b"]'], [f'{PERMISSION}["a"]', f'{PERMISSION}["b"]']
        given = plan([FN, *topics, *grants], {PERMISSION: permission(ref(FN, "function_name"), ["each.value"]), FN: []})
        looping(given, PERMISSION, TOPIC)
        paths, notes = found(given, {"fn": FN, "a": topics[0], "b": topics[1]})
        self.assertEqual(paths, set())
        self.assertIn(PERMISSION, notes)

    def module(self, passed, loop):
        inside = [block(PERMISSION, permission(["var.fn"], ["var.topic"]))]
        root = {"resources": [block(FN), block(TOPIC)],
                "module_calls": {"allow": call(inside, topic=passed, fn=ref(FN, "function_name"))}}
        keys = [0, 1] if loop == "count" else ['"a"', '"b"']
        topics = [f"{TOPIC}[{k}]" for k in keys]
        grants = [f"module.allow[{k}].{PERMISSION}" for k in keys]
        given = modular(root, [FN, *topics, *grants])
        return found(given, {"fn": FN, "a": topics[0], "b": topics[1]})

    def test_a_module_called_per_key(self):
        self.assertEqual(self.module([TOPIC, "each.key"], "for_each")[0], {("a", "fn"), ("b", "fn")})

    def test_a_module_called_per_count(self):
        self.assertEqual(self.module([TOPIC, "count.index"], "count")[0], {("a", "fn"), ("b", "fn")})


class LoopsOfTheOwner(unittest.TestCase):
    """What a resource loops over says nothing about what a grant inside it reaches."""

    def test_a_role_looped_over_queues(self):
        queues = [f'{QUEUE}["a"]', f'{QUEUE}["b"]']
        roles, fns = [f'{R}["a"]', f'{R}["b"]'], [f'{FN}["a"]', f'{FN}["b"]']
        basic = "arn:aws:iam::aws:policy/service-role/AWSLambdaBasicExecutionRole"
        given = plan([*queues, *roles, *fns], {FN: {"role": [R, "each.key"]}, R: {"managed_policy_arns": []}},
                     {r: {"managed_policy_arns": [basic]} for r in roles})
        looping(given, R, QUEUE)
        self.assertEqual(found(given, {"fa": fns[0], "fb": fns[1], "qa": queues[0], "qb": queues[1]})[0], set())

    def test_a_queue_looped_over_topics(self):
        queues, topics = [f'{QUEUE}["a"]', f'{QUEUE}["b"]'], [f'{TOPIC}["a"]', f'{TOPIC}["b"]']
        given = plan([FN, R, *queues, *topics], {FN: {"role": ref(R)}, QUEUE: {"policy": ref(R)}})
        looping(given, QUEUE, TOPIC)
        parts = {"fn": FN, "qa": queues[0], "qb": queues[1], "t": topics[0]}
        self.assertEqual(found(given, parts)[0], {("fn", "qa")})   # one finding, "qa or qb", and no topic

    def test_a_dataset_looped_over_buckets(self):
        sets = [f'{DATASET}["a"]', f'{DATASET}["b"]']
        given = plan([RUN, SA, GCS, *sets], {RUN: {"service_account": ref(SA, "email")}, DATASET: {
            "access": nested({"role": constant("READER"), "user_by_email": ref(SA, "email")})}})
        looping(given, DATASET, GCS)
        parts = {"api": RUN, "a": sets[0], "b": sets[1], "files": GCS}
        self.assertEqual(found(given, parts)[0], {("api", "a")})   # one finding, "a or b", and no bucket


def inline(action, resource="*"):
    return json.dumps({"Statement": [{"Effect": "Allow", "Action": action, "Resource": resource}]})


class InlineTexts(unittest.TestCase):
    def role(self, config, values, action="create"):
        given = plan([FN, R, FILES, TABLE], {FN: {"role": ref(R)}, R: config}, {R: {"inline_policy": values}})
        given["resource_changes"] = [{"address": R, "change": {"actions": [action]}}]
        return found(given, {"fn": FN, "files": FILES, "t": TABLE})

    def test_a_deployed_roles_texts_are_not_from_its_configuration(self):
        paths, notes = self.role({}, [{"name": "old", "policy": inline("s3:GetObject")}], action="no-op")
        self.assertEqual(paths, set())
        self.assertNotIn(R, notes)

    def test_names_that_are_not_constants(self):
        named = {"name": {"references": ["var.prefix"]}, "policy": {}}
        paths, _ = self.role({"inline_policy": [named, named]},
                             [{"name": "x-a", "policy": inline("s3:GetObject")},
                              {"name": "x-b", "policy": inline("dynamodb:GetItem")}])
        self.assertEqual(paths, {("fn", "files"), ("fn", "t")})

    def test_dynamic_blocks_leave_no_configuration(self):
        paths, notes = self.role({}, [{"name": "a", "policy": inline("s3:GetObject")}])
        self.assertEqual(paths, {("fn", "files")})
        self.assertIn(R, notes)


class DocumentsThatCannotBeRead(unittest.TestCase):
    def document(self, expressions):
        grant = f"{BUCKET}_policy.files"
        given = plan([FN, R, FILES, grant], {FN: {"role": ref(R)}, grant: {"bucket": ref(FILES, "id"),
                     "policy": ref(DOCUMENT, "json")}, DOCUMENT: expressions})
        return found(given, {"fn": FN, "files": FILES})

    def test_only_dynamic_statements(self):
        self.assertIn(f"{BUCKET}_policy.files", self.document({})[1])

    def test_combined_from_other_documents(self):
        _, notes = self.document({"source_policy_documents": ["data.aws_iam_policy_document.x.json"],
                                  "statement": [statement(ref(R))]})
        self.assertIn(f"{BUCKET}_policy.files", notes)

    def test_a_google_policy_with_only_dynamic_bindings(self):
        grant = "google_storage_bucket_iam_policy.p"
        given = plan([RUN, SA, GCS, grant], {RUN: {"service_account": ref(SA, "email")}, grant: {
            "bucket": ref(GCS, "name"), "policy_data": ref("data.google_iam_policy.p", "policy_data")},
            "data.google_iam_policy.p": {}})
        self.assertIn(grant, found(given, {"api": RUN, "files": GCS})[1])


class LoopsUsedOnlyByKey(unittest.TestCase):
    def test_a_queue_policy_looped_over_topics(self):
        queue, topic, grant = f'{QUEUE}["a"]', f'{TOPIC}["a"]', 'aws_sqs_queue_policy.p["a"]'
        given = plan([FN, R, queue, topic, grant], {FN: {"role": ref(R)}, "aws_sqs_queue_policy.p": {
            "queue_url": ref(QUEUE, "id") + ["each.key"], "policy": ref(R)}})
        looping(given, "aws_sqs_queue_policy.p", TOPIC)
        self.assertEqual(found(given, {"fn": FN, "q": queue, "t": topic})[0], {("fn", "q")})

    def test_a_google_policy_looped_over_datasets(self):
        bucket, dataset = f'{GCS}["a"]', f'{DATASET}["a"]'
        grant, document = 'google_storage_bucket_iam_policy.p["a"]', "data.google_iam_policy.p"
        given = plan([RUN, SA, bucket, dataset, grant], {RUN: {"service_account": ref(SA, "email")},
                     "google_storage_bucket_iam_policy.p": {"bucket": ref(GCS, "name") + ["each.key"],
                                                            "policy_data": ref(document, "policy_data")},
                     document: {"binding": nested({"role": constant("roles/storage.objectViewer"),
                                                   "members": ref(SA, "member")})}})
        looping(given, "google_storage_bucket_iam_policy.p", DATASET)
        self.assertEqual(found(given, {"api": RUN, "files": bucket, "d": dataset})[0], {("api", "files")})


class DocumentsWrittenInside(unittest.TestCase):
    def test_a_roles_inline_policy_on_an_unreadable_document(self):
        given = plan([FN, R], {FN: {"role": ref(R)}, R: {"inline_policy": nested(
            {"name": constant("a"), "policy": ref(DOCUMENT, "json")})}, DOCUMENT: {}})
        self.assertIn(R, found(given, {"fn": FN})[1])

    def test_a_buckets_own_policy_on_an_unreadable_document(self):
        given = plan([FILES], {FILES: {"policy": ref(DOCUMENT, "json")}, DOCUMENT: {}})
        self.assertIn(FILES, found(given, {"files": FILES})[1])


class ListsWrittenAsValues(unittest.TestCase):
    def test_access_policies_given_as_a_list_are_listed(self):
        vault, app = "azurerm_key_vault.v", "azurerm_linux_web_app.app"
        given = plan([app, vault], {vault: {"access_policy": [
            f"{app}.identity[0].tenant_id", f"{app}.identity", app]}})
        paths, notes = found(given, {"app": app, "vault": vault})
        self.assertEqual(paths, set())
        self.assertIn(vault, notes)


if __name__ == "__main__":
    unittest.main()
