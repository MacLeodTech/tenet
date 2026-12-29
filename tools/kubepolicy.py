"""Which workloads Kubernetes NetworkPolicies let reach which.

Only access a rule names counts: a rule that picks particular pods or namespaces. With no policy, or a rule open to
any pod, everything is reachable; those workloads are listed, not reported one pair at a time. Ports are not compared.

A part no actor connects to is also held to what it says of itself: a policy that names who may call it must not let
anyone in as well, and the IP ranges it admits are those its runtime.allowed-sources lists.

Matching is in three values: True, False, and None where the files do not say (a namespace's labels, an address
range)."""

import ipaddress

# Policies of network plugins and the cluster-wide kinds, which are not read.
UNREAD = ("CiliumNetworkPolicy", "CiliumClusterwideNetworkPolicy", "GlobalNetworkPolicy", "AdminNetworkPolicy",
          "BaselineAdminNetworkPolicy", "ClusterNetworkPolicy")
NAME_LABEL = "kubernetes.io/metadata.name"


def mapping(value):
    return value if isinstance(value, dict) else {}


def listing(value):
    return value if isinstance(value, list) else []


def restricts(selector):
    """Whether a label selector picks out some and not all."""
    return bool(mapping(selector).get("matchLabels") or mapping(selector).get("matchExpressions"))


def selects(selector, labels):
    selector = mapping(selector)
    if any(labels.get(k) != v for k, v in mapping(selector.get("matchLabels")).items()): return False
    for one in map(mapping, listing(selector.get("matchExpressions"))):
        key, operator, values = one.get("key"), one.get("operator"), listing(one.get("values"))
        held = isinstance(key, str) and key in labels
        if operator == "In" and not (held and labels[key] in values): return False
        if operator == "NotIn" and held and labels[key] in values: return False
        if operator == "Exists" and not held: return False
        if operator == "DoesNotExist" and held: return False
    return True


def in_namespaces(selector, namespace, namespaces):
    """Whether a namespaceSelector picks this namespace."""
    if not restricts(selector): return True
    if namespace is None: return None
    labels = {**namespaces.get(namespace, {}), NAME_LABEL: namespace}
    if namespace not in namespaces:
        asked = [*mapping(selector.get("matchLabels")),
                 *(mapping(x).get("key") for x in listing(selector.get("matchExpressions")))]
        if any(k != NAME_LABEL for k in asked): return None
    return selects(selector, labels)


def same(one, other):
    return one is None or other is None or one == other


def peer_matches(peer, other, home, namespaces):
    """Whether a `from` or `to` entry of a policy in namespace `home` picks the workload."""
    if "ipBlock" in peer: return None
    spaces = peer.get("namespaceSelector")
    there = same(other["namespace"], home) if spaces is None else in_namespaces(spaces, other["namespace"], namespaces)
    if there is False or not selects(peer.get("podSelector"), other["labels"]): return False
    return there


def everywhere(cidr):
    """Whether an ipBlock's range is every address, however it is written."""
    return str(cidr).endswith("/0")


def open_to_any(rule, side):
    peers = [mapping(p) for p in listing(rule.get(side))]
    if not peers: return True
    return any("ipBlock" in p and everywhere(mapping(p["ipBlock"]).get("cidr")) or
               "ipBlock" not in p and not restricts(p.get("podSelector")) and not restricts(p.get("namespaceSelector"))
               for p in peers)


def policies_on(workload, policies, direction, seen):
    """The policies of this direction on a workload, worked out once. None apply on the node's network: what a
    plugin does there is undefined."""
    key = (id(workload), direction)
    if key not in seen:
        seen[key] = [] if workload["host-network"] else [
            p for p in policies if direction in p["types"] and same(p["namespace"], workload["namespace"])
            and selects(p["selector"], workload["labels"])]
    return seen[key]


def side(workload, other, policies, direction, namespaces, seen):
    """What `workload`'s policies say of traffic with `other`: (allowed, the policies naming it, a naming rule whose
    match cannot be told)."""
    mine = policies_on(workload, policies, direction, seen)
    if not mine: return True, [], False
    # A policy that applies only if an unwritten namespace is this one cannot be said to block anything.
    certain = any(p["namespace"] == workload["namespace"] for p in mine)
    allowed, named, unsure = False if certain else None, [], False
    peers_of = "from" if direction == "Ingress" else "to"
    for policy in mine:
        for rule in map(mapping, policy[direction]):
            if not listing(rule.get(peers_of)): allowed = True
            for peer in map(mapping, listing(rule.get(peers_of))):
                match = peer_matches(peer, other, policy["namespace"] or workload["namespace"], namespaces)
                if match: allowed = True
                elif match is None and allowed is False: allowed = None
                if restricts(peer.get("podSelector")) or restricts(peer.get("namespaceSelector")):
                    if match: named.append(policy["name"])
                    elif match is None and "ipBlock" not in peer: unsure = True
    return allowed, named, unsure


