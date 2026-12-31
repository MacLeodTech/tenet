import json, unittest
from pathlib import Path

from test_discover import drafted, repo, workload
from test_discover_arm import folder, module, res, template

from discover import discover, written
from discover_arm import arm
from discover_cloudformation import cloudformation


def config_map(name, value, namespace=None):
    where = f", namespace: {namespace}" if namespace else ""
    return f"apiVersion: v1\nkind: ConfigMap\nmetadata: {{name: {name}{where}}}\ndata: {{STORE_URL: '{value}'}}\n"


class ConfigMaps(unittest.TestCase):
    ENV = "{name: STORE_URL, valueFrom: {configMapKeyRef: {name: web-config, key: STORE_URL}}}"
    STORE = workload("store")

    def links(self, **files):
        given = {name + ".yaml": text for name, text in files.items()}
        with repo(**given) as d:
            found = discover(Path(d), sorted(given))
        return {(l.source, l.target): (l.certainty, l.file) for l in found.links}

    def test_a_map_in_another_file_is_followed_and_named_as_the_evidence(self):
        links = self.links(web=workload("web", env=self.ENV), store=self.STORE, settings=config_map("web-config", "http://store:80"))
        self.assertEqual(links[("web", "store")], ("fact", "settings.yaml"))

    def test_a_map_of_another_namespace_or_one_of_two_is_not(self):
        web = workload("web", env=self.ENV, namespace="one")
        self.assertNotIn(("web", "store"), self.links(web=web, store=self.STORE,
                                                      settings=config_map("web-config", "http://store:80", "two")))
        self.assertNotIn(("web", "store"), self.links(web=workload("web", env=self.ENV), store=self.STORE,
                                                      one=config_map("web-config", "http://store:80"),
                                                      two=config_map("web-config", "http://other:80")))


def linked(path=None, uri=None):
    link = {"relativePath": path} if path else {"uri": uri}
    return res("Microsoft.Resources/deployments", "data", properties={"templateLink": link})


def read(files):
    with repo(**{k: json.dumps(v) for k, v in files.items()}) as d:
        found = arm(Path(d), sorted(files), None)
    return found, sorted((p.key, p.file) for p in found.parts)


class Linked(unittest.TestCase):
    DB = template([res("Microsoft.DBforPostgreSQL/flexibleServers", "shop-db")])

    def test_a_linked_template_in_the_repository_is_read_once_where_it_is_linked(self):
        for link in (linked("modules/db.json"),
                     linked(uri="[uri(deployment().properties.templateLink.uri, 'modules/db.json')]"),
                     linked(uri="[concat(parameters('_artifactsLocation'), '/modules/db.json', parameters('sas'))]")):
            found, parts = read({"infra/main.json": template([link]), "infra/modules/db.json": self.DB})
            self.assertEqual((parts, found.unread), ([("shop-db", "infra/modules/db.json")], []), link)
            self.assertIn(("arm", "data", "shop-db"), found.parts[0].ids)

    def test_an_address_elsewhere_is_not_taken_for_a_file_here(self):
        found, parts = read({"main.json": template([linked(uri="https://example.com/db.json")]), "db.json": self.DB})
        self.assertEqual(found.unread, [("main.json", "a linked template is not followed")])

    def test_templates_that_link_each_other_are_read_once(self):
        found, parts = read({"a.json": template([linked("b.json"), res("Microsoft.Web/sites", "one")]),
                             "b.json": template([linked("a.json"), res("Microsoft.Web/sites", "two")])})
        self.assertEqual(sorted(k for k, _ in parts), ["one", "two"])


HEAD = "AWSTemplateFormatVersion: 2010-09-09\nResources:\n"


def stacks(**files):
    with repo(**{f"{n}.yaml": t for n, t in files.items()}) as d:
        found, _ = cloudformation(Path(d), sorted(f"{n}.yaml" for n in files))
    return sorted((l.source, l.target, l.rule) for l in found.links)


class Imports(unittest.TestCase):
    DATA = HEAD + "  Orders: {Type: AWS::DynamoDB::Table}\nOutputs:\n  T: {Value: !Ref Orders, Export: {Name: shop-orders}}\n"
    APP = HEAD + "  Handler:\n    Type: AWS::Lambda::Function\n    Properties: {Environment: {Variables: {T: !ImportValue shop-orders}}}\n"
    LONG = HEAD + "  Handler:\n    Type: AWS::Lambda::Function\n    Properties: {Environment: {Variables: {T: {Fn::ImportValue: shop-orders}}}}\n"

    def test_what_a_stack_imports_reaches_what_another_exports(self):
        for app in (self.APP, self.LONG):
            self.assertEqual(stacks(app=app, data=self.DATA), [("handler", "orders", "cloudformation reference")])

    def test_a_name_two_stacks_export_reaches_neither(self):
        self.assertEqual(stacks(app=self.APP, data=self.DATA, other=self.DATA), [])


class Permissions(unittest.TestCase):
    def links(self, statement, joined=False):
        policy = f"{{PolicyDocument: {{Statement: [{statement}]}}}}"
        role = "  Role: {Type: AWS::IAM::Role}\n" if joined else \
               f"  Role: {{Type: AWS::IAM::Role, Properties: {{Policies: [{policy}]}}}}\n"
        extra = f"  Grant: {{Type: AWS::IAM::Policy, Properties: {{Roles: [!Ref Role], PolicyDocument: {{Statement: [{statement}]}}}}}}\n" if joined else ""
        return stacks(app=HEAD + "  Orders: {Type: AWS::DynamoDB::Table}\n" + role + extra +
                      "  Handler: {Type: AWS::Lambda::Function, Properties: {Role: !GetAtt [Role, Arn]}}\n")

    def test_a_function_reaches_what_its_role_may_access(self):
        allow = "{Effect: Allow, Action: 'dynamodb:*', Resource: [!GetAtt [Orders, Arn], !Sub '${Orders.Arn}/index/*']}"
        for joined in (False, True):
            self.assertEqual(self.links(allow, joined), [("handler", "orders", "cloudformation permission")], joined)

    def test_what_is_denied_or_granted_on_everything_links_nothing(self):
        self.assertEqual(self.links("{Effect: Deny, Action: '*', Resource: !GetAtt [Orders, Arn]}"), [])
        self.assertEqual(self.links("{Effect: Allow, Action: '*', Resource: '*'}"), [])


if __name__ == "__main__":
    unittest.main()
