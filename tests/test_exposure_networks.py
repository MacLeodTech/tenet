"""SEC-EXPOSE-01 on Azure and Google Cloud gateways, load balancers and virtual machines."""
import json, sys, tempfile, unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
from test_exposure import CONTROLS, app, connect, judge, node
from enforce import run

AG, LB, APIM = "azurerm_application_gateway", "azurerm_lb", "azurerm_api_management"
FD, CLASSIC = "azurerm_cdn_frontdoor_endpoint", "azurerm_frontdoor"
NIC, VM = "azurerm_network_interface", "azurerm_linux_virtual_machine"
SETS = ("azurerm_linux_virtual_machine_scale_set", "azurerm_windows_virtual_machine_scale_set",
        "azurerm_orchestrated_virtual_machine_scale_set")
RULE, GLOBAL = "google_compute_forwarding_rule", "google_compute_global_forwarding_rule"
GATEWAY, GCE = "google_api_gateway_gateway", "google_compute_instance"
TEMPLATES = ("google_compute_instance_template", "google_compute_region_instance_template")


def front(**what):
    return {"frontend_ip_configuration": [{"name": "f", **what}]}


def interface(**what):
    return {"ip_configuration": [{"name": "i", **what}]}


def scale(public):
    address = [{"name": "p"}] if public else []
    return {"network_interface": [{"ip_configuration": [{"name": "i", "public_ip_address": address}]}]}


def machine(*access, **other):
    return {"network_interface": [{"access_config": list(access), **other}]}


VAULT, BUS = "azurerm_key_vault", "azurerm_servicebus_namespace"
DENY = [{"default_action": "Deny"}]


class VaultsAndBuses(unittest.TestCase):
    def test_open(self):
        for kind, values in ((VAULT, {}), (VAULT, {"public_network_access_enabled": True}),
                             (VAULT, {"network_acls": [{"default_action": "Allow"}]}),
                             (VAULT, {"network_acls": [{"default_action": "Deny", "ip_rules": ["0.0.0.0/0"]}]}),
                             (BUS, {}), (BUS, {"network_rule_set": [{"default_action": "Allow"}]})):
            with self.subTest(kind=kind, values=values):
                self.assertIn(f"{kind}.s: reachable from the internet", judge(app("s", kind, **values))[0])

    def test_closed(self):
        for kind, values in ((VAULT, {"public_network_access_enabled": False}), (VAULT, {"network_acls": DENY}),
                             (BUS, {"public_network_access_enabled": False}), (BUS, {"network_rule_set": DENY}),
                             (BUS, {"network_rule_set": [{"public_network_access_enabled": False}]})):
            with self.subTest(kind=kind, values=values):
                self.assertEqual(judge(app("s", kind, **values)), ("", ""))

    def test_who_the_rules_let_in_is_not_verified(self):
        for rules in (["20.0.0.0/8"], None):
            values = {"network_acls": [{"default_action": "Deny", **({"ip_rules": rules} if rules else {})}]}
            unknown = {} if rules else {f"{VAULT}.s": {"network_acls": [{"ip_rules": True}]}}
            found, noted = judge(app("s", VAULT, **values), unknown=unknown)
            self.assertEqual(found, "")
            self.assertIn("who its allow rules let in is not verified", noted)

    def test_the_rule_set_kept_apart(self):
        rules = "azurerm_servicebus_namespace_network_rule_set"
        for action, expected in (("Deny", ""), ("Allow", "reachable from the internet")):
            found = judge(app("s", BUS, id="/bus/s"), (f"{rules}.s", rules, {"namespace_id": "/bus/s",
                          "default_action": action, "public_network_access_enabled": True}))[0]
            self.assertIn(expected, found) if expected else self.assertEqual(found, "")

    def test_rules_nobody_wrote_are_the_open_default(self):
        for kind, name in ((VAULT, "network_acls"), (BUS, "network_rule_set")):
            found = judge(app("s", kind), unknown={f"{kind}.s": {name: True}}, refs={f"{kind}.s": []})[0]
            self.assertIn(f"{kind}.s: reachable from the internet", found)
            self.assertNotIn("until apply", found)

    def test_not_known_until_apply(self):
        for kind, unknown in ((VAULT, {"network_acls": True}), (BUS, {"public_network_access_enabled": True})):
            self.assertIn("not known until apply", judge(app("s", kind), unknown={f"{kind}.s": unknown})[0])


