"""tenet compare: a part that names its identity (a role, managed identity or service account) holds its grants."""
import unittest

from test_access import AWS, AWS_REFS, BUCKET, POLICY, ROLE, SERVICE, TASK, WEB_FILES, compare, pairs, plan

UAMI, ASSIGN = "azurerm_user_assigned_identity", "azurerm_role_assignment"
STORE, BUS = "azurerm_storage_account", "azurerm_servicebus_namespace"


def held(identity, target):
    return {"principal_id": [f"{identity}.principal_id", identity], "scope": [f"{target}.id", target]}


class NamedIdentity(unittest.TestCase):
    def test_a_role_it_trusts_is_not_one_it_holds(self):
        ci = f"{ROLE}.ci"
        refs = {f"{POLICY}.ci": {"role": [f"{ci}.id", ci], "policy": [f"{BUCKET}.files.arn", f"{BUCKET}.files"]},
                f"{ROLE}.web": {"assume_role_policy": [f"{ci}.arn", ci]}}
        resources = [f"{ROLE}.web", ci, f"{POLICY}.ci", f"{BUCKET}.files"]
        parts = {"web": f"{ROLE}.web", "files": f"{BUCKET}.files"}
        self.assertEqual(compare(plan(resources, refs), parts)[0], [])
        taken = plan([f"{SERVICE}.web", f"{TASK}.web", *resources],
                     {**refs, f"{SERVICE}.web": AWS_REFS[f"{SERVICE}.web"], f"{TASK}.web": AWS_REFS[f"{TASK}.web"]})
        self.assertEqual(compare(taken, {**parts, "web": f"{SERVICE}.web"})[0], [])

    def test_azure_managed_identity(self):
        given = plan([f"{UAMI}.api", f"{STORE}.files", f"{ASSIGN}.api"],
                     {f"{ASSIGN}.api": held(f"{UAMI}.api", f"{STORE}.files")})
        parts = {"api": f"{UAMI}.api", "files": f"{STORE}.files"}
        self.assertEqual(pairs(compare(given, parts)[0]), {("api", "files")})
        self.assertEqual(compare(given, parts, [("api", "files")])[0], [])

    def test_aws_role(self):
        given = plan([f"{ROLE}.web", f"{POLICY}.web", f"{BUCKET}.files"],
                     {f"{POLICY}.web": {"role": [f"{ROLE}.web.id", f"{ROLE}.web"],
                                        "policy": [f"{BUCKET}.files.arn", f"{BUCKET}.files"]}})
        self.assertEqual(pairs(compare(given, {"web": f"{ROLE}.web", "files": f"{BUCKET}.files"})[0]),
                         {("web", "files")})

    def test_google_service_account(self):
        account, member, bucket = "google_service_account.api", "google_storage_bucket_iam_member.api", \
            "google_storage_bucket.files"
        given = plan([account, member, bucket],
                     {member: {"member": [f"{account}.email", account], "bucket": [f"{bucket}.name", bucket]}})
        self.assertEqual(pairs(compare(given, {"api": account, "files": bucket})[0]), {("api", "files")})

    def test_one_of_many_identities(self):
        api, job = f'{UAMI}.service["api"]', f'{UAMI}.service["job"]'
        given = plan([api, job, f"{STORE}.files", f"{BUS}.bus", f"{ASSIGN}.api", f"{ASSIGN}.job"],
                     {f"{ASSIGN}.api": {"principal_id": [f"{api}.principal_id", api, f"{UAMI}.service"],
                                        "scope": [f"{STORE}.files.id", f"{STORE}.files"]},
                      f"{ASSIGN}.job": {"principal_id": [f"{job}.principal_id", job, f"{UAMI}.service"],
                                        "scope": [f"{BUS}.bus.id", f"{BUS}.bus"]}})
        parts = {"api": api, "job": job, "files": f"{STORE}.files", "bus": f"{BUS}.bus"}
        self.assertEqual(pairs(compare(given, parts)[0]), {("api", "files"), ("job", "bus")})

    def test_a_loop_of_grants_over_the_identities(self):
        ids = [f'{UAMI}.service["{k}"]' for k in ("api", "job")]
        grants = [f'{ASSIGN}.send["api"]']
        given = plan([*ids, f"{BUS}.bus", *grants],
                     {f"{ASSIGN}.send": {"principal_id": [f"{UAMI}.service", "each.key"],
                                         "scope": [f"{BUS}.bus.id", f"{BUS}.bus"]}})
        parts = {"api": ids[0], "job": ids[1], "bus": f"{BUS}.bus"}
        self.assertEqual(pairs(compare(given, parts)[0]), {("api", "bus")})

    def test_a_role_on_the_whole_resource_group(self):
        group, grant = "azurerm_resource_group.rg", f"{ASSIGN}.a"
        given = plan([group, f"{UAMI}.api", f"{STORE}.files", grant],
                     {grant: {"principal_id": [f"{UAMI}.api.principal_id", f"{UAMI}.api"],
                              "scope": [f"{group}.id", group]}},
                     {group: {"name": "shop"}, grant: {"role_definition_name": "Owner"},
                      f"{STORE}.files": {"resource_group_name": "shop"}})
        self.assertEqual(pairs(compare(given, {"api": f"{UAMI}.api", "files": f"{STORE}.files"})[0]),
                         {("api", "files")})

    def test_an_execution_role_is_still_not_counted_when_named(self):
        refs = {**AWS_REFS, f"{TASK}.web": {"execution_role_arn": [f"{ROLE}.web.arn", f"{ROLE}.web"]}}
        listed = {"web": [f"{SERVICE}.web", f"{TASK}.web", f"{ROLE}.web"], "files": f"{BUCKET}.files"}
        self.assertEqual(compare(plan(AWS, refs), listed)[0], [])
        own = {**WEB_FILES, "starter": f"{ROLE}.web"}
        self.assertEqual(compare(plan(AWS, refs), own)[0], [])

    def test_a_role_that_also_runs_the_code_is_counted(self):
        refs = {**AWS_REFS, f"{TASK}.web": {"execution_role_arn": [f"{ROLE}.web.arn", f"{ROLE}.web"],
                                            "task_role_arn": [f"{ROLE}.web.arn", f"{ROLE}.web"]}}
        self.assertEqual(pairs(compare(plan(AWS, refs), {**WEB_FILES, "role": f"{ROLE}.web"})[0]), {("web", "files")})

    def test_an_identity_drawn_beside_the_part_that_uses_it(self):
        parts = {**WEB_FILES, "role": f"{ROLE}.web"}
        given = plan(AWS, AWS_REFS)
        self.assertEqual(pairs(compare(given, parts)[0]), {("web", "files")})
        self.assertEqual(compare(given, parts, [("web", "files"), ("web", "role")])[0], [])


if __name__ == "__main__":
    unittest.main()
