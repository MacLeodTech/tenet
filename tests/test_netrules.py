"""tenet compare: access Azure and Google Cloud network rules allow that the design does not have.

The plans here copy the shapes of real ones: an unknown id is absent from the values, and the configuration
holds the references."""
import re, sys, unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT / "tools"))
from drift import check


def refs(*addresses):
    """The references an argument writes, as a plan lists them: the attribute, then what it belongs to."""
    out = []
    for a in addresses:
        head = re.sub(r"\.(id|email|name)$", "", a)
        out += [a, head] if head != a else [a]
        if head.endswith("]"): out.append(head[:head.rindex("[")])
    return {"references": out}


def R(address, values=None, **expressions):
    """One resource: its instance address, its planned values, what its configuration writes."""
    return address, values or {}, expressions


def make(*resources):
    kind = lambda a: re.sub(r"^(module\.[^.]+\.)*", "", a).split(".")[0]
    managed = [{"address": a, "type": kind(a), "mode": "managed", "values": v} for a, v, _ in resources]
    config = {}
    for a, _, written in resources:
        block = re.sub(r'\[[^\]]*\]$', "", a)
        config.setdefault(block, {"address": block, "type": kind(a), "mode": "managed", "expressions": written})
    return {"planned_values": {"root_module": {"resources": managed}},
            "configuration": {"root_module": {"resources": list(config.values())}}}


def compare(given, parts, connects=()):
    """({(source, target)}, the notes, the messages) for a design with these parts: {node: address}."""
    arch = {"nodes": [{"unique-id": n, "node-type": "service", "metadata": [{"runtime": {"terraform-address": a}}]}
                      for n, a in parts.items()],
            "relationships": [{"unique-id": f"{a}-{b}", "relationship-type":
                               {"connects": {"source": {"node": a}, "destination": {"node": b}}}} for a, b in connects]}
    inventory = {r["address"]: {**r, "sensitive": {}} for r in given["planned_values"]["root_module"]["resources"]}
    found = check(arch, inventory, "terraform", plan=given)
    messages = [f["message"] for f in found if f["kind"] == "path"]
    pairs = {re.match(r"'([^']+)' is given access to '([^']+)'", m).groups() for m in messages}
    return pairs, [f["message"] for f in found if f["kind"] == "skipped"], messages


VM, TEMPLATE, MIG = "google_compute_instance", "google_compute_instance_template", "google_compute_instance_group_manager"
FIREWALL, NETWORK, ACCOUNT = "google_compute_firewall", "google_compute_network", "google_service_account"
ALLOW = [{"protocol": "tcp", "ports": ["5432"]}]


def net(name="n"):
    return R(f"{NETWORK}.{name}", {"name": name})


def vm(name, tags=(), account=None, network="n", **expressions):
    values = {"tags": list(tags)} if tags else {}
    if account: values["service_account"] = [{"email": account}]
    return R(f"{VM}.{name}", values, network_interface=[{"network": refs(f"{NETWORK}.{network}.id")}], **expressions)


def rule(values=None, network="n", **expressions):
    return R(f"{FIREWALL}.r", {"allow": ALLOW, **(values or {})}, network=refs(f"{NETWORK}.{network}.id"), **expressions)


PARTS = {"web": f"{VM}.web", "db": f"{VM}.db"}
TAGGED = {"source_tags": ["web"], "target_tags": ["db"]}


