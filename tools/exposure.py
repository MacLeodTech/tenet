"""SEC-EXPOSE-01: what on Azure, Google Cloud and AWS can be reached from the internet, and whether the design lets it be.

A part that an actor connects to may be public. Every other app must be restricted: on Azure, public access off
or deny by default with no allow rule open to everyone; on Google Cloud, ingress that is internal;
on AWS, and for gateways, load balancers and virtual machines on Azure and Google Cloud, each public switch (load
balancer scheme, public IP, open function URL, gateway endpoint) off. How a type is judged lives here, not in the control, so a
design cannot loosen it."""
import ipaddress
import re

from drift import addresses, instances, runtime

ENVIRONMENT = "azurerm_container_app_environment"
CONTAINER = "azurerm_container_app"
VAULT, BUS = "azurerm_key_vault", "azurerm_servicebus_namespace"
BUS_RULES = "azurerm_servicebus_namespace_network_rule_set"
# Azure types that can serve the internet and are not judged yet; each one in a plan is said.
UNCHECKED = ("azurerm_app_service", "azurerm_app_service_slot", "azurerm_function_app", "azurerm_function_app_slot",
             "azurerm_logic_app_standard", "azurerm_static_web_app", "azurerm_container_group",
             "google_app_engine_standard_app_version", "google_app_engine_flexible_app_version",
             "google_firebase_app_hosting_backend",
             "aws_cloudfront_distribution", "aws_globalaccelerator_accelerator", "aws_eip", "aws_eks_cluster",
             "aws_ecs_task_set", "aws_launch_template", "aws_elastic_beanstalk_environment", "aws_amplify_app",
             "aws_appsync_graphql_api", "aws_lightsail_instance", "aws_lightsail_container_service",
             "aws_ecs_express_gateway_service", "aws_launch_configuration", "aws_spot_fleet_request", "aws_ec2_fleet",
             "aws_appsync_api", "aws_globalaccelerator_custom_routing_accelerator", "aws_lightsail_distribution",
             "azurerm_virtual_machine_scale_set", "azurerm_cdn_endpoint", "google_compute_instance_from_template")
# Azure virtual machines have no public switch of their own: it is on the network interfaces they use.
MACHINES = ("azurerm_linux_virtual_machine", "azurerm_windows_virtual_machine", "azurerm_virtual_machine")
INTERFACE = "azurerm_network_interface"
# Service tags that stand for the internet, or for every Azure customer.
EVERYONE = ("internet", "azurecloud")


def first(value):
    return (value[0] if value else {}) if isinstance(value, list) else value or {}


def open_to_all(rule):
    """What makes an allow rule let anyone in, or None."""
    tag = str(rule.get("service_tag") or "")
    if tag.lower().split(".")[0] in EVERYONE: return f"service_tag {tag}"
    address = str(rule.get("ip_address") or rule.get("ip_address_range") or "")
    for part in address.split(","):
        try: network = ipaddress.ip_network(part.strip(), strict=False)
        except ValueError: continue
        if network.prefixlen < 8: return part.strip()
    return None


def allow_rules(rules):
    """(faults, notes) for the rules that let traffic in."""
    allows = [r for r in rules if str(r.get("action") or "Allow").lower() == "allow"]
    faults = [f"allow rule '{r.get('name') or '?'}' lets everyone in ({what})"
              for r in allows if (what := open_to_all(r))]
    notes = ["who its allow rules let in is not verified"] if allows and not faults else []
    return faults, notes


def web_app(values, unknown):
    if values.get("public_network_access_enabled") is False: return [], []
    site, hidden = first(values.get("site_config")), unknown.get("site_config")
    default = site.get("ip_restriction_default_action")
    if default != "Deny":
        if hidden is True or first(hidden).get("ip_restriction_default_action") is True:
            return ["ip_restriction_default_action is not known until apply"], []
        return [f"reachable from the internet: public_network_access_enabled is not false and "
                f"ip_restriction_default_action is {default or 'Allow'!r}"], []
    if first(hidden).get("ip_restriction") is True:
        return [], ["its allow rules cannot be told from the plan"]
    return allow_rules(site.get("ip_restriction") or [])


