#!/usr/bin/env python3
"""Where a Terraform reference leads, past the indirections between two resources, and what a load balancer
forwards to.

Instance and map keys are kept all the way, so that `r["web"]` never leads to what only `r["api"]` has. Only
addresses and names are handled: nothing a resource or a local holds is printed."""
import importlib.util, re
from pathlib import Path

from access import PRINCIPAL, block_of, key_of, unindexed, without

# A name or an [index] of a reference. An index that is not a number or a quoted text stands for any.
TOKEN = re.compile(r'\[\s*("(?:\\.|[^"\\])*"|[^\]]*?)\s*\]|([^.\[\]]+)')
# A dotted name inside a "${...}" expression of a .tf file.
NAME = re.compile(r'(?<![\w."-])[A-Za-z_][\w-]*(?:\[[^\]]*\])*(?:\.(?:\*|[A-Za-z_][\w-]*)(?:\[[^\]]*\])*)+')
QUOTED = r'"(?:\\.|[^"\\])*"'
# One thing named and nothing done to it: an index picks an entry as it is, without arithmetic or a condition.
# A quoted key without a template, or a value looked up by name: neither calculates.
KEYED = r'(?:\.[\w-]+|\["[^"$\[\]]*"\])'
PLAIN = re.compile(rf'[A-Za-z_][\w-]*(?:\.(?:[A-Za-z_][\w-]*|\*|\d+)|\[\s*(?:"[^"$\[\]]*"|\d+|\*|each\.key|count\.index|'
                   rf'(?:each\.value|(?:var|local){KEYED}){KEYED}*)\s*\])*')
ANY = None
DEEPEST = 200   # indirections in a row; past this the chain is named as not followed


def tokens(ref):
    """[(is an index, name or key)]; the key is ANY where the reference does not say which."""
    out = []
    for index, name in TOKEN.findall(ref):
        if name: out.append((False, name))
        elif index.startswith('"'): out.append((True, index[1:-1]))
        elif index.isdigit(): out.append((True, int(index)))
        else: out.append((True, ANY))
    return out


def every(value):
    if isinstance(value, dict):
        yield from value.get("references") or []
        for key, inner in value.items():
            if key != "references": yield from every(inner)
    elif isinstance(value, list):
        for inner in value: yield from every(inner)


def most_specific(written):
    """A plan lists "local.a.b" and also "local.a": only the longest says what was meant."""
    written = list(dict.fromkeys(written))
    return [r for r in written if not any(o != r and o.startswith((f"{r}.", f"{r}[")) for o in written)]


def expressions(text):
    """The inside of each "${...}" of a string. "$${" is literal text."""
    start = 0
    while (start := text.find("${", start)) >= 0:
        if text[start - 1:start] == "$":
            start += 2
            continue
        depth, end = 1, start + 2
        while end < len(text) and depth:
            depth += {"{": 1, "}": -1}.get(text[end], 0)
            end += 1
        yield text[start + 2:end - 1]
        start = end


def names_in(value):
    """The dotted names a parsed local writes; text outside "${...}" and quoted text name nothing."""
    if isinstance(value, str):
        for inside in expressions(value):
            # A quoted key of an index stays; any other quoted text is only looked into for templates.
            quoted = []
            bare = re.sub(rf"(?<!\[){QUOTED}", lambda m: quoted.append(m[0][1:-1]) or " ", inside)
            yield from NAME.findall(bare)
            for text in quoted: yield from names_in(text)
    elif isinstance(value, dict):
        for key, inner in value.items():
            if not str(key).startswith("__"): yield from names_in(inner)
    elif isinstance(value, list):
        for inner in value: yield from names_in(inner)


def entries(value):
    """{key: entry} of a parsed map."""
    return {str(k).strip('"'): v for k, v in value.items() if not str(k).startswith("__")}


def within(value, path):
    """The parts of a parsed local that a path of names and keys picks: all of it where it cannot be told."""
    if not path: return [value]
    key, rest = path[0][1], path[1:]
    if isinstance(value, dict):
        held = entries(value)
        if key is ANY: return [found for each in held.values() for found in within(each, rest)]
        return within(held[str(key)], rest) if str(key) in held else [value]
    if isinstance(value, list):
        if isinstance(key, int) and key < len(value): return within(value[key], rest)
        return [found for each in value for found in within(each, rest if key is ANY else path)]
    return [value]