class Switches(unittest.TestCase):
    OPEN = ((AG, front(public_ip_address_id="/ip")), (LB, front(public_ip_address_id="/ip")),
            (LB, front(public_ip_prefix_id="/prefix")), (APIM, {}), (APIM, {"virtual_network_type": "External"}),
            (FD, {}), (CLASSIC, {}), (NIC, interface(public_ip_address_id="/ip")),
            *((kind, scale(True)) for kind in SETS),
            (RULE, {"load_balancing_scheme": "EXTERNAL"}), (RULE, {}), (GLOBAL, {"load_balancing_scheme": "EXTERNAL_MANAGED"}),
            (GATEWAY, {}), (GCE, machine({})), (GCE, machine(ipv6_access_config=[{"network_tier": "PREMIUM"}])),
            *((kind, machine({})) for kind in TEMPLATES))
    CLOSED = ((AG, front(subnet_id="/s")), (LB, front(subnet_id="/s")), (APIM, {"virtual_network_type": "Internal"}),
              (APIM, {"public_network_access_enabled": False}), (FD, {"enabled": False}), (CLASSIC, {"load_balancer_enabled": False}), (NIC, interface()),
              *((kind, scale(False)) for kind in SETS),
              (RULE, {"load_balancing_scheme": "INTERNAL"}), (RULE, {"load_balancing_scheme": "INTERNAL_MANAGED"}),
              (GLOBAL, {"load_balancing_scheme": "INTERNAL_SELF_MANAGED"}), (RULE, {"load_balancing_scheme": ""}),
              (GCE, machine()), *((kind, machine()) for kind in TEMPLATES))

    def test_open(self):
        for kind, values in self.OPEN:
            with self.subTest(kind=kind, values=values):
                self.assertIn(f"{kind}.s: reachable from the internet", judge(app("s", kind, **values))[0])

    def test_closed(self):
        for kind, values in self.CLOSED:
            with self.subTest(kind=kind, values=values):
                self.assertEqual(judge(app("s", kind, **values)), ("", ""))

    def test_a_switch_not_known_until_apply(self):
        for kind, values, unknown in (
                (AG, front(), {"frontend_ip_configuration": [{"public_ip_address_id": True}]}),
                (AG, {}, {"frontend_ip_configuration": True}),
                (LB, front(), {"frontend_ip_configuration": [{"public_ip_address_id": True}]}),
                (NIC, interface(), {"ip_configuration": [{"public_ip_address_id": True}]}),
                (APIM, {}, {"virtual_network_type": True}),
                (RULE, {}, {"load_balancing_scheme": True}),
                (GCE, {}, {"network_interface": True}),
                (GCE, machine(), {"network_interface": [{"access_config": True}]}),
                (SETS[0], {}, {"network_interface": True})):
            with self.subTest(kind=kind, unknown=unknown):
                found, _ = judge(app("s", kind, **values), unknown={f"{kind}.s": unknown})
                self.assertIn("not known until apply", found)

    def test_an_internal_balancer_with_a_computed_prefix_stays_closed(self):
        # azurerm computes public_ip_prefix_id, so a plan marks it unknown on a private front end too.
        unknown = {f"{LB}.s": {"frontend_ip_configuration": [{"public_ip_prefix_id": True, "subnet_id": True}]}}
        self.assertEqual(judge(app("s", LB, **front()), unknown=unknown), ("", ""))

    def test_types_still_not_judged_are_said(self):
        for kind in ("azurerm_virtual_machine_scale_set", "azurerm_cdn_endpoint", "google_compute_instance_from_template"):
            with self.subTest(kind):
                self.assertIn(f"{kind}.x: this type is not checked", judge((f"{kind}.x", kind, {}))[1])


def machines(part=None, joined=True, also=()):
    """A plan of a public interface and the virtual machine that uses it, judged with a user on `part`."""
    nic, vm = f"{NIC}.web", f"{VM}.web"
    found = [{"address": nic, "type": NIC, "mode": "managed", "values": interface(public_ip_address_id="/ip")},
             {"address": vm, "type": VM, "mode": "managed", "values": {}}]
    refs = [f"{nic}.id", nic, *also] if joined else ["var.nics"]
    config = [{"address": nic, "type": NIC, "expressions": {}},
              {"address": vm, "type": VM, "expressions": {"network_interface_ids": {"references": refs}}}]
    nodes = [node("web", address=part[1]) if part else node("web"), node("user", "actor")]
    arch = {"nodes": nodes, "relationships": [connect("user", "web")] if part and part[0] == "entry" else []}
    (arch if not part or part[0] == "entry" else nodes[0])["controls"] = CONTROLS
    with tempfile.TemporaryDirectory() as folder:
        plan = Path(folder) / "plan.json"
        plan.write_text(json.dumps({"planned_values": {"root_module": {"resources": found}},
                                    "configuration": {"root_module": {"resources": config}}}))
        _, out = run(arch, Path(folder), tfshow=str(plan))
    return tuple(" | ".join(f["message"] for _, f in part_) for part_ in (out, out.unverified))


class VirtualMachines(unittest.TestCase):
    def test_a_public_interface_fails(self):
        self.assertIn(f"{NIC}.web: reachable from the internet", machines()[0])

    def test_a_user_on_the_machine_allows_its_interface(self):
        self.assertEqual(machines(("entry", f"{VM}.web"))[0], "")

    def test_a_control_on_the_machine_judges_its_interface(self):
        self.assertIn(f"{NIC}.web", machines(("part", f"{VM}.web"))[0])

    def test_an_interface_that_cannot_be_joined_is_said_on_the_part(self):
        found, notes = machines(("part", f"{VM}.web"), joined=False)
        self.assertEqual(found, "")
        self.assertIn("which network interface", notes)

    def test_an_interface_named_beside_one_that_cannot_be_followed(self):
        for other in ("local.extra", "var.extra"):
            with self.subTest(other):
                found, notes = machines(("part", f"{VM}.web"), also=[other])
                self.assertIn(f"{NIC}.web", found)
                self.assertIn("which network interface", notes)


if __name__ == "__main__":
    unittest.main()
