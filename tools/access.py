#!/usr/bin/env python3
"""What the parts of a Terraform plan are given access to, and the configuration walk `tenet draft` shares.

Read: identity grants, AWS security group rules, and (netrules.py) Azure and Google Cloud network rules. A plan shows what is allowed, not what talks to what."""
import json, re

from exposure import modules

INDEX = r'\[(?:\d+|"(?:\\.|[^"\\])*")\]'
# Shared by everything that uses them, so a reference through one says nothing about who talks to whom.
SHARED = ("vpc", "subnet", "security_group", "network", "route", "dns", "_zone", "resource_group", "service_plan",
          "_environment", "ecs_cluster")
GRANTS = re.compile(r"iam_role_policy|iam_policy_attachment$|_iam_member$|_iam_binding$|role_assignment$")
IDENTITIES = re.compile(r"iam_role$|service_account$|assigned_identity$")
# Resources through which a part takes on an identity. Any other mention of one (a key's policy) lends nothing.
ATTACHES = re.compile(r"task_definition$|instance_profile$|launch_template$|launch_configuration$")
# The arguments of a grant that say who gets it. Everything else it names is what it is given to.
PRINCIPAL = ("role", "role_name", "roles", "member", "members", "principal_id")
# Arguments of a grant that say where or which role, never what it is given to.
NOT_TARGET = ("condition", "location", "region", "project", "role_definition_name", "role_definition_id")
# Arguments, at any depth, that name an identity the running code does not hold.
NOT_HELD = ("execution_role_arn", "build_config", "environment", "environment_variables", "env", "app_settings")
# A reference that stands for something this file cannot tell.
INDIRECT = ("each.", "count.", "var.", "local.", "module.")
BY_INSTANCE = ("each.", "count.")
# The same, marked "@", where it is a module call that writes it: the key is then the module's, not the resource's.
PASSED = ("@each.", "@count.")
KEYS = ("each.key", "count.index", "@each.key", "@count.index")
# A role picked by data this comparison cannot read.
UNKNOWN = "?"
# The argument names that hold what a resource loops over.
LOOPS = ("(", "[")
# An identity a resource has of its own, by any of the names a plan gives it.
OWN_IDENTITY = r"\.(?:kubelet_)?identity"
# What a grant may name in place of a part: a policy, or something kept inside a store.
THROUGH = re.compile(r"^aws_iam_policy$|^aws_iam_policy_document$|^azurerm_mssql_database$|^google_sql_database$"
                     r"|^google_bigquery_table$|^aws_lambda_alias$|^azurerm_servicebus_(queue|topic)$|^azurerm_eventhub$|^azurerm_storage_(container|queue|share|table|data_lake_gen2_filesystem)$"
                     r"|^azurerm_(postgresql|mysql)_flexible_server_database$"
                     r"|^azurerm_cosmosdb_(sql|mongo)_(database|container|collection)$")


def block_of(address):
    """The resource block of an address: without its own count or for_each key. A module's index stays."""
    return re.sub(INDEX + "$", "", address)


def unindexed(address):
    return re.sub(INDEX, "", address)


def in_module(block):
    """The module part of an address, its indexes included."""
    return re.match(rf"(?:module\.[^.\[]+(?:{INDEX})?\.)*", block)[0]


def agrees(a, b):
    """Whether two addresses are in the same instance of every module they share."""
    path = lambda address: re.findall(rf"module\.([^.\[]+)({INDEX})?\.", address)
    for x, y in zip(path(a), path(b)):
        if x[0] != y[0]: break   # the paths part here, so nothing further down is shared
        if x[1] != y[1]: return False
    return True


def module_keys(address):
    """The keys of the module instances an address is in."""
    return {json.loads(index[1:-1]) for index in re.findall(rf"module\.[^.\[]+({INDEX})", address)}


def instance_keys(address):
    """The keys that tell this instance from others: its own, and those of the modules it is in."""
    return module_keys(address) | ({key_of(address)} - {None})