class Modules:
    """The configuration of each module of a plan, and the locals of those whose .tf files can be read."""

    def __init__(self, plan, tf_dir=None):
        self.calls, self.config, self.locals, self.data, self.problems = {}, {}, {}, {}, []
        self.texts = {}   # {module prefix: {(block type, name): what it writes}}
        parse = None
        if tf_dir is not None:
            if importlib.util.find_spec("hcl2"): import hcl2; parse = hcl2.load
            else: self.problems.append("python-hcl2 is not installed, so no local was read")
        pending = [("", (plan.get("configuration") or {}).get("root_module") or {}, tf_dir)]
        while pending:
            prefix, config, folder = pending.pop()
            self.config[prefix] = config
            for r in config.get("resources", []):
                if r.get("mode") == "data": self.data[prefix + r["address"]] = r
            if parse and folder is not None: self.locals[prefix] = self.read(parse, Path(folder), prefix)
            for name, call in (config.get("module_calls") or {}).items():
                child = f"{prefix}module.{name}."
                self.calls[child] = (prefix, call)
                source = str(call.get("source") or "")
                inside = Path(folder) / source if folder is not None and source.startswith(("./", "../")) else None
                pending.append((child, call.get("module") or {}, inside))

    def map_at(self, prefix, ref):
        """{key: entry} of the map a "local..." reference names, or None if it is not one that was read."""
        path = tokens(ref)
        if len(path) < 2 or path[0][1] != "local": return None
        found = within(self.locals.get(prefix, {}).get(path[1][1]), path[2:])
        return entries(found[0]) if len(found) == 1 and isinstance(found[0], dict) else None

    def plainly(self, prefix, block, argument):
        """Whether the .tf files write an argument of a resource ("type.name") as the name of one thing, all the way
        to a resource. None where they were not read."""
        body = self.texts.get(prefix, {}).get(("resource", block))
        return None if body is None else self.plain(prefix, body.get(argument), set(), body.get("for_each"))

    def looped(self, prefix, loop, path, seen):
        """plain() of what each.value holds, by what is looped over."""
        if isinstance(loop, str):
            whole = re.fullmatch(r"\$\{\s*(.*?)\s*\}", loop, re.S)
            if not whole or not PLAIN.fullmatch(whole[1]): return None
            names = [name for index, name in tokens(whole[1]) if not index]
            if names[0] not in ("var", "local", "module"): return True   # another resource's instances
            if names[0] != "local" or len(names) != 2: return None
            loop = self.locals.get(prefix, {}).get(names[1])
        if isinstance(loop, dict): loop = list(entries(loop).values())
        if not isinstance(loop, list) or not loop: return None
        found = [self.plain(prefix, each, seen) for entry in loop for each in within(entry, path)]
        return False if False in found else None if None in found else True

    def plain(self, prefix, value, seen, loop=None):
        if not isinstance(value, str): return None
        if value[:1] == value[-1:] == '"': value = value[1:-1]
        if "${" not in value: return True
        whole = re.fullmatch(r"\$\{\s*(.*?)\s*\}", value, re.S)
        if not whole: return False
        only = re.fullmatch(r"one\(\s*(.*?)\s*\)", whole[1], re.S)   # the one instance there is, or none
        if only: whole = only
        if not PLAIN.fullmatch(whole[1]): return False
        path = tokens(whole[1])
        names = [name for index, name in path if not index]
        if (prefix, whole[1]) in seen or len(seen) >= DEEPEST: return None
        seen = seen | {(prefix, whole[1])}
        if names[0] == "each" and names[1:2] == ["value"]:
            return self.looped(prefix, loop, path[2:], seen)
        if names[0] == "var":
            if prefix not in self.calls: return True
            parent = self.calls[prefix][0]
            body = self.texts.get(parent, {}).get(("module", tokens(prefix)[-1 - prefix.endswith("].")][1]))
            if body is None: return None
            return True if names[1] not in body else self.plain(parent, body[names[1]], seen, body.get("for_each"))
        if names[0] == "local":
            values = self.locals.get(prefix, {})
            if len(names) < 2 or names[1] not in values: return None
            found = [self.plain(prefix, each, seen) for each in within(values[names[1]], path[2:])]
        elif names[0] == "module" and len(names) > 2:
            child = f"{prefix}module.{names[1]}."
            body = self.texts.get(child, {}).get(("output", names[2]))
            return None if body is None else self.plain(child, body.get("value"), seen)
        else:
            return True
        return False if False in found else None if None in found else True

    def read(self, parse, folder, prefix):
        found, texts = {}, self.texts.setdefault(prefix, {})
        for file in sorted(folder.glob("*.tf")):
            try:
                with file.open(encoding="utf-8") as text: parsed = parse(text)
            except Exception:   # the parser's errors quote the file, so none of them is passed on
                self.problems.append(f"{file.name} could not be read")
                continue
            for block in parsed.get("locals", []): found.update(entries(block))
            for block in parsed.get("resource", []):
                for kind, named in entries(block).items():
                    for name, body in entries(named).items(): texts["resource", f"{kind}.{name}"] = body
            for kind in ("output", "module"):
                for block in parsed.get(kind, []):
                    for name, body in entries(block).items(): texts[kind, name] = body
        return found


