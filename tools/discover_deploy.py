"""Parts and links from what deploys a system: Compose, Dockerfiles, Kubernetes and Terraform. Nothing is run."""
import json, posixpath, re

import yaml

from discover_model import Found, Link, Part, chosen, family

COMPOSE = re.compile(r"(^|/)(docker-)?compose([.-][\w.-]+)?\.ya?ml$")
# Images whose container holds data.
STORES = {"postgres", "postgis", "mysql", "mariadb", "mongo", "redis", "valkey", "elasticsearch", "cassandra",
          "mssql", "rabbitmq", "kafka"}


def documents(repo, file):
    """The YAML documents of a file as nodes, which know their lines; None if it does not parse."""
    try:
        return [d for d in yaml.compose_all((repo / file).read_text(encoding="utf-8"), Loader=yaml.SafeLoader) if d]
    except (yaml.YAMLError, UnicodeDecodeError, RecursionError):
        return None


def entries(node):
    """{key: (line of the key, value node)} of a mapping node, merge keys applied; {} for anything else."""
    if not isinstance(node, yaml.MappingNode): return {}
    merged, own = {}, {}
    for key, value in node.value:
        if key.tag == "tag:yaml.org,2002:merge":
            for source in value.value if isinstance(value, yaml.SequenceNode) else [value]:
                merged = {**entries(source), **merged}
        elif isinstance(key, yaml.ScalarNode):
            own[key.value] = (key.start_mark.line + 1, value)
    return {**merged, **own}


def at(node, *path):
    """The node under these keys, or None."""
    for key in path:
        node = entries(node).get(key, (0, None))[1]
    return node


def text(node):
    return node.value if isinstance(node, yaml.ScalarNode) else None


def items(node):
    return node.value if isinstance(node, yaml.SequenceNode) else []


def kind_of(image):
    names = image.split("@")[0].lower().split("/")
    names[-1] = names[-1].split(":")[0]
    return "database" if STORES.intersection(names[-2:]) else "service"


def folder(file, relative):
    """A path written in `file`, from the root of the repository."""
    return posixpath.normpath(posixpath.join(posixpath.dirname(file), relative))


def compose(repo, files):
    found, parts, seen = Found(), {}, set()
    for file in chosen(found, files, COMPOSE.search):
        docs = documents(repo, file)
        if docs is None:
            found.unread.append((file, "not YAML"))
            continue
        for doc in docs:
            for name, (line, service) in entries(at(doc, "services")).items():
                image = text(at(service, "image"))
                build = at(service, "build")
                context = text(build) or text(at(build, "context")) or ("." if build is not None else None)
                part = parts.get(name)
                if part is None:
                    part = parts[name] = Part(name, "service", file, line, "compose service", hosts={name})
                    found.parts.append(part)
                if image and kind_of(image) == "database": part.type = "database"
                if image and part.type == "database": part.family = part.family or family(image)
                if context and "://" not in context: part.root = folder(file, context)
                part.hosts.update(filter(None, (text(at(service, k)) for k in ("container_name", "hostname"))))
                depends = at(service, "depends_on")
                needed = [(n.start_mark.line + 1, n.value) for n in items(depends) if text(n)]
                needed += [(line, other) for other, (line, _) in entries(depends).items()]
                for line, other in needed:
                    if (name, other) not in seen:
                        seen.add((name, other))
                        found.links.append(Link(name, other, "TCP", file, line, "compose depends_on", "guess"))
    return found


DOCKERFILE = re.compile(r"(^|/)([\w.-]+\.)?Dockerfile(\.[\w.-]+)?$", re.IGNORECASE)
TEMPLATED = re.compile(r"^\s*(-\s+)?([\w.-]+:\s+)?\{\{", re.MULTILINE)
WORKLOADS = ("Deployment", "StatefulSet", "DaemonSet", "CronJob", "Job")


def dockerfiles(repo, files):
    found, seen = Found(), set()
    for file in chosen(found, files, DOCKERFILE.search):
        root = posixpath.dirname(file) or "."
        if root in seen: continue
        lines = (repo / file).read_text(encoding="utf-8", errors="replace").splitlines()
        line = next((n for n, l in enumerate(lines, 1) if l.lstrip().upper().startswith("FROM ")), None)
        if line is None: continue
        seen.add(root)
        found.parts.append(Part(posixpath.basename(root) if root != "." else "app", "service", file, line, "dockerfile", root=root))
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


def kubernetes(repo, files):
    found, parts, services, pods, policies = Found(), {}, [], [], []
    wanted = lambda f: f.endswith((".yaml", ".yml")) and not COMPOSE.search(f)
    for file in chosen(found, files, wanted):
        raw = (repo / file).read_text(encoding="utf-8", errors="replace")
        if "apiVersion:" not in raw: continue
        # A chart's template can still parse as YAML, into nonsense.
        docs = None if TEMPLATED.search(raw) else documents(repo, file)
        if docs is None:
            found.unread.append((file, "templated" if "{{" in raw else "not YAML"))
            continue
        for doc in docs:
            kind, name = text(at(doc, "kind")), text(at(doc, "metadata", "name"))
            spec = at(doc, "spec")
            if kind == "NetworkPolicy":
                policies.append((file, doc))
            if kind == "Service" and name:
                services.append((name, labels(at(spec, "selector"))))
            if kind not in WORKLOADS or not name or name in parts: continue
            images = [text(at(c, "image")) or "" for c in containers(spec)]
            line = entries(doc)["kind"][0]
            parts[name] = part = Part(name, "service", file, line, "kubernetes workload", hosts={name},
                                      runtime={"kubernetes-workload": f"{kind}/{name}"})
            if any(kind_of(i) == "database" for i in images): part.type = "database"
            if part.type == "database": part.family = next(filter(None, map(family, images)), None)
            part_labels = labels(at(spec, "template", "metadata", "labels")
                                 or at(spec, "jobTemplate", "spec", "template", "metadata", "labels"))
            pods.append((part, part_labels))
            found.parts.append(part)
    for name, selector in services:
        for part, its_labels in pods:
            if selector and selector.items() <= its_labels.items(): part.hosts.add(name)
    for file, doc in policies:
        allowed(found, file, doc, pods)
    return found


