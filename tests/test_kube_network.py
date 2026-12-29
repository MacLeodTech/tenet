"""tenet compare --kubernetes: access that NetworkPolicies allow and the design does not have, and hostPort."""
import unittest

from test_kube import connect, inventory, node, service, workload
import drift
import kube

ANY = {}   # a selector that matches everything


def app(name):
    return {"matchLabels": {"app": name}}


def policy(to, ingress=None, egress=None, namespace=None, types=None):
    spec = {"podSelector": app(to) if isinstance(to, str) else to}
    if ingress is not None: spec["ingress"] = ingress
    if egress is not None: spec["egress"] = egress
    if types: spec["policyTypes"] = types
    meta = {"name": f"p-{to if isinstance(to, str) else 'all'}", **({"namespace": namespace} if namespace else {})}
    return {"apiVersion": "networking.k8s.io/v1", "kind": "NetworkPolicy", "metadata": meta, "spec": spec}


def frm(*names, **other):
    return {"from": [{"podSelector": app(n)} for n in names] or [other]}


def run(objects, parts=("web", "api", "db"), *connects):
    arch = {"nodes": [node(p) for p in parts], "relationships": [connect(a, b) for a, b in connects]}
    return kube.compare(arch, inventory(*objects), set(), {"service"})


def paths(objects, *connects, **kwargs):
    return [m for kind, _, m in run(objects, kwargs.get("parts", ("web", "api", "db")), *connects) if kind == "path"]


def notes(objects, parts=("web", "api", "db")):
    return [m for kind, _, m in run(objects, parts) if kind == "skipped"]


THREE = [workload("web"), workload("api"), workload("db")]


def admit(*given, allowed=None, actor=False, rules=None):
    """(path messages, notes) for one api part whose policy admits `given` peers (or `rules`)."""
    arch = {"nodes": [node("web"), node("api")], "relationships": []}
    if allowed is not None: arch["nodes"][1]["metadata"] = [{"runtime": {"allowed-sources": allowed}}]
    objects = [workload("web"), workload("api"), policy("api", rules or [{"from": list(given)}]), policy("web", [])]
    found = kube.compare(arch, inventory(*objects), {"api"} if actor else set(), {"service"})
    return tuple([m for kind, _, m in found if kind == k] for k in ("path", "skipped"))


def block(cidr, *but):
    return {"ipBlock": {"cidr": cidr, **({"except": list(but)} if but else {})}}


WEB = {"podSelector": app("web")}


class OpenBesideNamed(unittest.TestCase):
    """A policy that names who may call, and then lets anyone in as well."""

    def test_any_pod_beside_a_named_source(self):
        for extra in ({"podSelector": ANY}, {"namespaceSelector": ANY}, block("0.0.0.0/0")):
            with self.subTest(extra):
                found = admit(block("10.40.1.0/24"), extra, allowed=["10.40.1.0/24", "0.0.0.0/32"])[0]
                self.assertEqual(len(found), 1, found)
                self.assertIn("'api' names who may call it, and NetworkPolicy p-api also lets", found[0])

    def test_a_rule_with_no_sources_beside_a_named_one(self):
        found = admit(rules=[{"from": [block("10.40.1.0/24")]}, {}])[0]
        self.assertEqual(len(found), 1, found)

    def test_another_port_left_open_is_a_note(self):
        rules = [{"from": [block("10.40.1.0/24")], "ports": [{"port": 8443}]}, {"ports": [{"port": 9090}]}]
        self.assertEqual(admit(rules=rules)[0], [])

    def test_the_same_port_left_open_is_not(self):
        rules = [{"from": [block("10.40.1.0/24")], "ports": [{"port": 8443}]}, {"ports": [{"port": 8443}]}]
        self.assertEqual(len(admit(rules=rules)[0]), 1)

    def test_a_port_by_name_may_be_the_one_by_number(self):
        for named, opened in (("https", 8443), (8443, "https"), ("https", "metrics")):
            rules = [{"from": [block("10.40.1.0/24")], "ports": [{"port": named}]}, {"ports": [{"port": opened}]}]
            with self.subTest(named=named, opened=opened):
                self.assertEqual(len(admit(rules=rules)[0]), 1)

    def test_another_port_left_open_counts_where_sources_are_listed(self):
        rules = [{"from": [block("10.40.1.0/24")], "ports": [{"port": 9090}]}, {"ports": [{"port": 8443}]}]
        self.assertEqual(len(admit(rules=rules, allowed=["10.40.1.0/24"])[0]), 1)

    def test_its_own_namespace_is_said_to_be_that(self):
        found = admit(block("10.40.1.0/24"), {"podSelector": ANY})[0]
        self.assertIn("lets any pod in its namespace in", found[0])
        self.assertIn("lets any pod or address in", admit(block("10.40.1.0/24"), {"namespaceSelector": ANY})[0][0])

    def test_every_way_of_writing_every_address(self):
        self.assertEqual(len(admit(block("10.40.1.0/24"), block("10.0.0.0/0"))[0]), 1)

    def test_a_part_actors_connect_to_may_be_open(self):
        self.assertEqual(admit(block("10.40.1.0/24"), {"podSelector": ANY}, actor=True)[0], [])


