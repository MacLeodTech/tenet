"""Parts and links from what deploys a system: Compose, Dockerfiles, Kubernetes and Terraform. Nothing is run."""
import json, posixpath, re

import yaml

from discover_model import Found, Link, Part, built, chosen, family, reading, unique

COMPOSE = re.compile(r"(^|/)([\w.-]+\.)?(docker-)?compose([.-][\w.-]+)?\.ya?ml$")
# Images whose container holds data.
STORES = {"postgres", "postgis", "mysql", "mariadb", "mongo", "redis", "valkey", "elasticsearch", "cassandra",
          "mssql", "rabbitmq", "kafka"}


def documents(repo, file):
    """The YAML documents of a file as nodes, which know their lines; None if it does not parse."""
    try:
        return [d for d in yaml.compose_all((repo / file).read_text(encoding="utf-8"), Loader=yaml.SafeLoader) if d]
    except Exception:   # not only YAMLError: a bad escape or deep nesting raises others
        return None


def entries(node):
    """{key: (line of the key, value node)} of a mapping node, merge keys applied; {} for anything else."""
    result, seen, waiting = {}, set(), [node]
    while waiting:   # each map once, however often it is merged in: a few lines of merges can stand for billions
        node = waiting.pop()
        if id(node) in seen or not isinstance(node, yaml.MappingNode): continue
        seen.add(id(node))
        own, sources = {}, []
        for key, value in node.value:
            if key.tag == "tag:yaml.org,2002:merge":
                sources += value.value if isinstance(value, yaml.SequenceNode) else [value]
            elif isinstance(key, yaml.ScalarNode):
                own[key.value] = (key.start_mark.line + 1, value)
        for name, value in own.items(): result.setdefault(name, value)   # a map's own keys, then the first merged
        waiting += reversed(sources)
    return result


def at(node, *path):
    """The node under these keys, or None."""
    for key in path:
        node = entries(node).get(key, (0, None))[1]
    return node


def text(node):
    return node.value if isinstance(node, yaml.ScalarNode) else None


def items(node):
    return node.value if isinstance(node, yaml.SequenceNode) else []


def image_name(image):
    """The last name of an image, without its registry, tag and digest."""
    return image.split("@")[0].lower().split("/")[-1].split(":")[0]


def kind_of(image):
    names = image.split("@")[0].lower().split("/")
    names[-1] = image_name(image)
    return "database" if STORES.intersection(names[-2:]) else "service"


def folder(file, relative):
    """A path written in `file`, from the root of the repository."""
    return posixpath.normpath(posixpath.join(posixpath.dirname(file), relative))


VARIABLE = re.compile(r"\$\{(\w+)(?::?-([^}]*))?[^}]*\}|\$(\w+)")


def named(file, path, candidates):
    """The candidates an `include` of `file` means; None if that cannot be told. A variable's value is kept in a file
    that is not read, so a path that starts with one is matched by the rest of it."""
    path = VARIABLE.sub(lambda m: m[2] if m[2] is not None else "\0", path)
    if "\0" not in path: return {folder(file, path)} & candidates
    head, _, rest = path.partition("\0")
    if not head: rest = rest.lstrip("/")
    if not rest: return None
    pattern = ".*".join(re.escape(piece) for piece in rest.split("\0"))
    pattern = (re.escape(folder(file, head + "x")[:-1]) + ".*" if head else "(.*/)?") + pattern
    return {f for f in candidates if re.fullmatch(pattern, f)}


def left_out(repo, files):
    """The Compose files that an `include` list at the top of the repository leaves out. A file with a project name of
    its own is run by itself, so it is not one of them."""
    waiting = [f for f in files if "/" not in f]
    reached, listed, own = set(waiting), False, set()
    while waiting:
        file = waiting.pop()
        for doc in documents(repo, file) or ():
            if at(doc, "name") is not None: own.add(file)
            for entry in items(at(doc, "include")):
                listed = True
                path = entry if text(entry) is not None else at(entry, "path")
                for one in [path] if text(path) is not None else items(path):
                    matched = named(file, text(one) or "", files)
                    if matched is None: return set()
                    waiting += matched - reached
                    reached |= matched
    if not listed: return set()
    return {f for f in files - reached - own
            if not any(at(doc, "name") is not None for doc in documents(repo, f) or ())}


