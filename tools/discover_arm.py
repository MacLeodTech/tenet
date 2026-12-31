"""Parts and links from ARM templates, which `az bicep build` also writes. Nothing is run.

Only resource types, names and dependencies are looked at: never `parameters`, `variables`, `outputs` or a resource's
properties, apart from the template a module carries. No expression is evaluated."""
import json, posixpath, re

import yaml

from discover_deploy import at, entries, items, text
from discover_model import Found, Link, Part, chosen, family, reading, unique
from drift import InputError

SCHEMA = re.compile(r'"\$schema"\s*:\s*"[^"]*/(\w*[dD]eployment(?:Template|Parameters))\.json#?"', re.IGNORECASE)
# Resource type (lower case): (part type, what to call one whose name says nothing).
TYPES = {f"microsoft.{kind}": (part, called) for part, kinds in (
    ("service", {"web/sites": "web-app", "web/staticsites": "static-web-app", "app/containerapps": "container-app",
                 "app/jobs": "job", "containerinstance/containergroups": "container-group", "compute/virtualmachines": "vm",
                 "compute/virtualmachinescalesets": "vm-scale-set", "containerservice/managedclusters": "cluster",
                 "logic/workflows": "logic-app", "apimanagement/service": "api-management",
                 "network/applicationgateways": "application-gateway", "network/loadbalancers": "load-balancer",
                 "network/frontdoors": "front-door", "cdn/profiles": "cdn"}),
    ("database", {"sql/servers": "sql", "sql/managedinstances": "sql", "dbforpostgresql/flexibleservers": "postgres",
                  "dbforpostgresql/servers": "postgres", "dbforpostgresql/servergroupsv2": "postgres",
                  "dbformysql/flexibleservers": "mysql", "dbformysql/servers": "mysql", "dbformariadb/servers": "mariadb",
                  "documentdb/databaseaccounts": "cosmos", "documentdb/mongoclusters": "mongo", "cache/redis": "redis",
                  "cache/redisenterprise": "redis", "storage/storageaccounts": "storage", "search/searchservices": "search",
                  "kusto/clusters": "kusto", "synapse/workspaces": "synapse", "servicebus/namespaces": "service-bus",
                  "eventhub/namespaces": "event-hub", "eventgrid/topics": "event-grid", "keyvault/vaults": "key-vault",
                  "keyvault/managedhsms": "hsm"})) for kind, called in kinds.items()}
DEPLOYMENTS = "microsoft.resources/deployments"
BICEP = "Bicep: compile it with `az bicep build` and pass the result as --arm"
# A string, which may run over several lines, or what JSON does not have: comments and, for the YAML parser, tabs.
TOKENS = re.compile(r'("(?:\\.|[^"\\])*")|//[^\n]*|/\*.*?(?:\*/|\Z)|\t', re.DOTALL)
ARGUMENTS = re.compile(r"'(?:''|[^'])*'|[(),]|[^'(),]+")


def template_files(repo, files):
    """The templates and parameter files among these, which hold nothing for the settings reader."""
    result = {}
    for file in files:
        if file.endswith(".json"):
            try:
                found = SCHEMA.search((repo / file).read_text(encoding="utf-8-sig", errors="replace"))
            except OSError:
                continue
            if found: result[file] = not found[1].lower().endswith("parameters")
    return result


def parsed(raw):
    """The template as YAML nodes, which know their lines. Raises ValueError if it is not one."""
    clean = TOKENS.sub(lambda m: m[1] or re.sub(r"[^\n]", " ", m[0]), raw)
    # Azure also takes a comma before the end of an object or an array, outside a string.
    clean = re.sub(r'("(?:[^"\\]|\\.)*")|,(?=\s*[\]}])', lambda m: m[1] or " ", clean)
    top = json.loads(clean, strict=False)
    if not isinstance(top, dict) or not re.search(r"deploymentTemplate\.json", str(top.get("$schema")), re.IGNORECASE):
        raise ValueError("not a template")
    return yaml.compose(clean, Loader=yaml.SafeLoader)


def expression(value):
    """The inside of `[...]`, or the text quoted as an expression would write it."""
    if value.startswith("[") and value.endswith("]") and not value.startswith("[["):
        return value[1:-1].strip()
    return "'" + value.replace("'", "''") + "'"


