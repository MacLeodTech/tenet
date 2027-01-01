"""Compare a design with rendered Kubernetes manifests: the files, never a cluster.

Only names, labels and the few settings below are kept. Secrets, ConfigMaps and environment values are not."""
import json, os, posixpath, re
from pathlib import Path

import kubepolicy
from drift import InputError, parse_yaml, read, runtime
from exposure import inside

WORKLOADS = ("Deployment", "StatefulSet", "DaemonSet", "Job", "CronJob", "Pod", "ReplicaSet", "ReplicationController")
# Routes of ingress controllers and meshes, which can expose a service and are not read.
UNREAD_ROUTES = ("IngressRoute", "IngressRouteTCP", "IngressRouteUDP", "Route", "VirtualService")
# Host folders that hold the Docker socket.
HOLD_THE_SOCKET = ("/", "/run", "/var", "/var/run")
ROUTES = ("HTTPRoute", "GRPCRoute", "TLSRoute", "TCPRoute", "UDPRoute")
RAW_ROUTES = ("TLSRoute", "TCPRoute", "UDPRoute")   # these carry a port as it is
KUSTOMIZE = ("kustomization.yaml", "kustomization.yml", "Kustomization")
# Annotations by which each cloud keeps a load balancer off the internet.
INTERNAL = {"service.beta.kubernetes.io/azure-load-balancer-internal": "true",
            "networking.gke.io/load-balancer-type": "internal",
            "cloud.google.com/load-balancer-type": "internal",
            "service.beta.kubernetes.io/aws-load-balancer-scheme": "internal",
            "service.beta.kubernetes.io/aws-load-balancer-internal": "true"}
SOURCE_RANGES = "service.beta.kubernetes.io/load-balancer-source-ranges"
SCHEME = "service.beta.kubernetes.io/aws-load-balancer-scheme"
# runtime properties a pod shows
PROPERTIES = ("privileged", "host-network", "mounts-docker-socket")


def mapping(value):
    return value if isinstance(value, dict) else {}


def listing(value):
    return value if isinstance(value, list) else []


def parsed(name, text):
    """The documents of one file. No error quotes a line or value of it."""
    import yaml
    if name.lower().endswith(".json"):
        try:
            return [json.loads(text)]
        except (ValueError, RecursionError):
            pass   # read as YAML, which gives the line
    try:
        return list(yaml.safe_load_all(text))
    except yaml.YAMLError:
        if "{{" in text:
            raise InputError(f"{name}: is a template, not a manifest; render it first, for example with "
                             "`helm template`") from None
        parse_yaml(text, name)   # raises with the line number, or:
        raise InputError(f"{name}: not valid YAML") from None
    except Exception:   # a bad tag raises KeyError and the like, with the value in it
        raise InputError(f"{name}: not valid YAML") from None


def documents(name, text):
    """The objects of one file."""
    pending, objects, seen = parsed(name, text), [], set()
    while pending:
        one = pending.pop(0)
        if not isinstance(one, dict) or not one.get("apiVersion") or not isinstance(one.get("kind"), str): continue
        if one["kind"].endswith("List") and "items" in one:
            if id(one) not in seen: pending += listing(one["items"])   # an alias can hold itself
            seen.add(id(one))
        else: objects.append(one)
    return objects


def files(path):
    path = Path(path)
    if not path.is_dir(): return [path]
    found = []

    def unread(error):
        raise InputError(f"{Path(error.filename).name}: cannot be read ({type(error).__name__})")

    for folder, folders, names in os.walk(path, onerror=unread):
        folders[:] = sorted(f for f in folders if not f.startswith("."))
        if any(n in KUSTOMIZE for n in names):
            raise InputError(f"{Path(folder).name}: holds a kustomization, whose files are not what is deployed; "
                             "compare the output of `kubectl kustomize` instead")
        wanted = [n for n in sorted(names) if n.lower().endswith((".yaml", ".yml", ".json"))]
        for name in [*folders, *wanted]:
            if (Path(folder) / name).is_symlink():
                raise InputError(f"{name}: is a link, which is not followed; compare a folder of real files")
        found += [Path(folder) / n for n in wanted]
    return found