def compose(repo, files):
    """The files of one folder are one project; a service of the same name in another folder is another service."""
    found, parts, keys, needs = Found(), {}, set(), {}
    taken = list(chosen(found, files, COMPOSE.search))
    off = left_out(repo, set(taken))
    # What is deployed first, so that it gets the plain names.
    for file in sorted(taken, key=lambda f: f in off):
        rule, certainty = ("compose service, not in the include list", "guess") if file in off else ("compose service", "fact")
        docs, project = documents(repo, file), posixpath.dirname(file)
        if docs is None:
            found.unread.append((file, "not YAML"))
            continue
        with reading(found, file):
            for doc in docs:
                for name, (line, service) in entries(at(doc, "services")).items():
                    profiled = at(service, "profiles") is not None   # `up` does not start it unless asked to
                    image = text(at(service, "image"))
                    build = at(service, "build")
                    context = text(build) or text(at(build, "context")) or ("." if build is not None else None)
                    if context and "://" in context: context = None
                    root = folder(file, context) if context else None
                    dockerfile = posixpath.normpath(posixpath.join(root, text(at(build, "dockerfile")) or "Dockerfile")) if root else None
                    part = parts.get((project, name)) or dockerfile and next(
                        (p for p in found.parts if p.name == name and p.build == dockerfile), None)
                    if not part:
                        sure = (f"{rule}, behind a profile", "guess") if profiled else (rule, certainty)
                        part = Part(unique(name, project, keys), "service", file, line, *sure, hosts={name}, name=name, off=file in off)
                        found.parts.append(part)
                    parts[project, name] = part
                    part.ids.add(("compose", project, name))
                    if image and kind_of(image) == "database": part.type = "database"
                    if image and build is None: part.image = image_name(image)
                    if image and part.type == "database": part.family = part.family or family(image)
                    if root: part.root, part.build = root, dockerfile
                    part.hosts.update(filter(None, (text(at(service, k)) for k in ("container_name", "hostname"))))
                    depends = at(service, "depends_on")
                    needed = [(n.start_mark.line + 1, n.value) for n in items(depends) if text(n)]
                    needed += [(line, other) for other, (line, _) in entries(depends).items()]
                    for line, other in needed:
                        needs.setdefault((project, name, other), (file, line))
    for (project, name, other), (file, line) in needs.items():
        target = parts.get((project, other))
        found.links.append(Link(parts[project, name].key, target.key if target else other, "TCP", file, line,
                                "compose depends_on", "guess"))
    return found


DOCKERFILE = re.compile(r"(^|/)([\w.-]+\.)?Dockerfile(\.[\w.-]+)?$", re.IGNORECASE)
TEMPLATED = re.compile(r"^[ \t]*(-[ \t]+)?([\w.-]+:[ \t]+)?\{\{", re.MULTILINE)
WORKLOADS = ("Deployment", "StatefulSet", "DaemonSet", "CronJob", "Job")
# Custom resources that a well-known operator turns into running pods: (API group, kind) and the type of part.
OPERATED = {("monitoring.coreos.com", "Prometheus"): "service", ("monitoring.coreos.com", "Alertmanager"): "service",
            ("postgresql.cnpg.io", "Cluster"): "database", ("kafka.strimzi.io", "Kafka"): "database"}


def operated(doc):
    """The type of part an operator makes of this document, or None."""
    group = (text(at(doc, "apiVersion")) or "").partition("/")[0]
    return OPERATED.get((group, text(at(doc, "kind"))))