def arguments(call):
    """The arguments of the outermost function call, each without spaces outside its strings."""
    result, depth = [""], 0
    for token in ARGUMENTS.findall(call):
        if token == ")": depth -= 1
        if depth == 1 and token == ",": result.append("")
        elif depth: result[-1] += token if token.startswith("'") else "".join(token.split())
        if token == "(": depth += 1
    return result


def literal(argument):
    return argument[1:-1].replace("''", "'") if len(argument) > 1 and argument[0] == argument[-1] == "'" else None


def named(name):
    """(label or None, host name or None) of a resource's `name`. An expression is not evaluated: a label is taken from
    the text written in it, or from what its parameter or variable is called."""
    inside = expression(name)
    if (given := literal(inside)) is not None:
        given = given.rsplit("/", 1)[-1]
        return given or None, given or None
    function = inside.partition("(")[0].strip()
    if function in ("format", "concat"):
        parts = [literal(a) for a in arguments(inside)]
        written = parts[:1] if function == "format" else parts
        label = re.sub(r"[^A-Za-z0-9]+", "-", re.sub(r"\{[^}]*\}", "-", " ".join(filter(None, written)))).strip("-")
        if len(label) > 1: return label, None
    for identifier in re.findall(r"\b(?:parameters|variables)\('([^']+)'\)", inside):
        label = re.sub(r"[-_]?name$", "", identifier, flags=re.IGNORECASE)
        if label.lower() not in ("", "prefix", "suffix", "base", "resource", "env", "environment", "location"):
            return label, None
    return None, None


def identity(kind, names):
    return kind.lower(), ",".join(names).lower()


def referred(entry):
    """What a `dependsOn` entry can mean, the closest first: (type, names) of a resourceId, else the text itself."""
    inside = expression(entry)
    if literal(inside) is not None: return [entry]
    given = arguments(inside)
    for i, argument in enumerate(given):
        kind = literal(argument)
        if kind and re.fullmatch(r"\w+\.\w+(/\w+)+", kind):
            names, segments = given[i + 1:], kind.split("/")
            # A child, such as a database of a server, stands for its parent.
            return [identity(kind, names), identity("/".join(segments[:2]), names[:1])]
    return []


def linked(file, link, templates):
    """The template of the repository that a `templateLink` of `file` means, or None. A path beside the linking file is
    taken, also when an expression puts a base address before it; a full address is somewhere else."""
    path = text(at(link, "relativePath"))
    if path is None:
        uri = text(at(link, "uri")) or ""
        written = [uri] if not uri.startswith("[") else re.findall(r"'((?:''|[^'])*)'", uri)
        if any("://" in w for w in written): return None
        path = next((w for w in written if w.endswith(".json")), None)
    if not path: return None
    target = posixpath.normpath(posixpath.join(posixpath.dirname(file), path.lstrip("/")))
    return target if target in templates else None


def links(node):
    """The `templateLink` nodes of a template, its inline modules included."""
    waiting, seen = [node], set()
    while waiting:
        node = waiting.pop()
        if node is None or id(node) in seen: continue
        seen.add(id(node))
        resources = at(node, "resources")
        for resource in [v for _, v in entries(resources).values()] or items(resources):
            if (link := at(resource, "properties", "templateLink")) is not None: yield link
            waiting.append(at(resource, "properties", "template"))


