"""SEC-PORT-01: which firewall rules of a plan let the whole internet reach a database or admin port.

Each resource type has a reader that turns it into rules of (sources, port ranges, note); `verdict` alone
decides. None means not known until apply. The port list lives here, so a design cannot shorten it."""
import ipaddress
import re

from exposure import EVERYONE, modules

PORTS = (22, 23, 445, 1433, 1521, 2375, 2376, 2379, 3306, 3389, 5432, 5439, 5900, 5984, 5985, 5986, 6379, 6380,
         8182, 9042, 9200, 9300, 10250, 11211, 27017)
EVERY_PORT = [(0, 65535)]
JUDGED = ("tcp", "6", "udp", "17", "-1", "all", "*")   # ICMP and the like have no ports
UNCHECKED = ("aws_lightsail_instance_public_ports", "google_compute_firewall_policy_rule",
             "google_compute_network_firewall_policy_rule", "google_compute_region_network_firewall_policy_rule",
             "google_compute_firewall_policy_with_rules", "google_compute_network_firewall_policy_with_rules",
             "azurerm_firewall_network_rule_collection", "azurerm_network_manager_admin_rule",
             "google_compute_region_network_firewall_policy_with_rules", "google_alloydb_instance",
             "azurerm_cosmosdb_account")


def anywhere(source):
    """Whether a source stands for the whole internet."""
    text = str(source).strip().lower()
    if text in ("*", "any") or text.split(".")[0] in EVERYONE: return True
    try:
        low, dash, high = text.partition("-")
        # A range is as wide as a block shorter than /8 when it holds more addresses than one /8.
        if dash: return int(ipaddress.ip_address(high.strip())) - int(ipaddress.ip_address(low.strip())) >= 2 ** 24
        return ipaddress.ip_network(text, strict=False).prefixlen < 8
    except ValueError: return False


def hidden(mark):
    """Whether an `after_unknown` mark hides a value or any item of a list."""
    return mark is True or (isinstance(mark, list) and True in mark)


def sources_of(values, unknown, keys):
    """The sources written under these keys; None when one is unknown and no known one is open."""
    found = []
    for key in keys:
        given = values.get(key)
        found += [s for s in (given if isinstance(given, list) else [given]) if s]
    if not any(map(anywhere, found)) and any(hidden(unknown.get(key)) for key in keys): return None
    return found


def ports_of(protocol, values, unknown, low="from_port", high="to_port", unsure=False):
    # 0 to 0 is how "all traffic" is written, so an unknown protocol may make this every port.
    if unsure and values.get(low) == 0 and values.get(high) == 0: return None
    if protocol is not None:
        protocol = str(protocol).lower()
        if protocol not in JUDGED: return []
        if protocol in ("-1", "all"): return EVERY_PORT
    if unknown.get(low) is True or unknown.get(high) is True: return None
    if values.get(low) is None or values.get(high) is None: return EVERY_PORT
    return [(int(values[low]), int(values[high]))]


def aws_rule(values, unknown, cidrs, protocol, prefixes):
    note = None
    if values.get(prefixes) or hidden(unknown.get(prefixes)):
        note = "its source is a prefix list, which is not checked"
    return sources_of(values, unknown, cidrs), ports_of(values.get(protocol), values, unknown, unsure=unknown.get(protocol) is True), note


CIDRS = ("cidr_blocks", "ipv6_cidr_blocks")


def security_group(values, unknown):
    marks = unknown.get("ingress") if isinstance(unknown.get("ingress"), list) else []
    for i, block in enumerate(values.get("ingress") or []):
        yield aws_rule(block, marks[i] if i < len(marks) else {}, CIDRS, "protocol", "prefix_list_ids")


def security_group_rule(values, unknown):
    if values.get("type") != "egress":
        yield aws_rule(values, unknown, CIDRS, "protocol", "prefix_list_ids")


def acl_entry(values, unknown, action):
    """One entry of a network ACL. A deny is skipped, but a deny above never rescues an open allow."""
    if str(values.get(action)).lower() != "deny":
        yield aws_rule(values, unknown, ("cidr_block", "ipv6_cidr_block"), "protocol", "prefix_list_id")


def network_acl(values, unknown):
    marks = unknown.get("ingress") if isinstance(unknown.get("ingress"), list) else []
    for i, block in enumerate(values.get("ingress") or []):
        yield from acl_entry(block, marks[i] if i < len(marks) else {}, "action")


def network_acl_rule(values, unknown):
    if values.get("egress") is not True: yield from acl_entry(values, unknown, "rule_action")


def ingress_rule(values, unknown):
    yield aws_rule(values, unknown, ("cidr_ipv4", "cidr_ipv6"), "ip_protocol", "prefix_list_id")


UNREADABLE = "unreadable"   # in place of ports: a port written in a way this check does not understand