def dockerfiles(repo, files):
    """A part for each program: Dockerfile.worker is one of its own, Dockerfile.dev another way to build the same."""
    found, folders, keys = Found(), {}, set()
    for file in chosen(found, files, DOCKERFILE.search):
        with reading(found, file):
            lines = (repo / file).read_text(encoding="utf-8", errors="replace").splitlines()
            line = next((n for n, l in enumerate(lines, 1) if l.lstrip().upper().startswith("FROM ")), None)
            if line: folders.setdefault(posixpath.dirname(file) or ".", {}).setdefault(built(file)[1], []).append((file, line))
    for root, programs in folders.items():
        for program, same in programs.items():
            # The plain name first, then by name.
            same.sort(key=lambda f: (posixpath.basename(f[0]).lower() != "dockerfile", f[0]))
            (file, line), *others = same
            found.unread += [(other, f"another build of {file}") for other, _ in others]
            name = program if program and len(programs) > 1 else posixpath.basename(root) if root != "." else "app"
            found.parts.append(Part(unique(name, posixpath.dirname(root), keys), "service", file, line, "dockerfile",
                                    root=root, name=name, build=file,
                                    image=(program or posixpath.basename(root if root != "." else repo.resolve().name)).lower()))
    return found


def containers(spec):
    pod = at(spec, "template", "spec") or at(spec, "jobTemplate", "spec", "template", "spec")
    return items(at(pod, "containers"))


def labels(node):
    return {key: text(value) for key, (_, value) in entries(node).items()}


def selected(node, pods):
    """The workloads a selector picks by label. One that picks everything says nothing about who talks to whom."""
    wanted = labels(at(node, "matchLabels"))
    return [part for part, has in pods if wanted and wanted.items() <= has.items()]


def allowed(found, file, policy, pods):
    """What a NetworkPolicy lets through, as guesses: allowed is not the same as used."""
    mine = selected(at(policy, "spec", "podSelector"), pods)
    for rules, peers, inward in (("ingress", "from", True), ("egress", "to", False)):
        for rule in items(at(policy, "spec", rules)):
            for peer in items(at(rule, peers)):
                if at(peer, "namespaceSelector") is not None: continue   # pods elsewhere, which may share labels
                for other in selected(at(peer, "podSelector"), pods):
                    for part in mine:
                        source, target = (other, part) if inward else (part, other)
                        found.links.append(Link(source.key, target.key, "TCP", file, peer.start_mark.line + 1,
                                                "network policy allows", "guess"))


def namespace_of(doc):
    return text(at(doc, "metadata", "namespace")) or ""


