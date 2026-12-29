"""The Azure and Google Cloud network rules that name both ends, so the direction needs no guessing from
address ranges: firewall rules by tag or service account (a VPC Access connector's tags among them), security
rules by application security group, and app access restrictions by subnet."""
import re
from access import INDIRECT, every_reference, expressions_of, in_module, key_of, picked, unindexed

NETWORK, SUBNETWORK, ACCOUNT = "google_compute_network", "google_compute_subnetwork", "google_service_account"
FIREWALL, CLUSTER, POOL = "google_compute_firewall", "google_container_cluster", "google_container_node_pool"
INSTANCES = ("google_compute_instance", "google_compute_instance_template", "google_compute_region_instance_template")
GROUPS = ("google_compute_instance_group_manager", "google_compute_region_instance_group_manager")
CONNECTOR, ANNOTATION = "google_vpc_access_connector", "run.googleapis.com/vpc-access-connector"
# Where each service that can use a connector writes it: the blocks down to it, then the argument.
CONNECTED = {"google_cloud_run_v2_service": (("template", "vpc_access"), "connector"),
             "google_cloud_run_v2_job": (("template", "template", "vpc_access"), "connector"),
             "google_cloud_run_service": (("template", "metadata"), "annotations"),
             "google_cloudfunctions_function": ((), "vpc_connector"),
             "google_cloudfunctions2_function": (("service_config",), "vpc_connector"),
             "google_app_engine_standard_app_version": (("vpc_access_connector",), "name")}
# The expressions of a block the configuration does not list, because a `dynamic` block made it.
UNSEEN = "unseen"


def short(value):
    """The last part of a Google name, path or URL."""
    return str(value).split("?")[0].rstrip("/").split("/")[-1]


class Plan:
    """A plan's resources, and what an argument of one of them names."""

    def __init__(self, plan, inventory):
        self.inventory, self.written = inventory, expressions_of(plan)
        self.instances, self.ids, self.shorts = {}, {}, {}
        for address, r in inventory.items():
            if r["mode"] != "managed": continue
            self.instances.setdefault(unindexed(address), []).append(address)
            names = ("id", "email", *(("name", "self_link") if r["type"] == NETWORK else ()))
            for name in names:
                if r["values"].get(name): self.ids[r["values"][name]] = address
            if r["type"].startswith("google_"):
                for name in ("id", "email", "name", "self_link"):
                    if r["values"].get(name):
                        self.shorts.setdefault((r["type"], short(r["values"][name])), set()).add(address)

    def known(self, value, types):
        """The address of the resource a written id, name or URL belongs to, else the value itself."""
        if value in self.ids: return self.ids[value]
        if not types[0].startswith("google_"): return value
        hits = set().union(*(self.shorts.get((t, short(value)), set()) for t in types))
        if len(hits) > 1: return None
        return hits.pop() if hits else short(value)

    def of_type(self, *types):
        return [(a, r["values"], self.written.get(unindexed(a), {}))
                for a, r in self.inventory.items() if r["type"] in types and r["mode"] == "managed"]

    def named(self, owner, value, refs, types):
        """The addresses of these types an argument of `owner` names, or the ids it writes when they are
        no resource of the plan. None when that cannot be told."""
        given = [v for v in (value if isinstance(value, list) else [value]) if v]
        if given and all(isinstance(v, str) for v in given):
            found = {self.known(v, types) for v in given}
            # A name two resources share is settled by the references instead, when there are any.
            if None not in found: return found
            if not refs: return None
        if any(r.startswith(("module.", "var.", "local.", "data.")) for r in refs): return None
        prefix, found = in_module(owner), set()
        by_instance = any(r in ("each.key", "count.index") for r in refs)
        blocks = {prefix + unindexed(".".join(r.split(".")[:2])) for r in refs if r.split(".")[0] in types}
        by_value = any(r.split(".")[:2] == ["each", "value"] for r in refs) and not by_instance
        for block in blocks:
            all_of = [a for a in self.instances.get(block, []) if in_module(a) == prefix]
            keys = {key_of(owner)} if by_instance else picked(refs, block)
            # `[asg["web"].id, asg[each.value].id]`: the named one is known, the other is not.
            if keys and by_value: return None
            chosen = [a for a in all_of if key_of(a) in keys] if keys else all_of
            if not chosen or not keys and len(chosen) > 1: return None
            found.update(chosen)
        return found or None

    def argument(self, owner, values, written, name, types):
        """`named` for one argument; an empty set when it is not written at all."""
        value = values.get(name)
        # A plan writes null for what is known to be unset, and leaves out what it does not know yet.
        if name in values and value in (None, ""): return set()
        if written == UNSEEN:
            if name not in values or isinstance(value, list) and not all(value): return None
            return self.named(owner, value, [], types) if value else set()
        said = (written or {}).get(name)
        if not value and not said: return set()
        return self.named(owner, value, (said or {}).get("references") or [], types)


