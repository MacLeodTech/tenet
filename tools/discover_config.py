"""Connections from configuration: environment values and settings files.

Settings often hold passwords, so only the scheme, host and port of a value are ever taken from it."""
import posixpath, re

import yaml

from discover_deploy import COMPOSE, WORKLOADS, at, containers, entries, items, namespace_of, text
from discover_model import Found, Link, Names, address, chosen, elsewhere, protocol, reading

SETTINGS = re.compile(r"\.(json|ya?ml|toml|ini|cfg|conf|properties)$")
# Files full of addresses that say nothing about what talks to what.
NOT_SETTINGS = re.compile(r"(^|/)(package(-lock)?\.json|pnpm-lock\.yaml|[jt]sconfig[\w.]*\.json)$|(^|/)\.github/|(openapi|swagger)")
NOT_ADDRESSES = re.compile(r"schema|homepage|repository|license|docs?|issuer|namespace", re.IGNORECASE)
NAMES_A_HOST = re.compile(r"(host|server|addr|address|url|uri|endpoint|broker|brokers)s?$", re.IGNORECASE)


def endpoint(value):
    """(scheme, host, port) named by a URL or a connection string, or None. Nothing else of the value is returned."""
    value = value.strip()
    if "://" in value: return address(value.removeprefix("jdbc:"))
    pairs = dict((k.strip().lower(), v.strip()) for k, _, v in (p.partition("=") for p in value.split(";")) if v)
    for key, scheme in (("server", "sqlserver"), ("data source", "sqlserver"), ("host", "tcp")):
        if key not in pairs or len(pairs) < 2: continue
        match = re.fullmatch(r"(?:tcp:)?([A-Za-z0-9_.-]+)(?:[,:]([0-9]+))?", pairs[key])
        if match:
            port = match[2] or pairs.get("port")
            return scheme, match[1].lower(), int(port) if re.fullmatch(r"[0-9]{1,5}", port or "") else None
    return None


def values(node):
    """[(key, value, line)] of every string under a YAML or JSON node, each where it is written and not where it is reused."""
    result, seen, waiting = [], set(), [("", node)]
    while waiting:
        key, node = waiting.pop()
        if id(node) in seen: continue
        seen.add(id(node))
        if text(node) is not None: result.append((key, node.value, node.start_mark.line + 1))
        elif isinstance(node, yaml.MappingNode): waiting += [(text(name) or key, child) for name, child in reversed(node.value)]
        else: waiting += [(key, child) for child in reversed(items(node))]
    return result


def environment(node):
    """(name, value, line) of a Compose `environment`, which is a map or a list of NAME=value."""
    for name, (line, value) in entries(node).items():
        if text(value) is not None: yield name, value.value, line
    for item in items(node):
        if text(item) is not None and "=" in item.value:
            name, value = item.value.split("=", 1)
            yield name, value, item.start_mark.line + 1


def settings(repo, file, found):
    """[(id or None, key, value, line)] a file holds. An id, as in Part.ids, means the file says whose setting it is."""
    raw = (repo / file).read_text(encoding="utf-8", errors="replace")
    if not file.endswith((".json", ".yaml", ".yml")):
        pairs = (re.match(r"\s*([\w.-]+)\s*[=:](.*)", line) for line in raw.splitlines())
        return [(None, m[1], re.sub(r"""^["']|["']$""", "", m[2].strip()), n) for n, m in enumerate(pairs, 1) if m]
    if file.endswith(".json"):   # settings files are often JSON with comments
        raw = re.sub(r'("(?:\\.|[^"\\\n])*(?:"|(?=\n)|\Z))|//[^\n]*|/\*.*?(?:\*/|\Z)',
                     lambda m: m[1] or re.sub(r"[^\n]", " ", m[0]), raw, flags=re.DOTALL)
    try:
        docs = [d for d in yaml.compose_all(raw.replace("\t", " "), Loader=yaml.SafeLoader) if d]
    except Exception:   # not only YAMLError: a bad escape or deep nesting raises others
        found.unread.append((file, "not read as settings"))
        return []
    result = []
    for doc in docs:
        if COMPOSE.search(file):
            for name, (_, service) in entries(at(doc, "services")).items():
                result += [(("compose", posixpath.dirname(file), name), *pair) for pair in environment(at(service, "environment"))]
        elif text(at(doc, "kind")) in WORKLOADS:
            whose = ("kubernetes", namespace_of(doc), text(at(doc, "metadata", "name")), text(at(doc, "kind")))
            for container in containers(at(doc, "spec")):
                for variable in items(at(container, "env")):
                    value = at(variable, "value")
                    if text(value) is not None:
                        result.append((whose, text(at(variable, "name")) or "", value.value, value.start_mark.line + 1))
        else:
            result += [(None, *found_value) for found_value in values(doc)]
    return result


def config(repo, files, parts):
    """A link for each setting of a part that names another part, or an address elsewhere."""
    found, names = Found(), Names(parts)
    declared = {i: p for p in parts for i in p.ids}

    def owners(file):
        """(the parts built from the closest folder above a file, whether it must be theirs)"""
        above = posixpath.dirname(file) or "."
        while True:
            here = [p for p in parts if above in p.folders()]
            if here or above == ".": return here, len(here) == 1 and above != "."   # anything can be below the root
            above = posixpath.dirname(above) or "."

    wanted = lambda f: SETTINGS.search(f) and not NOT_SETTINGS.search(f)
    for file in chosen(found, files, wanted):
        with reading(found, file):
            holders, certain = owners(file)
            for whose, key, value, line in settings(repo, file, found):
                if NOT_ADDRESSES.search(key): continue
                where = endpoint(value)
                plain = re.fullmatch(r"([A-Za-z0-9_.-]+)(:[0-9]+)?", value.strip()) if NAMES_A_HOST.search(key) else None
                if where is None and not plain: continue
                rule = f"setting {key}" if re.fullmatch(r"[\w.:-]{1,60}", key) else "a setting"
                for owner in ([declared[whose]] if whose in declared else []) if whose else holders:
                    host = where[1] if where else plain[1].lower()
                    target, sure = names.find(host, owner)
                    # A bare word is an address only if a part answers to it.
                    if target is owner or not elsewhere(host) or not where and not target: continue
                    found.links.append(Link(owner.key, target.key if target else host, protocol(where[0]) if where else "TCP",
                                            file, line, rule, "fact" if target and sure and (whose or certain) else "guess"))
    return found