def holds_socket(volume):
    path = mapping(mapping(volume).get("hostPath")).get("path")
    if not isinstance(path, str): return False
    # Any slashes at the start are one to the node; normpath keeps two.
    return "docker.sock" in path or posixpath.normpath(re.sub("^/+", "/", path)) in HOLD_THE_SOCKET


def pod_of(one):
    """(labels, pod spec) of a workload."""
    if one["kind"] == "Pod": return mapping(mapping(one.get("metadata")).get("labels")), mapping(one.get("spec"))
    spec = mapping(one.get("spec"))
    if one["kind"] == "CronJob": spec = mapping(mapping(spec.get("jobTemplate")).get("spec"))
    template = mapping(spec.get("template"))
    return mapping(mapping(template.get("metadata")).get("labels")), mapping(template.get("spec"))


def inventory(path):
    """The workloads, and what leads into the cluster."""
    workloads, services, backends, unread, raw = [], [], [], [], []
    gateways = []
    policies, namespaces, unjudged = [], {}, []
    for file in files(path):
        name, text = read(file)
        for one in documents(name, text):
            meta, spec, kind = mapping(one.get("metadata")), mapping(one.get("spec")), one["kind"]
            named = str(meta.get("name") or meta.get("generateName"))
            namespace = str(meta["namespace"]) if meta.get("namespace") else None
            # Whatever has a pod template runs pods: a Rollout, a Knative service.
            if kind in WORKLOADS or listing(pod_of(one)[1].get("containers")):
                if kind == "ReplicaSet" and meta.get("ownerReferences"): continue
                labels, pod = pod_of(one)
                containers = [mapping(c) for key in ("containers", "initContainers") for c in listing(pod.get(key))]
                ports = [port for c in containers for port in map(mapping, listing(c.get("ports")))]
                outside = [port for port in ports if isinstance(port.get("hostPort"), int) and port["hostPort"]
                           and not str(port.get("hostIP", "")).startswith(("127.", "::1"))]
                if pod.get("hostNetwork") is True:
                    # The pod listens on the node's own interfaces, whatever hostIP says.
                    opened = {(port["containerPort"], port["containerPort"]) for port in ports
                              if isinstance(port.get("containerPort"), int)}
                else:
                    opened = {(port["hostPort"], port["containerPort"]) for port in outside
                              if isinstance(port.get("containerPort"), int)}
                workloads.append({
                    "kind": kind, "name": named, "namespace": namespace, "labels": labels,
                    "privileged": any(mapping(c.get("securityContext")).get("privileged") is True for c in containers),
                    "host-network": pod.get("hostNetwork") is True,
                    "mounts-docker-socket": any(map(holds_socket, listing(pod.get("volumes")))),
                    "images": [str(c["image"]) for c in [*containers, *map(mapping, listing(pod.get("ephemeralContainers")))]
                               if c.get("image")],
                    "host-ports": sorted({port["hostPort"] for port in outside}),
                    "host-port-pairs": sorted(opened),
                    "port-names": {str(port["name"]): port["containerPort"] for port in ports
                                   if port.get("name") and isinstance(port.get("containerPort"), int)},
                })
            elif kind == "NetworkPolicy" and str(one["apiVersion"]).startswith(("networking.k8s.io/", "extensions/")):
                policies.append(kubepolicy.policy_of(one))
            elif kind in kubepolicy.UNREAD or kind == "NetworkPolicy":
                unjudged.append(f"{kind} {named}")
            elif kind == "Namespace":
                namespaces[named] = mapping(meta.get("labels"))
            elif kind == "Gateway":
                gateways.append({"name": named, "namespace": namespace,
                                 "listeners": [mapping(one) for one in listing(spec.get("listeners"))]})
            elif kind in UNREAD_ROUTES:
                unread.append(f"{kind} {named}")
            elif kind == "Service" and one["apiVersion"] == "v1":
                annotations = mapping(meta.get("annotations"))
                internal = any(str(annotations.get(k)).lower() == v for k, v in INTERNAL.items()) \
                    and str(annotations.get(SCHEME)).lower() != "internet-facing"
                # (how it is open, whether source ranges narrow that way)
                ways = [("has externalIPs", False)] if listing(spec.get("externalIPs")) else []
                if spec.get("type") == "NodePort": ways.append(("is a NodePort", False))
                elif spec.get("type") == "LoadBalancer" and not internal: ways.append(("is a LoadBalancer", True))
                ranges = listing(spec.get("loadBalancerSourceRanges")) or \
                    [r.strip() for r in str(annotations.get(SOURCE_RANGES) or "").split(",") if r.strip()]
                services.append({"name": named, "namespace": namespace, "selector": mapping(spec.get("selector")),
                                 "open": ways[0][0] if ways else None, "ways": ways, "source-ranges": ranges,
                                 "ports": [p for p in map(mapping, listing(spec.get("ports")))
                                           if isinstance(p.get("port"), int)]})
            elif kind == "Ingress":
                rules = [p for r in listing(spec.get("rules")) for p in listing(mapping(mapping(r).get("http")).get("paths"))]
                for backend in [spec.get("defaultBackend"), *(mapping(p).get("backend") for p in rules)]:
                    target = mapping(mapping(backend).get("service")).get("name") or mapping(backend).get("serviceName")
                    if target: backends.append((f"Ingress {named}", str(target), namespace))
            elif kind in ROUTES:
                for rule in listing(spec.get("rules")):
                    for backend in map(mapping, listing(mapping(rule).get("backendRefs"))):
                        if kind in RAW_ROUTES and backend.get("name"):
                            raw.append({"route": f"{kind} {named}", "name": str(backend["name"]),
                                        "namespace": backend.get("namespace") or namespace, "own": namespace,
                                        "port": backend.get("port"), "kind": backend.get("kind") or "Service",
                                        "parents": [mapping(p) for p in listing(spec.get("parentRefs"))]})
                        if backend.get("kind") in (None, "Service") and backend.get("name"):
                            backends.append((f"{kind} {named}", str(backend["name"]),
                                             backend.get("namespace") or namespace))
    if not workloads:
        raise InputError(f"{Path(path).name}: no Kubernetes workload in it")
    return {"workloads": workloads, "services": services, "backends": backends, "unread": unread,
            "policies": policies, "namespaces": namespaces, "unjudged": unjudged,
            "raw-routes": raw, "gateways": gateways}