def blocks(values, written, name):
    """(values, expressions) of each nested block of this name.

    A `dynamic` block is left out of the configuration, so when there are more blocks than expressions none
    can be paired with its own, and all are given as UNSEEN. `written` is None without a configuration."""
    mine = values.get(name) or []
    said = written.get(name) if isinstance(written, dict) else None
    said = said if isinstance(said, list) else [said] if isinstance(said, dict) and "references" not in said else []
    unseen = written == UNSEEN or written is not None and len(mine) > len(said)
    for i in range(max(len(mine), len(said))):
        yield (mine[i] if i < len(mine) else {}) or {}, UNSEEN if unseen else said[i] if i < len(said) else {}


def strings(values, written, name):
    """A list of plain strings such as tags: (the set, whether it is all known)."""
    value = values.get(name)
    if value: return {v for v in value if v}, all(value)
    if written == UNSEEN: return set(), name in values
    return set(), not ((written or {}).get(name) or {}).get("references")


class Google:
    """Which instances each part stands for, with their tags, service accounts and networks."""

    def __init__(self, plan):
        self.plan = plan

    def member(self, address, tags_in, account_in, networks):
        """(tags, service accounts, networks or None, whether tags and accounts are all known)."""
        tags, complete = set(), True
        for values, written in tags_in:
            got, known = strings(values, written, "tags")
            tags, complete = tags | got, complete and known
        accounts = set()
        for values, written, name in account_in:
            got = self.plan.argument(address, values, written, name, (ACCOUNT,))
            accounts, complete = accounts | (got or set()), complete and got is not None
        return tags, accounts, networks, complete

    def network(self, address, values, written):
        """The network's address or name. A tuple instead stands for one that cannot be told: it matches the
        same expression written again, and nothing else."""
        got = self.plan.argument(address, values, written, "network", (NETWORK,))
        if got: return got
        subnets = self.plan.argument(address, values, written, "subnetwork", (SUBNETWORK,))
        found = set()
        for subnet in subnets or ():
            if subnet in self.plan.inventory:
                found |= self.network(subnet, self.plan.inventory[subnet]["values"],
                                      self.plan.written.get(unindexed(subnet)))
            else:
                found.add(("subnetwork", subnet))
        if found: return found
        said = written if isinstance(written, dict) else {}
        refs = tuple((said.get("network") or said.get("subnetwork") or {}).get("references") or ())
        if not refs or any(r.startswith(("each.", "count.")) for r in refs): return {("unknown", address)}
        return {("said", in_module(address), refs)}

    def of(self, address):
        """(values, expressions) of another resource of the plan."""
        return self.plan.inventory[address]["values"], self.plan.written.get(unindexed(address))

    def resource(self, address):
        """The members a resource of the plan stands for. None for one that cannot be told."""
        r = self.plan.inventory.get(address)
        if not r: return
        kind, values, written = r["type"], r["values"], self.plan.written.get(unindexed(address))
        if kind in INSTANCES:
            found = [self.network(address, *pair) for pair in blocks(values, written, "network_interface")]
            yield self.member(address, [(values, written)],
                              [(*pair, "email") for pair in blocks(values, written, "service_account")],
                              set().union(*found) or {("unknown", address)})
        elif kind in (CLUSTER, POOL):
            nodes = list(blocks(values, written, "node_config"))
            where = self.network(address, values, written) if kind == CLUSTER else set()
            if kind == POOL:
                clusters = self.plan.argument(address, values, written, "cluster", (CLUSTER,))
                for cluster in clusters or ():
                    if cluster in self.plan.inventory: where |= self.network(cluster, *self.of(cluster))
                where = where or {("unknown", address)}
            if nodes:
                yield self.member(address, nodes, [(*pair, "service_account") for pair in nodes], where)
            if kind == CLUSTER:
                for pool, mine, said in self.plan.of_type(POOL):
                    clusters = self.plan.argument(pool, mine, said, "cluster", (CLUSTER,))
                    if clusters is None: yield None
                    elif address in clusters: yield from self.resource(pool)
        elif kind in GROUPS:
            for pair in blocks(values, written, "version"):
                templates = self.plan.argument(address, *pair, "instance_template", INSTANCES)
                if templates is None or any(t not in self.plan.inventory for t in templates): yield None
                for template in templates or ():
                    yield from self.resource(template)

    def used(self, address):
        """The connectors a part names, by address or as written. None when that cannot be told."""
        r = self.plan.inventory[address]
        path, name = CONNECTED[r["type"]]
        pairs = [(r["values"], self.plan.written.get(unindexed(address)))]
        for block in path:
            pairs = [inner for values, written in pairs for inner in blocks(values, written, block)]
        found = set()
        for values, written in pairs:
            if name == "annotations":
                # A map with any unknown value is left out whole, so a map that is there is complete.
                if name in values:
                    value, refs = (values[name] or {}).get(ANNOTATION), []
                else:
                    said = (written.get(name) if isinstance(written, dict) else None) or {}
                    value, refs = None, said.get("references") or []
                    # A condition or a data source beside the connector leaves open whether there is one.
                    if any(not x.startswith(CONNECTOR + ".") for x in refs): return None
                if not value and not refs: continue
            else:
                value = values.get(name)
                if name in values and value in (None, ""): continue
                if written == UNSEEN and name not in values: return None
                refs = ((written if isinstance(written, dict) else {}).get(name) or {}).get("references") or []
                if not value and not refs: continue
            if value: found.add(self.plan.ids.get(value) or self.outside(value))
            else:
                got = self.plan.named(address, None, refs, (CONNECTOR,))
                if got is None: return None
                found |= got
        return found

    def outside(self, value):
        """A written connector: the plan's own of that name, else the value."""
        hits = self.plan.shorts.get((CONNECTOR, short(value))) or ()
        path = re.fullmatch(r"projects/([^/]+)/locations/([^/]+)/connectors/[^/]+", str(value))
        if path:
            hits = [h for h in hits
                    if all(self.plan.inventory[h]["values"].get(key) in (None, part)
                           for key, part in (("project", path[1]), ("region", path[2])))]
        return next(iter(hits)) if len(hits) == 1 else value

    def connector(self, connector):
        """The member using this connector makes a part: it has the connector's tags, on its network."""
        tags = {"vpc-connector"}
        if connector not in self.plan.inventory: return tags, set(), {("connector", connector)}, False
        values, written = self.of(connector)
        named = bool(values.get("name") and values.get("region"))
        if named: tags.add(f"vpc-connector-{values['region']}-{values['name']}")
        networks = self.plan.argument(connector, values, written, "network", (NETWORK,)) or set()
        if not networks:
            for pair in blocks(values, written, "subnet"):
                for subnet in self.plan.argument(connector, *pair, "name", (SUBNETWORK,)) or ():
                    if subnet in self.plan.inventory: networks |= self.network(subnet, *self.of(subnet))
        return tags, set(), networks or {("unknown", connector)}, named

    def connected(self, holders):
        """({part: the members its connectors make it}, parts whose connector cannot be told)."""
        found, unclear = {}, []
        for address in holders:
            if self.plan.inventory.get(address, {}).get("type") not in CONNECTED: continue
            used = self.used(address)
            if used is None: unclear.append(address)
            elif used: found[address] = [self.connector(c) for c in sorted(used)]
            if not all(m[3] for m in found.get(address, ())): unclear.append(address)
        return found, unclear

    def side(self, address, values, written, end):
        """(tags, accounts, known) a rule names at its source or target end."""
        tags, known = strings(values, written, f"{end}_tags")
        accounts = self.plan.argument(address, values, written, f"{end}_service_accounts", (ACCOUNT,))
        return tags, accounts or set(), known and accounts is not None