def port_ranges(texts):
    """The ranges of texts such as "22", "3000-4000", "*" or "22,3389"."""
    found = []
    for part in (p.strip() for text in texts if text for p in str(text).split(",")):
        low, _, high = part.partition("-")
        if part == "*": found.append((0, 65535))
        elif low.strip().isdigit() and (not high or high.strip().isdigit()): found.append((int(low), int(high or low)))
        else: return UNREADABLE
    return found


def every_address(source):
    """Azure also takes these two short forms for every address."""
    return "0.0.0.0/0" if source in ("0.0.0.0", "/0") else source


def azure_rule(values, unknown):
    if str(values.get("direction")).lower() == "outbound" or str(values.get("access")).lower() == "deny": return
    keys = ("destination_port_range", "destination_port_ranges")
    given = [values.get(keys[0]), *(values.get(keys[1]) or [])]
    ports = port_ranges(given)
    if not ports and any(hidden(unknown.get(k)) for k in keys): ports = None
    if str(values.get("protocol") or "*").lower() not in JUDGED: ports = []
    keys = ("source_address_prefix", "source_address_prefixes")
    given = {k: [every_address(s) for s in v] if isinstance(v := values.get(k), list) else every_address(v)
             for k in keys}
    yield sources_of(given, unknown, keys), ports, None


def network_security_group(values, unknown):
    marks = unknown.get("security_rule") if isinstance(unknown.get("security_rule"), list) else []
    for i, block in enumerate(values.get("security_rule") or []):
        yield from azure_rule(block, marks[i] if i < len(marks) else {})


def nat_rule(values, unknown):
    """An Azure Firewall rule that forwards to an inside address: what it forwards to is the port that is reached."""
    given = values.get("translated_port")
    ports = port_ranges([given])
    if not ports and hidden(unknown.get("translated_port")): ports = None
    protocols = [str(p).lower() for p in values.get("protocols") or []]
    if protocols and not set(protocols) & {*JUDGED, "any"} and not hidden(unknown.get("protocols")): ports = []
    note = None
    if values.get("source_ip_groups") or hidden(unknown.get("source_ip_groups")):
        note = "its source is an IP group, which is not checked"
    sources = [every_address(s) for s in values.get("source_addresses") or []]
    yield sources_of({"source_addresses": sources}, unknown, ("source_addresses",)), ports, note


def blocks_of(values, unknown, name):
    """(block, its marks) of a list of blocks; (None, None) when the list itself is not known."""
    marks = unknown.get(name)
    if marks is True and not values.get(name): return [(None, None)]
    return [(block, marks[i] if isinstance(marks, list) and i < len(marks) else {})
            for i, block in enumerate(values.get(name) or [])]


def nat_rules(values, unknown):
    for block, marks in blocks_of(values, unknown, "rule"):
        if block is None: yield None, None, None
        else: yield from nat_rule(block, marks if isinstance(marks, dict) else {})


def nat_collection(values, unknown):
    if str(values.get("action") or "").lower() != "snat": yield from nat_rules(values, unknown)


def policy_group(values, unknown):
    for block, marks in blocks_of(values, unknown, "nat_rule_collection"):
        if block is None: yield None, None, None
        else: yield from nat_rules(block, marks if isinstance(marks, dict) else {})


FIREWALL_NAT = {"azurerm_firewall_nat_rule_collection": nat_collection,
                "azurerm_firewall_policy_rule_collection_group": policy_group}


DATABASE = "database"   # in place of ports: the rule opens a database's own port; its sources are already judged


def address_rule(start="start_ip_address", end="end_ip_address"):
    """The firewall rule of a managed database: a first and a last address."""
    def read(values, unknown):
        low, high = values.get(start), values.get(end)
        if unknown.get(start) is True or unknown.get(end) is True: yield None, DATABASE, None
        elif low and high:
            # 0.0.0.0 to 0.0.0.0 is Azure's "every Azure service", which is every Azure customer.
            span = int(ipaddress.ip_address(high)) - int(ipaddress.ip_address(low)) + 1
            if span > 2 ** 24 or (low == high == "0.0.0.0"): yield [f"{low} to {high}"], DATABASE, None
    return read


def block(value):
    """A nested block of a plan is a list of one."""
    return (value[0] if value else {}) if isinstance(value, list) else value if isinstance(value, dict) else {}


def cloud_sql(values, unknown):
    settings, marks = block(values.get("settings")), block(unknown.get("settings"))
    network, hides = block(settings.get("ip_configuration")), block(marks.get("ip_configuration"))
    if network.get("ipv4_enabled") is False: return
    # An unwritten block is unknown as a whole. Google's default is no authorised networks, so it is said, not failed.
    if unknown.get("settings") is True or marks.get("ip_configuration") is True:
        yield [], DATABASE, "its authorised networks are not known until apply, or it writes none"
        return
    allowed = network.get("authorized_networks") or []
    found = [n["value"] for n in allowed if n.get("value") and anywhere(n["value"])]
    mark = hides.get("authorized_networks")
    unsure = mark is True or any(isinstance(m, dict) and m.get("value") is True for m in mark or [])
    if found or unsure: yield found or None, DATABASE, None