def rule_sets_of(app, plan, resources):
    """The values of the network rule sets kept apart from a Service Bus namespace (azurerm 3)."""
    found = [r for r in resources if r["type"] == BUS_RULES]
    if not found: return []
    block = re.sub(r"\[[^\]]*\]", "", app["address"])
    mine = []
    for rules in found:
        given = (rules.get("values") or {}).get("namespace_id")
        expression = (written_arguments(plan, rules["address"]) or {})
        refs = (expression.get("namespace_id") or {}).get("references") if isinstance(expression, dict) else None
        if given and given == app["values"].get("id") or any(re.sub(r"\[[^\]]*\]", "", x) == block for x in refs or []):
            mine.append(rules["values"])
    return mine


def private_store(kind, values, unknown, written):
    """A key vault or a Service Bus namespace: public unless switched off, or closed to all but what it lists."""
    if values.get("public_network_access_enabled") is False: return [], []
    name = "network_acls" if kind == VAULT else "network_rule_set"
    unsaid = ["who its allow rules let in is not verified"]
    # A block nobody wrote is computed, and Azure's own choice is to let everyone in.
    rules, hidden = first(values.get(name)), unknown.get(name) if name in written else None
    if rules.get("public_network_access_enabled") is False: return [], []
    if rules.get("default_action") == "Deny":
        if any(open_to_all({"ip_address": x if isinstance(x, str) else (x or {}).get("ip_mask")})
               for x in rules.get("ip_rules") or []):
            return public(f"{name}.ip_rules lets everyone in")
        listed = rules.get("ip_rules") or unknown_in(first(hidden).get("ip_rules"))
        return [], unsaid if listed else []
    if unknown_in(unknown.get("public_network_access_enabled")) or hidden is True \
            or unknown_in(first(hidden).get("default_action")):
        return unshown(f"{name} or public_network_access_enabled")
    return public(f"public_network_access_enabled is not false and {name} does not deny by default")


# For each Google Cloud type: the ingress values that keep the internet out, and those behind a load balancer.
INGRESS = {
    "google_cloud_run_v2_service": (("INGRESS_TRAFFIC_INTERNAL_ONLY", "INGRESS_TRAFFIC_NONE"),
                                    "INGRESS_TRAFFIC_INTERNAL_LOAD_BALANCER"),
    "google_cloud_run_v2_instance": (("INGRESS_TRAFFIC_INTERNAL_ONLY", "INGRESS_TRAFFIC_NONE"),
                                     "INGRESS_TRAFFIC_INTERNAL_LOAD_BALANCER"),
    "google_cloud_run_service": (("internal",), "internal-and-cloud-load-balancing"),
    "google_cloudfunctions2_function": (("ALLOW_INTERNAL_ONLY",), "ALLOW_INTERNAL_AND_GCLB"),
    "google_cloudfunctions_function": (("ALLOW_INTERNAL_ONLY",), "ALLOW_INTERNAL_AND_GCLB"),
}


def google_app(app):
    kind, values = app["type"], app["values"]
    block, key = None, "ingress_settings"
    if kind == "google_cloud_run_service": block, key = "metadata", "run.googleapis.com/ingress"
    elif kind == "google_cloudfunctions2_function": block = "service_config"
    elif kind.startswith("google_cloud_run_v2_"): key = "ingress"
    if block == "metadata":
        meta = first(values.get(block))
        # Terraform lists only the annotations it wrote in `annotations`; the rest are in `effective_annotations`.
        value = (meta.get("annotations") or {}).get(key) or (meta.get("effective_annotations") or {}).get(key)
    else:
        value = (first(values.get(block)) if block else values).get(key)
    internal_values, balancer = INGRESS[kind]
    if value in internal_values: return [], []
    if value == balancer:
        return [], ["ingress is through a load balancer; whether that one is public is not verified"]
    if value: return [f"reachable from the internet: its ingress is {value!r}"], []
    # A plan marks an unwritten ingress and one computed elsewhere the same way, so name both.
    return ["may be reachable from the internet: its ingress is unwritten (which means all traffic) or "
            "not known until apply"], []


