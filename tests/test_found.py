"""Tests for tools/found.py. Run from the repository root: python3 -m unittest tests.test_found"""
import sys, unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent.parent / "tools"))
import drift, found   # noqa: E402

SUBNET = "azurerm_subnet.app"
APP, DB = "azurerm_linux_web_app.api", "azurerm_postgresql_flexible_server.db"


def res(address, sensitive=None, **values):
    kind = address.split(".")[0]
    return {"address": address, "type": kind, "mode": "managed", "values": values, "sensitive_values": sensitive or {}}


def refs(address, **expressions):
    return {"address": address.split("[")[0], "mode": "managed", "type": address.split(".")[0],
            "name": address.split(".")[1].split("[")[0], "expressions": expressions}


def ref(address):
    return {"references": [f"{address}.id", address]}


def part(nid, terraform=None, type_="service", **runtime):
    node = {"unique-id": nid, "node-type": type_, "name": nid}
    if terraform: runtime["terraform-address"] = terraform
    if runtime: node["metadata"] = [{"runtime": runtime}]
    return node


def run(nodes, *resources, config=()):
    plan = {"planned_values": {"root_module": {"resources": list(resources)}},
            "configuration": {"root_module": {"resources": list(config)}}}
    inventory = {r["address"]: {"type": r["type"], "mode": r["mode"], "values": r["values"],
                                "sensitive": r["sensitive_values"]} for r in resources}
    return found.found({"nodes": nodes, "relationships": []}, plan, inventory)


subnet = res(SUBNET, address_prefixes=["10.30.2.0/24"])


def endpoint(**connection):
    return res("azurerm_private_endpoint.db", private_service_connection=[connection])


ENDPOINT = refs("azurerm_private_endpoint.db", subnet_id=ref(SUBNET),
                private_service_connection=[{"private_connection_resource_id": ref(DB)}])


class Address(unittest.TestCase):
    def test_private_endpoint_ip(self):
        got = run([part("db", DB)], res(DB, fqdn="db.example.invalid"), endpoint(private_ip_address="10.30.3.4"),
                  subnet, config=[ENDPOINT])
        self.assertEqual(got["parts"], {"db": {"address": ["10.30.3.4"], "address-source": "azurerm_private_endpoint.db"}})
        self.assertEqual(got["unfilled"], [])

    def test_private_endpoint_subnet_when_ip_unknown(self):
        got = run([part("db", DB)], res(DB), endpoint(), subnet, config=[ENDPOINT])
        self.assertEqual(got["parts"]["db"], {"address": ["10.30.2.0/24"], "address-source": f"subnet {SUBNET}"})

    def test_delegated_subnet(self):
        got = run([part("db", DB)], res(DB), subnet, config=[refs(DB, delegated_subnet_id=ref(SUBNET))])
        self.assertEqual(got["parts"]["db"]["address"], ["10.30.2.0/24"])

    def test_host_name_last(self):
        got = run([part("api", APP)], res(APP, default_hostname="api.example.invalid"))
        self.assertEqual(got["parts"]["api"], {"address": ["api.example.invalid"], "address-source": APP})

    def test_several_instances_give_every_address(self):
        vm = "azurerm_network_interface.vm"
        got = run([part("api", vm)], res(f"{vm}[0]", ip_configuration=[{"private_ip_address": "10.0.0.4"}]),
                  res(f"{vm}[1]", ip_configuration=[{"private_ip_address": "10.0.0.5"}]))
        self.assertEqual(got["parts"]["api"]["address"], ["10.0.0.4", "10.0.0.5"])

    def test_one_instance_unknown_fills_nothing(self):
        vm = "azurerm_network_interface.vm"
        got = run([part("api", vm)], res(f"{vm}[0]", ip_configuration=[{"private_ip_address": "10.0.0.4"}]),
                  res(f"{vm}[1]", ip_configuration=[{}]))
        self.assertEqual(got["parts"], {})

    def test_unknown_value_is_unfilled_with_why(self):
        got = run([part("api", APP)], res(APP))
        self.assertEqual(got["parts"], {})
        self.assertEqual(got["unfilled"], [{"part": "api", "value": "address", "why": "the plan states no address for it"}])

    def test_sensitive_value_is_not_read(self):
        got = run([part("api", APP)], res(APP, {"default_hostname": True}, default_hostname="secret.example.invalid"))
        self.assertEqual(got["parts"], {})
        self.assertNotIn("secret", str(got))

    def test_part_without_terraform_address_is_unfilled(self):
        got = run([part("api"), part("shop", external=True), part("customer", type_="actor")])
        self.assertEqual(got["unfilled"], [{"part": "api", "value": "address", "why": "it has no runtime.terraform-address"}])

    def test_address_not_in_the_plan_is_unfilled(self):
        got = run([part("api", APP)], subnet)
        self.assertIn("not in the plan", got["unfilled"][0]["why"])

    def test_existing_subnet_by_id_is_unfilled(self):
        got = run([part("db", DB)], res(DB, delegated_subnet_id="/subscriptions/x/subnets/y"))
        self.assertEqual(got["parts"], {})

    def test_endpoint_that_may_be_the_parts_keeps_the_host_name_out(self):
        got = run([part("db", DB)], res(DB, fqdn="db.example.invalid"), endpoint(), subnet,
                  config=[refs("azurerm_private_endpoint.db", private_service_connection=[
                      {"private_connection_resource_id": {"references": ["var.target"]}}])])
        self.assertEqual(got["parts"], {})