class AllowedSources(unittest.TestCase):
    ONE = ["10.40.1.0/24"]

    def test_a_range_the_design_lists(self):
        for given in ("10.40.1.0/24", "10.40.1.7/32"):
            self.assertEqual(admit(block(given), allowed=self.ONE), ([], admit(block(given), allowed=self.ONE)[1]))
            self.assertNotIn("allowed-sources", " ".join(admit(block(given), allowed=self.ONE)[1]))

    def test_a_wider_or_other_range(self):
        for given in ("10.40.0.0/16", "10.41.1.0/24", "fd00::/8"):
            with self.subTest(given):
                found = admit(block(given), allowed=self.ONE)[0]
                self.assertEqual(len(found), 1, found)
                self.assertIn(f"'api' admits {given} (NetworkPolicy p-api)", found[0])

    def test_what_is_excepted_is_not_admitted(self):
        self.assertEqual(admit(block("10.40.0.0/23", "10.40.0.0/24"), allowed=self.ONE)[0], [])

    def test_two_listed_halves_cover_the_whole(self):
        self.assertEqual(admit(block("10.40.1.0/24"), allowed=["10.40.1.0/25", "10.40.1.128/25", "fd00::/8"])[0], [])

    def test_a_policy_that_is_not_read_is_no_excuse_for_silence(self):
        arch = {"nodes": [node("api", allowed_sources=self.ONE)], "relationships": []}
        cilium = {"apiVersion": "cilium.io/v2", "kind": "CiliumNetworkPolicy", "metadata": {"name": "c"}, "spec": {}}
        found = kube.compare(arch, inventory(workload("api"), cilium), set(), {"service"})
        self.assertIn("lists the sources it allows", " ".join(m for k, _, m in found if k == "skipped"))

    def test_the_list_of_what_holds_the_part(self):
        arch = {"nodes": [node("api"), node("claims", "system")], "relationships": [
            {"unique-id": "c", "relationship-type": {"composed-of": {"container": "claims", "nodes": ["api"]}}}]}
        arch["nodes"][1]["metadata"] = [{"runtime": {"allowed-sources": self.ONE}}]
        objects = [workload("api"), policy("api", [{"from": [block("10.0.0.0/8")]}])]
        found = kube.compare(arch, inventory(*objects), set(), {"service"})
        self.assertIn("'api' admits 10.0.0.0/8", " ".join(m for k, _, m in found if k == "path"))

    def test_a_part_that_lists_none_is_noted(self):
        found, noted = admit(block("10.40.0.0/16"))
        self.assertEqual(found, [])
        self.assertIn("no runtime.allowed-sources", " ".join(noted))
        self.assertIn("api (10.40.0.0/16)", " ".join(noted))

    def test_a_list_that_cannot_be_read_fails(self):
        for given in (["10.40.1.0/99"], "everyone", [None]):
            with self.subTest(given=given):
                self.assertTrue(admit(block("10.40.1.0/24"), allowed=given)[0])

    def test_a_part_actors_connect_to_admits_who_it_likes(self):
        self.assertEqual(admit(block("10.0.0.0/8"), allowed=self.ONE, actor=True)[0], [])