class Google(unittest.TestCase):
    def test_tags(self):
        found, _, messages = compare(make(net(), vm("web", ["web"]), vm("db", ["db"]), rule(TAGGED)), PARTS)
        self.assertEqual(found, {("web", "db")})
        self.assertIn(f"{FIREWALL}.r", messages[0])

    def test_a_connection_in_the_design_approves_it(self):
        given = make(net(), vm("web", ["web"]), vm("db", ["db"]), rule(TAGGED))
        self.assertEqual(compare(given, PARTS, [("web", "db")])[0], set())
        self.assertIn("only db -> web", compare(given, PARTS, [("db", "web")])[2][0])

    def test_a_template_behind_an_instance_group(self):
        given = make(net(), vm("web", ["web"]),
                     R(f"{TEMPLATE}.db", {"tags": ["db"]}, network_interface=[{"network": refs(f"{NETWORK}.n.id")}]),
                     R(f"{MIG}.db", {}, version=[{"instance_template": refs(f"{TEMPLATE}.db.id")}]), rule(TAGGED))
        self.assertEqual(compare(given, {"web": f"{VM}.web", "db": f"{MIG}.db"})[0], {("web", "db")})

    def test_service_accounts(self):
        web, db = "web@p.iam.gserviceaccount.com", "db@p.iam.gserviceaccount.com"
        given = make(net(), R(f"{ACCOUNT}.web", {"email": web}), R(f"{ACCOUNT}.db", {"email": db}),
                     vm("web", account=web), vm("db", account=db),
                     rule({"source_service_accounts": [web], "target_service_accounts": [db]}))
        self.assertEqual(compare(given, PARTS)[0], {("web", "db")})

    def test_service_accounts_unknown_until_apply(self):
        account = lambda n: [{"email": refs(f"{ACCOUNT}.{n}.email")}]
        given = make(net(), R(f"{ACCOUNT}.web"), R(f"{ACCOUNT}.db"),
                     vm("web", service_account=account("web")), vm("db", service_account=account("db")),
                     rule(source_service_accounts=refs(f"{ACCOUNT}.web.email"),
                          target_service_accounts=refs(f"{ACCOUNT}.db.email")))
        self.assertEqual(compare(given, PARTS)[0], {("web", "db")})

    def test_a_rule_with_no_target_reaches_every_instance_on_its_network(self):
        given = make(net(), net("other"), vm("web", ["web"]), vm("db"), vm("far", network="other"),
                     rule({"source_tags": ["web"]}))
        self.assertEqual(compare(given, {**PARTS, "far": f"{VM}.far"})[0], {("web", "db")})

    def test_the_same_tag_on_another_network(self):
        given = make(net(), net("other"), vm("web", ["web"]), vm("db", ["db"], network="other"), rule(TAGGED))
        self.assertEqual(compare(given, PARTS)[0], set())

    def test_rules_that_join_no_parts(self):
        for values in ({"disabled": True, **TAGGED}, {"direction": "EGRESS", **TAGGED}, {"allow": [], **TAGGED},
                       {"source_ranges": ["10.0.0.0/8"], "target_tags": ["db"]}):
            with self.subTest(values=values):
                found, notes, _ = compare(make(net(), vm("web", ["web"]), vm("db", ["db"]), rule(values)), PARTS)
                self.assertEqual(found, set())
                self.assertEqual([n for n in notes if "network" in n and "not " in n], [])

    def test_tags_from_a_variable_are_listed(self):
        given = make(net(), vm("web", ["web"]), R(f"{VM}.db", {}, tags={"references": ["var.tags"]}, network_interface=[{"network": refs(f"{NETWORK}.n.id")}]), rule(TAGGED))
        found, notes, _ = compare(given, PARTS)
        self.assertEqual(found, set())
        self.assertIn(f"network membership not determined for: {VM}.db", notes)

    def test_a_rule_whose_tags_cannot_be_told_is_listed(self):
        given = make(net(), vm("web", ["web"]), vm("db", ["db"]),
                     rule(source_tags={"references": ["local.tags"]}, target_tags={"constant_value": ["db"]}))
        self.assertIn(f"network rules not traced: {FIREWALL}.r", compare(given, PARTS)[1])

    def test_kubernetes_nodes(self):
        cluster, pool = "google_container_cluster.k", "google_container_node_pool.p"
        for tagged in (R(cluster, {"node_config": [{"tags": ["db"]}], "network": "n"}), None):
            resources = [net(), vm("web", ["web"]), rule(TAGGED)]
            resources += [tagged] if tagged else [R(cluster, {"network": "n"}),
                          R(pool, {"node_config": [{"tags": ["db"]}]}, cluster=refs(f"{cluster}.name"))]
            with self.subTest(pool=not tagged):
                self.assertEqual(compare(make(*resources), {"web": f"{VM}.web", "db": cluster})[0], {("web", "db")})

    def test_a_state_file_has_no_configuration(self):
        at = lambda n: R(f"{VM}.{n}", {"tags": [n], "network_interface": [{"network": "n"}]})
        given = make(net(), at("web"), at("db"), rule({"network": "n", **TAGGED}))
        del given["configuration"]
        self.assertEqual(compare(given, PARTS)[0], {("web", "db")})

    def test_an_instance_group_that_holds_its_templates_url(self):
        url = "https://www.googleapis.com/compute/v1/projects/p/global/instanceTemplates/db?uniqueId=1"
        given = make(net(), vm("web", ["web"]),
                     R(f"{TEMPLATE}.db", {"id": "projects/p/global/instanceTemplates/db", "name": "db", "tags": ["db"]},
                       network_interface=[{"network": refs(f"{NETWORK}.n.id")}]),
                     R(f"{MIG}.db", {"version": [{"instance_template": url}]},
                       version=[{"instance_template": refs(f"{TEMPLATE}.db.id")}]), rule(TAGGED))
        self.assertEqual(compare(given, {"web": f"{VM}.web", "db": f"{MIG}.db"})[0], {("web", "db")})

    def test_a_node_pool_that_names_its_cluster(self):
        cluster, pool = "google_container_cluster.k", "google_container_node_pool.p"
        given = make(net(), vm("web", ["web"]), rule(TAGGED), R(cluster, {"name": "gke", "network": "n"}),
                     R(pool, {"cluster": "gke", "node_config": [{"tags": ["db"]}]}, cluster=refs(f"{cluster}.name"),
                       node_config=[{"tags": {"constant_value": ["db"]}}]))
        self.assertEqual(compare(given, {"web": f"{VM}.web", "db": cluster})[0], {("web", "db")})

    def test_subnets_named_by_name_keep_their_networks_apart(self):
        on = lambda n: R(f"google_compute_subnetwork.{n}", {"name": f"sub-{n}"}, network=refs(f"{NETWORK}.{n}.id"))
        at = lambda n: R(f"{VM}.{n}", {"tags": [n], "network_interface": [{"subnetwork": f"sub-{n}"}]},
                         network_interface=[{"subnetwork": refs(f"google_compute_subnetwork.{n}.name")}])
        given = make(net("web"), net("db"), on("web"), on("db"), at("web"), at("db"), rule(TAGGED, network="web"))
        found, notes, _ = compare(given, PARTS)
        self.assertEqual(found, set())
        self.assertFalse(any("not traced" in n for n in notes), notes)

    def test_networks_that_cannot_be_compared_are_not_joined(self):
        at = lambda n, m: R(f"{VM}.{n}", {"tags": [n]}, network_interface=[{"network": refs(f"module.{m}.id")}])
        fw = R(f"{FIREWALL}.r", {"allow": ALLOW, **TAGGED}, network=refs("module.one.id"))
        found, notes, _ = compare(make(at("web", "one"), at("db", "two"), fw), PARTS)
        self.assertEqual(found, set())
        self.assertIn(f"network rules not traced: {FIREWALL}.r", notes)
        self.assertEqual(compare(make(at("web", "one"), at("db", "one"), fw), PARTS)[0], {("web", "db")})

    def test_one_network_written_two_ways(self):
        at = lambda n: R(f"{VM}.{n}", {"tags": [n], "network_interface": [{"network": "default"}]},
                         network_interface=[{"network": {"constant_value": "default"}}])
        fw = R(f"{FIREWALL}.r", {"allow": ALLOW, "network": "projects/p/global/networks/default", **TAGGED})
        self.assertEqual(compare(make(at("web"), at("db"), fw), PARTS)[0], {("web", "db")})

    def test_a_template_through_a_local_is_listed(self):
        given = make(net(), vm("web", ["web"]),
                     R(f"{MIG}.db", {}, version=[{"instance_template": {"references": ["local.template"]}}]), rule(TAGGED))
        _, notes, _ = compare(given, {"web": f"{VM}.web", "db": f"{MIG}.db"})
        self.assertIn(f"network membership not determined for: {MIG}.db", notes)

    def test_says_what_is_read(self):
        _, notes, _ = compare(make(net(), vm("web")), {"web": f"{VM}.web"})
        self.assertIn("security groups and network rules", notes[0])
        self.assertFalse(any("are not read" in n for n in notes))