NIC = "azurerm_network_interface.vm"
AKS, POOL = "azurerm_kubernetes_cluster.main", "azurerm_kubernetes_cluster_node_pool.jobs"


def nic(**ip):
    return res(NIC, ip_configuration=[ip])


class SendsFrom(unittest.TestCase):
    def test_static_nic_ip(self):
        got = run([part("api", NIC)], nic(private_ip_address="10.0.0.4", private_ip_address_allocation="Static"))
        self.assertEqual(got["parts"]["api"]["sends-from"], ["10.0.0.4"])
        self.assertEqual(got["parts"]["api"]["sends-from-source"], NIC)

    def test_dynamic_nic_sends_from_its_subnet(self):
        got = run([part("api", NIC)], nic(private_ip_address_allocation="Dynamic"), subnet,
                  config=[refs(NIC, ip_configuration=[{"subnet_id": ref(SUBNET)}])])
        self.assertEqual(got["parts"]["api"]["sends-from"], ["10.30.2.0/24"])
        self.assertEqual(got["parts"]["api"]["address"], ["10.30.2.0/24"])

    def test_app_sends_from_its_subnet_and_is_reached_at_its_endpoint(self):
        out = res("azurerm_subnet.out", address_prefixes=["10.30.8.0/24"])
        endpoint_ = res("azurerm_private_endpoint.api", private_service_connection=[{"private_ip_address": "10.30.3.9"}])
        got = run([part("api", APP)], res(APP), endpoint_, out, config=[
            refs(APP, virtual_network_subnet_id=ref("azurerm_subnet.out")),
            refs("azurerm_private_endpoint.api", private_service_connection=[{"private_connection_resource_id": ref(APP)}])])
        self.assertEqual(got["parts"]["api"], {"address": ["10.30.3.9"], "address-source": "azurerm_private_endpoint.api",
                                              "sends-from": ["10.30.8.0/24"], "sends-from-source": "subnet azurerm_subnet.out"})

    def aks(self, pool_refs):
        one = res("azurerm_subnet.one", address_prefixes=["10.1.0.0/24"])
        two = res("azurerm_subnet.two", address_prefixes=["10.2.0.0/24"])
        return run([part("api", AKS)], res(AKS, default_node_pool=[{}]), res(POOL), one, two, config=[
            refs(AKS, default_node_pool=[{"vnet_subnet_id": ref("azurerm_subnet.one")}]),
            refs(POOL, kubernetes_cluster_id=ref(AKS), vnet_subnet_id=pool_refs)])

    def test_aks_every_pool_subnet(self):
        got = self.aks(ref("azurerm_subnet.two"))
        self.assertEqual(got["parts"]["api"]["sends-from"], ["10.1.0.0/24", "10.2.0.0/24"])

    def test_one_unresolved_pool_leaves_it_unfilled(self):
        got = self.aks({"references": ["var.subnet"]})
        self.assertNotIn("sends-from", got["parts"].get("api", {}))
        self.assertIn({"part": "api", "value": "sends-from", "why": "the subnet it sends from cannot be told"}, got["unfilled"])


class Ports(unittest.TestCase):
    def test_database_port(self):
        aws = "aws_db_instance.db"
        got = run([part("db", aws)], res(aws, port=5432))
        self.assertEqual((got["parts"]["db"]["port"], got["parts"]["db"]["port-source"]), ([5432], aws))

    def test_load_balancer_front_ports(self):
        lb = "azurerm_lb.front"
        rules = [res(f"azurerm_lb_rule.r{n}", frontend_port=n, backend_port=8080, protocol="Tcp") for n in (443, 80)]
        got = run([part("api", lb)], res(lb), *rules,
                  config=[refs(r["address"], loadbalancer_id=ref(lb)) for r in rules])
        self.assertEqual(got["parts"]["api"]["port"], [80, 443])

    def test_gateway_front_ports(self):
        gw = "azurerm_application_gateway.edge"
        got = run([part("api", gw)], res(gw, frontend_port=[{"name": "https", "port": 443}]))
        self.assertEqual(got["parts"]["api"]["port"], [443])

    def test_target_port_is_not_read(self):
        app = "azurerm_container_app.api"
        got = run([part("api", app)], res(app, ingress=[{"target_port": 8080}]))
        self.assertNotIn("port", got["parts"].get("api", {}))