def filled(address, where):
    """A followed reference with the module indexes it does not say taken from `where`. None if they disagree:
    an index a reference leaves out can mean any."""
    steps = lambda text: re.findall(rf"module\.([^.\[]+)({INDEX})?\.", text)
    known, out, shared = steps(where), "", True
    for i, (name, index) in enumerate(steps(in_module(address))):
        shared = shared and i < len(known) and known[i][0] == name
        if shared and index and known[i][1] and index != known[i][1]: return None
        out += f"module.{name}{index or (known[i][1] if shared else '')}."
    return out + address[len(in_module(address)):]


def fits(holder, target, ref):
    """Whether a reference, followed to another module, can mean these two instances."""
    if not ref.startswith("@"): return True
    address, *own = ref[1:].split("|")
    named = lambda instance, name, index: all(found == index for module, found in
                                              re.findall(rf"module\.([^.\[]+)({INDEX})", instance) if module == name)
    return all(named(target, name, index) for name, index in re.findall(rf"module\.([^.\[]+)({INDEX})", address)) \
        and all(named(holder, name, f"[{key}]") for name, key in (pair.split("=", 1) for pair in own))


def traced(plan, configuration, tf_dir=None):
    """(configuration with "@address" beside each variable, module output or local that was followed to a block,
    what could not be followed for a grant)."""
    import follow   # it reads this module
    modules, lost = follow.Modules(plan, tf_dir), set()

    def address(block, key, keys):
        for name, value in keys:
            if not name.startswith("<"):
                block = re.sub(rf"(module\.{re.escape(name)})\.", lambda m: f"{m[1]}[{json.dumps(value)}].", block)
        if key is not None: block += f"[{json.dumps(key)}]"
        return "@" + block + "".join(f"|{name[1:]}={json.dumps(value)}" for name, value in keys if name.startswith("<"))

    def passed_by(prefix, name):
        """The each. and count. a module call, or one above it, writes into a variable."""
        parent, call = modules.calls[prefix]
        for inner in follow.every((call.get("expressions") or {}).get(name)):
            if inner.startswith(BY_INSTANCE): yield f"@{inner}"
            elif inner.startswith("var.") and parent in modules.calls:
                yield from passed_by(parent, follow.tokens(inner)[1][1])

    def unclear(ref, found, by_instance):
        """Whether a reference picks an entry of what it names, but not one the configuration tells apart."""
        path = follow.tokens(ref)
        head = path[0][1]
        if head not in ("var", "module", "local"): return False   # a resource or a data source is named itself
        start = 2 if head != "module" else 4 if len(path) > 2 and path[2][0] else 3
        rest = path[start:]
        several = len(set(found)) > 1
        if several and (by_instance or any(index and value is follow.ANY for index, value in rest)): return True
        if head == "local": return False   # a local's own keys are followed exactly
        return bool(rest) and (several or any(index for index, _ in rest) and any(key is None for _, key, _ in found))

    def behind(prefix, ref, refs):
        """The references a variable is filled with, up through the module calls: (module, one of them, all of
        those beside it). Any other reference is its own."""
        path = follow.tokens(ref)
        if path[0][1] != "var" or prefix not in modules.calls or len(path) < 2:
            yield prefix, ref, refs
            return
        parent, call = modules.calls[prefix]
        written = list(follow.every((call.get("expressions") or {}).get(path[1][1])))
        for inner in follow.most_specific(written):
            if not inner.startswith(BY_INSTANCE): yield from behind(parent, inner, written)

    def leads_to(prefix, ref, block, unfollowed):
        return [(target, key, keys) for target, key, keys in follow.follow(modules, prefix, ref, frozenset(), unfollowed)
                if target != block and target in configuration]

    out = {}
    for block, (prefix, kind, named) in configuration.items():
        unfollowed = set()
        out[block] = (prefix, kind, {})
        for argument, refs in named.items():
            found = []
            for ref in follow.most_specific(refs):
                if ref.split(".")[0] not in ("var", "module", "local"): continue
                targets = leads_to(prefix, ref, block, unfollowed)
                if any(unclear(inner, leads_to(at, inner, block, set()), any(r.startswith(BY_INSTANCE) for r in beside))
                       for at, inner, beside in behind(prefix, ref, refs)):
                    name = prefix + ".".join(value for index, value in follow.tokens(ref) if not index)
                    if any(IDENTITIES.search(configuration[t][1]) for t, _, _ in targets): lost.add(name)
                    unfollowed.add(name)
                else:
                    found += [address(*target) for target in targets]
                # A variable the module call fills per instance still picks by instance.
                path = follow.tokens(ref)
                if path[0][1] == "var" and prefix in modules.calls and len(path) > 1:
                    found += passed_by(prefix, path[1][1])
            out[block][2][argument] = [*refs, *dict.fromkeys(found)]
        if GRANTS.search(kind): lost |= unfollowed
    notes = list(modules.problems)
    if lost:
        hint = "; give --tf-dir to read locals" if tf_dir is None and any("local." in n for n in lost) else ""
        notes.append(f"not followed in grants: {', '.join(sorted(lost))}{hint}")
    return out, notes


