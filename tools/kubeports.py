"""SEC-PORT-01 on Kubernetes manifests: which database or admin ports are opened from outside the cluster.

A NetworkPolicy is not weighed, as a higher-priority Deny does not rescue an open firewall rule."""
import ipaddress

from kube import label, same_namespace
from network import PORTS, anywhere


def narrowed(ranges):
    """Whether these source ranges keep the whole internet out. One that cannot be read does not."""
    try:
        for given in ranges: ipaddress.ip_network(str(given).strip(), strict=False)
    except ValueError:
        return False
    return bool(ranges) and not any(map(anywhere, ranges))


def forwarded(entry, workloads):
    """(the numbers a Service port reaches, the name that no container declares or None)."""
    target = entry.get("targetPort")
    if target is None: target = entry.get("port")
    if not isinstance(target, (int, str)): return set(), "written as a targetPort that is not a port"
    if isinstance(target, str) and not target.isdigit():
        found = {w["port-names"][target] for w in workloads if target in w["port-names"]}
        return found, None if found else f"'{target}', which no container here declares"
    return {int(target)}, None


def open_ports(inv, selected):
    """([(workload or None, what is open)], [what could not be judged]). `selected(service)` gives its workloads."""
    faults, unverified = [], [f"{route} is not read, so a port it opens is not judged" for route in inv["unread"]]

    def judge(service, why, entries):
        workloads = selected(service)
        for entry in entries:
            if str(entry.get("protocol") or "TCP").upper() not in ("TCP", "UDP"): continue
            numbers, unnamed = forwarded(entry, workloads)
            if unnamed:
                unverified.append(f"Service {service['name']}: the port it forwards to is {unnamed}")
            port = entry.get("port")
            bad = sorted(n for n in numbers | {port} if n in PORTS)
            if not bad: continue
            to = f" (forwarded to {', '.join(map(str, sorted(numbers)))})" if numbers - {port} else ""
            said = f"port {port}{to} is open: {why}"
            faults.extend((w, said) for w in workloads or [None])

    for service in inv["services"]:
        for why, narrows in service["ways"]:
            if narrows and narrowed(service["source-ranges"]): continue
            judge(service, f"Service {service['name']} {why}", service["ports"])
    for raw in inv["raw-routes"]:
        route, name, number = raw["route"], raw["name"], raw["port"]
        parents = raw["parents"]
        # A route attached to Services only is a mesh's: traffic already inside the cluster.
        if parents and all(p.get("kind") == "Service" for p in parents): continue
        for parent in parents:
            if parent.get("kind") not in (None, "Gateway"): continue
            where = parent.get("namespace") or raw["own"]
            found = [g for g in inv["gateways"]
                     if g["name"] == parent.get("name") and same_namespace(g["namespace"], where)]
            if not found:
                unverified.append(f"{route}: Gateway {parent.get('name')} is not in these files, so the port it "
                                  "listens on was not judged")
            for listener in (one for g in found for one in g["listeners"]):
                if parent.get("sectionName") not in (None, listener.get("name")): continue
                if parent.get("port") not in (None, listener.get("port")): continue
                if str(listener.get("protocol")).upper() not in ("TCP", "UDP", "TLS"): continue
                if listener.get("port") in PORTS:
                    faults.append((None, f"listener port {listener['port']} is open: Gateway {parent.get('name')} "
                                         f"carries {route}"))
        if raw["kind"] != "Service":
            unverified.append(f"{route} leads to a {raw['kind']}, which is not read")
            continue
        matched = False
        for service in inv["services"]:
            if service["name"] != name or not same_namespace(service["namespace"], raw["namespace"]): continue
            entries = [p for p in service["ports"] if number is None or p.get("port") == number]
            matched = matched or bool(entries)
            judge(service, f"{route} leads to Service {name}", entries)
        if matched: continue
        if number in PORTS:
            faults.append((None, f"port {number} is open: {route} leads to Service {name}"))
        else:
            unverified.append(f"{route} leads to Service {name}, whose port is not in these files")
    for workload in inv["workloads"]:
        if workload["host-network"] and not workload["host-port-pairs"]:
            unverified.append(f"{label(workload)} uses the host network and declares no port, so what it opens "
                              "is not known")
        for host, container in workload["host-port-pairs"]:
            if host in PORTS or container in PORTS:
                to = f" (forwarded to {container})" if container != host else ""
                how = "it uses the host network" if workload["host-network"] else f"a container has hostPort {host}"
                faults.append((workload, f"port {host}{to} is open: {how}"))
    return unique(faults), list(dict.fromkeys(unverified))


def unique(faults):
    """Each fault once. A workload is a dict, so it cannot be a key."""
    found = []
    for one in faults:
        if one not in found: found.append(one)
    return found
