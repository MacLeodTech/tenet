"""SEC-PORT-01: Azure Firewall NAT rules that forward the internet to a database or admin port."""
import json, unittest
from pathlib import Path

from test_ports import judge
from network import check

CLASSIC, POLICY = "azurerm_firewall_nat_rule_collection", "azurerm_firewall_policy_rule_collection_group"


def rule(port="22", sources=("*",), protocols=("TCP",), **more):
    return {"name": "r", "source_addresses": list(sources), "protocols": list(protocols),
            "translated_port": port, "destination_ports": ["8022"], **more}


def classic(*rules, action="Dnat"):
    return judge(CLASSIC, {"action": action, "rule": list(rules)})


def policy(*rules, **more):
    return judge(POLICY, {"nat_rule_collection": [{"action": "Dnat", "rule": list(rules)}], **more})


class Nat(unittest.TestCase):
    def test_forwarding_anyone_to_an_admin_or_database_port(self):
        self.assertIn("port 22", classic(rule())[0])
        self.assertIn("port 5432", policy(rule(5432, protocols=("Any",)))[0])   # a number in a policy

    def test_what_is_forwarded_to_counts_not_the_port_outside(self):
        self.assertEqual(classic(rule("443", destination_ports=["22"])), ("", ""))

    def test_a_narrow_source_passes(self):
        self.assertEqual(classic(rule(sources=("10.0.0.0/16",))), ("", ""))

    def test_source_nat_is_not_inbound(self):
        self.assertEqual(classic(rule(), action="Snat"), ("", ""))

    def test_an_ip_group_is_said_not_to_be_checked(self):
        faults, notes = policy(rule(sources=(), source_ip_groups=["g"]))
        self.assertEqual(faults, "")
        self.assertIn("IP group", notes)

    def test_what_is_not_known_until_apply_fails(self):
        for values, unknown in (
                ({"nat_rule_collection": []}, {"nat_rule_collection": True}),
                ({"nat_rule_collection": [{"rule": []}]}, {"nat_rule_collection": [{"rule": True}]}),
                ({"nat_rule_collection": [{"rule": [rule(None)]}]},
                 {"nat_rule_collection": [{"rule": [{"translated_port": True}]}]})):
            with self.subTest(unknown):
                self.assertIn("not known until apply", judge(POLICY, values, unknown)[0])

    def test_network_rules_of_a_policy_are_said_not_to_be_checked(self):
        faults, notes = policy(network_rule_collection=[{"name": "n"}])
        self.assertEqual(faults, "")
        self.assertIn("network rules", notes)

    def test_the_control_lists_both(self):
        control = json.loads((Path(__file__).resolve().parent.parent / "controls/examples/sec-port-01.control.json").read_text())
        listed = {r["resource-type"] for r in control["config"]["enforcement"][0]["resources"]}
        self.assertTrue({CLASSIC, POLICY} <= listed)

    def test_an_earlier_copy_of_the_control_says_they_are_not_checked(self):
        for kind in (CLASSIC, POLICY):
            faults, notes = check([{"address": f"{kind}.x", "type": kind, "values": {}}], {}, {}, set())
            self.assertEqual(faults, [])
            self.assertIn("not checked", notes[0][1])

    def test_every_way_of_writing_anyone(self):
        for source in ("0.0.0.0-255.255.255.255", "1.0.0.0-223.255.255.255", "0.0.0.0", "/0"):
            with self.subTest(source):
                self.assertIn("port 22", classic(rule(sources=(source,)))[0])

    def test_a_small_range_passes(self):
        self.assertEqual(classic(rule(sources=("10.0.0.4-10.0.0.9",))), ("", ""))

    def test_a_protocol_not_known_until_apply(self):
        values = {"action": "Dnat", "rule": [rule(protocols=(None,))]}
        self.assertIn("port 22", judge(CLASSIC, values, {"rule": [{"protocols": [True]}]})[0])

    def test_network_rules_not_known_yet_are_still_said(self):
        notes = judge(POLICY, {"nat_rule_collection": []}, {"network_rule_collection": True})[1]
        self.assertIn("network rules", notes)


if __name__ == "__main__":
    unittest.main()