ASG, NIC = "azurerm_application_security_group", "azurerm_network_interface"
JOIN = "azurerm_network_interface_application_security_group_association"
NSG, NSR = "azurerm_network_security_group", "azurerm_network_security_rule"
AVM, SCALE = "azurerm_linux_virtual_machine", "azurerm_linux_virtual_machine_scale_set"
INBOUND = {"direction": "Inbound", "access": "Allow"}


def group(key):
    return R(f'{ASG}.asg["{key}"]')


def machine(name):
    """A VM, its interface and its place in the group of the same name, the last two made with for_each."""
    return [group(name), R(f"{AVM}.{name}", network_interface_ids=refs(f'{NIC}.nic["{name}"].id')),
            R(f'{NIC}.nic["{name}"]'),
            R(f'{JOIN}.a["{name}"]', network_interface_id={"references": [f"{NIC}.nic", "each.key"]},
              application_security_group_id={"references": [f"{ASG}.asg", "each.key"]})]


def ends(source, target):
    return {"source_application_security_group_ids": refs(f'{ASG}.asg["{source}"].id'),
            "destination_application_security_group_ids": refs(f'{ASG}.asg["{target}"].id')}


AZ = {"web": f"{AVM}.web", "db": f"{AVM}.db"}


class AzureRules(unittest.TestCase):
    def test_a_rule_between_two_groups(self):
        given = make(*machine("web"), *machine("db"), R(f"{NSR}.r", INBOUND, **ends("web", "db")))
        self.assertEqual(compare(given, AZ)[0], {("web", "db")})
        self.assertEqual(compare(given, AZ, [("web", "db")])[0], set())

    def test_an_inline_rule_with_known_ids(self):
        ids = {w: f"/asg/{w}" for w in ("web", "db")}
        inline = {**INBOUND, "source_application_security_group_ids": [ids["web"]],
                  "destination_application_security_group_ids": [ids["db"]]}
        resources = [*machine("web"), *machine("db"), R(f"{NSG}.n", {"security_rule": [inline]})]
        resources = [R(a, {"id": ids[a.split('"')[1]]}, **w) if a.startswith(ASG) else (a, v, w) for a, v, w in resources]
        self.assertEqual(compare(make(*resources), AZ)[0], {("web", "db")})

    def test_an_inline_rule_with_unknown_ids_is_listed(self):
        rules = {"references": [f'{ASG}.asg["db"].id', f'{ASG}.asg["web"].id', f"{ASG}.asg"]}
        given = make(*machine("web"), *machine("db"), R(f"{NSG}.n", {"security_rule": [INBOUND]}, security_rule=rules))
        found, notes, _ = compare(given, AZ)
        self.assertEqual(found, set())
        self.assertIn(f"network rules not traced: {NSG}.n", notes)

    def test_a_rule_with_a_group_at_one_end_is_listed(self):
        one = R(f"{NSR}.r", INBOUND, source_application_security_group_ids=refs(f'{ASG}.asg["web"].id'))
        self.assertIn(f"network rules not traced: {NSR}.r", compare(make(*machine("web"), *machine("db"), one), AZ)[1])

    def test_rules_that_join_no_parts(self):
        for values, named in (({**INBOUND, "access": "Deny"}, ends("web", "db")),
                              ({**INBOUND, "direction": "Outbound"}, ends("web", "db")),
                              ({**INBOUND, "source_address_prefix": "*"}, {})):
            with self.subTest(values=values):
                found, notes, _ = compare(make(*machine("web"), *machine("db"), R(f"{NSR}.r", values, **named)), AZ)
                self.assertEqual(found, set())
                self.assertFalse(any("not traced" in n for n in notes), notes)

    def test_a_dynamic_inline_rule_is_listed(self):
        planned = {**INBOUND, "source_address_prefix": None, "source_address_prefixes": None,
                   "destination_address_prefix": None, "destination_address_prefixes": None}
        given = make(*machine("web"), *machine("db"),
                     R(f"{NSG}.n", {"security_rule": [planned]}, name={"constant_value": "n"}))
        self.assertIn(f"network rules not traced: {NSG}.n", compare(given, AZ)[1])

    def test_a_dynamic_interface_on_a_scale_set_is_listed(self):
        given = make(*machine("web"), group("db"),
                     R(f"{SCALE}.db", {"network_interface": [{"ip_configuration": [{}]}]}, name={"constant_value": "db"}),
                     R(f"{NSR}.r", INBOUND, **ends("web", "db")))
        _, notes, _ = compare(given, {**AZ, "db": f"{SCALE}.db"})
        self.assertIn(f"network membership not determined for: {SCALE}.db", notes)

    def test_a_group_picked_by_value_beside_a_named_one_is_listed(self):
        sources = refs(f'{ASG}.asg["web"].id')
        sources["references"] += [f"{ASG}.asg", "each.value"]
        mixed = R(f'{NSR}.r["a"]', INBOUND, source_application_security_group_ids=sources,
                  destination_application_security_group_ids=refs(f'{ASG}.asg["db"].id'))
        given = make(*machine("web"), *machine("db"), group("x"), mixed)
        self.assertIn(f'network rules not traced: {NSR}.r["a"]', compare(given, AZ)[1])

    def test_a_scale_set_names_its_groups_in_its_interface(self):
        ip = {"application_security_group_ids": refs(f'{ASG}.asg["db"].id')}
        given = make(*machine("web"), group("db"),
                     R(f"{SCALE}.db", {"network_interface": [{"ip_configuration": [{}]}]},
                       network_interface=[{"ip_configuration": [ip]}]),
                     R(f"{NSR}.r", INBOUND, **ends("web", "db")))
        self.assertEqual(compare(given, {**AZ, "db": f"{SCALE}.db"})[0], {("web", "db")})