def unlimited(workload, policies, seen):
    """Whether any pod, or any pod beside it, may reach the workload."""
    mine = policies_on(workload, policies, "Ingress", seen)
    return not mine or any(open_to_any(mapping(rule), "from") for p in mine for rule in p["Ingress"])


def ingress_rules(workload, policies, seen):
    """[(policy name, rule)] of everything that lets traffic in to a workload."""
    return [(p["name"], mapping(rule)) for p in policies_on(workload, policies, "Ingress", seen) for rule in p["Ingress"]]


def names_a_source(rule):
    for peer in map(mapping, listing(rule.get("from"))):
        if "ipBlock" in peer:
            if not everywhere(mapping(peer["ipBlock"]).get("cidr")): return True
        elif restricts(peer.get("podSelector")) or restricts(peer.get("namespaceSelector")):
            return True
    return False


def ports_of(rule):
    """{(protocol, port)} a rule is limited to; None where it is not limited, or to a range."""
    ports = [mapping(p) for p in listing(rule.get("ports"))]
    if not ports or any(p.get("port") is None or "endPort" in p for p in ports): return None
    return {(str(p.get("protocol") or "TCP"), str(p["port"])) for p in ports}


def open_beside(rules):
    """(the policies that let anyone in, those whose open rule is only for ports no naming rule lists)."""
    naming = [ports_of(rule) for _, rule in rules if names_a_source(rule)]
    opened, aside = [], []
    for name, rule in rules:
        if not open_to_any(rule, "from"): continue
        ports = ports_of(rule)
        # A name may stand for any number, so only numbers can be told apart.
        numbered = lambda some: some is not None and all(port.isdigit() for _, port in some)
        apart = numbered(ports) and naming and all(numbered(n) and not n & ports for n in naming)
        (aside if apart else opened).append(name)
    return list(dict.fromkeys(opened)), list(dict.fromkeys(aside))


def only_its_namespace(rules):
    """Whether every open rule lets in no more than the pods beside the workload."""
    open_peers = [[mapping(p) for p in listing(rule.get("from"))] for _, rule in rules if open_to_any(rule, "from")]
    return all(peers and all("ipBlock" not in p and "namespaceSelector" not in p for p in peers
                             if open_to_any({"from": [p]}, "from")) for peers in open_peers)


def networks(given):
    """A design's allowed-sources as networks, or None where it is not a list of them."""
    given = [given] if isinstance(given, str) else given
    if not isinstance(given, list) or not all(isinstance(x, str) for x in given): return None
    try: return [ipaddress.ip_network(x, strict=False) for x in given]
    except ValueError: return None


def without(network, excepted):
    """A network as the networks left when another is taken out of it."""
    if network.version != excepted.version or not network.overlaps(excepted): return [network]
    return [] if network.subnet_of(excepted) else list(network.address_exclude(excepted))


def ranges(rules):
    """[(policy name, cidr as written, the networks it admits, or None)] of the ipBlock peers."""
    out = []
    for name, rule in rules:
        for peer in map(mapping, listing(rule.get("from"))):
            if "ipBlock" not in peer: continue
            block = mapping(peer["ipBlock"])
            try:
                left = [ipaddress.ip_network(str(block.get("cidr")), strict=False)]
                for but in listing(block.get("except")):
                    but = ipaddress.ip_network(str(but), strict=False)
                    left = [part for one in left for part in without(one, but)]
            except ValueError:
                left = None
            out.append((name, str(block.get("cidr")), left))
    return out


def outside(admitted, allowed):
    if admitted is None: return True
    # Two halves listed one by one cover the whole.
    listed = [one for version in (4, 6)
              for one in ipaddress.collapse_addresses(a for a in allowed if a.version == version)]
    return any(not any(one.version == a.version and one.subnet_of(a) for a in listed) for one in admitted)


def policy_of(one):
    spec, meta = mapping(one.get("spec")), mapping(one.get("metadata"))
    types = listing(spec.get("policyTypes")) or ["Ingress", *(["Egress"] if listing(spec.get("egress")) else [])]
    return {"name": str(meta.get("name")), "namespace": str(meta["namespace"]) if meta.get("namespace") else None, "selector": spec.get("podSelector"),
            "types": types, "Ingress": listing(spec.get("ingress")), "Egress": listing(spec.get("egress"))}


def reaches(source, destination, policies, namespaces, seen):
    """(the policies by which the source is named as reaching the destination, whether that cannot be told)."""
    arriving, by_ingress, unsure_in = side(destination, source, policies, "Ingress", namespaces, seen)
    leaving, by_egress, unsure_out = side(source, destination, policies, "Egress", namespaces, seen)
    if arriving is False or leaving is False: return [], False
    by = list(dict.fromkeys(by_ingress + by_egress))
    # One side that cannot be told leaves it unknown whether a named rule amounts to access.
    if arriving is None or leaving is None: return [], bool(by) or unsure_in or unsure_out
    return by, unsure_in or unsure_out