def google(plan, holders):
    """(paths, rules not traced, parts whose membership is not known, parts that use a connector)."""
    reader = Google(plan)
    senders, lost = reader.connected(holders)
    via = list(senders)
    rules = [(a, v, w) for a, v, w in plan.of_type(FIREWALL)
             if v.get("direction") != "EGRESS" and v.get("disabled") is not True and (v.get("allow") or w.get("allow"))]
    if not rules: return [], [], lost, via
    members, unclear = {}, lost
    for a in holders:
        found = list(reader.resource(a))
        members[a] = [m for m in found if m]
        if not all(m and m[3] for m in found): unclear.append(a)
    paths, untraced = [], []
    for address, values, written in rules:
        source, target = (reader.side(address, values, written, end) for end in ("source", "target"))
        if source[2] and not (source[0] or source[1]): continue   # addresses, not parts
        if not (source[2] and target[2]):
            untraced.append(address)
            continue
        network = reader.network(address, values, written)

        def joined(side, members):
            """The parts with a member on this end. A target that names nothing is the whole network."""
            tags, accounts, _ = side
            found = []
            for part, mine in members.items():
                matching = [m for m in mine if not (tags or accounts) or m[0] & tags or m[1] & accounts]
                if any(m[2] & network for m in matching): found.append(part)
                elif any(isinstance(n, tuple) for m in matching for n in m[2] | network):
                    untraced.append(address)
            return found

        # A part behind a connector only sends.
        sending = {part: mine + senders.get(part, []) for part, mine in members.items()}
        paths += [(a, b, address) for a in joined(source, sending) for b in joined(target, members) if a != b]
    return paths, untraced, unclear, via


