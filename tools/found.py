#!/usr/bin/env python3
"""The addresses and ports a Terraform plan or state states for the parts of a design, as JSON.

Nothing is guessed: a value the plan does not state is listed with the reason. Only address and port
attributes are read, and none that Terraform marks sensitive."""
import argparse, json, sys

from access import unindexed
from drift import InputError, addresses, holds_true, instances, load_plan, runtime, terraform_inventory
from netrules import AZURE_SUBNET, UNSEEN, Azure, Plan, blocks, sends_from

ENDPOINT, GATEWAY = "azurerm_private_endpoint", "azurerm_application_gateway"
BALANCER, BALANCER_RULE = "azurerm_lb", "azurerm_lb_rule"
NIC = "azurerm_network_interface"
# Only ports a caller uses. A container's "target_port" is the port behind its front, so it is not one.
DATABASES = ("aws_db_instance", "aws_rds_cluster")
# The types whose host name is where callers reach them. A cluster's is its control plane, so it is not one.
HOSTS = {"fqdn": ("azurerm_postgresql_flexible_server", "azurerm_postgresql_server",
                  "azurerm_mysql_flexible_server", "azurerm_mysql_server", "azurerm_mariadb_server", "azurerm_container_group"),
         "default_hostname": ("azurerm_linux_web_app", "azurerm_windows_web_app", "azurerm_app_service",
                              "azurerm_linux_function_app", "azurerm_windows_function_app", "azurerm_static_web_app",
                              "azurerm_static_site")}


class Strict(Plan):
    """`Plan`, never giving more than one resource for an argument that takes one, or one of several that
    share an id. Elsewhere in tenet too much is the careful answer; for an address it is a wrong one."""

    def __init__(self, plan, inventory):
        super().__init__(plan, inventory)
        self.by_id = {}
        for address, r in inventory.items():
            value = r["values"].get("id")
            if r["mode"] == "managed" and r["type"].startswith("azurerm_") and isinstance(value, str) and value:
                self.by_id.setdefault(value.lower(), []).append(address)   # Azure ids have no case

    def known(self, value, types):
        hits = self.by_id.get(value.lower()) if isinstance(value, str) else None
        if not hits: return super().known(value, types)
        mine = [a for a in hits if self.inventory[a]["type"] in types]
        return None if len(mine) > 1 else mine[0] if mine else value

    def argument(self, owner, values, written, name, types):
        said = (written or {}).get(name) if written != UNSEEN else None
        # `[count.index]` and `[count.index + 1]` are written alike, so only a known id says which.
        if isinstance(said, dict) and "count.index" in (said.get("references") or []):
            if self.known(values.get(name), types) not in self.inventory: return None
        got = super().argument(owner, values, written, name, types)
        return None if got and len(got) > 1 and not name.endswith("_ids") else got