def aws_app(kind, values, unknown):
    """One AWS public switch. Where the default is public, anything not shown to be closed fails."""
    def public(why): return [f"reachable from the internet: {why}"], []
    def unshown(what): return [f"may be reachable from the internet: {what} is unwritten (which means public) "
                               "or not known until apply"], []

    if kind in ("aws_lb", "aws_alb", "aws_elb"):
        # A Gateway Load Balancer has no public address and no `internal` setting.
        if values.get("internal") is True or values.get("load_balancer_type") == "gateway": return [], []
        return public("it is internet-facing (internal = false)") if values.get("internal") is False else unshown("internal")
    if kind == "aws_ecs_service":
        hidden = unknown.get("network_configuration")
        if hidden is True or first(hidden).get("assign_public_ip") is True:
            return ["network_configuration.assign_public_ip is not known until apply"], []
        given = first(values.get("network_configuration")).get("assign_public_ip")
        return public("network_configuration.assign_public_ip is true") if given is True else ([], [])
    if kind in ("aws_instance", "aws_spot_instance_request"):
        given = values.get("associate_public_ip_address")
        if given is True: return public("associate_public_ip_address is true")
        if given is False: return [], []
        # Failing here would fail every instance that leaves it to the subnet: the plan marks both the same way.
        return [], ["its public IP is unwritten (then its subnet decides) or not known until apply; not verified"]
    if kind == "aws_lambda_function_url":
        given = values.get("authorization_type")
        if given == "AWS_IAM":
            return [], ["its URL lets in only signed AWS requests (IAM); who may sign them is not verified"]
        return public("authorization_type is 'NONE'") if given == "NONE" else unshown("authorization_type")
    if kind == "aws_apprunner_service":
        ingress = first(first(values.get("network_configuration")).get("ingress_configuration"))
        given = ingress.get("is_publicly_accessible")
        if given is False: return [], []
        return public("is_publicly_accessible is true") if given is True else unshown("is_publicly_accessible")
    # The two API Gateway types: closing the default address leaves any custom domain.
    off = ([], ["its default address is off; whether a custom domain serves it is not verified"])
    if values.get("disable_execute_api_endpoint") is True: return off
    if kind == "aws_apigatewayv2_api":
        given = values.get("disable_execute_api_endpoint")
        return public("its default execute-api address is on") if given is False else unshown("disable_execute_api_endpoint")
    types = first(values.get("endpoint_configuration")).get("types")
    if types == ["PRIVATE"]: return [], []
    return public(f"its endpoint type is {', '.join(types)}") if types else unshown("endpoint_configuration.types")


def unknown_in(mask):
    """Whether anything under a part of after_unknown is unknown."""
    if isinstance(mask, dict): return any(map(unknown_in, mask.values()))
    if isinstance(mask, list): return any(map(unknown_in, mask))
    return mask is True


def blocks(values, unknown, name):
    """(block, its unknown marks) for each block of this name, or None when the plan cannot show them."""
    marks = unknown.get(name)
    if marks is True: return None
    return [(block, marks[i] if isinstance(marks, list) and i < len(marks) else {})
            for i, block in enumerate(values.get(name) or [])]


def closed(): return [], []
def public(why): return [f"reachable from the internet: {why}"], []
def unshown(what): return [f"may be reachable from the internet: {what} is not known until apply"], []


def given(block, marks, name):
    """Whether a block sets the argument; None when it does and the value is not known yet."""
    if marks is True or unknown_in(marks.get(name)): return None
    return bool(block.get(name))


def azure_frontend(kind, values, unknown):
    found = blocks(values, unknown, "frontend_ip_configuration")
    if found is None: return unshown("frontend_ip_configuration")
    for block, marks in found:
        address = given(block, marks, "public_ip_address_id")
        if address: return public("a front end has a public IP")
        if address is None: return unshown("a front end's public_ip_address_id")
        if kind != "azurerm_lb": continue
        if block.get("public_ip_prefix_id"): return public("a front end has a public IP prefix")
        # The provider computes the prefix, so a private front end shows it unknown too. A front end is in a
        # subnet or has a public address.
        if given(block, marks, "subnet_id") is False: return public("a front end is in no subnet")
    return closed()


