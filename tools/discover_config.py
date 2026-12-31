"""Connections from configuration: environment values and settings files.

Settings often hold passwords, so only the scheme, host and port of a value are ever taken from it."""
import posixpath, re

import yaml

from discover_deploy import COMPOSE, WORKLOADS, at, containers, documents, entries, items, namespace_of, text
from discover_model import Found, Link, Names, address, chosen, elsewhere, protocol, reading

SETTINGS = re.compile(r"\.(json|ya?ml|toml|ini|cfg|conf|properties)$")
# Files full of addresses that say nothing about what talks to what.
NOT_SETTINGS = re.compile(r"(^|/)(package(-lock)?\.json|pnpm-lock\.yaml|[jt]sconfig[\w.]*\.json)$|(^|/)\.github/|(openapi|swagger)")
# A setting that says where something is described, not what is talked to.
DESCRIBES = {"schema", "homepage", "repository", "license", "doc", "docs", "documentation", "issuer", "namespace"}
NAMES_A_HOST = re.compile(r"(host|server|addr|address|url|uri|endpoint|broker|brokers)s?$", re.IGNORECASE)


def describes(key):
    """Whether the last word of a setting's name, apart from `url` and the like, is one of those: DOCS_URL is,
    DOCUMENTS_URL and DOCKER_HOST are not."""
    words = [w.lower() for w in re.findall(r"[A-Z]+(?![a-z])|[A-Z]?[a-z0-9]+", key)]
    while words and words[-1] in ("url", "urls", "uri", "uris", "endpoint", "address", "location"): words.pop()
    return bool(words) and (words[-1] in DESCRIBES or "".join(words[-2:]) in DESCRIBES)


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


def workload_settings(doc, maps={}):
    """[(id, key, value, line)] of the environment values written in a Kubernetes workload, or named from a ConfigMap.

    `maps` is {(namespace, name): {key: node}} of the ConfigMaps there are."""
    whose = ("kubernetes", namespace_of(doc), text(at(doc, "metadata", "name")), text(at(doc, "kind")))
    def held(reference):
        return maps.get((whose[1], text(at(reference, "name"))), {})

    found = []
    for container in containers(at(doc, "spec")):
        for source in items(at(container, "envFrom")):
            prefix = text(at(source, "prefix")) or ""
            found += [(prefix + key, value) for key, value in held(at(source, "configMapRef")).items()]
        for variable in items(at(container, "env")):
            value = at(variable, "value")
            if value is None:
                named = at(variable, "valueFrom", "configMapKeyRef")
                value = held(named).get(text(at(named, "key")))
            found.append((text(at(variable, "name")) or "", value))
    return [(whose, key, value.value, value.start_mark.line + 1) for key, value in found if text(value) is not None]


def config_maps(repo, files):
    """{(namespace, name): (file, {key: node})} of the ConfigMaps in these files. A name defined twice, as two overlays
    do, is left out: which one is deployed cannot be told."""
    maps = {}
    for file in chosen(Found(), files, lambda f: f.endswith((".yaml", ".yml"))):
        try:
            docs = documents(repo, file) or ()
        except OSError:
            continue
        for doc in docs:
            if text(at(doc, "kind")) != "ConfigMap": continue
            key = namespace_of(doc), text(at(doc, "metadata", "name"))
            maps[key] = None if key in maps else (file, {k: v for k, (_, v) in entries(at(doc, "data")).items()})
    return {key: held for key, held in maps.items() if held}


def mapped(repo, file, maps):
    """[(file of the map, setting)] that the workloads of `file` take from a ConfigMap."""
    result = []
    for doc in documents(repo, file) or ():
        if text(at(doc, "kind")) not in WORKLOADS: continue
        written = set(workload_settings(doc))
        for key, (source, values_) in maps.items():
            result += [(source, s) for s in workload_settings(doc, {key: values_}) if s not in written]
    return result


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
            result += workload_settings(doc)
        else:
            result += [(None, *found_value) for found_value in values(doc)]
    return result


CADDYFILE = re.compile(r"(^|/)(Caddyfile(\.[\w-]+)?|[\w.-]+\.caddyfile)$", re.IGNORECASE)
TOKEN = re.compile(r'"(?:\\.|[^"\\])*"|`[^`]*`|\S+')
ARGUMENT = re.compile(r"\{args(?:\[|\.)(\d+)\]?\}")
ROUTES = ("reverse_proxy", "forward_auth")


