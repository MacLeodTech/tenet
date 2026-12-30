import json, sys, tempfile, unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT / "tools"))
from discover import discover, written
from discover_arm import arm
from drift import InputError

SCHEMA = "https://schema.management.azure.com/schemas/2019-04-01/deploymentTemplate.json#"


def template(resources, **more):
    return {"$schema": SCHEMA, "contentVersion": "1.0.0.0", **more, "resources": resources}


def res(type, name, **more):
    return {"type": type, "apiVersion": "2024-01-01", "name": name, **more}


def module(name, resources, **more):
    return res("Microsoft.Resources/deployments", name,
               properties={"expressionEvaluationOptions": {"scope": "inner"}, "mode": "Incremental",
                           "template": template(resources)}, **more)


def folder(**files):
    """A temporary folder holding these files; `__` in a name is `/`, `_json` the ending."""
    directory = tempfile.TemporaryDirectory()
    for name, content in files.items():
        path = Path(directory.name) / name.replace("__", "/").replace("_json", ".json").replace("_bicep", ".bicep")
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(content if isinstance(content, str) else json.dumps(content, indent=2))
    return directory


def read(content):
    with folder(main_json=content) as d:
        found = arm(Path(d), ["main.json"], None)
    return found, {p.key: p for p in found.parts}


def pairs(found):
    return {(l.source, l.target) for l in found.links}


class Arm(unittest.TestCase):
    def test_compute_stores_queues_gateways_and_vaults_and_nothing_unknown(self):
        found, parts = read(template([
            res("Microsoft.Web/sites", "shop-api"),
            res("microsoft.app/containerApps", "worker"),
            res("Microsoft.DBforPostgreSQL/flexibleServers", "shop-db"),
            res("Microsoft.ServiceBus/namespaces", "orders"),
            res("Microsoft.ApiManagement/service", "front"),
            res("Microsoft.KeyVault/vaults", "keys"),
            res("Microsoft.Web/serverfarms", "plan"),
            res("Microsoft.Authorization/roleAssignments", "role")]))
        self.assertEqual({k: p.type for k, p in parts.items()},
                         {"shop-api": "service", "worker": "service", "shop-db": "database", "orders": "database",
                          "front": "service", "keys": "database"})
        self.assertEqual(parts["shop-db"].family, "postgres")
        self.assertEqual((parts["shop-api"].hosts, parts["shop-api"].certainty, parts["shop-api"].file),
                         ({"shop-api"}, "fact", "main.json"))
        self.assertEqual(found.links, [])

    def test_a_part_says_the_line_its_type_is_on(self):
        text = """// made up
{
  "$schema": "%s",
  "resources": [
    /* the API */
    {
      "type": "Microsoft.Web/sites",
      "name": "[
        parameters('apiName')
      ]"
    }
  ]
}
""" % SCHEMA
        _, parts = read(text)
        self.assertEqual((parts["api"].line, parts["api"].hosts), (7, set()))

    def test_a_name_that_is_an_expression_is_not_evaluated(self):
        _, parts = read(template([
            res("Microsoft.Web/sites", "[parameters('apiName')]"),
            res("Microsoft.Web/sites", "[format('{0}-admin', parameters('prefix'))]"),
            res("Microsoft.Sql/servers", "[format('sql-{0}', uniqueString(resourceGroup().id))]"),
            res("Microsoft.KeyVault/vaults", "[parameters('name')]"),
            res("Microsoft.Storage/storageAccounts", "[uniqueString(resourceGroup().id)]")]))
        self.assertEqual(sorted(parts), ["admin", "api", "key-vault", "sql", "storage"])
        self.assertEqual(set().union(*(p.hosts for p in parts.values())), set())

    def test_dependencies_are_guesses(self):
        found, _ = read(template([
            res("Microsoft.Sql/servers", "[parameters('sqlName')]"),
            res("Microsoft.Sql/servers/databases", "[format('{0}/{1}', parameters('sqlName'), 'shop')]"),
            res("Microsoft.KeyVault/vaults", "keys"),
            res("Microsoft.Cache/redis", "cache"),
            res("Microsoft.Web/sites", "api", dependsOn=[
                "[resourceId('Microsoft.Sql/servers/databases', parameters('sqlName'), 'shop')]",
                "[resourceId('Microsoft.KeyVault/vaults', 'keys')]", "cache",
                "[resourceId('Microsoft.Web/serverfarms', 'plan')]"])]))
        self.assertEqual(pairs(found), {("api", "sql"), ("api", "keys"), ("api", "cache")})
        self.assertEqual({(l.certainty, l.rule) for l in found.links}, {("guess", "arm dependsOn")})

    def test_symbolic_names_existing_resources_and_their_dependencies(self):
        found, parts = read(template({
            "database": res("Microsoft.DocumentDB/databaseAccounts", "[parameters('n')]"),
            "container": res("Microsoft.DocumentDB/databaseAccounts/sqlDatabases", "[format('{0}/x', parameters('n'))]",
                             dependsOn=["database"]),
            "shared": res("Microsoft.KeyVault/vaults", "shared", existing=True),
            "apps": res("Microsoft.Web/sites", "[format('a{0}', copyIndex())]", copy={"name": "apps", "count": 2},
                        dependsOn=["container", "shared"])}, languageVersion="2.0"))
        self.assertEqual(sorted(parts), ["apps", "database"])
        self.assertEqual(pairs(found), {("apps", "database")})
        self.assertIn(("arm", "", "apps"), parts["apps"].ids)

    def test_modules_are_read_and_remembered(self):
        found, parts = read(template([
            module("data", [res("Microsoft.DBforPostgreSQL/flexibleServers", "[parameters('name')]")]),
            module("web", [module("inner", [res("Microsoft.Web/sites", "[parameters('name')]")])],
                   dependsOn=["[resourceId('Microsoft.Resources/deployments', 'data')]"])]))
        self.assertEqual({k: sorted(p.ids) for k, p in parts.items()},
                         {"data": [("arm", "data", "data")], "inner": [("arm", "web/inner", "inner")]})
        self.assertEqual(pairs(found), {("inner", "data")})

    def test_a_module_of_symbolic_names(self):
        found, parts = read(template({
            "data": res("Microsoft.Resources/deployments", "[format('data-{0}', deployment().name)]",
                        properties={"template": template({"db": res("Microsoft.Sql/servers", "x")}, languageVersion="2.0")}),
            "api": res("Microsoft.Web/sites", "api", dependsOn=["data"])}, languageVersion="2.0"))
        self.assertIn(("arm", "data", "db"), parts["db"].ids)
        self.assertEqual(pairs(found), {("api", "db")})

    def test_what_has_a_condition_is_a_guess(self):
        _, parts = read(template([res("Microsoft.Web/sites", "api"),
                                  res("Microsoft.Cache/redis", "cache", condition="[parameters('useCache')]"),
                                  module("extra", [res("Microsoft.KeyVault/vaults", "keys")], condition=False)]))
        self.assertEqual({k: p.certainty for k, p in parts.items()}, {"api": "fact", "cache": "guess", "keys": "guess"})

    def test_a_linked_template_is_not_followed_and_is_said_so(self):
        found, _ = read(template([res("Microsoft.Resources/deployments", "x",
                                      properties={"templateLink": {"uri": "https://example.com/x.json"}})]))
        self.assertEqual((found.parts, found.unread), ([], [("main.json", "a linked template is not followed")]))

    def test_other_json_is_not_a_template(self):
        with folder(package_json={"resources": [res("Microsoft.Web/sites", "no")]},
                    params_json={"$schema": SCHEMA.replace("Template", "Parameters"), "parameters": {}},
                    tests__main_json=template([res("Microsoft.Web/sites", "no")]),
                    broken_json='{"$schema": "%s", "resources": [' % SCHEMA) as d:
            found = arm(Path(d), ["package.json", "params.json", "tests/main.json", "broken.json"], None)
        self.assertEqual((found.parts, found.unread),
                         ([], [("broken.json", "could not be read"), ("tests/main.json", "test folder")]))