APP, FUNC, SUBNET = "azurerm_linux_web_app", "azurerm_linux_function_app", "azurerm_subnet"
SWIFT, CAPP = "azurerm_app_service_virtual_network_swift_connection", "azurerm_container_app"
CENV = "azurerm_container_app_environment"


def subnet(name="s"):
    return R(f"{SUBNET}.{name}")


def app(name, sends_from=None, allows=None, kind=APP, action="Allow"):
    written, values = {}, {}
    if sends_from: written["virtual_network_subnet_id"] = refs(f"{SUBNET}.{sends_from}.id")
    if allows:
        values["site_config"] = [{"ip_restriction": [{"action": action}]}]
        written["site_config"] = [{"ip_restriction": [{"action": {"constant_value": action},
                                                       "virtual_network_subnet_id": refs(f"{SUBNET}.{allows}.id")}]}]
    return R(f"{kind}.{name}", values, **written)


APPS = {"web": f"{APP}.web", "api": f"{APP}.api"}


class AppRestrictions(unittest.TestCase):
    def test_an_app_that_sends_from_the_allowed_subnet(self):
        given = make(subnet(), app("web", sends_from="s"), app("api", allows="s"))
        found, _, messages = compare(given, APPS)
        self.assertEqual(found, {("web", "api")})
        self.assertIn(f"{APP}.api", messages[0])
        self.assertEqual(compare(given, APPS, [("web", "api")])[0], set())

    def test_an_app_reaching_itself_is_nothing(self):
        given = make(subnet(), app("web"), app("api", sends_from="s", allows="s"))
        self.assertEqual(compare(given, APPS)[0], set())

    def test_a_swift_connection(self):
        swift = R(f"{SWIFT}.web", app_service_id=refs(f"{APP}.web.id"), subnet_id=refs(f"{SUBNET}.s.id"))
        given = make(subnet(), app("web"), swift, app("api", allows="s", kind=FUNC))
        self.assertEqual(compare(given, {**APPS, "api": f"{FUNC}.api"})[0], {("web", "api")})

    def test_a_virtual_machine_in_the_subnet(self):
        nic = R(f"{NIC}.web", {"ip_configuration": [{}]}, ip_configuration=[{"subnet_id": refs(f"{SUBNET}.s.id")}])
        given = make(subnet(), nic, R(f"{AVM}.web", network_interface_ids=refs(f"{NIC}.web.id")), app("api", allows="s"))
        self.assertEqual(compare(given, {**APPS, "web": f"{AVM}.web"})[0], {("web", "api")})

    def test_a_container_app_through_its_environment(self):
        env = R(f"{CENV}.e", infrastructure_subnet_id=refs(f"{SUBNET}.s.id"))
        given = make(subnet(), env, R(f"{CAPP}.web", container_app_environment_id=refs(f"{CENV}.e.id")),
                     app("api", allows="s"))
        self.assertEqual(compare(given, {**APPS, "web": f"{CAPP}.web"})[0], {("web", "api")})

    def test_deny_and_address_rules_give_nothing(self):
        address = R(f"{APP}.api", {"site_config": [{"ip_restriction": [{"action": "Allow", "ip_address": "10.0.0.0/8"}]}]},
                    site_config=[{"ip_restriction": [{"ip_address": {"constant_value": "10.0.0.0/8"}}]}])
        for target in (app("api", allows="s", action="Deny"), address):
            found, notes, _ = compare(make(subnet(), app("web", sends_from="s"), target), APPS)
            self.assertEqual(found, set())
            self.assertFalse(any("not traced" in n for n in notes), notes)

    def test_a_subnet_from_a_local_is_listed(self):
        written = [{"ip_restriction": [{"virtual_network_subnet_id": {"references": ["local.subnet"]}}]}]
        given = make(app("web"), R(f"{APP}.api", {"site_config": [{"ip_restriction": [{}]}]}, site_config=written))
        self.assertIn(f"network rules not traced: {APP}.api", compare(given, APPS)[1])

    def test_a_dynamic_block_does_not_shift_allow_onto_deny(self):
        def said(name, action):
            return {"action": {"constant_value": action}, "virtual_network_subnet_id": refs(f"{SUBNET}.{name}.id")}
        planned = [{"action": "Allow", "ip_address": "10.0.0.0/8", "virtual_network_subnet_id": None},
                   {"action": "Allow"}, {"action": "Deny"}]
        api = R(f"{APP}.api", {"site_config": [{"ip_restriction": planned}]},
                site_config=[{"ip_restriction": [said("front", "Allow"), said("other", "Deny")]}])
        given = make(subnet("front"), subnet("other"), app("web", sends_from="other"), api)
        found, notes, _ = compare(given, APPS)
        self.assertEqual(found, set())
        self.assertIn(f"network rules not traced: {APP}.api", notes)

    def test_a_swift_connection_to_an_app_that_cannot_be_told(self):
        swift = R(f'{SWIFT}.s["web"]', app_service_id={"references": ["each.value"]}, subnet_id=refs(f"{SUBNET}.s.id"))
        given = make(subnet(), app("web"), app("own", sends_from="s"), swift, app("api", allows="s"))
        _, notes, _ = compare(given, {**APPS, "own": f"{APP}.own"})
        unclear = [n for n in notes if "membership" in n][0]
        self.assertIn(f"{APP}.web", unclear)
        self.assertNotIn(f"{APP}.own", unclear)   # it has a subnet of its own, so no connection is its

    def test_known_ids_without_configuration(self):
        given = make(R(f"{APP}.web", {"virtual_network_subnet_id": "/s"}),
                     R(f"{APP}.api", {"site_config": [{"ip_restriction": [{"action": "Allow", "virtual_network_subnet_id": "/s"}]}]}))
        del given["configuration"]
        self.assertEqual(compare(given, APPS)[0], {("web", "api")})