def same_namespace(one, other):
    """A namespace left unwritten may be any: manifests often get theirs when they are applied."""
    return one is None or other is None or one == other


def ways_in(inv):
    """([(workload, why it is reachable from outside)], [what could not be followed])."""
    open_services = [(f"Service {s['name']} {s['open']}", s) for s in inv["services"] if s["open"]]
    lost = []
    for source, target, namespace in inv["backends"]:
        mine = [s for s in inv["services"] if s["name"] == target and same_namespace(s["namespace"], namespace)]
        if not mine: lost.append(f"{source} leads to Service {target}, which is not in these files")
        open_services += [(f"{source} leads to Service {target}", s) for s in mine]
    reached = []
    for why, service in open_services:
        mine = selected(inv, service)
        if not mine: lost.append(f"{why}, but no workload here has the labels it selects")
        reached += [(w, why) for w in mine]
    reached += [(w, f"a container has hostPort {port}") for w in inv["workloads"] for port in w["host-ports"]]
    return reached, list(dict.fromkeys(lost))


def selected(inv, service):
    """The workloads a Service sends to."""
    selector = service["selector"]
    return [w for w in inv["workloads"] if selector and same_namespace(w["namespace"], service["namespace"])
            and all(w["labels"].get(k) == v for k, v in selector.items())]


def label(workload):
    namespace = f"{workload['namespace']}/" if workload["namespace"] else ""
    return f"{workload['kind']} {namespace}{workload['name']}"