ASG, NIC = "azurerm_application_security_group", "azurerm_network_interface"
ASSOCIATION = "azurerm_network_interface_application_security_group_association"
NSG, NSR = "azurerm_network_security_group", "azurerm_network_security_rule"
AKS, AKS_POOL = "azurerm_kubernetes_cluster", "azurerm_kubernetes_cluster_node_pool"
ASG_IDS = tuple(f"{end}_application_security_group_ids" for end in ("source", "destination"))


class Azure:
    """What each part's network interfaces say about it."""

    def __init__(self, plan):
        self.plan = plan

    def interfaces(self, address):
        """(owner, values, expressions) of each thing that configures an interface of this resource:
        a network interface, or a scale set's own interface block. None for one that cannot be told."""
        r = self.plan.inventory.get(address)
        if not r: return
        kind, values, written = r["type"], r["values"], self.plan.written.get(unindexed(address))
        if kind == NIC:
            yield address, values, written
        elif kind.endswith("virtual_machine_scale_set"):
            for pair in blocks(values, written, "network_interface"):
                yield (address, *pair)
        elif kind.endswith("virtual_machine"):
            named = self.plan.argument(address, values, written, "network_interface_ids", (NIC,))
            if named is None: yield None
            for nic in named or ():
                yield from self.interfaces(nic)

    def pools(self, address):
        """(owner, values, expressions) of each node pool of a cluster or pool. None for a pool that may be one."""
        r = self.plan.inventory.get(address)
        if not r or r["type"] not in (AKS, AKS_POOL): return
        values, written = r["values"], self.plan.written.get(unindexed(address))
        if r["type"] == AKS_POOL:
            yield address, values, written
            return
        for pair in blocks(values, written, "default_node_pool"):
            yield (address, *pair)
        for pool, mine, _ in self.plan.of_type(AKS_POOL):
            said = self.plan.written.get(unindexed(pool))
            clusters = self.plan.argument(pool, mine, said, "kubernetes_cluster_id", (AKS,))
            if clusters is None: yield None
            elif address in clusters: yield pool, mine, said

    def configurations(self, address):
        """(values, expressions) of every ip_configuration of the resource."""
        for found in self.interfaces(address):
            if found: yield from blocks(found[1], found[2], "ip_configuration")

    def groups(self, address):
        """(the application security groups the resource is in, whether all of them could be told)."""
        found, complete = set(), True
        def add(got):
            nonlocal complete
            found.update(got or ())
            complete = complete and got is not None
        for interface in self.interfaces(address):
            if interface is None:
                complete = False
                continue
            owner, values, written = interface
            for pair in blocks(values, written, "ip_configuration"):
                add(self.plan.argument(owner, *pair, "application_security_group_ids", (ASG,)))
            if owner != address or self.plan.inventory[owner]["type"] == NIC:
                for join, mine, said in self.plan.of_type(ASSOCIATION):
                    nic = self.plan.argument(join, mine, said, "network_interface_id", (NIC,))
                    if nic is None or owner in nic:
                        got = self.plan.argument(join, mine, said, "application_security_group_id", (ASG,))
                        add(got if nic is not None else None)
        for pool in self.pools(address):
            if pool is None:
                complete = False
                continue
            owner, values, written = pool
            for pair in blocks(values, written, "node_network_profile"):
                add(self.plan.argument(owner, *pair, "application_security_group_ids", (ASG,)))
        return found, complete