def every_reference(value):
    if isinstance(value, dict):
        yield from value.get("references") or []
        for key, inner in value.items():
            if key != "references": yield from every_reference(inner)
    elif isinstance(value, list):
        for inner in value: yield from every_reference(inner)


def without(value, names):
    if isinstance(value, dict): return {k: without(v, names) for k, v in value.items() if k not in names}
    return [without(v, names) for v in value] if isinstance(value, list) else value


def arguments(plan, data=(), drop=()):
    """For each resource block: (module prefix, type, {argument: the references it writes}).

    Data sources are left out, but for the types named."""
    found = {}
    for prefix, module in modules((plan.get("configuration") or {}).get("root_module") or {}):
        for r in module.get("resources", []):
            kind = r.get("type") or r["address"].split(".")[0]
            if r.get("mode") == "data" and kind not in data: continue
            # A policy document's condition names what limits a statement, not what it is granted on.
            left_out = (*drop, "condition") if r.get("mode") == "data" else drop
            written = {**without(r.get("expressions") or {}, left_out),
                       **{f"({key})": r.get(key) for key in ("for_each_expression", "count_expression")}}
            found[prefix + r["address"]] = (prefix, kind, {k: list(every_reference(v or {})) for k, v in written.items()})
    return found


def configured(plan):
    """For each resource block of the configuration: (its module prefix, its type, the references it writes)."""
    return {block: (prefix, kind, [ref for refs in named.values() for ref in refs])
            for block, (prefix, kind, named) in arguments(plan).items()}


def block_named(prefix, ref):
    if ref.startswith("@"): return unindexed(ref[1:].split("|")[0])
    pieces = unindexed(ref).split(".")
    return prefix + ".".join(pieces[:3 if pieces[0] == "data" else 2])


def references(configuration):
    """{block: {the blocks it refers to: the reference, as written}}. Only references within a module."""
    out = {}
    for block, (prefix, _, refs) in configuration.items():
        mine = out.setdefault(block, {})
        for ref in refs:
            target = block_named(prefix, ref)
            if target != block and target in configuration: mine.setdefault(target, ref)
    return out


def keys_of(written, block):
    """The for_each keys the references name an instance of this block by."""
    pattern = re.compile(re.escape(unindexed(block).rsplit("module.", 1)[-1]) + r'\["([^"]+)"\]')
    return {m[1] for ref in written if (m := pattern.search(ref))}


def key_of(address):
    """The count or for_each key of an instance address, or None."""
    match = re.search(INDEX + "$", address)
    return json.loads(match[0][1:-1]) if match else None


def picked(written, block):
    """The count or for_each keys the references name an instance of this block by."""
    block = unindexed(block)
    pattern = re.compile(re.escape(block[len(in_module(block)):]) + "(" + INDEX + ")")
    found = {json.loads(m[1][1:-1]) for ref in written if (m := pattern.match(ref))}
    for ref in written:
        if ref.startswith("@") and block_named("", ref) == block:
            key = key_of(ref[1:].split("|")[0])
            if key is not None: found.add(key)
    return found