def google_firewall(values, unknown):
    if values.get("disabled") is True or values.get("direction") == "EGRESS": return
    sources = sources_of(values, unknown, ("source_ranges",))
    limited = any(values.get(k) or hidden(unknown.get(k)) for k in ("source_tags", "source_service_accounts"))
    if sources == [] and not limited: sources = ["0.0.0.0/0"]   # Google's default for an ingress rule
    if unknown.get("allow") is True: yield sources, None, None
    marks = unknown.get("allow") if isinstance(unknown.get("allow"), list) else []
    for i, allow in enumerate(values.get("allow") or []):
        mark = marks[i] if i < len(marks) else {}
        protocol = str(allow.get("protocol") or "all").lower()
        ports = port_ranges(allow.get("ports") or [])
        if hidden(mark.get("ports")): ports = None
        elif not ports: ports = EVERY_PORT
        if protocol not in JUDGED and mark.get("protocol") is not True: ports = []
        yield sources, ports, None


DATABASE_RULES = ("postgresql_flexible_server", "mysql_flexible_server", "postgresql", "mysql", "mariadb", "mssql",
                  "sql", "cosmosdb_postgresql", "mongo_cluster", "horizondb", "synapse")
READERS = {"aws_security_group": security_group, "aws_default_security_group": security_group,
           "aws_security_group_rule": security_group_rule, "aws_vpc_security_group_ingress_rule": ingress_rule,
           "aws_network_acl": network_acl, "aws_default_network_acl": network_acl,
           "aws_network_acl_rule": network_acl_rule,
           "azurerm_network_security_group": network_security_group, "azurerm_network_security_rule": azure_rule,
           **{f"azurerm_{name}_firewall_rule": address_rule() for name in DATABASE_RULES},
           "azurerm_redis_firewall_rule": address_rule("start_ip", "end_ip"),
           "google_compute_firewall": google_firewall, "google_sql_database_instance": cloud_sql, **FIREWALL_NAT}
# Types that may hold their rules inline, and under which name.
INLINE = {"aws_security_group": "ingress", "aws_default_security_group": "ingress",
          "aws_network_acl": "ingress", "aws_default_network_acl": "ingress",
          "azurerm_network_security_group": "security_rule"}


def verdict(sources, ports):
    """Why a rule fails, or None."""
    if ports == DATABASE:
        if sources == []: return None
        if sources is None: return "its source is not known until apply"
        return f"lets the whole internet ({sources[0]}) reach the database"
    open_ones = None if sources is None else [str(s) for s in sources if anywhere(s)]
    if open_ones == []: return None
    if ports == UNREADABLE: return f"open to {open_ones[0] if open_ones else 'an unknown source'} and its port range cannot be read"
    listed = None if ports is None else [p for p in PORTS if any(low <= p <= high for low, high in ports)]
    if listed == []: return None
    if sources is None:
        return f"its source{' and ports are' if listed is None else ' is'} not known until apply"
    if listed is None: return f"open to {open_ones[0]} and its ports are not known until apply"
    return (f"lets the whole internet ({open_ones[0]}) reach port{'s' if len(listed) > 1 else ''} "
            f"{', '.join(map(str, listed))}")


def without_index(address):
    return re.sub(r"\[[^\]]*\]", "", address)


def written(plan):
    """For each resource block of the configuration: the names it writes."""
    return {prefix + r["address"]: set(r.get("expressions") or {})
            for prefix, module in modules((plan.get("configuration") or {}).get("root_module") or {})
            for r in module.get("resources", [])}


def check(resources, unknown, plan, types):
    """(faults, notes) as (address, text). A note about several resources has no address."""
    faults, notes, without = [], [], []
    names = written(plan)
    for r in resources:
        kind, address = r["type"], r["address"]
        if kind in UNCHECKED or kind in FIREWALL_NAT and kind not in types:
            notes.append((address, "this type is not checked by this control"))
        if kind not in types or kind not in READERS: continue
        values, marks = r.get("values") or {}, unknown.get(address) or {}
        inline = INLINE.get(kind)
        if inline and marks.get(inline) is True and not values.get(inline):
            # A group with no inline rules looks the same as this; only the configuration tells them apart.
            if inline in names.get(without_index(address), ()):
                faults.append((address, f"its {inline} rules are not known until apply"))
            else: without.append(address)
            continue
        if kind in FIREWALL_NAT and (values.get("network_rule_collection") or marks.get("network_rule_collection") is True):
            notes.append((address, "its network rules are not checked, only the NAT rules that forward traffic in"))
        for sources, ports, note in READERS[kind](values, marks):
            if why := verdict(sources, ports): faults.append((address, why))
            if note and verdict(["*"], ports): notes.append((address, note))
    if without:
        notes.append((None, f"these write no inline rules, or theirs are not known until apply: {', '.join(without)}"))
    return faults, notes