class Loose(unittest.TestCase):
    def test_trailing_commas_are_read_as_azure_reads_them(self):
        text = """{"$schema": "https://schema.management.azure.com/schemas/2019-04-01/deploymentTemplate.json#",
  "resources": [
    {"type": "Microsoft.Web/sites", "name": "shop,]", "dependsOn": [],},
  ],
}"""
        with folder(**{"main.json": text}) as d:
            found = arm(Path(d), ["main.json"], None)
        self.assertEqual([(p.name, p.line) for p in found.parts], [("shop,]", 3)])


class Secrets(unittest.TestCase):
    def test_no_parameter_variable_or_property_is_ever_kept(self):
        secret = "postgres://admin:hunter2@hidden.example.com/db"
        main = template(
            [res("Microsoft.Web/sites", "[parameters('conn')]", properties={"siteConfig": {"url": secret}}),
             res("Microsoft.KeyVault/vaults", "keys", tags={"a": "http://tagged.example.com"})],
            parameters={"conn": {"type": "secureString", "defaultValue": secret},
                        "obj": {"type": "secureObject", "defaultValue": {"url": secret}}},
            variables={"v": "http://variable.example.com"})
        params = {"$schema": SCHEMA.replace("Template", "Parameters"), "parameters": {"conn": {"value": secret}}}
        with folder(main_json=main, main_parameters_json=params,
                    compose_json={"a": 1}, Dockerfile="FROM alpine\n") as d:
            files = ["Dockerfile", "main.json", "main_parameters.json"]
            design, items = written(discover(Path(d), files))
        said = design + json.dumps(items)
        for hidden in ("hunter2", "hidden.example", "tagged.example", "variable.example", "hidden-example"):
            self.assertNotIn(hidden, said)
        self.assertNotIn("connects", design)


class Given(unittest.TestCase):
    """--arm: the output of `az bicep build`."""

    def test_the_given_template_is_read_instead_of_the_tracked_ones(self):
        with folder(old_json=template([res("Microsoft.Web/sites", "old")]),
                    out__built_json=template([res("Microsoft.Web/sites", "new")]), infra__main_bicep="// bicep") as d:
            found = discover(Path(d), ["old.json", "infra/main.bicep"], arm_file=Path(d) / "out/built.json")
        self.assertEqual([(p.key, p.file) for p in found.parts], [("new", "built.json")])
        self.assertEqual(found.unread, [])

    def test_bicep_with_no_template_is_named_with_what_to_do(self):
        with folder(main_bicep="// bicep") as d:
            found = arm(Path(d), ["main.bicep"], None)
            self.assertIn("az bicep build", found.unread[0][1])
            with self.assertRaisesRegex(InputError, "az bicep build"):
                written(discover(Path(d), ["main.bicep"]))

    def test_a_file_that_is_no_template_stops_the_command(self):
        with folder(a_json="nonsense hunter2", b_json={"format_version": "1.0"}) as d:
            for name in ("a.json", "b.json", "missing.json"):
                with self.assertRaises(InputError) as stopped:
                    arm(Path(d), [], Path(d) / name)
                self.assertIn(name, str(stopped.exception))
                self.assertNotIn("hunter2", str(stopped.exception))


if __name__ == "__main__":
    unittest.main()
