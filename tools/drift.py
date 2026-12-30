#!/usr/bin/env python3
"""Compare a CALM architecture with what is actually deployed. Exit 1 on drift, 2 if it could not compare.
Adapters: compose (compose.yaml) | terraform (`terraform show -json` output) | kubernetes (rendered manifests).

A node names what it is deployed as in metadata: [{"runtime": {...}}]. With Compose and Kubernetes, the service
or workload name defaults to the node id. {"external": true} marks a part that is not deployed from here.
Environment variables are never read into the result."""
import json, sys, argparse
from pathlib import Path
import composed

COMPOSE_PROPS = ("networks", "internal-networks", "mounts-docker-socket", "reaches-external-network")
NOT_PROPS = ("compose-service", "terraform-address", "kubernetes-workload", "external", "allowed-sources")
# What a pod shows; a Terraform plan has no such thing.
POD_PROPS = ("privileged", "host-network")
# Node types that must be somewhere in a Compose file. Others are compared only if they are found.
EXPECTED_TYPES = ("service", "database")
# Terraform resources worth reporting when the design leaves them out; a plan has many helpers.
TF_TYPES = (
    # Azure
    "azurerm_postgresql_flexible_server", "azurerm_mysql_flexible_server", "azurerm_mssql_server",
    "azurerm_mssql_managed_instance", "azurerm_cosmosdb_account", "azurerm_cosmosdb_postgresql_cluster",
    "azurerm_mongo_cluster", "azurerm_redis_cache", "azurerm_managed_redis", "azurerm_storage_account",
    "azurerm_search_service", "azurerm_kusto_cluster", "azurerm_synapse_workspace", "azurerm_linux_web_app",
    "azurerm_windows_web_app", "azurerm_linux_function_app", "azurerm_windows_function_app",
    "azurerm_function_app_flex_consumption", "azurerm_container_app",
    "azurerm_app_service", "azurerm_function_app", "azurerm_logic_app_standard", "azurerm_static_web_app",
    "azurerm_container_group", "azurerm_linux_virtual_machine", "azurerm_windows_virtual_machine",
    "azurerm_kubernetes_cluster", "azurerm_lb", "azurerm_application_gateway",
    # Google Cloud
    "google_sql_database_instance", "google_alloydb_instance", "google_storage_bucket",
    "google_spanner_database", "google_bigquery_dataset", "google_bigtable_instance",
    "google_firestore_database", "google_redis_instance", "google_redis_cluster", "google_memcache_instance",
    "google_memorystore_instance", "google_compute_instance", "google_container_cluster",
    "google_cloud_run_service", "google_cloud_run_v2_service", "google_cloudfunctions_function",
    "google_cloudfunctions2_function", "google_app_engine_standard_app_version",
    "google_compute_forwarding_rule", "google_compute_global_forwarding_rule",
    # AWS
    "aws_db_instance", "aws_rds_cluster", "aws_docdb_cluster", "aws_neptune_cluster", "aws_redshift_cluster",
    "aws_redshiftserverless_workgroup", "aws_lightsail_database", "aws_timestreaminfluxdb_db_instance",
    "aws_dynamodb_table", "aws_opensearch_domain", "aws_elasticache_cluster",
    "aws_elasticache_replication_group", "aws_memorydb_cluster", "aws_s3_bucket", "aws_instance", "aws_lb",
    "aws_ecs_service", "aws_eks_cluster", "aws_lambda_function",)
LABELS = {"missing": "MISSING  ", "drift": "DRIFT    ", "unmodelled": "UNMODELLED  ",
          "unreachable": "UNREACHABLE  ", "path": "UNDOCUMENTED PATH  ", "skipped": "NOT COMPARED  "}
SEVERITY = {"missing": "error", "drift": "error", "unreachable": "error", "path": "error",
            "unmodelled": "warning", "skipped": "info"}


class InputError(Exception):
    """The deployment file cannot be compared. Never carries a line of the file: it may hold secrets."""


def runtime(node):
    metadata = node.get("metadata") or []
    for m in metadata if isinstance(metadata, list) else [metadata]:
        if isinstance(m, dict) and isinstance(m.get("runtime"), dict):
            return m["runtime"]
    return None


def read(path):
    name = Path(path).name
    if name == ".env" or name.startswith(".env.") or name.endswith(".env"):
        raise InputError(f"{name}: environment files are not read")
    try:
        data = Path(path).read_bytes()
        # Windows tools write a byte-order mark, and PowerShell's `>` writes UTF-16.
        return name, data.decode("utf-16" if data[:2] in (b"\xff\xfe", b"\xfe\xff") else "utf-8-sig")
    except (OSError, UnicodeDecodeError) as error:
        raise InputError(f"{name}: cannot be read ({type(error).__name__})") from None