class Template:
    """One file's resources, its modules included."""

    def __init__(self, file, found, keys, templates=None, chain=()):
        self.file, self.found, self.keys = file, found, keys
        self.templates = templates or {}   # file -> node, of those a link can be followed to
        self.chain = (*chain, file)

    def read(self, node, group=(), condition=False):
        """The parts of these resources, and of the modules among them."""
        resources = at(node, "resources")
        symbolic = entries(resources)
        listed = [(symbol, value) for symbol, (_, value) in symbolic.items()] or [(None, v) for v in items(resources)]
        known, here, depending = {}, [], []
        for symbol, resource in listed:
            kind = (text(at(resource, "type")) or "").lower()
            name = text(at(resource, "name")) or ""
            if text(at(resource, "existing")) == "true": continue
            label, host = named(name)
            label = symbol or label
            unsure = condition or at(resource, "condition") is not None
            if kind == DEPLOYMENTS:
                inner = at(resource, "properties", "template")
                if inner is not None:
                    mine = self.read(inner, (*group, label or "module"), unsure)
                else:
                    link = at(resource, "properties", "templateLink")
                    if link is None: continue
                    target = linked(self.file, link, self.templates)
                    if target is None:
                        self.found.unread.append((self.file, "a linked template is not followed"))
                        continue
                    if target in self.chain: continue   # a ring
                    other = Template(target, self.found, self.keys, self.templates, self.chain)
                    mine = other.read(self.templates[target], (*group, label or "module"), unsure)
            elif kind in TYPES:
                part_type, called = TYPES[kind]
                label = label or (group[-1] if group else called)
                line = entries(resource)["type"][0]
                rule = "arm resource with a condition" if unsure else "arm resource"
                key = unique(label, group[-1] if group else "", self.keys)
                part = Part(key, part_type, self.file, line, rule, "guess" if unsure else "fact",
                            hosts={host} if host else set(), name=label, ids={("arm", "/".join(group), symbol or label)},
                            family=family(kind) if part_type == "database" else None)
                self.found.parts.append(part)
                mine = [part]
            else:
                mine = []
            here += mine
            depends = [(n.start_mark.line + 1, n.value) for n in items(at(resource, "dependsOn")) if text(n)]
            names = [symbol, identity(kind, [",".join([expression(name)]).replace(" ", "")]),
                     text(at(resource, "copy", "name")), name]
            entry = {"parts": mine, "kind": kind, "depends": depends}
            for reference in filter(None, names): known.setdefault(reference, entry)
            depending.append(entry)

        def target(reference):
            for one in referred(reference):
                if one in known: return known[one]

        for entry in depending:
            for line, reference in entry["depends"]:
                other = known.get(reference) or target(reference)
                if other and not other["parts"] and other["kind"] not in TYPES:
                    # A child resource, such as a database: what it depends on of its parent's type.
                    parents = [known.get(r) or target(r) for _, r in other["depends"]]
                    other = next((p for p in parents if p and other["kind"].startswith(p["kind"] + "/")), other)
                if not other or other is entry: continue
                # A module stands for its part only when it has just one.
                if len(entry["parts"]) == 1 and len(other["parts"]) == 1:
                    self.found.links.append(Link(entry["parts"][0].key, other["parts"][0].key, "TCP", self.file, line,
                                                 "arm dependsOn", "guess"))
        return here


def arm(repo, files, given):
    """From the templates in the repository, or from the one given: that is what was compiled to be deployed."""
    found, keys = Found(), set()
    if given:
        try:
            node = parsed(given.read_text(encoding="utf-8-sig"))
            Template(given.name, found, keys).read(node)
        except OSError as error:
            raise InputError(f"{given.name}: cannot be read ({error.strerror})") from None
        except Exception:   # never shown: its text can quote the file
            raise InputError(f"{given.name}: not an ARM template, such as `az bicep build` writes") from None
        return found
    templates = {file for file, deploys in template_files(repo, files).items() if deploys}
    nodes = {}
    for file in chosen(found, files, lambda f: f in templates or f.endswith(".bicep")):
        if file.endswith(".bicep"):
            found.unread.append((file, BICEP))
            continue
        with reading(found, file):
            nodes[file] = parsed((repo / file).read_text(encoding="utf-8-sig"))
    targets = {}
    for file, node in nodes.items():
        with reading(found, file):
            targets[file] = [t for link in links(node) if (t := linked(file, link, nodes))]
    # A linked template is read where it is linked, not again on its own; those in a ring are started from one of them.
    done = set()
    def reached(file):
        if file in done: return
        done.add(file)
        for target in targets.get(file, ()): reached(target)
    named_by_another = {t for ts in targets.values() for t in ts}
    for file in sorted(nodes, key=lambda f: f in named_by_another):
        if file in done: continue
        reached(file)
        with reading(found, file):
            Template(file, found, keys, nodes).read(nodes[file])
    return found