def network_switch(kind, values, unknown):
    """An Azure or Google Cloud gateway, load balancer or virtual machine."""
    hidden = lambda name: unknown_in(unknown.get(name))
    if kind in ("azurerm_application_gateway", "azurerm_lb"): return azure_frontend(kind, values, unknown)
    if kind in ("azurerm_cdn_frontdoor_endpoint", "azurerm_frontdoor"):
        switch = "enabled" if kind == "azurerm_cdn_frontdoor_endpoint" else "load_balancer_enabled"
        return closed() if values.get(switch) is False else public("Front Door serves the internet")
    if kind == "google_api_gateway_gateway": return public("an API Gateway has a public address")
    if kind == "azurerm_api_management":
        if values.get("public_network_access_enabled") is False or values.get("virtual_network_type") == "Internal":
            return closed()
        if hidden("virtual_network_type"): return unshown("virtual_network_type")
        return public("virtual_network_type is not 'Internal' and public_network_access_enabled is not false")
    if kind.endswith("forwarding_rule"):
        if hidden("load_balancing_scheme"): return unshown("load_balancing_scheme")
        scheme = values.get("load_balancing_scheme")
        # Empty is a Private Service Connect endpoint; unwritten means EXTERNAL (global rules: EXTERNAL_MANAGED).
        if scheme is None: return public("load_balancing_scheme is unwritten, which means external")
        return public(f"load_balancing_scheme is {scheme!r}") if scheme.startswith("EXTERNAL") else closed()
    outer = blocks(values, unknown, "ip_configuration" if kind == INTERFACE else "network_interface")
    if outer is None: return unshown("which network interfaces it has")
    for block, marks in outer:
        if kind == INTERFACE:
            address = given(block, marks, "public_ip_address_id")
            if address: return public("it has a public IP")
            if address is None: return unshown("public_ip_address_id")
        elif kind.startswith("google_"):
            for name in ("access_config", "ipv6_access_config"):
                if block.get(name): return public(f"a network interface has an {name}")
                if marks is True or marks.get(name) is True: return unshown(name)
        else:
            inner = blocks(block, marks if isinstance(marks, dict) else {}, "ip_configuration")
            if inner is None: return unshown("ip_configuration")
            for address, at in inner:
                if address.get("public_ip_address"): return public("each machine gets a public IP")
                if at is True or at.get("public_ip_address") is True: return unshown("public_ip_address")
    return closed()


NETWORK = ("azurerm_application_gateway", "azurerm_lb", "azurerm_api_management", "azurerm_cdn_frontdoor_endpoint",
           "azurerm_frontdoor", INTERFACE, "azurerm_linux_virtual_machine_scale_set",
           "azurerm_windows_virtual_machine_scale_set", "azurerm_orchestrated_virtual_machine_scale_set",
           "google_compute_forwarding_rule", "google_compute_global_forwarding_rule", "google_api_gateway_gateway",
           "google_compute_instance", "google_compute_instance_template", "google_compute_region_instance_template")


def interfaces_of(plan, resources):
    """{virtual machine: (the network interfaces it is known to use, whether there may be others)}."""
    machines = [r for r in resources if r["type"] in MACHINES]
    cards = {r["address"]: r for r in resources if r["type"] == INTERFACE}
    if not machines or not cards: return {}
    from access import arguments, traced, unindexed   # they read this module
    from tied import referred
    configured = (plan.get("configuration") or {}).get("root_module")
    configuration = traced(plan, arguments(plan))[0] if configured else {}
    found = {}
    for machine in machines:
        ids = machine["values"].get("network_interface_ids") or []
        known = [a for a, card in cards.items() if (card["values"] or {}).get("id") in ids]
        if known:
            found[machine["address"]] = known, False
            continue
        mine = referred(configuration, cards, machine["address"], "network_interface_ids", (INTERFACE,))
        written = configuration.get(unindexed(machine["address"]), ("", "", {}))[2].get("network_interface_ids", [])
        # A local may stand for another interface; so may a variable or module output that led nowhere.
        more = any(x.startswith("local.") for x in written) or (
            any(x.startswith(("var.", "module.")) for x in written) and not any(x.startswith("@") for x in written))
        found[machine["address"]] = mine or [], more or not mine
    return found