class Reader:
    def __init__(self, plan, inventory):
        self.plan = Strict(plan, inventory)
        self.azure, self.inventory = Azure(self.plan), inventory
        self.types = tuple({r["type"] for r in inventory.values() if r["mode"] == "managed"})

    def hidden(self, address, name, key=None):
        """Whether Terraform marks the attribute sensitive: `name`, or `key` in any block called `name`."""
        marks = self.inventory[address]["sensitive"]
        marks = marks.get(name) if isinstance(marks, dict) else marks
        if key is None or marks is True: return holds_true(marks)
        return any(isinstance(m, dict) and holds_true(m.get(key)) for m in (marks if isinstance(marks, list) else [marks]))

    def of(self, address):
        r = self.inventory[address]
        return r["values"], self.plan.written.get(unindexed(address))

    def blocks(self, address, name):
        values, written = self.of(address)
        return blocks(values, written, name)

    def prefixes(self, subnets):
        """(the ranges of these subnets, their source); nothing when any of them cannot be told."""
        ranges = []
        for subnet in sorted(subnets or ()):
            r = self.inventory.get(subnet)
            mine = r["values"].get("address_prefixes") if r and not self.hidden(subnet, "address_prefixes") else None
            if not mine or not all(mine): return [], ""
            ranges += mine
        return ranges, f"subnet {', '.join(sorted(subnets))}" if ranges else ""

    def subnets_of(self, owner, pairs):
        """The subnets the `subnet_id` of each (values, expressions) names, or None when one cannot be told."""
        named = [self.plan.argument(owner, values, written, "subnet_id", (AZURE_SUBNET,)) for values, written in pairs]
        return None if None in named else set().union(*named)

    def endpoints(self, address):
        """(private endpoints of the resource, whether another might be one too)."""
        mine, unsure = [], False
        own = str(self.inventory[address]["values"].get("id") or "").lower()
        for endpoint, _, _ in self.plan.of_type(ENDPOINT):
            connections = list(self.blocks(endpoint, "private_service_connection"))
            if not connections: unsure = True
            for values, written in connections:
                target = values.get("private_connection_resource_id")
                if isinstance(target, str) and target:
                    # A written id is compared as it is: several resources may carry it.
                    if target.lower() == own: mine.append(endpoint)
                    elif target.lower() not in self.plan.by_id and target not in self.plan.ids: unsure = True
                    continue
                named = self.plan.argument(endpoint, values, written, "private_connection_resource_id", self.types)
                # An id that is no resource of the plan may still be this one's.
                if not named or not named <= set(self.inventory): unsure = True
                elif address in named: mine.append(endpoint)
        return mine, unsure

    def whole(self, address):
        """Whether every network interface the resource names is in the plan."""
        kind = self.inventory[address]["type"]
        if not kind.endswith("virtual_machine"): return True
        values, written = self.of(address)
        named = self.plan.argument(address, values, written, "network_interface_ids", (NIC,))
        return named is not None and named <= set(self.inventory)

    def frontends(self, address):
        """(values, expressions) of a gateway's frontends, or None when one is public or may be."""
        found_ = list(self.blocks(address, "frontend_ip_configuration"))
        for values, written in found_:
            if values.get("public_ip_address_id"): return None
            if written == UNSEEN:
                if "public_ip_address_id" not in values: return None
            elif "public_ip_address_id" in (written or {}): return None
        return found_ or None

    def interface_blocks(self, address):
        """(owner, values, expressions) of each ip_configuration of the resource's network interfaces."""
        for found_ in self.azure.interfaces(address):
            if found_:
                for values, written in blocks(found_[1], found_[2], "ip_configuration"):
                    yield found_[0], values, written

    def private_ips(self, address, endpoints):
        """(private addresses, the resources that state them); nothing when any of them is unknown."""
        stated = []   # (address or None, resource)
        if not self.whole(address): return [], ""
        for owner, values, _ in self.interface_blocks(address):
            stated.append((None if self.hidden(owner, "ip_configuration", "private_ip_address")
                           else values.get("private_ip_address"), owner))
        for endpoint in endpoints:
            for values, _ in self.blocks(endpoint, "private_service_connection"):
                stated.append((None if self.hidden(endpoint, "private_service_connection", "private_ip_address")
                               else values.get("private_ip_address"), endpoint))
        if self.inventory[address]["type"] == GATEWAY:
            for values, _ in self.frontends(address) or ():
                stated.append((None if self.hidden(address, "frontend_ip_configuration", "private_ip_address")
                               else values.get("private_ip_address"), address))
        if not stated or not all(ip for ip, _ in stated): return [], ""
        return [ip for ip, _ in stated], ", ".join(sorted({owner for _, owner in stated}))

    def reached_subnets(self, address, endpoints):
        """The subnets the resource is reached in, or None when one cannot be told."""
        if not self.whole(address): return None
        found_ = [self.subnets_of(owner, [(values, written)]) for owner, values, written in self.interface_blocks(address)]
        for endpoint in endpoints:
            found_.append(self.subnets_of(endpoint, [self.of(endpoint)]))
        values, written = self.of(address)
        found_.append(self.plan.argument(address, values, written, "delegated_subnet_id", (AZURE_SUBNET,)))
        if self.inventory[address]["type"] == GATEWAY:
            found_.append(self.subnets_of(address, self.frontends(address) or []))
        return None if None in found_ else set().union(*found_)

    def address(self, address):
        """(where the resource is reached, the source), from the first of: a private address, its subnet, a host name."""
        endpoints, unsure = self.endpoints(address)
        # One endpoint known and another that may be this resource's too would be part of the answer.
        if unsure and endpoints: return [], ""
        # A gateway is reached at its frontends: the subnet its instances sit in is no way in.
        if self.inventory[address]["type"] == GATEWAY and self.frontends(address) is None: return [], ""
        ips, source = self.private_ips(address, endpoints)
        if ips: return ips, source
        subnets = self.reached_subnets(address, endpoints)
        if subnets is None: return [], ""
        if subnets: return self.prefixes(subnets)
        # A private endpoint that may be this resource's would make its public name the wrong address.
        if unsure or endpoints: return [], ""
        for name, types in HOSTS.items():
            if self.inventory[address]["type"] not in types: continue
            value = self.inventory[address]["values"].get(name)
            if value and not self.hidden(address, name): return [value], address
        return [], ""

    def sends(self, address):
        """(where the resource sends from, the source): static private addresses, else every subnet it sends from.
        None for the values when a subnet cannot be told."""
        if not self.whole(address): return None, ""
        static = [(values.get("private_ip_address"), owner) for owner, values, _ in self.interface_blocks(address)
                  if str(values.get("private_ip_address_allocation")).lower() == "static"
                  and not self.hidden(owner, "ip_configuration", "private_ip_address")]
        if static and len(static) == len(list(self.interface_blocks(address))) and all(ip for ip, _ in static):
            return [ip for ip, _ in static], ", ".join(sorted({owner for _, owner in static}))
        subnets, complete = sends_from(self.plan, self.azure, address)
        if not complete: return None, ""
        ranges, source = self.prefixes(subnets)
        return (ranges, source) if ranges or not subnets else (None, "")

    def ports(self, address):
        """(the ports a caller of the resource uses, where they are stated)."""
        kind, stated = self.inventory[address]["type"], []
        if kind in DATABASES and not self.hidden(address, "port"):
            stated = [(self.inventory[address]["values"].get("port"), address)]
        elif kind == GATEWAY:
            stated = [(values.get("port"), address) for values, _ in self.blocks(address, "frontend_port")
                      if not self.hidden(address, "frontend_port", "port")]
        elif kind == BALANCER:
            for rule, values, written in self.plan.of_type(BALANCER_RULE):
                mine = self.plan.argument(rule, values, written, "loadbalancer_id", (BALANCER,))
                if mine is None: return [], ""   # may be this balancer's, so the ports are not all known
                if address in mine:
                    port, protocol = values.get("frontend_port"), str(values.get("protocol")).lower()
                    # "All", or one not yet known, is no transport a rule may name.
                    if protocol == "udp" and isinstance(port, int) and port > 0: port = f"{port}/udp"
                    elif protocol != "tcp": port = None
                    stated.append((None if self.hidden(rule, "frontend_port") else port, rule))
        # 0 is a balancer's "every port", which no rule may ask for.
        if not stated or not all(isinstance(port, str) or isinstance(port, int) and port > 0 for port, _ in stated): return [], ""
        return [port for port, _ in stated], ", ".join(sorted({source for _, source in stated}))