def follow(modules, prefix, ref, seen, lost):
    """(resource block, its instance key, ((module, key), ...)) for each thing a reference written in the module
    `prefix` stands for. What cannot be followed is added to `lost`, by name alone."""
    if (prefix, ref) in seen: return
    if len(seen) >= DEEPEST:
        lost.add(prefix + ".".join(value for index, value in tokens(ref) if not index))
        return
    seen = seen | {(prefix, ref)}
    path = tokens(ref)
    names = [value for index, value in path if not index]
    head = names[0] if names else None
    plain = prefix + ".".join(names)
    if head == "var":
        if prefix not in modules.calls or len(names) < 2: return
        parent, call = modules.calls[prefix]
        written = (call.get("expressions") or {}).get(names[1])
        for inner in most_specific(every(written)):
            if not inner.startswith("each."):
                yield from follow(modules, parent, inner, seen, lost)
            elif inner.startswith("each.value"):
                # each.value.x of the module call: that attribute of every entry of what it loops over.
                attribute = inner[len("each.value"):]
                module = tokens(prefix)[-1][1]
                for loop in most_specific(every(call.get("for_each_expression"))):
                    keyed = modules.map_at(parent, loop)
                    if keyed is None:
                        yield from follow(modules, parent, f"{loop}[*]{attribute}", seen, lost)
                        continue
                    # A map read here: each module instance gets its own entry, marked as the reader's own.
                    for key in keyed:
                        for block, instance, keys in follow(modules, parent, f'{loop}["{key}"]{attribute}', seen, lost):
                            yield block, instance, (*keys, (f"<{module}", key))
    elif head == "module":
        if len(names) < 3:
            lost.add(plain)
            return
        child = f"{prefix}module.{names[1]}."
        output = (modules.config.get(child, {}).get("outputs") or {}).get(names[2]) or {}
        key = path[2][1] if len(path) > 2 and path[2][0] else ANY
        for inner in most_specific(every(output.get("expression"))):
            for block, instance, keys in follow(modules, child, inner, seen, lost):
                yield block, instance, keys if key is ANY else (*keys, (names[1], key))
    elif head == "local":
        values = modules.locals.get(prefix, {})
        if len(names) < 2 or names[1] not in values:
            lost.add(plain)
            return
        for value in within(values[names[1]], path[2:]):
            for inner in most_specific(names_in(value)):
                yield from follow(modules, prefix, inner, seen, lost)
    elif head == "data":
        source = modules.data.get(prefix + ".".join(names[:3]))
        if source:
            # The document itself too: its statements are read where its text is not yet known.
            if names[1] == "aws_iam_policy_document": yield prefix + ".".join(names[:3]), ANY, ()
            # A policy document's condition names what limits a statement, not what it is granted on.
            for inner in most_specific(every(without(source.get("expressions") or {}, ("condition",)))):
                yield from follow(modules, prefix, inner, seen, lost)
    elif len(names) > 1:
        key = path[2][1] if len(path) > 2 and path[2][0] else ANY
        yield prefix + ".".join(names[:2]), key, ()


class Link:
    """What one block says of another: how it is written, which instances of the other it names, in which
    module instances, and which of its own instances say it. ANY among keys or own means all."""

    def __init__(self, ref):
        self.ref, self.keys, self.modules, self.own, self.principal = ref, set(), set(), set(), False

    def named(self):
        """The instance keys named, or none where any could be meant."""
        return set() if ANY in self.keys else self.keys