def app_endpoint(target=None, ip="10.30.3.4", name="azurerm_private_endpoint.api"):
    return res(name, private_service_connection=[{"private_ip_address": ip,
                                                  **({"private_connection_resource_id": target} if target else {})}])


def why(got, value):
    return [u["why"] for u in got["unfilled"] if u["value"] == value]


class NeverAnotherResources(unittest.TestCase):
    """The final review's findings: nothing that is not the part's own, and nothing partial."""
    two = [res("azurerm_subnet.prod", address_prefixes=["10.1.0.0/24"]), res("azurerm_subnet.dev", address_prefixes=["10.9.0.0/24"])]
    either = {"references": ["terraform.workspace", "azurerm_subnet.prod.id", "azurerm_subnet.prod",
                             "azurerm_subnet.dev.id", "azurerm_subnet.dev"]}

    def test_one_argument_naming_two_subnets_is_not_told(self):
        got = run([part("api", APP)], res(APP), *self.two, config=[refs(APP, virtual_network_subnet_id=self.either)])
        self.assertNotIn("sends-from", got["parts"].get("api", {}))

    def test_one_endpoint_naming_two_apps_is_neither_ones(self):
        other = "azurerm_linux_web_app.other"
        got = run([part("api", APP)], res(APP, default_hostname="api.example.invalid"), res(other), app_endpoint(),
                  config=[refs("azurerm_private_endpoint.api", private_service_connection=[{"private_connection_resource_id":
                      {"references": [f"{APP}.id", APP, f"{other}.id", other]}}])])
        self.assertEqual(got["parts"], {})

    def test_an_endpoint_target_matches_without_case(self):
        got = run([part("api", APP)], res(APP, id="/subscriptions/x/Sites/api", default_hostname="api.example.invalid"),
                  app_endpoint("/SUBSCRIPTIONS/x/sites/API"))
        self.assertEqual(got["parts"]["api"]["address"], ["10.30.3.4"])

    def test_a_second_resource_with_the_apps_id_does_not_take_its_endpoint(self):
        twin = res("azurerm_app_service_source_control.api", id="/sites/api")
        got = run([part("api", APP)], res(APP, id="/sites/api", default_hostname="api.example.invalid"), twin,
                  app_endpoint("/sites/api"))
        self.assertEqual(got["parts"]["api"]["address"], ["10.30.3.4"])

    def test_an_unmatched_endpoint_target_keeps_the_host_name_out(self):
        got = run([part("api", APP)], res(APP, default_hostname="api.example.invalid"), app_endpoint("/sites/elsewhere"))
        self.assertEqual(got["parts"], {})

    def test_an_endpoint_with_no_connection_keeps_the_host_name_out(self):
        got = run([part("api", APP)], res(APP, default_hostname="api.example.invalid"), res("azurerm_private_endpoint.api"))
        self.assertEqual(got["parts"], {})

    def test_a_subnet_association_does_not_hide_the_subnet(self):
        join = res("azurerm_subnet_network_security_group_association.app", id="/subnets/app")
        got = run([part("db", DB)], res(DB, delegated_subnet_id="/subnets/app"),
                  res(SUBNET, id="/subnets/app", address_prefixes=["10.30.2.0/24"]), join)
        self.assertEqual(got["parts"]["db"]["address"], ["10.30.2.0/24"])

    def test_one_of_several_resources_missing_fills_nothing(self):
        got = run([part("api", [f"{NIC}", "azurerm_network_interface.gone"])], nic(private_ip_address="10.0.0.4"))
        self.assertEqual(got["parts"], {})
        self.assertIn("azurerm_network_interface.gone is not in the plan", why(got, "address")[0])

    def test_a_machine_with_an_interface_outside_the_plan_fills_nothing(self):
        vm = "azurerm_linux_virtual_machine.api"
        got = run([part("api", vm)], res(vm, network_interface_ids=["/nic/here", "/nic/elsewhere"]),
                  res(NIC, id="/nic/here", ip_configuration=[{"private_ip_address": "10.0.0.4",
                                                             "private_ip_address_allocation": "Static"}]))
        self.assertEqual(got["parts"], {})
        self.assertTrue(why(got, "sends-from"))

    def test_an_endpoint_that_may_also_be_the_parts_fills_nothing(self):
        got = run([part("db", DB)], res(DB), endpoint(private_ip_address="10.30.3.4"),
                  app_endpoint(name="azurerm_private_endpoint.other"), subnet,
                  config=[ENDPOINT, refs("azurerm_private_endpoint.other",
                                         private_service_connection=[{"private_connection_resource_id": {"references": ["var.t"]}}])])
        self.assertEqual(got["parts"], {})

    def test_count_index_does_not_pick_a_subnet(self):
        vm = "azurerm_network_interface.vm"
        nets = [res(f"azurerm_subnet.s[{n}]", address_prefixes=[f"10.{n}.0.0/24"]) for n in (0, 1)]
        config = refs(vm, ip_configuration=[{"subnet_id": {"references": ["azurerm_subnet.s", "count.index"]}}])
        got = run([part("api", vm)], res(f"{vm}[0]", ip_configuration=[{}]), *nets, config=[config])
        self.assertEqual(got["parts"], {})

    def test_instances_of_which_only_some_send_from_a_known_place_say_so(self):
        got = run([part("api", NIC)], res(f"{NIC}[0]", ip_configuration=[{"private_ip_address": "10.0.0.4",
                  "private_ip_address_allocation": "Static"}]), res(f"{NIC}[1]", ip_configuration=[{}]))
        self.assertNotIn("sends-from", got["parts"].get("api", {}))
        self.assertTrue(why(got, "sends-from"))