def platform_only(plan, configuration, tf_dir):
    """The identities something names only to start or build a part with: its code does not run as them."""
    used = lambda named: {block_named(prefix, ref) for prefix, _, arguments_ in named.values()
                          for argument, some in arguments_.items() for ref in some}
    starts = {}
    for block, (prefix, kind, named) in traced(plan, arguments(plan), tf_dir)[0].items():
        starts[block] = (prefix, kind, {k: v for k, v in named.items() if k in ("execution_role_arn", "build_config")})
    runs = {block: entry for block, entry in configuration.items() if not GRANTS.search(entry[1])}
    return used(starts) - used(runs)


def grants_given(configuration, refs, inventory, holders, part_types, untraced, holding, not_run_as=()):
    """(source address, [target addresses], grant block) for each grant a part's identity holds.

    Grants that cannot be followed are added to `untraced`. `holding` gets (source address, grant instances, sure) for
    each grant held: sure is False where the configuration does not say which instance is for which holder."""
    flat = {block: (prefix, kind, [ref for some in named.values() for ref in some])
            for block, (prefix, kind, named) in configuration.items()}
    held, planned = {}, {}
    for address in holders: held.setdefault(unindexed(address), []).append(address)
    for address, r in inventory.items():
        if r["mode"] == "managed": planned.setdefault(unindexed(address), []).append(address)
    # A block with no instance in the plan (count = 0) grants nothing.
    grants = [b for b in configuration if GRANTS.search(configuration[b][1]) and b in planned]

    def principals(grant):
        return [ref for name in PRINCIPAL for ref in configuration[grant][2].get(name, [])]

    def targets(grant):
        _, kind, named = configuration[grant]
        ignored = (*PRINCIPAL, *NOT_TARGET, *(("name", "name_prefix") if kind.startswith("aws_iam_") else ()))
        return {name: some for name, some in named.items() if name not in ignored}

    def crossed(grant):
        """Each instance pairs one holder with one target, and the configuration does not say which."""
        by_instance = lambda some: any(ref.startswith((*BY_INSTANCE, *PASSED)) for ref in some)
        written = [ref for name, some in targets(grant).items() if not name.startswith(LOOPS) for ref in some]
        # Values that name no resource (an action, a role name) pair nothing: holds() sees to those.
        named = any(block_named(configuration[grant][0], ref) in configuration
                    for some in targets(grant).values() for ref in some)   # its for_each too
        return len(planned[grant]) > 1 and named and by_instance(principals(grant)) and by_instance(written)

    for grant in grants:
        prefix = configuration[grant][0]
        indirect = lambda some: any(ref.startswith(INDIRECT) for ref in some)
        who = principals(grant)
        known = any(re.search(OWN_IDENTITY, ref) or (b := block_named(prefix, ref)) in configuration
                    and IDENTITIES.search(configuration[b][1]) for ref in who)
        what = [ref for name, some in targets(grant).items() if not name.startswith(LOOPS) for ref in some]
        if crossed(grant) or not known and indirect(who) \
                or indirect(what) and not any(block_named(prefix, ref) in configuration for ref in what):
            untraced.update(planned[grant])

    def given_to(address, block, key, where):
        """(grant, the principal references that give it rights to this block: to it as an identity, or to a part's
        own identity). `where` is the module instance the identity is in."""
        source = unindexed(address)
        prefix = configuration[source][0]
        for grant in grants:
            if crossed(grant): continue
            written = principals(grant)
            if block in not_run_as:
                continue
            if IDENTITIES.search(configuration[block][1]):   # an identity, also one a node names itself
                mine = [ref for ref in written if block_named(configuration[grant][0], ref) == block]
            elif block == source:
                mine = [ref for ref in written if configuration[grant][0] == prefix
                        and re.match(re.escape(source[len(prefix):]) + OWN_IDENTITY, unindexed(ref))]
                mine += [ref for ref in written if ref.startswith("@") and block_named("", ref) == source]
            else:
                continue
            # Followed to another module, a reference names one instance of it.
            mine = [ref for ref in mine if not ref.startswith("@")
                    or filled(ref[1:].split("|")[0], where) and fits(address, address, ref)]
            if not mine: continue
            # One block holds several identities: a grant to "api" says nothing about "web".
            named = picked(mine, block)
            if key not in (None, UNKNOWN):
                if named and key not in named: continue
                by = {ref for ref in written if ref in KEYS}
                if not named and by:
                    # role = x[each.key]: only the keys the grant itself has instances for. Where it has none that
                    # any holder has, its keys are something else, and holds() names it.
                    of = module_keys if any(ref.startswith(PASSED) for ref in by) else lambda a: {key_of(a)}
                    theirs = set().union(*(of(a) for a in planned[grant]))
                    if key not in theirs and theirs & {key_of(a) for a in planned.get(block, [])}: continue
            yield grant

    def holds(address, block, key, where, grant):
        """(the grant instances that give this holder its rights, whether that could be told)."""
        active = [a for a in planned[grant] if agrees(address, a) and agrees(where, a)]
        prefix, _, named = configuration[grant]
        # Only the argument that names this identity says how it is picked: a Google grant's role does not.
        naming = lambda ref: block_named(prefix, ref) == block \
            or block == unindexed(address) and re.search(OWN_IDENTITY, ref)
        naming_refs = [ref for name in PRINCIPAL if any(map(naming, named.get(name, []))) for ref in named[name]]
        entries = [ref for ref in naming_refs if ref.startswith("@") and "|" in ref and naming(ref)]
        if entries: active = [a for a in active if any(fits(a, block, ref) for ref in entries)]
        by = {ref for ref in naming_refs if ref.startswith((*BY_INSTANCE, *PASSED))}
        identities = [a for a in planned.get(block, []) if agrees(where, a)]
        if len(identities) < 2: return active, True
        if key == UNKNOWN: return active, False
        if not by: return active, True
        passed = {ref for ref in by if ref.startswith(PASSED)}
        if passed and passed != by: return active, False
        keys = {key} if key is not None else module_keys(where)
        keyed = [a for a in active if keys & (module_keys(a) if passed else {key_of(a)})]
        # each.value is the key itself where the grants loop over the identities' own keys.
        same = by == {"each.value"} and {key_of(a) for a in planned[grant]} == {key_of(a) for a in identities}
        if keyed and (by <= set(KEYS) or same): return keyed, True
        return active, False

    def reached(grant, identity, source):
        """The held blocks a grant names, each with the references that name it."""
        prefix = configuration[grant][0]
        pending = [(prefix, ref) for name, some in targets(grant).items() if not name.startswith("[") for ref in some]
        seen, found = {identity, source, grant}, {}
        while pending:
            prefix, ref = pending.pop(0)
            target = block_named(prefix, ref)
            if target in held and target not in (identity, source):
                found.setdefault(target, []).append(ref)
            elif target in configuration and target not in seen and THROUGH.search(configuration[target][1]):
                seen.add(target)
                pending += [(flat[target][0], inner) for inner in flat[target][2]]
        return found

    is_identity = lambda block: bool(IDENTITIES.search(configuration[block][1]))
    used = set()   # (identity, its key, grant) that a part's code was seen to run as
    for address in sorted(holders, key=lambda a: unindexed(a) in configuration and is_identity(unindexed(a))):
        source = unindexed(address)
        if source not in configuration: continue
        first = source, key_of(address), address
        pending, seen = [first], {first}
        while pending:
            block, key, where = pending.pop(0)
            for grant in given_to(address, block, key, where):
                # A grant inside a module instance that has no instance of it grants nothing there.
                active, sure = holds(address, block, key, where, grant)
                if not active: continue
                if is_identity(source) and block == source and (block, key, grant) in used: continue
                if not is_identity(source) and is_identity(block) and sure: used.add((block, key, grant))
                holding.add((address, tuple(active), sure))
                if not sure:
                    # Which part it is for cannot be told, so neither can what it names.
                    if reached(grant, block, source): untraced.update(active)
                    continue
                for target, written in reached(grant, block, source).items():
                    near = [a for a in held[target] if agrees(address, a)
                            and any(fits(address, a, ref) for ref in written)]
                    named = set().union(*(picked([ref], target) for ref in written))
                    near = [a for a in near if not named or key_of(a) is None or key_of(a) in named]
                    if near: yield address, near, grant
            for target in refs.get(block, {}):
                kind = configuration[target][1]
                passes = IDENTITIES.search(kind) or ATTACHES.search(kind)
                # Never through another part; a role or task definition a node lists is still walked.
                if (kind in part_types or target in held and not passes or GRANTS.search(kind)
                        or any(s in kind for s in SHARED)
                        or IDENTITIES.search(kind) and block != source and not ATTACHES.search(configuration[block][1])):
                    continue
                prefix = configuration[block][0]
                # Each argument that names the helper says for itself which instance it means.
                for argument, some in configuration[block][2].items():
                    # Who may take a role on is not what the role may do.
                    if argument == "assume_role_policy": continue
                    if not any(block_named(prefix, ref) == target for ref in some): continue
                    some = [ref for ref in some if ref.startswith(PASSED) or fits(address, address, ref)]
                    # Another instance's entry: this one does not have it.
                    if not any(block_named(prefix, ref) == target for ref in some): continue
                    named = picked([ref[len(prefix):] if ref.startswith(prefix) else ref for ref in some], target)
                    mine = [a for a in planned.get(target, []) if agrees(where, a)]
                    theirs = {key_of(a) for a in planned.get(target, [])}
                    levels = re.findall(rf"module\.[^.\[]+({INDEX})", address)
                    module_key = json.loads(levels[-1][1:-1]) if levels else None
                    step_key = key
                    if any(ref in ("@each.key", "@count.index") for ref in some) and levels:
                        step_key = module_key
                    carried = any(ref in KEYS for ref in some)
                    by_value = any(ref in ("each.value", "@each.value") for ref in some)
                    by_attribute = any(ref.startswith(("each.value.", "@each.value.")) for ref in some)
                    # Followed to a block, but not to one of its instances.
                    unkeyed = any(ref.startswith("@") and not ref.startswith(PASSED) and block_named(prefix, ref) == target
                                  and key_of(ref[1:].split("|")[0]) is None for ref in some)
                    if len(named) == 1 and not carried:
                        step_key = next(iter(named))
                    elif by_value and not by_attribute and len(theirs) > 1:
                        # A set's value is its key; what a map holds cannot be told.
                        own = module_key if "@each.value" in some else key
                        step_key = own if len(levels) < 2 and own in theirs else UNKNOWN
                    elif len(theirs) > 1 and (by_attribute or carried and (step_key not in theirs or len(levels) > 1)):
                        step_key = UNKNOWN
                    elif unkeyed and not carried and not named and len(mine) > 1:
                        step_key = UNKNOWN
                    into = {filled(ref[1:].split("|")[0], where) for ref in some
                            if ref.startswith("@") and block_named(prefix, ref) == target}
                    into = {a for a in into if a and "[" in in_module(a)}
                    step = target, step_key, next(iter(into)) if len(into) == 1 else where
                    if step not in seen:
                        seen.add(step)
                        pending.append(step)