def parse_yaml(text, name):
    import yaml
    try:
        return yaml.safe_load(text)
    except yaml.YAMLError as error:
        mark = getattr(error, "problem_mark", None)
        where = f" at line {mark.line + 1}" if mark else ""
        for tag in ("!reset", "!override"):   # Compose's own tags, for taking a value out when files are merged
            if f"'{tag}'" in str(getattr(error, "problem", "")):
                raise InputError(f"{name}: uses {tag}{where}, which is not read; compare the output of "
                                 "`docker compose config --no-interpolate` instead") from None
        raise InputError(f"{name}: not valid YAML{where}") from None


def refuse_composed(data, name):
    """A file that pulls in others cannot be read on its own."""
    services = data.get("services") if isinstance(data, dict) else None
    if isinstance(data, dict) and "include" in data or \
            isinstance(services, dict) and any("extends" in (s or {}) for s in services.values()):
        raise InputError(f"{name}: uses include or extends; compare the output of "
                         "`docker compose config --no-interpolate` instead")


def load_compose(path):
    """The Compose project at `path`: its own services and networks, and those of what it includes."""
    name, text = read(path)
    try:
        data = composed.assemble(path, parse_yaml(text, name), lambda other: parse_yaml(read(other)[1], other.name))
    except composed.Unread as error:
        raise InputError(str(error)) from None
    if not data["services"]:
        raise InputError(f"{name}: not a Compose file with services")
    return data


def compose_inventory(path):
    data = load_compose(path)
    nets = data.get("networks") or {}
    services = {name: s or {} for name, s in data["services"].items()}

    def networks(name, seen=()):
        """The networks of a service, or None when it uses the host's or another container's."""
        service = services.get(name, {})
        mode = str(service.get("network_mode") or "")
        if mode == "none":
            return []
        if mode.startswith("service:") and mode[8:] in services and name not in seen:
            return networks(mode[8:], (*seen, name))
        if mode == "host" or mode.startswith(("service:", "container:")):
            return None
        return list(service.get("networks") or ["default"])

    def unsettled(network):
        """Defined elsewhere, so whether it has a route out cannot be read here. Compose makes `default` itself."""
        return (nets.get(network) or {}).get("external") or network != "default" and network not in nets

    inv = {}
    for name, s in services.items():
        n = networks(name)
        internal = [x for x in n or [] if (nets.get(x) or {}).get("internal", False)]
        unknown = [x for x in n or [] if unsettled(x)]
        is_open = n is None or any(x not in internal and x not in unknown for x in n)
        inv[name] = {
            "unknown-networks": unknown,
            "networks": n,
            "internal-networks": internal,
            "mounts-docker-socket": any("docker.sock" in str(v) for v in s.get("volumes") or []),
            "reaches-external-network": True if is_open else None if unknown else False,
        }
    return inv, nets


def load_plan(path):
    name, text = read(path)
    try:
        data = json.loads(text)
        if not isinstance(data, dict):
            raise ValueError
        return name, data
    except ValueError:
        raise InputError(f"{name}: not the output of `terraform show -json` or `tofu show -json`") from None


def terraform_inventory(path):
    name, data = load_plan(path)
    try:
        # `show -json` of state has "values"; of a plan file it has "planned_values".
        root = (data.get("values") or data["planned_values"])["root_module"]
    except (KeyError, TypeError, AttributeError):
        raise InputError(f"{name}: not the output of `terraform show -json` or `tofu show -json`") from None
    inv = {}

    def walk(module):
        for r in module.get("resources", []):
            if r.get("deposed_key"):
                continue   # the object being replaced, not the one the address names
            inv[r["address"]] = {"type": r["type"], "mode": r.get("mode", "managed"),
                                 "values": r.get("values") or {}, "sensitive": r.get("sensitive_values") or {}}
        for child in module.get("child_modules", []):
            walk(child)

    walk(root)
    if not inv:
        raise InputError(f"{name}: has no resources")
    return inv


def holds_true(marks):
    """Terraform marks a sensitive value, or anything inside it, with true."""
    if isinstance(marks, dict):
        marks = list(marks.values())
    return any(map(holds_true, marks)) if isinstance(marks, list) else marks is True


def addresses(named):
    """runtime.terraform-address is one address or a list of them."""
    return named if isinstance(named, list) else [named]