def followed(plan, arguments, inventory, tf_dir=None):
    """({block: {target block: Link}}, what could not be followed).

    arguments: access.arguments(plan), {block: (prefix, type, {argument: references})}."""
    modules, lost = Modules(plan, tf_dir), set()
    instances = {}
    for address in inventory:
        key = key_of(address)
        if isinstance(key, str): instances.setdefault(unindexed(block_of(address)), set()).add(key)
    links = {}
    for block, (prefix, _, named) in arguments.items():
        mine = links.setdefault(block, {})
        written = [ref for refs in named.values() for ref in refs]
        loops = named.get("(for_each_expression)", [])
        principals = [name for name in PRINCIPAL if named.get(name)]

        def note(ref, own, principal):
            for target, key, keys in follow(modules, prefix, ref, frozenset(), lost):
                if target == block or target not in arguments: continue
                link = mine.setdefault(target, Link(ref))
                link.keys.add(key); link.modules.add(keys); link.own.add(own)
                link.principal |= principal

        for argument, refs in named.items():
            principal = not principals or argument in PRINCIPAL
            for ref in most_specific(refs):
                if ref.startswith(("each.", "count.", "self.", "path.", "terraform.")): continue
                value = modules.map_at(prefix, ref) if instances.get(block) else None
                if value is None or not instances[block] <= set(value):
                    note(ref, ANY, principal)
                    continue
                # A map with an entry per instance: each gets its own entry, and only what the block reads of it.
                if not any(r.startswith("each.") for r in written): continue
                elsewhere = any(ref in other for name, other in named.items() if name != "(for_each_expression)")
                read = [""]
                if ref in loops and not elsewhere:
                    read = [r[len("each.value"):] for r in most_specific(written) if r.startswith("each.value")]
                for key in instances[block]:
                    for attribute in read:
                        note(f'{ref}["{key}"]{attribute}', key, principal)
    # A Google zonal or internet endpoint points back at its group, so the group is given the way to the machine.
    for block, (_, kind, _) in arguments.items():
        if not re.fullmatch(r"google_compute(_global|_region)?_network_endpoints?", kind): continue
        named = links.get(block, {})
        for group in (t for t in named if arguments[t][1].endswith("network_endpoint_group")):
            for machine, link in ((t, l) for t, l in named.items() if arguments[t][1] == "google_compute_instance"):
                links.setdefault(group, {}).setdefault(machine, link)
    return links, [*modules.problems, *sorted(lost)]


FRONTS = ("aws_lb", "aws_alb", "azurerm_lb", "azurerm_application_gateway")


def forwarded(configuration, links):
    """[(load balancer block, block it forwards to, the block that ties them, the Link to the target)]."""
    kind = lambda block: configuration[block][1]
    referrers = {}
    for block, targets in links.items():
        for target in targets: referrers.setdefault(target, []).append(block)

    def referring(block, pattern):
        return [b for b in referrers.get(block, []) if re.search(pattern, kind(b))]

    def differ(a, b):
        """Whether two links to the same block name instances that cannot be the same."""
        return bool(a and b and not a & b)

    out = []
    for front in (b for b in configuration if kind(b) in FRONTS):
        wanted = {}
        if kind(front).startswith("aws"):
            listeners = referring(front, r"_listener$")
            rules = [r for listener in listeners for r in referring(listener, r"_listener_rule$")]
            for b in (*listeners, *rules):
                for pool, link in links[b].items():
                    if kind(pool).endswith("_target_group"): wanted.setdefault(pool, set()).update(link.keys)
        elif kind(front) == "azurerm_lb":
            wanted = {pool: set() for pool in referring(front, r"backend_address_pool$")}
        else:
            wanted = {front: set()}
        for pool, keys in wanted.items():
            keys = set() if ANY in keys else keys   # one reference without a key can mean any of them
            for member in referrers.get(pool, []):
                if differ(links[member][pool].named(), keys): continue
                if not re.search(r"association$|attachment$|_pool_address$", kind(member)):
                    if not re.search(r"_listener|_lb_rule$|_lb_outbound_rule$|backend_address_pool$", kind(member)):
                        out.append((front, member, pool, None))
                    continue
                for target, link in links[member].items():
                    if target in (pool, front): continue
                    if kind(target) == "azurerm_network_interface":
                        out += [(front, owner, member, None) for owner in referring(target, r"virtual_machine")
                                if not differ(link.named(), links[owner][target].named())]
                    else:
                        out.append((front, target, member, link))
    return out
