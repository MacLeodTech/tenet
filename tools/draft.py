#!/usr/bin/env python3
"""Draft a design from a Terraform plan: a first version for a person to correct, not an approval.

The plan says what is deployed, so only the parts are written as fact. Anything that is a guess is a comment.
The draft holds addresses, types and names from the configuration, never a resource's values."""
import argparse, json, re, sys
from pathlib import Path

from access import ATTACHES, GRANTS, IDENTITIES, INDEX, SHARED, arguments, block_of, configured, in_module, unindexed
from drift import TF_TYPES, InputError, load_plan, terraform_inventory
from enforce import CONFIGURES
from exposure import check as exposure_check
from follow import followed, forwarded

CONTROLS = Path(__file__).resolve().parent.parent / "controls" / "examples"
# Part types that run something; every other part type holds data.
SERVICES = re.compile(r"_web_app$|_function_app|_container_app$|_app_service$|_logic_app|_static_web|_container_group$"
                      r"|virtual_machine|_cluster$|_lb$|_application_gateway$|_forwarding_rule$|_cloud_run_|_cloudfunctions"
                      r"|_app_engine_|_compute_instance$|^aws_instance$|^aws_ecs_service$|^aws_lambda_function$")
# The clusters that are data stores, not places to run code.
STORE_CLUSTERS = ("azurerm_cosmosdb_postgresql_cluster", "azurerm_mongo_cluster", "azurerm_kusto_cluster",
                  "aws_rds_cluster", "aws_docdb_cluster", "aws_neptune_cluster", "aws_redshift_cluster",
                  "aws_elasticache_cluster", "aws_memorydb_cluster", "google_redis_cluster")
# Resources that hold a setting of a store apart from it. The data checks judge a part by what its address list
# names, so a draft that left these out would report that the store cannot be judged.
SETTINGS = (*CONFIGURES, "aws_s3_bucket_public_access_block", "aws_s3_bucket_server_side_encryption_configuration")
# Ids that YAML reads as something other than text.
NOT_TEXT = ("true", "false", "null", "yes", "no", "on", "off")
RESERVED = ("system", "user")
GENERIC = ("this", "main", "default", "current")


def control_types(control):
    config = json.loads((CONTROLS / f"{control}.control.json").read_text())["config"]
    return {r["resource-type"] for check in config["enforcement"] for r in check.get("resources", [])}


def slug(text):
    return re.sub(r"[^a-z0-9]+", "-", str(text).lower()).strip("-")


def identifier(block, kind, used):
    modules_in = re.findall(r"module\.([^.\[]+)(?:\[\"?([^\]\"]*)\"?\])?", block)
    module = slug("-".join(part for pair in modules_in for part in pair if part))
    name = slug(block.rsplit(".", 1)[-1])
    short = slug(kind.split("_", 1)[-1])
    if name.replace("-", "_") in GENERIC or not name: name = module or short
    choices = [name, *([f"{module}-{name}"] if module else []), f"{name}-{short}", f"{short}-{name}"]
    choices = [c for c in choices if c not in NOT_TEXT and not c[:1].isdigit()]
    for choice in choices:
        if choice not in used and choice not in RESERVED: break
    else:
        n = 2
        while f"{choices[-1]}-{n}" in used: n += 1
        choice = f"{choices[-1]}-{n}"
    used.add(choice)
    return choice


def parts(inventory, refs):
    """[{id, block, type, addresses}] in the plan's order."""
    blocks = {}
    for address, r in inventory.items():
        if r["mode"] == "managed": blocks.setdefault(block_of(address), r["type"])
    # Which settings blocks each block is tied to, by a reference in either direction and within one module.
    tied = {}
    for other, kind in blocks.items():
        if kind in SETTINGS:
            for store in refs.get(unindexed(other), {}):
                tied.setdefault((in_module(other), store), []).append(other)
    used, found = set(), []
    for block, kind in blocks.items():
        if kind not in TF_TYPES: continue
        store = kind in STORE_CLUSTERS or not SERVICES.search(kind)
        addresses = [block]
        if store:
            mine = refs.get(unindexed(block), {})
            addresses += tied.get((in_module(block), unindexed(block)), [])
            addresses += [other for other, other_kind in blocks.items()
                          if other_kind in SETTINGS and unindexed(other) in mine
                          and in_module(other) == in_module(block) and other not in addresses]
        found.append({"id": identifier(block, kind, used), "block": block, "type": kind, "store": store,
                      "addresses": addresses})
    return found, blocks