# Arguments, at any depth, that list the security groups a resource is in.
GROUP_ARGUMENTS = ("vpc_security_group_ids", "security_group_ids", "security_groups")
GROUP = "aws_security_group"
INGRESS_RULE, OLD_RULE = "aws_vpc_security_group_ingress_rule", "aws_security_group_rule"


def expressions_of(plan):
    """{resource block: its expressions, as the configuration holds them}."""
    return {prefix + r["address"]: r.get("expressions") or {}
            for prefix, module in modules((plan.get("configuration") or {}).get("root_module") or {})
            for r in module.get("resources", []) if r.get("mode") != "data"}


def nested(value, names):
    """Each argument of one of these names, at any depth of a resource's values or expressions."""
    if isinstance(value, dict):
        for key, inner in value.items():
            if key in names: yield inner
            elif key != "ingress": yield from nested(inner, names)   # a group's rules, not its membership
    elif isinstance(value, list):
        for inner in value: yield from nested(inner, names)


class Groups:
    """Which security groups a resource names: by id where the plan knows it, else by the configuration."""

    def __init__(self, plan, inventory):
        self.written = expressions_of(plan)
        self.instances, self.by_id = {}, {}
        for address, r in inventory.items():
            if r["type"] != GROUP: continue
            self.instances.setdefault(unindexed(address), []).append(address)
            if r["values"].get("id"): self.by_id[r["values"]["id"]] = address

    def named(self, owner, values, references):
        """The groups an argument of the resource at `owner` names, or None when that cannot be told."""
        values = values if isinstance(values, list) else [values]
        if values and all(isinstance(v, str) and v for v in values):
            return {self.by_id.get(v, v) for v in values}
        prefix, found = in_module(owner), set()
        for ref in references:
            if ref.startswith(INDIRECT): return None
            if not ref.startswith(GROUP + "."): continue
            block = block_named(prefix, ref)
            all_of = [a for a in self.instances.get(unindexed(block), []) if in_module(a) == prefix]
            keys = picked(references, block)
            chosen = [a for a in all_of if key_of(a) in keys] if keys else all_of
            # A reference to the block as a whole, beside one to an instance, is how the plan writes a key.
            if not keys and len(chosen) > 1: return None
            found.update(chosen)
        return found

    def held(self, address, inventory):
        """(the groups this resource is in, whether all of them could be told)."""
        found, complete = set(), True
        pending, seen = [address], {address}
        while pending:
            owner = pending.pop()
            written = self.written.get(unindexed(owner), {})
            values = inventory.get(owner, {}).get("values") or {}
            known = [v for v in nested(values, GROUP_ARGUMENTS) if v]
            for value in known:
                got = self.named(owner, value, [])
                found |= got or set()
            if not known:
                for argument in nested(written, GROUP_ARGUMENTS):
                    got = self.named(owner, [], list(every_reference(argument)))
                    complete = complete and got is not None
                    found |= got or set()
            for ref in every_reference(written):
                block = block_named(in_module(owner), ref)
                if ref.startswith("aws_launch_") and ATTACHES.search(ref.split(".")[0]):
                    for other in inventory:
                        if unindexed(other) == unindexed(block) and other not in seen:
                            seen.add(other)
                            pending.append(other)
        return found, complete

    def rules(self, inventory):
        """(rule address, source groups, destination groups) for each rule that lets a group in. An end that
        cannot be told is None."""
        for address, r in inventory.items():
            kind, values = r["type"], r["values"]
            written = self.written.get(unindexed(address), {})
            if kind == INGRESS_RULE or kind == OLD_RULE and values.get("type") == "ingress":
                source = "referenced_security_group_id" if kind == INGRESS_RULE else "source_security_group_id"
                to_itself = values.get("self") is True
                if not (to_itself or values.get(source) or source in written): continue   # addresses, not a group
                ends = [self.named(address, values.get(name), list(every_reference(written.get(name) or {})))
                        for name in ("security_group_id" if to_itself else source, "security_group_id")]
                yield (address, *ends)
            elif kind == GROUP:
                yield from self.inline(address, values, written.get("ingress"))

    def inline(self, address, values, written):
        """The rules a group writes itself. A plan lists them in its values only once everything in them is
        known, and the configuration holds either blocks or, as `ingress = [...]`, bare references."""
        known = [rule for rule in values.get("ingress") or [] if isinstance(rule, dict)]
        sources, unclear = set(), False
        for rule in known:
            if rule.get("self") is True: sources.add(address)
            if rule.get("security_groups"):
                got = self.named(address, rule["security_groups"], [])
                sources |= got or set()
                unclear = unclear or got is None
        attribute = isinstance(written, dict)
        references = list(every_reference(written if attribute else list(nested(written, ("security_groups",)))))
        groups = [ref for ref in references if ref.startswith(GROUP + ".")]
        for block in {block_named(in_module(address), ref) for ref in groups}:
            got = self.named(address, [], [r for r in groups if block_named(in_module(address), r) == block])
            sources |= got or set()
            unclear = unclear or got is None
        if not groups and "ingress" not in values and any(ref.startswith(INDIRECT) for ref in references):
            unclear = True
        for source in sorted(sources):
            yield address, {source}, {address}
        if unclear: yield address, None, {address}