def inbound(rule):
    return str(rule.get("direction")).lower() == "inbound" and str(rule.get("access")).lower() == "allow"


def azure_rules(plan):
    """([(rule address, source groups, destination groups)], rules not traced)."""
    rules, untraced = [], []
    for address, values, written in plan.of_type(NSR):
        if not inbound(values): continue
        source, target = (plan.argument(address, values, written, name, (ASG,)) for name in ASG_IDS)
        if source == set() == target: continue   # addresses, not groups
        if source and target: rules.append((address, source, target))
        else: untraced.append(address)
    for address, values, written in plan.of_type(NSG):
        known, one_ended = set(), False
        for rule in values.get("security_rule") or []:
            source, target = ({plan.ids.get(v, v) for v in rule.get(name) or []} for name in ASG_IDS)
            known |= source | target
            if not inbound(rule): continue
            # An end with no address and no group is one the plan does not know yet.
            blank = any(not (ids or rule.get(f"{end}_address_prefix") or rule.get(f"{end}_address_prefixes"))
                        for ids, end in ((source, "source"), (target, "destination")))
            if blank: one_ended = True
            if not (source or target): continue
            if source and target: rules.append((address, source, target))
            else: one_ended = True
        # Until the ids are known the plan merges the references of every inline rule into one list.
        said = list(every_reference(written.get("security_rule") or {}))
        groups = [r for r in said if r.startswith(ASG + ".")]
        hidden = bool(groups) and not (plan.named(address, [], groups, (ASG,)) or {None}) <= known
        unread = not values.get("security_rule") and any(r.startswith(INDIRECT) for r in said)
        if one_ended or hidden or unread: untraced.append(address)
    return rules, untraced


def azure(plan, holders):
    """(paths, rules not traced, parts whose membership is not known)."""
    rules, untraced = azure_rules(plan)
    if not rules and not untraced: return [], [], []
    reader, members, unclear = Azure(plan), {}, []
    for address in holders:
        mine, complete = reader.groups(address)
        for group in mine: members.setdefault(group, []).append(address)
        if not complete: unclear.append(address)
    paths = [(a, b, rule) for rule, source, target in rules
             for s in source for t in target for a in members.get(s, []) for b in members.get(t, []) if a != b]
    return paths, untraced, unclear


APPS = re.compile(r"^azurerm_((linux|windows)_(web|function)_app|function_app_flex_consumption)$")
AZURE_SUBNET, SWIFT = "azurerm_subnet", "azurerm_app_service_virtual_network_swift_connection"
CONTAINER_APP, ENVIRONMENT = "azurerm_container_app", "azurerm_container_app_environment"