def kubernetes(repo, files, rendered=None):
    """From the manifests among `files`, or from the documents of a rendered one: [(file, document, chart template)]."""
    found, parts, keys, services, pods, policies = Found(), {}, set(), [], [], []

    def workload(doc, file, kind, name, spec, source):
        space = namespace_of(doc)
        # A base says no namespace and its overlay does: the same workload.
        part = parts.get((space, name, kind)) or next(
            (p for (other, *rest), p in parts.items() if rest == [name, kind] and not (space and other)), None)
        if part:
            parts[space, name, kind] = part
            part.ids.add(("kubernetes", space, name, kind))
            return
        images = [text(at(c, "image")) or "" for c in containers(spec)]
        twin = any(n == name and s == space for s, n, _ in parts)
        key = unique(f"{name}-{kind.lower()}" if twin else name, space, keys)
        rule = f"kubernetes workload from {source}" if source else "kubernetes workload"
        part = Part(key, "service", file, entries(doc)["kind"][0], rule, hosts={name}, name=name,
                    runtime={"kubernetes-workload": f"{kind}/{name}"}, ids={("kubernetes", space, name, kind)},
                    chart=source.partition("/templates/")[0] if source and "/templates/" in source else "")
        if any(kind_of(i) == "database" for i in images): part.type = "database"
        if made := operated(doc):   # no workload of this name exists, so there is nothing to compare it with
            part.type, part.runtime = made, {}
        if "helm.sh/hook" in entries(at(doc, "metadata", "annotations")):
            part.certainty, part.rule = "guess", f"{part.rule}, run only when Helm installs, upgrades or tests"
        if part.type == "database": part.family = next(filter(None, map(family, images)), None)
        parts[space, name, kind] = part
        pods.append((part, labels(at(spec, "template", "metadata", "labels")
                                  or at(spec, "jobTemplate", "spec", "template", "metadata", "labels"))))
        found.parts.append(part)

    def take(doc, file, source=None):
        kind, name = text(at(doc, "kind")), text(at(doc, "metadata", "name"))
        spec = at(doc, "spec")
        if kind == "NetworkPolicy":
            policies.append((file, doc))
        if kind == "Service" and name:
            services.append((name, namespace_of(doc), labels(at(spec, "selector"))))
        if (kind in WORKLOADS or operated(doc)) and name: workload(doc, file, kind, name, spec, source)

    for file, doc, source in rendered or ():
        with reading(found, file):
            take(doc, file, source)
    wanted = lambda f: f.endswith((".yaml", ".yml")) and not COMPOSE.search(f)
    for file in chosen(found, files, wanted) if rendered is None else ():
        raw = (repo / file).read_text(encoding="utf-8", errors="replace")
        if "apiVersion:" not in raw: continue
        # A chart's template can still parse as YAML, into nonsense.
        docs = None if TEMPLATED.search(raw) else documents(repo, file)
        if docs is None:
            found.unread.append((file, "templated" if "{{" in raw else "not YAML"))
            continue
        with reading(found, file):
            for doc in docs: take(doc, file)

    def reachable(space):
        return [(p, has) for p, has in pods if not space or {space, ""} & {i[1] for i in p.ids}]

    for name, space, selector in services:
        for part, its_labels in reachable(space):
            if selector and selector.items() <= its_labels.items(): part.hosts.add(name)
    for file, doc in policies:
        with reading(found, file):
            allowed(found, file, doc, reachable(namespace_of(doc)))
    return found


# Parts of a design that `tenet draft` does not draft: gateways in front, and queues and vaults that hold data.
EXTRA_SERVICES = ("azurerm_api_management", "aws_api_gateway_rest_api", "aws_apigatewayv2_api")
EXTRA_STORES = ("azurerm_servicebus_namespace", "azurerm_eventhub_namespace", "azurerm_key_vault",
                "aws_sqs_queue", "aws_sns_topic", "aws_secretsmanager_secret", "google_pubsub_topic",
                "google_secret_manager_secret")
RESOURCE = re.compile(r'^[ \t]*resource[ \t]+"([^"\n]+)"[ \t]+"([^"\n]+)"[ \t]*\{', re.MULTILINE)
# A string, a comment or a heredoc: braces inside them open nothing. One left open runs to the end of its line or the file.
OPAQUE = re.compile(r'"(?:\\.|[^"\\\n])*(?:"|$)|#[^\n]*|//[^\n]*|/\*.*?(?:\*/|\Z)|<<-?(\w+)\n.*?(?:^[ \t]*\1[ \t]*$|\Z)', re.DOTALL | re.MULTILINE)
REFERENCED = re.compile(r"(?<![\w.])[a-z]\w*\.[\w-]+")


def blocks(source):
    """[(type, name, line, body)] of the resource blocks in Terraform text."""
    def blank(match, keep_strings):
        if keep_strings and match[0].startswith('"'): return match[0]
        return re.sub(r"[^\n]", " ", match[0])
    code = OPAQUE.sub(lambda m: blank(m, True), source)     # comments and heredocs gone, names still readable
    shape = OPAQUE.sub(lambda m: blank(m, False), source)   # strings gone too, to count braces
    closes, opened = {}, []
    for brace in re.finditer(r"[{}]", shape):
        if brace[0] == "{": opened.append(brace.start())
        elif opened: closes[opened.pop()] = brace.start()
    result, line, counted, past = [], 1, 0, 0
    for match in RESOURCE.finditer(code):
        if match.start() < past: continue   # inside the last one
        line, counted = line + code.count("\n", counted, match.start(1)), match.start(1)
        end = closes.get(match.end() - 1, match.end())   # one that never closes has no body to trust
        result.append((match[1], match[2], line, code[match.end():end]))
        past = end
    return result


