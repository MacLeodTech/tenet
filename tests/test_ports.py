"""SEC-PORT-01: no database or admin port is open to the whole internet."""
import json, sys, tempfile, unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT / "tools"))
from network import PORTS, READERS, check

SG, RULE, OLD = "aws_security_group", "aws_vpc_security_group_ingress_rule", "aws_security_group_rule"


def judge(kind, values, unknown=None, written=()):
    """(faults, notes) of one resource called `x`, each as one string."""
    address = f"{kind}.x"
    plan = {"configuration": {"root_module": {"resources": [
        {"address": address, "expressions": {key: {} for key in written}}]}}}
    found = check([{"address": address, "type": kind, "values": values}], {address: unknown or {}}, plan, set(READERS))
    return tuple(" | ".join(text for _, text in part) for part in found)


def inline(low, high=None, cidr=("0.0.0.0/0",), protocol="tcp", **more):
    return {"from_port": low, "to_port": low if high is None else high, "protocol": protocol,
            "cidr_blocks": list(cidr), **more}


class Aws(unittest.TestCase):
    def test_every_listed_port_open_to_everyone(self):
        for port in PORTS:
            with self.subTest(port):
                self.assertIn(str(port), judge(SG, {"ingress": [inline(port)]})[0])

    def test_other_ports_narrow_sources_and_other_protocols_pass(self):
        for block in (inline(443), inline(22, cidr=["10.0.0.0/8"]), inline(8, 0, protocol="icmp"),
                      inline(22, cidr=[], security_groups=["sg-1"])):
            with self.subTest(block):
                self.assertEqual(judge(SG, {"ingress": [block]}), ("", ""))

    def test_ranges_and_all_traffic(self):
        self.assertIn("22", judge(SG, {"ingress": [inline(0, 1024)]})[0])
        self.assertIn("5432", judge(SG, {"ingress": [inline(0, 0, protocol="-1")]})[0])
        self.assertIn("22", judge(RULE, {"cidr_ipv6": "::/0", "ip_protocol": "-1"})[0])
        self.assertIn("3306", judge(RULE, {"cidr_ipv4": "128.0.0.0/1", "ip_protocol": "6",
                                           "from_port": 3306, "to_port": 3306})[0])

    def test_egress_rules_pass(self):
        rule = {"type": "egress", "cidr_blocks": ["0.0.0.0/0"], "protocol": "-1", "from_port": 0, "to_port": 0}
        self.assertEqual(judge(OLD, rule), ("", ""))
        self.assertIn("22", judge(OLD, {**rule, "type": "ingress"})[0])

    def test_unknown_source(self):
        hidden = {"ingress": [{"cidr_blocks": True}]}
        self.assertIn("not known until apply", judge(SG, {"ingress": [inline(22, cidr=[])]}, hidden)[0])
        self.assertEqual(judge(SG, {"ingress": [inline(443, cidr=[])]}, hidden), ("", ""))

    def test_unknown_port_from_everywhere(self):
        found, _ = judge(RULE, {"cidr_ipv4": "0.0.0.0/0", "ip_protocol": "tcp"}, {"from_port": True, "to_port": True})
        self.assertIn("not known until apply", found)

    def test_no_inline_rules_is_a_note(self):
        found, notes = judge(SG, {}, {"ingress": True})
        self.assertEqual(found, "")
        self.assertIn(f"{SG}.x", notes)

    def test_written_inline_rules_that_are_unknown_fail(self):
        self.assertIn("not known until apply", judge(SG, {}, {"ingress": True}, written=["ingress"])[0])

    def test_prefix_lists_are_said(self):
        self.assertIn("prefix list", judge(RULE, {"prefix_list_id": "pl-1", "ip_protocol": "tcp",
                                                  "from_port": 22, "to_port": 22})[1])


NSG, NSR = "azurerm_network_security_group", "azurerm_network_security_rule"
FIREWALL, SQL = "google_compute_firewall", "google_sql_database_instance"


def nsg(source="*", port="22", **more):
    return {"direction": "Inbound", "access": "Allow", "protocol": "Tcp",
            "source_address_prefix": source, "destination_port_range": port, **more}


def gcp(ports=("22",), protocol="tcp", **more):
    return {"allow": [{"protocol": protocol, "ports": list(ports)}], **more}