class OtherComparisons(unittest.TestCase):
    def test_allowed_sources_is_not_looked_for_in_a_plan(self):
        part = node("api", terraform_address="azurerm_user_assigned_identity.api", allowed_sources=["10.0.0.0/24"])
        inventory_ = {"azurerm_user_assigned_identity.api": {
            "address": "azurerm_user_assigned_identity.api", "type": "azurerm_user_assigned_identity",
            "mode": "managed", "values": {}, "sensitive": {}}}
        found = drift.check({"nodes": [part], "relationships": []}, inventory_, "terraform", plan={})
        self.assertNotIn("allowed-sources", " ".join(f["message"] for f in found))


class Policies(unittest.TestCase):
    def test_a_rule_naming_a_part_the_design_does_not_connect(self):
        found = paths([*THREE, policy("db", [frm("web")])])
        self.assertEqual(len(found), 1, found)
        self.assertIn("'web' can reach 'db'", found[0])
        self.assertIn("p-db", found[0])

    def test_a_connection_in_the_design_allows_it(self):
        self.assertEqual(paths([*THREE, policy("db", [frm("api")])], ("api", "db")), [])

    def test_direction_counts(self):
        found = paths([*THREE, policy("db", [frm("api")])], ("db", "api"))
        self.assertEqual(len(found), 1, found)

    def test_an_egress_rule_naming_a_part(self):
        found = paths([*THREE, policy("web", egress=[{"to": [{"podSelector": app("db")}]}])])
        self.assertEqual(len(found), 1, found)
        self.assertIn("'web' can reach 'db'", found[0])

    def test_the_sources_egress_policy_can_block_it(self):
        objects = [*THREE, policy("db", [frm("web")]),
                   policy("web", egress=[{"to": [{"podSelector": app("api")}]}], types=["Egress"])]
        self.assertEqual(paths(objects, ("web", "api")), [])

    def test_the_destinations_ingress_policy_can_block_it(self):
        objects = [*THREE, policy("web", egress=[{"to": [{"podSelector": app("db")}]}]),
                   policy("db", [frm("api")])]
        self.assertEqual(paths(objects, ("api", "db")), [])

    def test_open_to_any_pod_is_a_note_not_a_failure(self):
        for rule in ({}, {"from": [{"namespaceSelector": ANY}]}, {"from": [{"podSelector": ANY}]}):
            with self.subTest(rule):
                objects = [*THREE, policy("db", [rule]), policy("api", []), policy("web", [])]
                self.assertEqual(paths(objects), [])
                said = [n for n in notes(objects) if "any pod" in n]
                self.assertEqual(len(said), 1, notes(objects))
                self.assertIn("db", said[0])
                self.assertNotIn("api", said[0])

    def test_a_part_with_no_policy_is_named_in_the_note(self):
        said = [n for n in notes([*THREE, policy("db", [])]) if "any pod" in n]
        self.assertIn("web, api", said[0])
        self.assertNotIn("db", said[0])

    def test_another_namespace(self):
        objects = [workload("web", namespace="front"), workload("db", namespace="data"),
                   {"apiVersion": "v1", "kind": "Namespace", "metadata": {"name": "front", "labels": {"tier": "f"}}}]
        by_label = {"from": [{"namespaceSelector": {"matchLabels": {"tier": "f"}}}]}
        by_name = {"from": [{"namespaceSelector": {"matchLabels": {"kubernetes.io/metadata.name": "front"}}}]}
        other = {"from": [{"namespaceSelector": {"matchLabels": {"tier": "other"}}}]}
        same_only = frm("web")   # a podSelector alone means the policy's own namespace
        for rule, count in ((by_label, 1), (by_name, 1), (other, 0), (same_only, 0)):
            with self.subTest(rule):
                found = paths([*objects, policy("db", [rule], namespace="data")], parts=("web", "db"))
                self.assertEqual(len(found), count, found)

    def test_match_expressions(self):
        rule = {"from": [{"podSelector": {"matchExpressions": [{"key": "app", "operator": "NotIn",
                                                               "values": ["api"]}]}}]}
        found = paths([*THREE, policy("db", [rule])])
        self.assertEqual(len(found), 1, found)
        self.assertIn("'web'", found[0])

    def test_a_namespace_whose_labels_are_not_in_the_files(self):
        objects = [workload("web", namespace="front"), workload("db", namespace="data"),
                   policy("db", [{"from": [{"namespaceSelector": {"matchLabels": {"tier": "f"}}}]}], namespace="data")]
        self.assertEqual(paths(objects, parts=("web", "db")), [])
        self.assertTrue(any("could not be told" in n for n in notes(objects, ("web", "db"))))

    def test_policies_of_a_network_plugin_are_said_not_to_be_read(self):
        other = {"apiVersion": "cilium.io/v2", "kind": "CiliumNetworkPolicy", "metadata": {"name": "c"}, "spec": {}}
        self.assertTrue(any("CiliumNetworkPolicy c" in n for n in notes([*THREE, other])))