def instances(inv, address):
    """The resources an address names: itself, or each instance made with count or for_each."""
    if not isinstance(address, str):
        return []
    return [address] if address in inv else [a for a in inv if a.startswith(address + "[")]


def differs(have, want):
    if isinstance(have, list) and isinstance(want, list):
        return sorted(map(str, have)) != sorted(map(str, want))
    return have != want


def shown(text):
    """One line for a terminal or a build log: there "::" at the start and "##[" are commands."""
    line = "".join(c if c.isprintable() else " " for c in str(text)).replace("##[", "## [")
    return line.replace("::", ": :", 1) if line.lstrip().startswith("::") else line


def check(arch, inv, kind, report_types=None, plan=None, tf_dir=None):
    findings = []
    nodes = {n["unique-id"]: n for n in arch["nodes"]}
    connects = [(r["unique-id"], c["source"]["node"], c["destination"]["node"])
                for r in arch.get("relationships", [])
                if (c := r["relationship-type"].get("connects"))]

    def add(what, element, message):
        findings.append({"kind": what, "severity": SEVERITY[what], "source": "drift", "element": element,
                         "control": None, "message": message, "file": None, "line": None})

    if kind == "kubernetes":
        import kube   # these read this file
        from exposure import entry_points
        for what, element, message in kube.compare(arch, inv, entry_points(arch), EXPECTED_TYPES):
            add(what, element, message)
        return findings

    key = "compose-service" if kind == "compose" else "terraform-address"
    mapped, known, holders = {}, set(), {}
    for nid, node in nodes.items():
        rt = runtime(node) or {}
        if rt.get("external"):
            continue
        declared = key in rt
        address = rt.get(key, nid if kind == "compose" else None)
        several = kind == "terraform" and isinstance(address, list)
        if kind == "compose":
            found = [address] if address in inv else []
        else:
            matched = {a: instances(inv, a) for a in addresses(address)}
            found = [res for group in matched.values() for res in group]
            if several and found:
                for gone in (a for a, group in matched.items() if not group):
                    add("missing", nid, f"node '{nid}' maps to {gone!r}, not deployed")
        if not found:
            if not declared and "kubernetes-workload" in rt:
                add("skipped", nid, f"node '{nid}' is deployed by Kubernetes, so it was not compared")
            elif kind == "compose" and not declared and "terraform-address" in rt:
                add("skipped", nid, f"node '{nid}' is deployed by Terraform, so it was not compared")
            elif declared or kind == "compose" and (node.get("node-type") in EXPECTED_TYPES or rt):
                add("missing", nid, f"node '{nid}' maps to {address!r}, not deployed")
            elif kind == "terraform" and node.get("node-type") in EXPECTED_TYPES:
                add("skipped", nid, f"node '{nid}' has no runtime.terraform-address, so it was not compared")
            continue
        known.update(found)
        if kind == "terraform":
            for res in found:
                holders.setdefault(res, set()).add(nid)
        if kind == "compose":
            mapped[nid] = found[0]
        for prop, want in rt.items():
            if prop in NOT_PROPS:
                continue
            if kind == "compose":
                if prop in COMPOSE_PROPS:
                    have, unknown = inv[found[0]][prop], inv[found[0]]["unknown-networks"]
                    if unknown and (prop == "internal-networks" or have is None):
                        add("skipped", nid, f"node '{nid}': {prop} not verified: {', '.join(unknown)} is external "
                                            "or not defined in this file")
                    elif differs(have, want):
                        add("drift", nid, f"node '{nid}': {prop} is {have} in deployment, model says {want}")
                elif "terraform-address" not in rt and "kubernetes-workload" not in rt:   # otherwise it is theirs
                    add("skipped", nid, f"node '{nid}': runtime.{prop} is not something a Compose file shows; "
                                        f"known are {', '.join(COMPOSE_PROPS)}")
                    findings[-1]["severity"] = "warning"
            elif prop not in COMPOSE_PROPS and not (prop in POD_PROPS and "kubernetes-workload" in rt):
                # Of several resources, only those with the attribute can say what it is.
                holding = [r for r in found if prop in inv[r]["values"]] if several else found
                for res in holding or found:
                    have = inv[res]["values"].get(prop)
                    if not differs(have, want):
                        continue
                    shown = "(sensitive)" if holds_true(inv[res]["sensitive"].get(prop)) else repr(have)
                    where = f" ({res})" if res != address else ""
                    add("drift", nid, f"node '{nid}'{where}: {prop} is {shown} deployed, model says {want!r}")

    for res, info in inv.items():
        if res in known:
            continue
        if kind == "terraform" and (info["mode"] != "managed" or info["type"] not in (report_types or TF_TYPES)):
            continue
        add("unmodelled", None, f"{res} is deployed but not in the architecture")

    if kind == "terraform":
        edges = {(a, b) for _, a, b in connects}
        import access   # here: access reads the configuration with exposure, which imports this file
        paths, notes = access.find(plan or {}, inv, holders, report_types or TF_TYPES, tf_dir)
        for sources, targets, evidence in paths:
            pairs = {(a, b) for a in sources for b in targets}
            if set(sources) & set(targets) or pairs & edges:
                continue
            a, b = (" or ".join(f"'{n}'" for n in end) for end in (sources, targets))
            reverse = sorted((y, x) for x, y in pairs if (y, x) in edges)
            only = f" (it has only {reverse[0][0]} -> {reverse[0][1]})" if reverse else ""
            add("path", sources[0], f"{a} is given access to {b} ({', '.join(evidence)}), but the design has no "
                                    f"connection {' or '.join(sources)} -> {' or '.join(targets)}{only}")
        for note in notes:
            add("skipped", None, note)
        return findings

    for rid, a, b in connects:   # every modelled connection needs a shared network
        if a in mapped and b in mapped and mapped[a] != mapped[b]:
            one, two = inv[mapped[a]]["networks"], inv[mapped[b]]["networks"]
            if one is None or two is None:
                add("skipped", rid, f"'{rid}' ({a}->{b}): a service uses host or container networking, "
                                    "so reachability was not compared")
            elif not set(one) & set(two):
                add("unreachable", rid, f"'{rid}' ({a}->{b}) but they share no network")
    # forbidden reachability: the model has no edge, yet they share a network
    # By service: parts that run in one service share its connections, and a path is said once.
    covered = {frozenset((mapped[a], mapped[b])) for _, a, b in connects if a in mapped and b in mapped}
    ids = list(mapped)
    for i, a in enumerate(ids):
        for b in ids[i + 1:]:
            pair = frozenset((mapped[a], mapped[b]))
            if len(pair) == 1 or pair in covered:
                continue
            covered.add(pair)
            one, two = inv[mapped[a]], inv[mapped[b]]
            if set(one["internal-networks"]) & set(two["internal-networks"]):
                add("path", a, f"'{a}' and '{b}' share a network but the model has no relationship")
            elif shared := sorted(set(one["unknown-networks"]) & set(two["unknown-networks"])):
                add("skipped", None, f"'{a}' and '{b}' share {', '.join(shared)}, which is external or not defined "
                                     "in this file, so whether that is a path was not judged")
    return findings