def modules(module, prefix=""):
    """Each module of a plan's configuration, with the address prefix of what it declares."""
    yield prefix, module
    for name, call in (module.get("module_calls") or {}).items():
        yield from modules(call.get("module") or {}, f"{prefix}module.{name}.")


def environment_references(plan):
    """For each container app block: the environments it is written to be in, or None if that is not all of them."""
    found = {}
    for prefix, module in modules((plan.get("configuration") or {}).get("root_module") or {}):
        for r in module.get("resources", []):
            if r["address"].split(".")[0] != CONTAINER: continue
            refs = ((r.get("expressions") or {}).get("container_app_environment_id") or {}).get("references") or []
            blocks = set()
            for ref in refs:
                parts = ref.split("[")[0].split(".")
                data = parts[0] == "data"
                kind = parts[1 if data else 0]
                if kind == ENVIRONMENT: blocks.add(prefix + ".".join(parts[:3 if data else 2]))
                elif parts[0] not in ("each", "count"): blocks = None; break   # a variable may name any other
            found[prefix + r["address"]] = blocks or None
    return found


def written_arguments(plan, address):
    """The arguments someone wrote for a resource's block; all there could be where the plan has no configuration."""
    block = re.sub(r"\[[^\]]*\]", "", address)
    root = (plan.get("configuration") or {}).get("root_module")
    every = ("network_acls", "network_rule_set")
    if not root: return every
    return next((r.get("expressions") or {} for prefix, module in modules(root)
                 for r in module.get("resources", []) if prefix + r["address"] == block), every)


def data_resources(plan):
    """What the plan read from the cloud, which is not among the planned resources."""
    found, pending = [], [((plan.get("prior_state") or {}).get("values") or {}).get("root_module") or {}]
    while pending:
        module = pending.pop()
        found += [r for r in module.get("resources", []) if r.get("mode") == "data"]
        pending += module.get("child_modules", [])
    return found


def environments_of(app, plan, environments):
    """The environments of one container app: empty when they cannot be told."""
    known = app["values"].get("container_app_environment_id")
    if known: return [e for e in environments if e["values"].get("id") == known]
    block = re.sub(r"\[[^\]]*\]", "", app["address"])   # instances share their block
    mine = []
    for reference in environment_references(plan).get(block) or []:
        matched = [e for e in environments if re.sub(r"\[[^\]]*\]", "", e["address"]) == reference]
        if not matched: return []
        mine += matched
    return mine


def internal(environment):
    values = environment["values"]
    return values.get("internal_load_balancer_enabled") is True or values.get("public_network_access") == "Disabled"


def container_app(app, unknown, plan, environments):
    ingress, hidden = first(app["values"].get("ingress")), unknown.get("ingress")
    if hidden is True: return ["its ingress is not known until apply"], []
    if first(hidden).get("external_enabled") is True:
        return ["ingress.external_enabled is not known until apply"], []
    if ingress.get("external_enabled") is not True: return [], []
    if first(hidden).get("ip_security_restriction") is True:
        return ["ingress.external_enabled is true and its IP restrictions are not known until apply"], []
    rules = ingress.get("ip_security_restriction") or []
    if any(str(r.get("action")).lower() == "allow" for r in rules): return allow_rules(rules)
    mine = environments_of(app, plan, environments)
    if mine and all(internal(e) for e in mine): return [], []
    why = "its environment is not internal" if mine else "which environment it is in cannot be told"
    return [f"reachable from the internet: ingress.external_enabled is true, nothing limits who connects and {why}"], []


def entry_points(arch):
    """The parts an actor connects to."""
    actors = {n["unique-id"] for n in arch.get("nodes", []) if n.get("node-type") == "actor"}
    found = set()
    for r in arch.get("relationships", []):
        kind = r.get("relationship-type") or {}
        connects, interacts = kind.get("connects"), kind.get("interacts")
        if connects and connects["source"]["node"] in actors: found.add(connects["destination"]["node"])
        if interacts and interacts.get("actor") in actors: found.update(interacts.get("nodes") or [])
    return found