def reaches(source, others, modules=frozenset({()})):
    """The instances of a block that a part refers to: those of its own module, else, across modules, those whose
    shared module instances agree. modules: the module instances the reference names, one set of them per way it
    is written."""
    path = lambda part: re.findall(rf"module\.([^.\[]+)({INDEX})?\.", part["block"])
    named = lambda part, keys: all(json.loads(index[1:-1]) == key for name, key in keys
                                   for module, index in path(part) if module == name and index)
    # "<name" keys say which instance of the reading module the reference holds for.
    own = lambda keys: [(name[1:], key) for name, key in keys if name.startswith("<")]
    others = [o for o in others if any(named(o, keys) and named(source, own(keys)) for keys in modules)]
    if not others: return []
    near = [o for o in others if in_module(o["block"]) == in_module(source["block"])]
    if near or unindexed(in_module(others[0]["block"])) == unindexed(in_module(source["block"])): return near
    return [o for o in others
            if all(a[1] == b[1] for a, b in zip(path(source), path(o)) if a[0] == b[0])]


def connections(found, configuration, links):
    """[(source id, destination id, why)]: where the configuration of one part leads to another."""
    by_block = {}
    for p in found: by_block.setdefault(unindexed(p["block"]), []).append(p)
    kind = lambda block: configuration[block][1]
    grants = [b for b in configuration if GRANTS.search(kind(b))]

    def granted(source, block, key):
        """The grants that give rights to this block: to it as an identity, or to a part's own identity."""
        for grant in grants:
            if block == source:
                if any(unindexed(ref).startswith(source[len(configuration[source][0]):] + ".identity")
                       for ref in configuration[grant][2]) and configuration[grant][0] == configuration[source][0]:
                    yield grant
            elif IDENTITIES.search(kind(block)) and block in links[grant] and links[grant][block].principal:
                # One for_each block holds several identities: a grant to "api" says nothing about "web".
                named = links[grant][block].named()
                if key is None or not named or key in named: yield grant

    out, seen_pairs = [], set()
    for p in found:
        source = unindexed(p["block"])
        if source not in configuration: continue
        pending, seen = [(source, [p["block"]], None)], {source}
        while pending:
            block, path, key = pending.pop(0)
            # What one instance of a for_each block leads to: all of them for the part itself or where the
            # instance used cannot be told, else the one used.
            steps = [(t, [t], True) for t, link in links.get(block, {}).items() if not GRANTS.search(kind(t))
                     and (block == source or key is None or None in link.own or key in link.own)]
            # What a grant names is only an end: walking on would borrow another identity's access.
            steps += [(t, [grant, t], False) for grant in granted(source, block, key) for t in links[grant] if t != block]
            for target, via, onward in steps:
                if target in by_block:
                    link = links.get(via[-2] if len(via) > 1 else block, {}).get(target)
                    for other in reaches(p, by_block[target], link.modules if link else frozenset({()})):
                        pair = p["id"], other["id"]
                        if other is p or pair in seen_pairs: continue
                        seen_pairs.add(pair)
                        through = [*path[1:], *via[:-1]]
                        why = f"{p['block']} refers to {other['block']}" + (f" through {', '.join(through)}" if through else "")
                        out.append((*pair, why))
                elif (onward and target not in seen
                      and (not any(s in kind(target) for s in SHARED) or kind(target).endswith("network_endpoint_group"))
                      and kind(target) not in SETTINGS
                      and (not IDENTITIES.search(kind(target)) or block == source or ATTACHES.search(kind(block)))):
                    seen.add(target)
                    # The instance this part uses of a helper made with for_each, if it names just one.
                    named = links[block][target].named() if target in links.get(block, {}) else set()
                    one = next(iter(named)) if len(named) == 1 else None
                    # One named outright replaces the key so far, unless the block also picks by its own key.
                    outright = one and "each.key" not in configuration[block][2]
                    pending.append((target, [*path, *via], one if outright else key or one))
    return out


def public(plan, inventory, found):
    """({part id: why it looks public}, [the public resources that are no part]).

    Only addresses are said: the exposure check's reasons quote values of the plan."""
    resources = [{"address": a, **r} for a, r in inventory.items() if r["mode"] == "managed"]
    unknown = {c["address"]: c["change"].get("after_unknown") or {}
               for c in plan.get("resource_changes") or [] if not c.get("deposed")}
    faults, _ = exposure_check({"nodes": [], "relationships": []}, None, resources, unknown,
                               control_types("sec-expose-01"), plan)
    open_ones = [a for a in inventory if any(fault.startswith(f"{a}: ") for fault in faults)]
    parts_public, others = {}, []
    for p in found:
        mine = [a for a in open_ones if block_of(a) == p["block"]]
        if not mine: continue
        why = f"looks public: {', '.join(mine)} (compare says why)"
        if sum(block_of(a) == p["block"] for a in inventory) > 1:
            why += f"; approving it covers every instance of {p['block']}"
        parts_public[p["id"]] = why
    blocks = {p["block"] for p in found}
    return parts_public, [a for a in open_ones if block_of(a) not in blocks]


