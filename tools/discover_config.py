"""Connections from configuration: environment values and settings files.

Settings often hold passwords, so only the scheme, host and port of a value are ever taken from it."""
import posixpath, re

from discover_deploy import COMPOSE, WORKLOADS, at, containers, documents, entries, items, text
from discover_model import Found, Link, address, chosen, elsewhere, protocol

SETTINGS = re.compile(r"\.(json|ya?ml|toml|ini|cfg|conf|properties)$")
# Files full of addresses that say nothing about what talks to what.
NOT_SETTINGS = re.compile(r"(^|/)(package(-lock)?\.json|pnpm-lock\.yaml|[jt]sconfig[\w.]*\.json)$|(^|/)\.github/|(openapi|swagger)")
NOT_ADDRESSES = re.compile(r"schema|homepage|repository|license|docs?|issuer|namespace", re.IGNORECASE)
NAMES_A_HOST = re.compile(r"(host|server|addr|address|url|uri|endpoint|broker|brokers)s?$", re.IGNORECASE)


def endpoint(value):
    """(scheme, host, port) named by a URL or a connection string, or None. Nothing else of the value is returned."""
    value = value.strip()
    if "://" in value:
        value = value.removeprefix("jdbc:")
        netloc, _, rest = value.split("://", 1)[1].partition("/")
        # An @ after the host with none in it: a password holding a "/" has cut the address in the wrong place.
        if "@" not in netloc and "@" in rest: return None
        return address(value)
    pairs = dict((k.strip().lower(), v.strip()) for k, _, v in (p.partition("=") for p in value.split(";")) if v)
    for key, scheme in (("server", "sqlserver"), ("data source", "sqlserver"), ("host", "tcp")):
        if key not in pairs or len(pairs) < 2: continue
        match = re.fullmatch(r"(?:tcp:)?([A-Za-z0-9_.-]+)(?:[,:](\d+))?", pairs[key])
        if match:
            port = match[2] or pairs.get("port")
            return scheme, match[1].lower(), int(port) if port and port.isdigit() else None
    return None


def values(node, key=""):
    """(key, value, line) of every string under a YAML or JSON node."""
    if (value := text(node)) is not None:
        yield key, value, node.start_mark.line + 1
    for name, (_, child) in entries(node).items():
        yield from values(child, name)
    for child in items(node):
        yield from values(child, key)


def environment(node):
    """(name, value, line) of a Compose `environment`, which is a map or a list of NAME=value."""
    for name, (line, value) in entries(node).items():
        if text(value) is not None: yield name, value.value, line
    for item in items(node):
        if text(item) is not None and "=" in item.value:
            name, value = item.value.split("=", 1)
            yield name, value, item.start_mark.line + 1


def settings(repo, file, found):
    """[(part name or None, key, value, line)] a file holds. A name means the file says whose setting it is."""
    raw = (repo / file).read_text(encoding="utf-8", errors="replace")
    if not file.endswith((".json", ".yaml", ".yml")):
        pairs = (re.match(r"""\s*([\w.-]+)\s*[=:]\s*["']?(.*?)["']?\s*$""", line) for line in raw.splitlines())
        return [(None, m[1], m[2], n) for n, m in enumerate(pairs, 1) if m]
    if file.endswith(".json"):   # settings files are often JSON with comments
        raw = re.sub(r'("(?:\\.|[^"\\\n])*")|//[^\n]*|/\*.*?\*/',
                     lambda m: m[1] or re.sub(r"[^\n]", " ", m[0]), raw, flags=re.DOTALL)
    import yaml
    try:
        docs = [d for d in yaml.compose_all(raw.replace("\t", " "), Loader=yaml.SafeLoader) if d]
    except (yaml.YAMLError, RecursionError):
        if (file, "templated") not in found.unread: found.unread.append((file, "not read as settings"))
        return []
    result = []
    for doc in docs:
        if COMPOSE.search(file):
            for name, (_, service) in entries(at(doc, "services")).items():
                result += [(name, *pair) for pair in environment(at(service, "environment"))]
        elif text(at(doc, "kind")) in WORKLOADS:
            name = text(at(doc, "metadata", "name"))
            for container in containers(at(doc, "spec")):
                for variable in items(at(container, "env")):
                    value = at(variable, "value")
                    if text(value) is not None:
                        result.append((name, text(at(variable, "name")) or "", value.value, value.start_mark.line + 1))
        else:
            result += [(None, *found_value) for found_value in values(doc)]
    return result


def config(repo, files, parts):
    """A link for each setting of a part that names another part, or an address elsewhere."""
    found = Found()
    by_host = {host.lower(): p for p in parts for host in (p.key, *p.hosts)}
    rooted = sorted((p for p in parts if p.root), key=lambda p: -len(p.root))
    wanted = lambda f: SETTINGS.search(f) and not NOT_SETTINGS.search(f)
    for file in chosen(found, files, wanted):
        holder = next((p for p in rooted if p.root == "." or file.startswith(p.root + "/")), None)
        for name, key, value, line in settings(repo, file, found):
            owner = by_host.get(name.lower()) if name else holder
            if not owner or NOT_ADDRESSES.search(key): continue
            where = endpoint(value)
            if where is None and NAMES_A_HOST.search(key):
                plain = re.fullmatch(r"([A-Za-z0-9_.-]+)(:\d+)?", value.strip())
                if plain and plain[1].lower() in by_host: where = ("tcp", plain[1].lower(), None)
            if where is None or not elsewhere(where[1]): continue
            target = by_host.get(where[1])
            if target is owner: continue
            found.links.append(Link(owner.key, target.key if target else where[1], protocol(where[0]), file, line,
                                    f"setting {key}" if re.fullmatch(r"[\w.:-]{1,60}", key) else "a setting",
                                    "fact" if target else "guess"))
    return found