def allowed_in(plan, inventory, holders):
    """([(source address, destination address, rule)], untraced rules, resources whose groups are unclear)."""
    groups = Groups(plan, inventory)
    members, unclear = {}, []
    for address in holders:
        mine, complete = groups.held(address, inventory)
        for group in mine: members.setdefault(group, []).append(address)
        if not complete: unclear.append(address)
    paths, untraced = [], []
    for rule, source, destination in groups.rules(inventory):
        # One rule has one group at each end: none, or a choice of several, is not an answer.
        if not all(end is not None and len(end) == 1 for end in (source, destination)):
            untraced.append(rule)
            continue
        paths += [(a, b, rule) for a in members.get(*source, []) for b in members.get(*destination, []) if a != b]
    return paths, sorted(untraced), sorted(unclear)


def find(plan, inventory, holders, part_types=(), tf_dir=None):
    """([(source nodes, target nodes, evidence)], [notes]) for the access the plan allows between parts.

    holders: {resource address: the ids of the nodes that name it}. The caller drops what the design approves."""
    notes = ["connections: only access the plan allows and the design lacks is looked for, from identity grants, security groups and network rules"]
    # An ECS execution role is used by the platform to start a task, not by the application in it.
    configuration = {block: entry for block, entry in
                     arguments(plan, data=("aws_iam_policy_document",), drop=NOT_HELD).items()}
    if not configuration:
        notes.append("the plan has no configuration (a state file?), so identity grants were not compared")
    import forms   # it reads this module
    reading = forms.Forms(plan, configuration, inventory)
    configuration, granted = reading.expand()
    configuration, lost = traced(plan, configuration, tf_dir)
    notes += lost
    refs = references({block: (prefix, kind, [ref for some in named.values() for ref in some])
                       for block, (prefix, kind, named) in configuration.items()})
    paths, skipped, holding = {}, set(), set()
    for source, targets, grant in grants_given(configuration, refs, granted, holders, part_types, skipped, holding,
                                               platform_only(plan, configuration, tf_dir)):
        ends = tuple(sorted(holders[source])), tuple(sorted(set().union(*(holders[t] for t in targets))))
        paths.setdefault(ends, set()).add(grant)
    import wide   # it reads this module
    everywhere = wide.Wide(plan, configuration, granted, tf_dir)
    for source, target, grant in everywhere.paths(holding, holders):
        ends = tuple(sorted(holders[source])), tuple(sorted(holders[target]))
        if set(ends[0]) != set(ends[1]): paths.setdefault(ends, set()).add(grant)
    notes += everywhere.notes()
    invoked, unsure_of = forms.invocations(configuration, granted, holders)
    for source, target, permission in invoked:
        ends = tuple(sorted(holders[source])), tuple(sorted(holders[target]))
        if set(ends[0]) != set(ends[1]): paths.setdefault(ends, set()).add(permission)
    skipped |= set(unsure_of) | reading.unclear
    allowed, untraced, unclear = allowed_in(plan, inventory, holders)
    for source, target, rule in allowed:
        ends = tuple(sorted(holders[source])), tuple(sorted(holders[target]))
        paths.setdefault(ends, set()).add(rule)
    import netrules   # it reads this module
    between, missed, unsure, connected = netrules.allowed_in(plan, inventory, holders)
    for source, target, rule in between:
        ends = tuple(sorted(holders[source])), tuple(sorted(holders[target]))
        paths.setdefault(ends, set()).add(rule)
    if missed: notes.append(f"network rules not traced: {', '.join(missed)}")
    if unsure: notes.append(f"network membership not determined for: {', '.join(unsure)}")
    if connected:
        notes.append(f"Google's own connector rules also let these reach everything on their network: {', '.join(connected)}")
    if skipped: notes.append(f"grants not traced: {', '.join(sorted({forms.plain(s) for s in skipped}))}")
    if untraced: notes.append(f"security group rules not traced: {', '.join(untraced)}")
    if unclear: notes.append(f"security groups not determined for: {', '.join(unclear)}")
    return [(a, b, sorted({forms.plain(e) for e in evidence})) for (a, b), evidence in sorted(paths.items())], \
        [forms.plain(n) for n in notes]