if __name__ == "__main__":
    p = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    p.add_argument("--arch", required=True)
    given = p.add_mutually_exclusive_group(required=True)
    given.add_argument("--compose")
    given.add_argument("--terraform", help="path to `terraform|tofu show -json` output")
    given.add_argument("--kubernetes", help="a rendered manifest file, or a folder of them")
    p.add_argument("--tf-types", help="comma-separated resource types to report when the design leaves them out")
    p.add_argument("--tf-dir", help="folder of the root .tf files, so that locals in grants can be followed")
    p.add_argument("--json", action="store_true", help="print the findings as a JSON list")
    a = p.parse_args()
    arch = json.loads(Path(a.arch).read_text())
    plan = None
    import drift   # run as a script, this file is __main__: kube raises the module's InputError
    try:
        if a.kubernetes:
            import kube
            inv, kind = kube.inventory(a.kubernetes), "kubernetes"
        else:
            inv, kind = (compose_inventory(a.compose)[0], "compose") if a.compose \
                else (terraform_inventory(a.terraform), "terraform")
        if kind == "terraform":
            plan = load_plan(a.terraform)[1]
    except (InputError, drift.InputError) as error:
        print(shown(error), file=sys.stderr)
        sys.exit(2)
    found = check(arch, inv, kind, a.tf_types.split(",") if a.tf_types else None, plan, a.tf_dir)
    found += [{"kind": "skipped", "severity": "info", "source": "drift", "element": None, "control": None,
               "message": note, "file": None, "line": None}
              for note in (load_compose(a.compose)["notes"] if a.compose else [])]
    drifted = any(f["severity"] != "info" for f in found)
    lines = [LABELS[f.pop("kind")] + f["message"] for f in found]
    if a.json:
        print(json.dumps(found))
    else:
        if not drifted:
            print("No drift: deployment matches the architecture")
        for line in lines:
            print(shown(line))
    sys.exit(1 if (any(f["severity"] == "error" for f in found) if a.json else drifted) else 0)