AKS, POOL_AKS = "azurerm_kubernetes_cluster", "azurerm_kubernetes_cluster_node_pool"


def cluster(name="k", **pool):
    """An AKS cluster whose default pool names these, each as a reference."""
    return R(f"{AKS}.{name}", {"default_node_pool": [{}]}, default_node_pool=[pool])


KUBE = {"k": f"{AKS}.k", "api": f"{APP}.api"}
AT = refs(f"{SUBNET}.s.id")


class Kubernetes(unittest.TestCase):
    def test_a_node_subnet_or_a_pod_subnet(self):
        for name in ("vnet_subnet_id", "pod_subnet_id"):
            with self.subTest(name):
                given = make(subnet(), cluster(**{name: AT}), app("api", allows="s"))
                self.assertEqual(compare(given, KUBE)[0], {("k", "api")})
                self.assertEqual(compare(given, KUBE, [("k", "api")])[0], set())

    def test_an_extra_pool_counts_for_its_own_cluster_only(self):
        pool = R(f"{POOL_AKS}.p", kubernetes_cluster_id=refs(f"{AKS}.other.id"), vnet_subnet_id=AT)
        given = make(subnet(), cluster(), cluster("other"), pool, app("api", allows="s"))
        self.assertEqual(compare(given, {**KUBE, "other": f"{AKS}.other"})[0], {("other", "api")})

    def test_a_pool_whose_cluster_cannot_be_told_lists_the_cluster(self):
        pool = R(f"{POOL_AKS}.p", kubernetes_cluster_id={"references": ["var.cluster"]}, vnet_subnet_id=AT)
        found, notes, _ = compare(make(subnet(), cluster(), pool, app("api", allows="s")), KUBE)
        self.assertEqual(found, set())
        self.assertIn(f"network membership not determined for: {AKS}.k", notes)

    def test_a_state_file(self):
        k = R(f"{AKS}.k", {"id": "/k", "default_node_pool": [{"vnet_subnet_id": "/node"}]})
        pool = R(f"{POOL_AKS}.p", {"kubernetes_cluster_id": "/k", "vnet_subnet_id": "/s"})
        api = R(f"{APP}.api", {"site_config": [{"ip_restriction": [{"action": "Allow", "virtual_network_subnet_id": "/s"}]}]})
        given = make(k, pool, api)
        del given["configuration"]
        self.assertEqual(compare(given, KUBE)[0], {("k", "api")})

    def test_a_subnet_switched_off_is_no_subnet(self):
        k = R(f"{AKS}.k", {"default_node_pool": [{"pod_subnet_id": None}]}, default_node_pool=[{"pod_subnet_id": AT}])
        found, notes, _ = compare(make(subnet(), k, app("api", allows="s")), KUBE)
        self.assertEqual(found, set())
        self.assertFalse(any("not determined" in n for n in notes), notes)

    def test_node_security_groups(self):
        profile = [{"application_security_group_ids": refs(f'{ASG}.asg["db"].id')}]
        k = R(f"{AKS}.k", {"default_node_pool": [{"node_network_profile": [{}]}]},
              default_node_pool=[{"node_network_profile": profile}])
        given = make(*machine("web"), group("db"), k, R(f"{NSR}.r", INBOUND, **ends("web", "db")))
        self.assertEqual(compare(given, {**AZ, "db": f"{AKS}.k"})[0], {("web", "db")})