ACL, DEFAULT_ACL, ACL_RULE = "aws_network_acl", "aws_default_network_acl", "aws_network_acl_rule"


def entry(low, high=None, cidr="0.0.0.0/0", protocol="6", action="allow", **more):
    return {"rule_no": 100, "action": action, "protocol": protocol, "cidr_block": cidr,
            "from_port": low, "to_port": low if high is None else high, **more}


def lone(low, high=None, **more):
    """A network ACL rule of its own, which says rule_action where a block says action."""
    rule = entry(low, high, **more)
    return {**{k: v for k, v in rule.items() if k != "action"}, "rule_action": rule["action"], "egress": False}


class NetworkAcls(unittest.TestCase):
    def test_an_open_allow_on_a_listed_port(self):
        for kind in (ACL, DEFAULT_ACL):
            self.assertIn("22", judge(kind, {"ingress": [entry(22)]})[0])
        self.assertIn("3389", judge(ACL_RULE, lone(3389))[0])
        self.assertIn("22", judge(ACL, {"ingress": [entry(22, cidr="", ipv6_cidr_block="::/0")]})[0])

    def test_wide_ranges_and_all_traffic(self):
        self.assertIn("3306", judge(ACL, {"ingress": [entry(1024, 65535)]})[0])
        self.assertIn("22", judge(ACL, {"ingress": [entry(0, 0, protocol="-1")]})[0])
        self.assertIn("22", judge(ACL_RULE, {**lone(0, protocol="-1"), "from_port": None, "to_port": None})[0])

    def test_what_passes(self):
        for rule in (entry(443), entry(22, cidr="10.0.0.0/8"), entry(22, action="deny"), entry(0, 0, protocol="1")):
            with self.subTest(rule):
                self.assertEqual(judge(ACL, {"ingress": [rule]}), ("", ""))
        self.assertEqual(judge(ACL_RULE, lone(22, action="deny")), ("", ""))
        self.assertEqual(judge(ACL_RULE, {**lone(22), "egress": True}), ("", ""))
        self.assertEqual(judge(ACL, {"egress": [entry(0, 0, protocol="-1")], "ingress": []}), ("", ""))

    def test_a_deny_above_does_not_rescue_an_open_allow(self):
        self.assertIn("22", judge(ACL, {"ingress": [entry(22, action="deny", rule_no=1), entry(22)]})[0])

    def test_unknown_parts(self):
        hidden = {"ingress": [{"cidr_block": True}]}
        self.assertIn("not known until apply", judge(ACL, {"ingress": [entry(22, cidr=None)]}, hidden)[0])
        self.assertIn("22", judge(ACL_RULE, {**lone(22), "rule_action": None}, {"rule_action": True})[0])
        self.assertIn("22", judge(ACL_RULE, {**lone(22), "egress": None}, {"egress": True})[0])

    def test_inline_rules(self):
        found, notes = judge(ACL, {}, {"ingress": True})
        self.assertEqual(found, "")
        self.assertIn(f"{ACL}.x", notes)
        self.assertIn("not known until apply", judge(ACL, {}, {"ingress": True}, written=["ingress"])[0])


class Azure(unittest.TestCase):
    def test_security_rules(self):
        for source in ("*", "Any", "Internet", "AzureCloud.canadacentral", "0.0.0.0/0"):
            with self.subTest(source):
                self.assertIn("22", judge(NSR, nsg(source))[0])
                self.assertIn("22", judge(NSG, {"security_rule": [nsg(source)]})[0])
        for rule in (nsg(access="Deny"), nsg(direction="Outbound"), nsg("VirtualNetwork"), nsg(port="443"),
                     nsg(protocol="Icmp")):
            with self.subTest(rule):
                self.assertEqual(judge(NSR, rule), ("", ""))

    def test_lists_and_ranges(self):
        rule = nsg("", "", source_address_prefixes=["10.0.0.0/8", "0.0.0.0/0"],
                   destination_port_ranges=["443", "5000-6000"])
        self.assertIn("5432", judge(NSR, rule)[0])
        self.assertIn("3389", judge(NSR, nsg(port="*"))[0])

    def test_database_firewall_rules(self):
        for kind in ("azurerm_postgresql_flexible_server_firewall_rule", "azurerm_mssql_firewall_rule"):
            for low, high in (("0.0.0.0", "255.255.255.255"), ("0.0.0.0", "0.0.0.0")):
                with self.subTest((kind, high)):
                    self.assertTrue(judge(kind, {"start_ip_address": low, "end_ip_address": high})[0])
            self.assertEqual(judge(kind, {"start_ip_address": "10.0.0.0", "end_ip_address": "10.255.255.255"}), ("", ""))
        self.assertTrue(judge("azurerm_redis_firewall_rule", {"start_ip": "0.0.0.0", "end_ip": "255.255.255.255"})[0])
        self.assertIn("not known until apply", judge("azurerm_mssql_firewall_rule", {},
                                                     {"start_ip_address": True, "end_ip_address": True})[0])