def matches(workload, given):
    """Whether `name` or `namespace/name` is this workload."""
    namespace, _, name = str(given).rpartition("/")
    return workload["name"] == name and (not namespace or same_namespace(workload["namespace"], namespace))


def sources(arch, inv, holders, entries):
    """What lets more in to a part no actor connects to than the part says it admits."""
    listed = {}
    for n in arch["nodes"]:
        if "allowed-sources" not in (rt := runtime(n) or {}): continue
        for part in [n["unique-id"], *inside(arch, n["unique-id"])]:   # and what it holds
            listed.setdefault(part, []).append(rt["allowed-sources"])
    policies, found, unlisted, aside, seen = inv["policies"], [], [], [], {}
    for workload in inv["workloads"]:
        parts = holders.get(label(workload), [])
        if not parts or set(parts) & entries: continue
        part, mine = parts[0], [given for p in parts for given in listed.get(p, [])]
        allowed = None
        if mine:
            read = [kubepolicy.networks(x) for x in mine]
            if None in read:
                found.append(("path", part, f"node '{part}': runtime.allowed-sources is not a list of IP ranges"))
                continue
            allowed = [n for some in read for n in some]
        rules = kubepolicy.ingress_rules(workload, policies, seen)
        if allowed is not None and not kubepolicy.policies_on(workload, policies, "Ingress", seen):
            said = f"{part} ({label(workload)}) lists the sources it allows, but no NetworkPolicy"
            # A policy that is not read may be the one that limits it: say so rather than fail.
            found.append(("skipped", None, f"{said} that is read limits who may call it") if inv["unjudged"]
                         else ("path", part, f"{said} limits who may call it"))
        opened, apart = kubepolicy.open_beside(rules)
        # Where the sources are listed, another port is not another matter.
        if allowed is not None: opened, apart = list(dict.fromkeys([*opened, *apart])), []
        named = allowed is not None or any(kubepolicy.names_a_source(rule) for _, rule in rules)
        if named and opened:
            whom = "any pod in its namespace" if kubepolicy.only_its_namespace(rules) else "any pod or address"
            found.append(("path", part, f"'{part}' names who may call it, and NetworkPolicy {', '.join(opened)} also "
                                        f"lets {whom} in"))
        if named and apart:
            aside.append(f"{part} (NetworkPolicy {', '.join(apart)})")
        for policy, written, admitted in kubepolicy.ranges(rules):
            if kubepolicy.everywhere(written) and opened: continue
            if allowed is None:
                unlisted.append(f"{part} ({written})")
            elif kubepolicy.outside(admitted, allowed):
                found.append(("path", part, f"'{part}' admits {written} (NetworkPolicy {policy}), which its "
                                            "runtime.allowed-sources does not cover"))
    if unlisted:
        found.append(("skipped", None, "these admit IP ranges and have no runtime.allowed-sources, so how wide they "
                                       f"are was not judged: {', '.join(dict.fromkeys(unlisted))}"))
    if aside:
        found.append(("skipped", None, "open to anyone on ports that no rule naming a source lists, which was not "
                                       f"judged: {', '.join(dict.fromkeys(aside))}"))
    return list(dict.fromkeys(found))


def between(arch, inv, holders):
    """Access between parts that a NetworkPolicy names and the design does not have."""
    edges = {(c["source"]["node"], c["destination"]["node"]) for r in arch.get("relationships", [])
             if (c := r["relationship-type"].get("connects"))}
    policies, namespaces = inv["policies"], inv["namespaces"]
    mapped = [(w, holders[label(w)]) for w in inv["workloads"] if label(w) in holders]
    extra, unsure, seen = {}, set(), {}
    for source, sources in mapped:
        for destination, destinations in mapped:
            if set(sources) & set(destinations) or any((a, b) in edges for a in sources for b in destinations):
                continue
            by, untold = kubepolicy.reaches(source, destination, policies, namespaces, seen)
            pair = (sources[0], destinations[0])
            if by: extra.setdefault(pair, []).extend(by)
            elif untold: unsure.add(pair)
    found = [("path", a, f"'{a}' can reach '{b}' (NetworkPolicy {', '.join(dict.fromkeys(by))}), "
                         f"but the model has no connection {a} -> {b}") for (a, b), by in extra.items()]
    found += [("skipped", None, f"whether a NetworkPolicy lets '{a}' reach '{b}' could not be told from these files")
              for a, b in sorted(unsure - set(extra))]
    anyone = list(dict.fromkeys(p for w, parts in mapped if kubepolicy.unlimited(w, policies, seen) for p in parts))
    if anyone:
        found.append(("skipped", None, "no NetworkPolicy limits these to named sources, so any pod may reach them "
                                       f"and connections to them were not compared: {', '.join(anyone)}"))
    return found