def comment(text):
    """Text for a comment: on one line, whatever a name or key in it holds."""
    return "".join(c if c.isprintable() else " " for c in text)


def draft(plan, inventory=None, tf_dir=None):
    if inventory is None: inventory = inventory_of(plan)
    configuration = configured(plan)
    links, lost = followed(plan, arguments(plan), inventory, tf_dir)
    refs = {block: {target: link.ref for target, link in targets.items()} for block, targets in links.items()}
    found, blocks = parts(inventory, refs)
    if not found: raise InputError("the plan has no resource that a design would show as a part")
    judged_stores = control_types("sec-data-01")
    shown = {a for p in found for a in p["addresses"]}
    hidden = len([b for b in blocks if b not in shown])

    open_parts, others = public(plan, inventory, found)

    lines = ["# DRAFT of what a Terraform plan deploys. It is not an approved design: check every line.",
             f"# Not shown: {hidden} other resource blocks (networks, identities, settings and types not drafted).",
             *(comment(f"# Public and not drafted: {other}") for other in others),
             *([] if configuration else ["# The plan has no configuration (a state file?): no connections are "
                                         "suggested, and settings are not joined to their stores."]),
             *([comment(f"# Not followed: {', '.join(lost)}. Connections through these may be missing"
                        + ("." if tf_dir else "; give --tf-dir to read locals."))] if lost else []),
             "title: Drafted from a Terraform plan",
             "controls: [SEC-EXPOSE-01, SEC-PORT-01]",
             "nodes:",
             f"  system: {{type: system, name: System, contains: [{', '.join(p['id'] for p in found)}]}}"]
    for p in found:
        given = [json.dumps(a) for a in p["addresses"]]
        address = given[0] if len(given) == 1 else f"[{', '.join(given)}]"
        name = json.dumps(p["id"].replace("-", " ").capitalize())
        lines += [f"  {p['id']}:", f"    type: {'database' if p['store'] else 'service'}", f"    name: {name}"]
        if p["store"] and p["type"] in judged_stores: lines.append("    controls: [SEC-DATA-01]")
        lines.append(f"    runtime: {{terraform-address: {address}}}")
    suggestions = [("user", part, why) for part, why in open_parts.items()]
    suggestions += connections(found, configuration, links)
    by_block = {}
    for p in found: by_block.setdefault(unindexed(p["block"]), []).append(p)
    said = {(a, b) for a, b, _ in suggestions}
    for front, target, via, link in forwarded(configuration, links):
        if target not in by_block: continue
        for balancer in by_block.get(front, []):
            for other in reaches(balancer, by_block[target], link.modules if link else frozenset({()})):
                pair = balancer["id"], other["id"]
                if other is balancer or pair in said: continue
                said.add(pair)
                suggestions.append((*pair, f"{balancer['block']} forwards to {other['block']} through {via}"))
    if open_parts:
        lines.append("  # user: {type: actor, name: User}   # uncomment with its connections, if outside users are meant")
    if suggestions:
        lines += ["# Suggested connections, not facts: a plan does not say what talks to what. Remove '# ' from",
                  "# 'connects:' and from each line that is true.",
                  "# connects:",
                  *(comment(f"#   - {a} -> {b}: {{controls: [SEC-TLS-01]}}   # {why}") for a, b, why in suggestions)]
    return "\n".join(lines) + "\n"


def inventory_of(plan):
    """drift's inventory of an already loaded plan."""
    try: root = (plan.get("values") or plan["planned_values"])["root_module"]
    except (KeyError, TypeError, AttributeError):
        raise InputError("not the output of `terraform show -json` or `tofu show -json`") from None
    found, pending = {}, [root]
    while pending:
        module = pending.pop(0)
        for r in module.get("resources", []):
            if not r.get("deposed_key"):
                found[r["address"]] = {"type": r["type"], "mode": r.get("mode", "managed"), "values": r.get("values") or {}}
        pending += module.get("child_modules", [])
    return found


if __name__ == "__main__":
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--tfshow", required=True, help="path to `terraform|tofu show -json` output")
    ap.add_argument("--tf-dir", help="folder of the root .tf files, to follow locals (needs python-hcl2)")
    a = ap.parse_args()
    if a.tf_dir and not Path(a.tf_dir).is_dir(): ap.error(f"--tf-dir is not a directory: {a.tf_dir}")
    try:
        terraform_inventory(a.tfshow)   # refuses a file that is not a plan, or holds nothing
        print(draft(load_plan(a.tfshow)[1], tf_dir=a.tf_dir), end="")
    except InputError as error:
        print(error, file=sys.stderr)
        sys.exit(2)