def parts(arch):
    """The nodes that are deployed somewhere: not firewalls, actors, outside systems or groups."""
    holders = {(r.get("relationship-type") or {}).get("composed-of", {}).get("container")
               for r in arch.get("relationships", [])}
    for node in arch.get("nodes", []):
        if "guards" in node or node.get("node-type") == "actor" or node["unique-id"] in holders: continue
        named = runtime(node) or {}
        if not named.get("external"): yield node["unique-id"], named.get("terraform-address")


def together(read, instances_):
    """What `read` gives for every instance, or nothing when one of them gives nothing."""
    values, sources = [], []
    for instance in instances_:
        mine, source = read(instance)
        if not mine: return [], ""
        values += mine
        if source not in sources: sources.append(source)
    # A port is a number, or text when it is UDP.
    return sorted(set(values), key=lambda v: (isinstance(v, str), v)), ", ".join(sources)


def found(arch, plan, inventory):
    reader = Reader(plan, inventory)
    filled, unfilled, resolved = {}, [], {}

    def missing(part, value, why):
        unfilled.append({"part": part, "value": value, "why": why})

    sources = {(r.get("relationship-type") or {}).get("connects", {}).get("source", {}).get("node")
               for r in arch.get("relationships", [])}
    for part, named in parts(arch):
        if not named:
            missing(part, "address", "it has no runtime.terraform-address")
            continue
        each = {a: instances(inventory, a) for a in addresses(named)}
        deployed = [i for found_ in each.values() for i in found_]
        resolved[part] = deployed
        absent = [str(a) for a, found_ in each.items() if not found_]
        if absent or not deployed:
            missing(part, "address", f"{', '.join(absent)} is not in the plan")
            continue
        values, source = together(reader.address, deployed)
        if values: filled[part] = {"address": values, "address-source": source}
        else: missing(part, "address", "the plan states no address for it")
        senders = [reader.sends(i) for i in deployed]
        if any(mine is None for mine, _ in senders):
            missing(part, "sends-from", "the subnet it sends from cannot be told")
        elif any(mine for mine, _ in senders) and not all(mine for mine, _ in senders):
            missing(part, "sends-from", "where some of its instances send from cannot be told")
        elif all(mine for mine, _ in senders):
            values, source = together(reader.sends, deployed)
            filled.setdefault(part, {}).update({"sends-from": values, "sends-from-source": source})
        elif part in sources:
            missing(part, "sends-from", "the plan states no subnet or static address it sends from")
        values, source = together(reader.ports, deployed)
        if values: filled.setdefault(part, {}).update({"port": values, "port-source": source})
        # Only of the types a port is read from: of any other, none was looked for.
        elif any(inventory[i]["type"] in (*DATABASES, GATEWAY, BALANCER) for i in deployed):
            missing(part, "port", "the plan states no port for it")
    return {"parts": filled, "unfilled": unfilled, "resources": resolved}


if __name__ == "__main__":
    given = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    given.add_argument("--arch", required=True)
    given.add_argument("--tfshow", required=True)
    args = given.parse_args()
    try:
        with open(args.arch, encoding="utf-8") as f:
            design = json.load(f)
        inventory = terraform_inventory(args.tfshow)
        print(json.dumps(found(design, load_plan(args.tfshow)[1], inventory)))
    except (InputError, OSError, ValueError) as error:
        print(error, file=sys.stderr)
        sys.exit(2)