CONNECTOR, RUN = "google_vpc_access_connector", "google_cloud_run_v2_service"
RUNS = {"api": f"{RUN}.api", "db": f"{VM}.db"}


def connector(name="c", network="n"):
    return R(f"{CONNECTOR}.{name}", {"name": name, "region": "europe-west2"}, network=refs(f"{NETWORK}.{network}.name"))


def run(name="api", through="c"):
    values = {"template": [{"vpc_access": [{}]}]}
    return R(f"{RUN}.{name}", values, template=[{"vpc_access": [{"connector": refs(f"{CONNECTOR}.{through}.id")}]}])


def own_line(notes):
    return [n for n in notes if "connector rules" in n]


class Connectors(unittest.TestCase):
    def test_a_rule_naming_the_connectors_tags(self):
        for tag in ("vpc-connector", "vpc-connector-europe-west2-c"):
            with self.subTest(tag):
                given = make(net(), connector(), run(), vm("db", ["db"]), rule({"source_tags": [tag], "target_tags": ["db"]}))
                found, notes, _ = compare(given, RUNS)
                self.assertEqual(found, {("api", "db")})
                self.assertEqual(compare(given, RUNS, [("api", "db")])[0], set())
                self.assertEqual(own_line(notes), [
                    f"Google's own connector rules also let these reach everything on their network: {RUN}.api"])

    def test_another_connectors_tag(self):
        given = make(net(), connector(), run(), vm("db", ["db"]),
                     rule({"source_tags": ["vpc-connector-europe-west2-x"], "target_tags": ["db"]}))
        self.assertEqual(compare(given, RUNS)[0], set())

    def test_a_connector_user_is_never_a_target(self):
        given = make(net(), connector(), run(), vm("db", ["db"]), rule({"source_tags": ["db"]}))
        self.assertEqual(compare(given, RUNS)[0], set())

    def test_a_connector_on_another_network(self):
        given = make(net(), net("other"), connector(network="other"), run(), vm("db", ["db"]),
                     rule({"source_tags": ["vpc-connector"], "target_tags": ["db"]}))
        self.assertEqual(compare(given, RUNS)[0], set())

    def test_a_connector_placed_by_subnet(self):
        sub = R("google_compute_subnetwork.s", {"name": "s"}, network=refs(f"{NETWORK}.n.id"))
        c = R(f"{CONNECTOR}.c", {"name": "c", "region": "r", "subnet": [{"name": "s"}]},
              subnet=[{"name": refs("google_compute_subnetwork.s.name")}])
        given = make(net(), sub, c, run(), vm("db", ["db"]),
                     rule({"source_tags": ["vpc-connector"], "target_tags": ["db"]}))
        self.assertEqual(compare(given, RUNS)[0], {("api", "db")})

    def test_the_other_services_that_use_a_connector(self):
        to = refs(f"{CONNECTOR}.c.id")
        key = "run.googleapis.com/vpc-access-connector"
        services = [
            R("google_cloud_run_service.api", {"template": [{"metadata": [{}]}]},
              template=[{"metadata": [{"annotations": to}]}]),
            R("google_cloudfunctions_function.api", vpc_connector=to),
            R("google_cloudfunctions2_function.api", {"service_config": [{}]}, service_config=[{"vpc_connector": to}]),
            R("google_app_engine_standard_app_version.api", {"vpc_access_connector": [{}]},
              vpc_access_connector=[{"name": to}]),
            R("google_cloud_run_service.api",
              {"template": [{"metadata": [{"annotations": {key: "projects/p/locations/europe-west2/connectors/c"}}]}]}),
        ]
        for service in services:
            with self.subTest(service[0]):
                given = make(net(), connector(), service, vm("db", ["db"]),
                             rule({"source_tags": ["vpc-connector"], "target_tags": ["db"]}))
                self.assertEqual(compare(given, {**RUNS, "api": service[0]})[0], {("api", "db")})

    def test_a_connector_outside_the_plan_is_listed(self):
        service = R(f"{RUN}.api", {"template": [{"vpc_access": [{"connector": "projects/p/locations/r/connectors/x"}]}]})
        given = make(net(), service, vm("db", ["db"]), rule({"source_tags": ["vpc-connector"], "target_tags": ["db"]}))
        found, notes, _ = compare(given, RUNS)
        self.assertEqual(found, set())
        self.assertIn(f"network rules not traced: {FIREWALL}.r", notes)

    def test_a_state_file(self):
        service = R(f"{RUN}.api", {"template": [{"vpc_access": [{"connector": "/c"}]}]})
        at = R(f"{VM}.db", {"tags": ["db"], "network_interface": [{"network": "n"}]})
        given = make(R(f"{CONNECTOR}.c", {"id": "/c", "name": "c", "region": "r", "network": "n"}), service, at,
                     rule({"network": "n", "source_tags": ["vpc-connector-r-c"], "target_tags": ["db"]}))
        del given["configuration"]
        self.assertEqual(compare(given, RUNS)[0], {("api", "db")})

    def reach(self, *resources, ruled=True):
        firewall = [rule({"source_tags": ["vpc-connector"], "target_tags": ["db"]})] if ruled else []
        return compare(make(net(), connector(), vm("db", ["db"]), *resources, *firewall), RUNS)

    def test_a_connector_switched_off_is_no_connector(self):
        for references in (["var.connector"], [f"{CONNECTOR}.c.id", f"{CONNECTOR}.c", "terraform.workspace"]):
            with self.subTest(references[-1]):
                off = R(f"{RUN}.api", {"template": [{"vpc_access": [{"connector": None}]}]},
                        template=[{"vpc_access": [{"connector": {"references": references}}]}])
                found, notes, _ = self.reach(off)
                self.assertEqual(found, set())
                self.assertEqual(own_line(notes), [])
                self.assertFalse(any("not determined" in n for n in notes), notes)

    def test_annotations_that_are_known_and_name_no_connector(self):
        off = R("google_cloud_run_service.api",
                {"template": [{"metadata": [{"annotations": {"autoscaling.knative.dev/maxScale": "3"}}]}]},
                template=[{"metadata": [{"annotations": refs(f"{CONNECTOR}.c.name")}]}])
        given = make(net(), connector(), off, vm("db", ["db"]),
                     rule({"source_tags": ["vpc-connector"], "target_tags": ["db"]}))
        found, notes, _ = compare(given, {**RUNS, "api": off[0]})
        self.assertEqual(found, set())
        self.assertEqual(own_line(notes), [])

    def test_unknown_annotations_that_cannot_be_settled_are_listed(self):
        for references in ([f"{CONNECTOR}.c.name", f"{CONNECTOR}.c", "terraform.workspace"],
                           ["data.google_vpc_access_connector.d.id", "data.google_vpc_access_connector.d"]):
            with self.subTest(references[0]):
                service = R("google_cloud_run_service.api", {"template": [{"metadata": [{}]}]},
                            template=[{"metadata": [{"annotations": {"references": references}}]}])
                given = make(net(), connector(), service, vm("db", ["db"]))
                found, notes, _ = compare(given, {**RUNS, "api": service[0]})
                self.assertIn("network membership not determined for: google_cloud_run_service.api", notes)

    def test_a_connector_that_cannot_be_told_is_listed_without_any_rule(self):
        service = R(f"{RUN}.api", {"template": [{"vpc_access": [{}]}]},
                    template=[{"vpc_access": [{"connector": {"references": ["local.connector"]}}]}])
        _, notes, _ = self.reach(service, ruled=False)
        self.assertIn(f"network membership not determined for: {RUN}.api", notes)
        self.assertEqual(own_line(notes), [])

    def test_another_projects_connector_of_the_same_name(self):
        for path in ("projects/other/locations/europe-west2/connectors/c",
                     "projects/p/locations/us-central1/connectors/c"):
            with self.subTest(path):
                mine = R(f"{CONNECTOR}.c", {"name": "c", "region": "europe-west2", "project": "p"},
                         network=refs(f"{NETWORK}.n.name"))
                service = R(f"{RUN}.api", {"template": [{"vpc_access": [{"connector": path}]}]})
                given = make(net(), mine, service, vm("db", ["db"]),
                             rule({"source_tags": ["vpc-connector"], "target_tags": ["db"]}))
                self.assertEqual(compare(given, RUNS)[0], set())
        ours = R(f"{RUN}.api", {"template": [{"vpc_access": [{"connector": "projects/p/locations/europe-west2/connectors/c"}]}]})
        given = make(net(), mine, ours, vm("db", ["db"]),
                     rule({"source_tags": ["vpc-connector"], "target_tags": ["db"]}))
        self.assertEqual(compare(given, RUNS)[0], {("api", "db")})

    def test_a_cloud_run_job(self):
        kind = "google_cloud_run_v2_job.api"
        job = R(kind, {"template": [{"template": [{"vpc_access": [{}]}]}]},
                template=[{"template": [{"vpc_access": [{"connector": refs(f"{CONNECTOR}.c.id")}]}]}])
        given = make(net(), connector(), job, vm("db", ["db"]),
                     rule({"source_tags": ["vpc-connector"], "target_tags": ["db"]}))
        self.assertEqual(compare(given, {**RUNS, "api": kind})[0], {("api", "db")})

    def test_no_connector_no_line(self):
        service = R(f"{RUN}.api", {"template": [{"vpc_access": []}]})
        _, notes, _ = compare(make(net(), service, vm("db")), RUNS)
        self.assertEqual(own_line(notes), [])
        self.assertFalse(any("not determined" in n for n in notes), notes)


if __name__ == "__main__":
    unittest.main()