def inside(arch, part):
    """The parts a part contains, at any depth."""
    holds = {}
    for r in arch.get("relationships", []):
        for key in ("composed-of", "deployed-in"):
            if held := (r.get("relationship-type") or {}).get(key):
                holds.setdefault(held["container"], []).extend(held["nodes"])
    found, pending = [], [part]
    while pending:
        for member in holds.get(pending.pop(), []):
            if member not in found and member != part:
                found.append(member); pending.append(member)
    return found


def check(arch, part, resources, unknown, types, plan):
    """(violations, not-verified notes), as texts. `part` is None for the design as a whole."""
    nodes = {n["unique-id"]: n for n in arch.get("nodes", [])}
    entries = entry_points(arch)
    apps = {}
    for r in resources:
        if r["type"] in types: apps.setdefault(r["address"], []).append(r)
    faults, notes = [], []
    cards = interfaces_of(plan, resources) if INTERFACE in types else {}

    def named(node_id):
        """(the node's apps, addresses not in the plan)."""
        given = (runtime(nodes.get(node_id) or {}) or {}).get("terraform-address")
        mine, missing = [], []
        everything = {r["address"]: r for r in resources}
        for address in addresses(given) if given else []:
            matched = instances(everything, address)
            if not matched: missing.append(address)
            mine += [a for a in matched if a in apps]
            for machine in matched:
                if machine not in cards: continue
                used, more = cards[machine]
                if more:
                    notes.append(f"{machine}: which network interface it uses cannot be told from the plan; "
                                 "name the interface in runtime.terraform-address too")
                mine += [a for a in used if a in apps]
        return mine, missing

    if part is None:
        exempt = {a for node_id in entries for a in named(node_id)[0]}
        judged = [a for a in apps if a not in exempt]
        if not apps: notes.append("no listed app in the plan")
    else:
        members = inside(arch, part)
        judged = []
        for node_id in [part, *members]:
            node = nodes.get(node_id) or {}
            rt = runtime(node) or {}
            mine, missing = named(node_id)
            faults += [f"{address} is not in the plan" for address in missing]
            if node_id in entries: continue
            judged += [a for a in mine if a not in judged]
            if "terraform-address" in rt: continue
            if "compose-service" in rt:
                if node_id == part: notes.append("the node runs in Compose (runtime.compose-service)")
            elif node_id == part:
                if not members: notes.append("set runtime.terraform-address to say which app this is")
            elif node.get("node-type") in ("service", "webclient"):
                notes.append(f"'{node_id}' has no runtime.terraform-address, so no app of it was judged")
        if not judged and not faults and not notes and part not in entries and "terraform-address" in (runtime(nodes.get(part) or {}) or {}):
            notes.append("no listed app among the node's resources")

    environments = [r for r in [*resources, *data_resources(plan)] if r["type"] == ENVIRONMENT]
    hint = ("; if outside actors use it, connect an actor to that part itself and name it in the part's "
            "runtime.terraform-address") if part is None else ""
    for address in judged:
        for r in apps[address]:
            marks = unknown.get(address, {})
            if r["type"] == CONTAINER: found, said = container_app(r, marks, plan, environments)
            elif r["type"] in INGRESS: found, said = google_app(r)
            elif r["type"] in (VAULT, BUS):
                values, written = r["values"], written_arguments(plan, address)
                if apart := rule_sets_of(r, plan, resources) if r["type"] == BUS else []:
                    values = {**values, "network_rule_set": apart}
                    marks, written = {k: v for k, v in marks.items() if k != "network_rule_set"}, ("network_rule_set",)
                found, said = private_store(r["type"], values, marks, written)
            elif r["type"] in NETWORK: found, said = network_switch(r["type"], r["values"], marks)
            elif r["type"].startswith("aws_"): found, said = aws_app(r["type"], r["values"], marks)
            else: found, said = web_app(r["values"], marks)
            faults += [f"{address}: {text}{hint}" for text in found]
            notes += [f"{address}: {text}" for text in said]
    notes += [f"{r['address']}: this type is not checked by this control" for r in resources if r["type"] in UNCHECKED]
    return faults, list(dict.fromkeys(notes))