# Parts of a design that `tenet draft` does not draft: gateways in front, and queues and vaults that hold data.
EXTRA_SERVICES = ("azurerm_api_management", "aws_api_gateway_rest_api", "aws_apigatewayv2_api")
EXTRA_STORES = ("azurerm_servicebus_namespace", "azurerm_eventhub_namespace", "azurerm_key_vault",
                "aws_sqs_queue", "aws_sns_topic", "aws_secretsmanager_secret", "google_pubsub_topic",
                "google_secret_manager_secret")
RESOURCE = re.compile(r'^\s*resource\s+"([^"]+)"\s+"([^"]+)"\s*\{', re.MULTILINE)
# A string, a comment or a heredoc: braces inside them open nothing.
OPAQUE = re.compile(r'"(?:\\.|[^"\\\n])*"|#[^\n]*|//[^\n]*|/\*.*?\*/|<<-?(\w+)\n.*?^\s*\1\s*$', re.DOTALL | re.MULTILINE)


def blocks(source):
    """[(type, name, line, body)] of the resource blocks in Terraform text."""
    def blank(match, keep_strings):
        if keep_strings and match[0].startswith('"'): return match[0]
        return re.sub(r"[^\n]", " ", match[0])
    code = OPAQUE.sub(lambda m: blank(m, True), source)     # comments and heredocs gone, names still readable
    shape = OPAQUE.sub(lambda m: blank(m, False), source)   # strings gone too, to count braces
    result = []
    for match in RESOURCE.finditer(code):
        depth, end = 0, match.end() - 1
        for end in range(match.end() - 1, len(shape)):
            depth += {"{": 1, "}": -1}.get(shape[end], 0)
            if not depth: break
        line = code.count("\n", 0, match.start(1)) + 1
        result.append((match[1], match[2], line, code[match.end():end]))
    return result


def terraform(repo, files, plan):
    """From the .tf text, or from a plan when one is given: that is what is really deployed."""
    from draft import STORE_CLUSTERS, SERVICES, identifier
    from drift import TF_TYPES
    if plan: return planned(plan)
    found, used, folders = Found(), set(), {}
    for file in chosen(found, files, lambda f: f.endswith(".tf")):
        source = (repo / file).read_text(encoding="utf-8", errors="replace")
        for kind, name, line, body in blocks(source):
            if kind not in (*TF_TYPES, *EXTRA_SERVICES, *EXTRA_STORES): continue
            address = f"{kind}.{name}"
            store = kind in (*STORE_CLUSTERS, *EXTRA_STORES) or kind not in EXTRA_SERVICES and not SERVICES.search(kind)
            given = re.search(r'^\s*name\s*=\s*"([^"$]+)"', body, re.MULTILINE)
            # Inside a module the address has a prefix that only a plan tells.
            inside_module = "modules" in file.split("/")[:-1]
            part = Part(identifier(address, kind, used), "database" if store else "service", file, line,
                        "terraform resource", runtime={} if inside_module else {"terraform-address": address},
                        hosts={given[1]} if given else set(), family=family(kind) if store else None)
            found.parts.append(part)
            folders.setdefault(posixpath.dirname(file), []).append((address, part, body))
    for members in folders.values():
        for address, part, body in members:
            for other_address, other, _ in members:
                if other is not part and re.search(rf"(?<![\w.]){re.escape(other_address)}(?!\w)", body):
                    found.links.append(Link(part.key, other.key, "TCP", part.file, part.line, "terraform reference", "guess"))
    return found


def planned(path):
    import draft
    from drift import InputError
    name = path.name
    try:
        plan = json.loads(path.read_text(encoding="utf-8"))
        inventory = draft.inventory_of(plan)
    except (ValueError, UnicodeDecodeError):
        raise InputError(f"{name}: not the output of `terraform show -json` or `tofu show -json`") from None
    configuration = draft.configured(plan)
    links, _ = draft.followed(plan, draft.arguments(plan), inventory, None)
    refs = {block: {target: link.ref for target, link in targets.items()} for block, targets in links.items()}
    drafted, _ = draft.parts(inventory, refs)
    found = Found()
    for p in drafted:
        found.parts.append(Part(p["id"], "database" if p["store"] else "service", name, 0, "terraform plan",
                                runtime={"terraform-address": p["block"]}, family=family(p["type"]) if p["store"] else None))
    for source, target, _ in draft.connections(drafted, configuration, links):
        found.links.append(Link(source, target, "TCP", name, 0, "terraform plan reference", "guess"))
    used = {p["id"] for p in drafted}
    for address, resource in inventory.items():
        block, kind = draft.block_of(address), resource["type"]
        if resource["mode"] != "managed" or kind not in (*EXTRA_SERVICES, *EXTRA_STORES): continue
        if any(p.runtime.get("terraform-address") == block for p in found.parts): continue
        found.parts.append(Part(draft.identifier(block, kind, used), "database" if kind in EXTRA_STORES else "service",
                                name, 0, "terraform plan", runtime={"terraform-address": block}))
    public, _ = draft.public(plan, inventory, drafted)
    if public:
        found.parts.append(Part("internet-users", "actor", name, 0, "terraform plan: public", "guess"))
        found.links += [Link("internet-users", part, "TCP", name, 0, "terraform plan: public", "guess") for part in public]
    return found