class Google(unittest.TestCase):
    def test_firewalls(self):
        self.assertIn("22", judge(FIREWALL, gcp(source_ranges=["0.0.0.0/0"]), {"direction": True})[0])
        self.assertIn("22", judge(FIREWALL, gcp())[0])   # no source at all
        self.assertIn("5432", judge(FIREWALL, gcp(ports=[], protocol="all", source_ranges=["0.0.0.0/0"]))[0])
        self.assertIn("3389", judge(FIREWALL, gcp(ports=["3000-4000"], source_ranges=["::/0"]))[0])
        for values in (gcp(source_tags=["x"]), gcp(source_service_accounts=["a@b"]), gcp(source_ranges=["10.0.0.0/8"]),
                       gcp(disabled=True), gcp(direction="EGRESS"), {"deny": [{"protocol": "all"}]},
                       gcp(ports=["443"], source_ranges=["0.0.0.0/0"])):
            with self.subTest(values):
                self.assertEqual(judge(FIREWALL, values), ("", ""))

    def test_unknown_source_ranges(self):
        self.assertIn("not known until apply", judge(FIREWALL, gcp(), {"source_ranges": True})[0])

    def test_cloud_sql_authorised_networks(self):
        def sql(enabled):
            return {"settings": [{"ip_configuration": [{"ipv4_enabled": enabled,
                                                        "authorized_networks": [{"value": "0.0.0.0/0"}]}]}]}
        self.assertTrue(judge(SQL, sql(True))[0])
        self.assertEqual(judge(SQL, sql(False)), ("", ""))


from enforce import run

CONTROL = json.loads((ROOT / "controls/examples/sec-port-01.control.json").read_text())
OPEN = {"cidr_ipv4": "0.0.0.0/0", "ip_protocol": "tcp", "from_port": 22, "to_port": 22}


def enforce(*given, nodes=(), on="design"):
    """Findings as (element, severity, message)."""
    arch = {"nodes": [dict(n) for n in nodes], "relationships": []}
    holder = arch if on == "design" else next(n for n in arch["nodes"] if n["unique-id"] == on)
    holder["controls"] = {"port": {"requirements": [CONTROL]}}
    found = [{"address": a, "type": t, "mode": "managed", "values": v} for a, t, v in given]
    with tempfile.TemporaryDirectory() as folder:
        plan = Path(folder) / "plan.json"
        plan.write_text(json.dumps({"planned_values": {"root_module": {"resources": found}}}))
        _, out = run(arch, Path(folder), tfshow=str(plan))
    return [(f["element"], f["severity"], f["message"]) for _, f in [*out, *out.unverified]]


def part(name, address):
    return {"unique-id": name, "node-type": "database", "metadata": [{"runtime": {"terraform-address": address}}]}