def blocks(text):
    """(snippets, sites) of a Caddyfile: each a list of (line, words), by the snippet's name for the first."""
    snippets, sites, inside, depth = {}, [], None, 0
    for number, line in enumerate(text.splitlines(), 1):
        words = []
        for word in TOKEN.findall(line):
            if word.startswith("#"): break
            words.append(word.strip('"`'))
        if not words: continue
        if depth == 0 and words[-1] == "{":
            name = words[0]
            inside = snippets.setdefault(name[1:-1], []) if name.startswith("(") else sites
        elif inside is not None and depth:
            inside.append((number, words))
        depth += (words[-1] == "{") - (words[0] == "}")
    return snippets, sites


def upstreams(snippets, lines, args=(), written=None, seen=()):
    """(line, address) of every place these lines send requests to, imported snippets and their arguments followed.
    The line is the one the address is written on."""
    proxy = 0
    for number, words in lines:
        filled = [ARGUMENT.sub(lambda m: args[int(m[1])][0] if int(m[1]) < len(args) else m[0], w) for w in words]
        where = [args[int(m[1])][1] if (m := ARGUMENT.fullmatch(w)) and int(m[1]) < len(args) else written or number
                 for w in words]
        opens = words[-1] == "{"
        if opens: filled, where = filled[:-1], where[:-1]
        if words[0] == "import" and len(filled) > 1 and filled[1] in snippets and filled[1] not in seen:
            yield from upstreams(snippets, snippets[filled[1]], list(zip(filled[2:], where[2:])), seen=(*seen, filled[1]))
        elif filled and filled[0] in ROUTES:
            targets = list(zip(filled, where))[1:]
            if targets and targets[0][0].startswith(("@", "/", "*")): targets = targets[1:]
            yield from ((at_line, target) for target, at_line in targets)
        elif proxy and filled and filled[0] == "to":
            yield from ((at_line, target) for target, at_line in list(zip(filled, where))[1:])
        if proxy: proxy += opens - (words[0] == "}")
        elif opens and filled and filled[0] in ROUTES: proxy = 1


def routes(repo, files, parts):
    """A link from the proxy to each place its Caddyfile sends requests to."""
    found = Found()
    proxy = next((p.key for p in sorted(parts, key=lambda p: (p.certainty != "fact", p.key)) if "caddy" in p.names()), "caddy")
    for file in chosen(found, files, CADDYFILE.search):
        with reading(found, file):
            snippets, sites = blocks((repo / file).read_text(encoding="utf-8", errors="replace"))
            for line, target in upstreams(snippets, sites):
                if "{" in target: continue
                where = address(target if "://" in target else f"http://{target}")
                if where and elsewhere(where[1]):
                    found.links.append(Link(proxy, where[1], protocol(where[0]), file, line, "Caddyfile route", "fact"))
    return found


def config(repo, files, parts, given=()):
    """A link for each setting of a part that names another part, or an address elsewhere. `given` holds settings
    already read, each as (file, (id, key, value, line))."""
    found, names = Found(), Names(parts)
    declared = {i: p for p in parts for i in p.ids}

    def owners(file):
        """(the parts built from the closest folder above a file, whether it must be theirs)"""
        above = posixpath.dirname(file) or "."
        while True:
            here = [p for p in parts if above in p.folders()]
            if here or above == ".": return here, len(here) == 1 and above != "."   # anything can be below the root
            above = posixpath.dirname(above) or "."

    def connect(file, setting, holders=(), certain=False):
        whose, key, value, line = setting
        if describes(key): return
        where = endpoint(value)
        plain = re.fullmatch(r"([A-Za-z0-9_.-]+)(:[0-9]+)?", value.strip()) if NAMES_A_HOST.search(key) else None
        if where is None and not plain: return
        rule = f"setting {key}" if re.fullmatch(r"[\w.:-]{1,60}", key) else "a setting"
        for owner in ([declared[whose]] if whose in declared else []) if whose else holders:
            host = where[1] if where else plain[1].lower()
            target, sure = names.find(host, owner)
            # A bare word is an address only if a part answers to it.
            if target is owner or not elsewhere(host) or not where and not target: continue
            found.links.append(Link(owner.key, target.key if target else host, protocol(where[0]) if where else "TCP",
                                    file, line, rule, "fact" if target and sure and (whose or certain) else "guess"))

    wanted = lambda f: SETTINGS.search(f) and not NOT_SETTINGS.search(f)
    maps = config_maps(repo, files)
    for file in chosen(found, files, wanted):
        with reading(found, file):
            holders, certain = owners(file)
            for setting in settings(repo, file, found): connect(file, setting, holders, certain)
            if maps and file.endswith((".yaml", ".yml")) and not COMPOSE.search(file):
                for source, setting in mapped(repo, file, maps): connect(source, setting)
    for file, setting in given:
        with reading(found, file):
            connect(file, setting)
    return found