GATEWAY = "azurerm_application_gateway.edge"


def gateway(*frontends):
    return res(GATEWAY, frontend_ip_configuration=list(frontends), gateway_ip_configuration=[{}])


class Entry(unittest.TestCase):
    def test_a_public_gateway_is_not_reached_at_its_own_subnet(self):
        got = run([part("waf", GATEWAY)], gateway({"public_ip_address_id": "/ip/one"}), subnet,
                  config=[refs(GATEWAY, gateway_ip_configuration=[{"subnet_id": ref(SUBNET)}],
                               frontend_ip_configuration=[{"public_ip_address_id": {"references": ["azurerm_public_ip.a.id"]}}])])
        self.assertEqual(got["parts"], {})

    def test_a_private_gateway_with_an_unknown_frontend_gives_the_frontend_subnets(self):
        got = run([part("waf", GATEWAY)], gateway({"private_ip_address": "10.30.2.9"}, {}), subnet,
                  config=[refs(GATEWAY, frontend_ip_configuration=[{"subnet_id": ref(SUBNET)}, {"subnet_id": ref(SUBNET)}])])
        self.assertEqual(got["parts"]["waf"]["address"], ["10.30.2.0/24"])

    def test_a_clusters_api_server_is_not_the_parts_address(self):
        got = run([part("api", AKS)], res(AKS, fqdn="cluster.example.invalid"))
        self.assertNotIn("address", got["parts"].get("api", {}))

    def test_a_udp_balancer_port_is_udp_and_all_is_left_unfilled(self):
        lb, rule = "azurerm_lb.front", "azurerm_lb_rule.dns"
        for protocol, expected in (("Udp", ["53/udp"]), ("All", None)):
            got = run([part("api", lb)], res(lb), res(rule, frontend_port=53, protocol=protocol),
                      config=[refs(rule, loadbalancer_id=ref(lb))])
            self.assertEqual(got["parts"].get("api", {}).get("port"), expected)


class SaysWhy(unittest.TestCase):
    def calls(self, nodes, *resources):
        plan = {"planned_values": {"root_module": {"resources": list(resources)}}, "configuration": {"root_module": {"resources": []}}}
        inventory = {r["address"]: {"type": r["type"], "mode": r["mode"], "values": r["values"],
                                    "sensitive": r["sensitive_values"]} for r in resources}
        link = {"relationship-type": {"connects": {"source": {"node": "api"}, "destination": {"node": "db"}}}}
        return found.found({"nodes": nodes, "relationships": [link]}, plan, inventory)

    def test_a_part_that_connects_and_sends_from_nowhere_known(self):
        got = self.calls([part("api", APP)], res(APP, default_hostname="api.example.invalid"))
        self.assertEqual(why(got, "sends-from"), ["the plan states no subnet or static address it sends from"])

    def test_a_part_that_connects_to_nothing_is_not_asked_where_it_sends_from(self):
        got = self.calls([part("other", APP)], res(APP, default_hostname="api.example.invalid"))
        self.assertEqual(why(got, "sends-from"), [])

    def test_a_database_with_no_known_port(self):
        aws = "aws_db_instance.db"
        got = self.calls([part("db", aws)], res(aws))
        self.assertEqual(why(got, "port"), ["the plan states no port for it"])


if __name__ == "__main__":
    unittest.main()