class Check(unittest.TestCase):
    def test_an_unnamed_rule_is_on_the_design(self):
        [(element, severity, message)] = enforce((f"{RULE}.x", RULE, OPEN))
        self.assertEqual((element, severity), (None, "error"))
        self.assertIn(f"{RULE}.x", message)

    def test_a_named_rule_is_on_its_part(self):
        found = enforce((f'{RULE}.x["db"]', RULE, OPEN), nodes=[part("db", f"{RULE}.x")])
        self.assertEqual([(e, s) for e, s, _ in found], [("db", "error")])

    def test_on_a_part_it_fails(self):
        found = enforce(nodes=[part("db", "aws_db_instance.db")], on="db")
        self.assertIn("on the design", found[0][2])
        self.assertEqual(found[0][1], "error")

    def test_no_rules_in_the_plan_is_said(self):
        [(element, severity, message)] = enforce()
        self.assertEqual(severity, "warning")
        self.assertIn("no firewall or security group rules", message)

    def test_the_control_lists_what_is_read(self):
        listed = {r["resource-type"] for r in CONTROL["config"]["enforcement"][0]["resources"]}
        self.assertEqual(listed, set(READERS))
        schema = (ROOT / "controls/schemas/sec-port-01.requirement.json").read_text()
        self.assertEqual({k for k in READERS if f'"{k}"' in schema}, set(READERS))


class Review(unittest.TestCase):
    def test_unknown_source_and_ports_fail(self):
        block = {"ingress": [{"protocol": "tcp", "from_port": None}]}
        hides = {"ingress": [{"cidr_blocks": True, "from_port": True, "to_port": True}]}
        cases = ((SG, block, hides), (RULE, {"ip_protocol": "tcp"}, {"cidr_ipv4": True, "from_port": True}),
                 (NSR, nsg("", ""), {"source_address_prefix": True, "destination_port_range": True}),
                 (FIREWALL, gcp(), {"source_ranges": True, "allow": [{"ports": True}]}))
        for kind, values, unknown in cases:
            with self.subTest(kind):
                self.assertIn("not known until apply", judge(kind, values, unknown)[0])

    def test_more_managed_database_rules(self):
        for name in ("cosmosdb_postgresql", "mongo_cluster", "horizondb", "synapse"):
            with self.subTest(name):
                open_rule = {"start_ip_address": "0.0.0.0", "end_ip_address": "255.255.255.255"}
                self.assertIn("database", judge(f"azurerm_{name}_firewall_rule", open_rule)[0])

    def test_other_ways_in_are_said(self):
        for kind in ("google_compute_region_network_firewall_policy_with_rules", "google_alloydb_instance",
                     "azurerm_cosmosdb_account"):
            with self.subTest(kind):
                self.assertIn("not checked", judge(kind, {})[1])

    def test_cloud_sql_with_no_ip_configuration_written(self):
        for values, unknown in (({"settings": [{}]}, {"settings": [{"ip_configuration": True}]}),
                                ({}, {"settings": True})):
            with self.subTest(unknown):
                found, notes = judge(SQL, values, unknown)
                self.assertEqual(found, "")
                self.assertIn("authorised networks", notes)

    def test_cloud_sql_with_unknown_authorised_networks_still_fails(self):
        values = {"settings": [{"ip_configuration": [{}]}]}
        unknown = {"settings": [{"ip_configuration": [{"authorized_networks": True}]}]}
        self.assertIn("not known until apply", judge(SQL, values, unknown)[0])

    def test_an_unknown_protocol_with_ports_zero_may_be_all_traffic(self):
        values = {"cidr_ipv4": "0.0.0.0/0", "from_port": 0, "to_port": 0}
        self.assertIn("not known until apply", judge(RULE, values, {"ip_protocol": True})[0])
        self.assertEqual(judge(RULE, {**values, "from_port": 443, "to_port": 443}, {"ip_protocol": True}), ("", ""))

    def test_several_ports_written_as_one_text(self):
        self.assertIn("22, 3389", judge(NSR, nsg(port="22,3389"))[0])
        self.assertEqual(judge(NSR, nsg(port="80,443")), ("", ""))

    def test_a_port_that_cannot_be_read_fails_and_names_the_rule(self):
        for kind, values in ((NSR, nsg(port="ssh")), (FIREWALL, gcp(ports=["ssh"], source_ranges=["0.0.0.0/0"]))):
            with self.subTest(kind):
                self.assertIn("cannot be read", judge(kind, values)[0])
        self.assertEqual(judge(NSR, nsg("10.0.0.0/8", "ssh")), ("", ""))

    def test_azure_short_ways_of_writing_everyone(self):
        for source in ("0.0.0.0", "/0"):
            with self.subTest(source):
                self.assertIn("22", judge(NSR, nsg(source))[0])
                self.assertIn("22", judge(NSR, nsg("", source_address_prefixes=[source]))[0])