def terraform(repo, files, plan):
    """From the .tf text, or from a plan when one is given: that is what is really deployed."""
    from draft import STORE_CLUSTERS, SERVICES, identifier
    from drift import TF_TYPES
    if plan: return planned(plan)
    found, used, folders = Found(), set(), {}
    for file in chosen(found, files, lambda f: f.endswith(".tf")):
        found_blocks = []
        with reading(found, file):
            found_blocks = blocks((repo / file).read_text(encoding="utf-8", errors="replace"))
        for kind, name, line, body in found_blocks:
            if kind not in (*TF_TYPES, *EXTRA_SERVICES, *EXTRA_STORES): continue
            address = f"{kind}.{name}"
            members = folders.setdefault(posixpath.dirname(file), {})
            if address in members: continue
            store = kind in (*STORE_CLUSTERS, *EXTRA_STORES) or kind not in EXTRA_SERVICES and not SERVICES.search(kind)
            given = re.search(r'^[ \t]*name[ \t]*=[ \t]*"([^"$\n]+)"', body, re.MULTILINE)
            # Inside a module the address has a prefix that only a plan tells.
            inside_module = "modules" in file.split("/")[:-1]
            part = Part(identifier(address, kind, used), "database" if store else "service", file, line,
                        "terraform resource", runtime={} if inside_module else {"terraform-address": address},
                        module=posixpath.dirname(file),
                        hosts={given[1]} if given else set(), family=family(kind) if store else None)
            found.parts.append(part)
            members[address] = (part, body)
    for members in folders.values():
        for part, body in members.values():
            for address in dict.fromkeys(REFERENCED.findall(body)):
                other = members.get(address, (None,))[0]
                if other and other is not part:
                    found.links.append(Link(part.key, other.key, "TCP", part.file, part.line, "terraform reference", "guess"))
    return found


def module_of(block):
    """The module part of a plan address, without its count or for_each keys."""
    from access import in_module, unindexed
    return unindexed(in_module(block)).rstrip(".")


def planned(path):
    import draft
    from drift import InputError
    name = path.name
    try:
        plan = json.loads(path.read_text(encoding="utf-8"))
        inventory = draft.inventory_of(plan)
    except OSError as error:
        raise InputError(f"{name}: cannot be read ({error.strerror})") from None
    except (ValueError, RecursionError):
        raise InputError(f"{name}: not the output of `terraform show -json` or `tofu show -json`") from None
    configuration = draft.configured(plan)
    links, _ = draft.followed(plan, draft.arguments(plan), inventory, None)
    refs = {block: {target: link.ref for target, link in targets.items()} for block, targets in links.items()}
    drafted, _ = draft.parts(inventory, refs)
    found = Found()
    for p in drafted:
        found.parts.append(Part(p["id"], "database" if p["store"] else "service", name, 0, "terraform plan",
                                runtime={"terraform-address": p["block"]}, family=family(p["type"]) if p["store"] else None,
                                module=module_of(p["block"])))
    for source, target, _ in draft.connections(drafted, configuration, links):
        found.links.append(Link(source, target, "TCP", name, 0, "terraform plan reference", "guess"))
    used = {p["id"] for p in drafted}
    for address, resource in inventory.items():
        block, kind = draft.block_of(address), resource["type"]
        if resource["mode"] != "managed" or kind not in (*EXTRA_SERVICES, *EXTRA_STORES): continue
        if any(p.runtime.get("terraform-address") == block for p in found.parts): continue
        found.parts.append(Part(draft.identifier(block, kind, used), "database" if kind in EXTRA_STORES else "service",
                                name, 0, "terraform plan", runtime={"terraform-address": block}, module=module_of(block)))
    public, _ = draft.public(plan, inventory, drafted)
    if public:
        found.parts.append(Part("internet-users", "actor", name, 0, "terraform plan: public", "guess"))
        found.links += [Link("internet-users", part, "TCP", name, 0, "terraform plan: public", "guess") for part in public]
    return found