def sends_from(plan, reader, address):
    """(the subnets the resource sends its traffic from, whether all of them could be told)."""
    r = plan.inventory.get(address)
    if not r: return set(), True
    kind, values, written = r["type"], r["values"], plan.written.get(unindexed(address))
    found = []
    if APPS.match(kind):
        own = plan.argument(address, values, written, "virtual_network_subnet_id", (AZURE_SUBNET,))
        found.append(own)
        for join, mine, said in plan.of_type(SWIFT):
            app = plan.argument(join, mine, said, "app_service_id", (r["type"],))
            if app is None and own == set(): found.append(None)   # may be this app
            elif app and address in app:
                found.append(plan.argument(join, mine, said, "subnet_id", (AZURE_SUBNET,)))
    elif kind == CONTAINER_APP:
        named = plan.argument(address, values, written, "container_app_environment_id", (ENVIRONMENT,))
        if named is None: found.append(None)
        for environment in named or ():
            if environment in plan.inventory:
                found.append(plan.argument(environment, plan.inventory[environment]["values"],
                                           plan.written.get(unindexed(environment), {}),
                                           "infrastructure_subnet_id", (AZURE_SUBNET,)))
    elif kind in (AKS, AKS_POOL):
        for pool in reader.pools(address):
            if pool is None: found.append(None)
            else:
                found += [plan.argument(*pool, name, (AZURE_SUBNET,)) for name in ("vnet_subnet_id", "pod_subnet_id")]
    else:
        for interface in reader.interfaces(address):
            if interface is None: found.append(None)
            else:
                owner, mine, said = interface
                found += [plan.argument(owner, *pair, "subnet_id", (AZURE_SUBNET,))
                          for pair in blocks(mine, said, "ip_configuration")]
    return set().union(*(got or set() for got in found)), None not in found


def restrictions(plan, address):
    """(the subnets an app's access restrictions let in, whether all of them could be told)."""
    values, written = plan.inventory[address]["values"], plan.written.get(unindexed(address))
    allowed, complete = set(), True
    for mine, said in blocks(values, written, "site_config"):
        for rule, expressions in blocks(mine, said, "ip_restriction"):
            said_action = {} if expressions == UNSEEN else expressions.get("action") or {}
            action = rule.get("action") or said_action.get("constant_value") or "Allow"
            if action.lower() != "allow": continue
            got = plan.argument(address, rule, expressions, "virtual_network_subnet_id", (AZURE_SUBNET,))
            allowed |= got or set()
            # A rule that writes nothing to read and names no address is unread.
            if got is None or not (got or expressions or rule.get("ip_address") or rule.get("service_tag")):
                complete = False
        whole = said.get("ip_restriction") if isinstance(said, dict) else None
        if isinstance(whole, dict) and not mine.get("ip_restriction") \
                and any(r.startswith(INDIRECT) for r in whole.get("references") or []):
            complete = False
    return allowed, complete


def app_restrictions(plan, holders):
    """(paths, apps whose rules are not traced, parts whose subnet is not known)."""
    rules, untraced = {}, []
    for address in holders:
        if not APPS.match(plan.inventory.get(address, {}).get("type", "")): continue
        allowed, complete = restrictions(plan, address)
        if allowed: rules[address] = allowed
        if not complete: untraced.append(address)
    if not rules: return [], untraced, []
    reader, subnets, unclear = Azure(plan), {}, []
    for address in holders:
        mine, complete = sends_from(plan, reader, address)
        subnets[address] = mine
        if not complete: unclear.append(address)
    paths = [(a, b, b) for b, allowed in rules.items() for a, mine in subnets.items() if a != b and mine & allowed]
    return paths, untraced, unclear


def allowed_in(plan, inventory, holders):
    """([(source part, destination part, rule)], rules not traced, parts whose membership is not known,
    parts that use a VPC Access connector)."""
    read = Plan(plan, inventory)
    found = [google(read, holders), azure(read, holders), app_restrictions(read, holders)]
    lists = tuple(sorted({item for result in found for item in result[i]}) for i in range(3))
    return (*lists, sorted(found[0][3]))