class Undecided(unittest.TestCase):
    def test_one_side_that_cannot_be_told_is_not_a_failure(self):
        block = [{"ipBlock": {"cidr": "203.0.113.0/24"}}]
        for name, objects in {
                "ingress": [policy("db", [{"from": block}]), policy("web", egress=[{"to": [{"podSelector": app("db")}]}])],
                "egress": [policy("web", egress=[{"to": block}], types=["Egress"]), policy("db", [frm("web")])]}.items():
            with self.subTest(name):
                self.assertEqual(paths([*THREE, *objects]), [])
                self.assertTrue(any("'web' reach 'db'" in n for n in notes([*THREE, *objects])))

    def test_an_empty_egress_list_is_not_an_egress_policy(self):
        for egress in ([], None):
            with self.subTest(egress):
                none = {"apiVersion": "networking.k8s.io/v1", "kind": "NetworkPolicy", "metadata": {"name": "e"},
                        "spec": {"podSelector": app("web"), "egress": egress}}
                self.assertEqual(len(paths([*THREE, none, policy("db", [frm("web")])])), 1)

    def test_a_bare_pod_selector_is_one_namespace_even_when_the_policy_writes_none(self):
        objects = [workload("web", namespace="front"), workload("db", namespace="data"), policy("db", [frm("web")])]
        self.assertEqual(paths(objects, parts=("web", "db")), [])

    def test_a_policy_that_applies_only_if_a_namespace_is_guessed_does_not_hide_access(self):
        deny = policy(ANY, egress=[], namespace="monitoring", types=["Egress"])
        objects = [*THREE, policy("db", [frm("web")]), deny]
        self.assertEqual(paths(objects), [])
        self.assertTrue(any("'web' reach 'db'" in n for n in notes(objects)))

    def test_policies_do_not_hold_a_pod_on_the_nodes_network(self):
        objects = [workload("web"), workload("db", hostNetwork=True), policy("db", [])]
        self.assertTrue(any("any pod" in n and "db" in n for n in notes(objects, ("web", "db"))))

    def test_a_namespace_that_is_not_text(self):
        odd = workload("web", namespace=["a"])
        run([odd, workload("db"), policy("db", [{"from": [{"namespaceSelector": app("x")}]}])], ("web", "db"))


class HostPort(unittest.TestCase):
    def test_a_host_port_is_a_way_in(self):
        container = {"name": "c", "image": "x", "ports": [{"containerPort": 80, "hostPort": 8080}]}
        found = paths([workload("web", containers=[container])], parts=("web",))
        self.assertEqual(len(found), 1, found)
        self.assertIn("hostPort 8080", found[0])

    def test_one_bound_to_the_node_alone_is_not(self):
        container = {"name": "c", "image": "x", "ports": [{"containerPort": 80, "hostPort": 8080, "hostIP": "127.0.0.1"}]}
        self.assertEqual(paths([workload("web", containers=[container])], parts=("web",)), [])


if __name__ == "__main__":
    unittest.main()