def compare(arch, inv, entries, expected):
    """[(kind of finding, element, message)]. `entries` are the parts actors connect to."""
    found, holders = [], {}
    nodes = {n["unique-id"]: n for n in arch["nodes"]}
    for nid, node in nodes.items():
        rt = runtime(node) or {}
        if rt.get("external"): continue
        declared = "kubernetes-workload" in rt
        given = rt.get("kubernetes-workload", nid)
        wanted = given if isinstance(given, list) else [given]
        mine = [w for w in inv["workloads"] if any(matches(w, g) for g in wanted)]
        if mine:
            found += [("missing", nid, f"node '{nid}' maps to {g!r}, not deployed")
                      for g in wanted if not any(matches(w, g) for w in mine)]
        if not mine:
            elsewhere = [k for k in ("terraform-address", "compose-service") if k in rt]
            if elsewhere and not declared:
                found.append(("skipped", nid, f"node '{nid}' is deployed by {elsewhere[0].split('-')[0].title()}, "
                                              "so it was not compared"))
            elif declared or node.get("node-type") in expected or rt:
                found.append(("missing", nid, f"node '{nid}' maps to {given!r}, not deployed"))
            continue
        for workload in mine:
            holders.setdefault(label(workload), []).append(nid)
        for prop in PROPERTIES:
            if prop not in rt: continue
            # Declared true, one of the part's workloads having it is enough; otherwise none may.
            differing = [w for w in mine if w[prop] != rt[prop]]
            if rt[prop] is True and len(differing) < len(mine): continue
            for workload in differing:
                found.append(("drift", nid, f"node '{nid}' ({label(workload)}): {prop} is {workload[prop]} "
                                            f"deployed, model says {rt[prop]!r}"))
    for workload in inv["workloads"]:
        name = label(workload)
        parts = holders.get(name, [])
        if not parts: found.append(("unmodelled", None, f"{name} is deployed but not in the architecture"))
        part = parts[0] if parts else None
        for prop, what in (("privileged", "runs a privileged container"), ("host-network", "uses the node's network"),
                           ("mounts-docker-socket", "mounts the Docker socket")):
            if workload[prop] and not any(prop in (runtime(nodes[p]) or {}) for p in parts):
                found.append(("drift", part, f"{name} {what}; if that is meant, set runtime.{prop}: true on its part"))
    reached, lost = ways_in(inv)
    why = {}
    for workload, how in reached:
        why.setdefault(label(workload), []).append(how)
    for name, hows in why.items():
        parts = holders.get(name, [])
        if set(parts) & entries: continue
        subject = f"'{parts[0]}'" if parts else name
        found.append(("path", parts[0] if parts else None,
                      f"{subject} is reachable from outside the cluster ({'; '.join(dict.fromkeys(hows))}), "
                      "but no actor connects to it"))
    found += between(arch, inv, holders)
    found += sources(arch, inv, holders, entries)
    found += [("skipped", None, f"{text}, so it could not be followed") for text in lost]
    found += [("skipped", None, f"{route} is not read, so what it exposes is not judged") for route in inv["unread"]]
    found += [("skipped", None, f"{one} is not read, so what it allows is not judged") for one in inv["unjudged"]]
    return found
