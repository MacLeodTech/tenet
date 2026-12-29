"""Parts and links from what deploys a system: Compose, Dockerfiles, Kubernetes and Terraform. Nothing is run."""
import posixpath, re

import yaml

from discover_model import Found, Link, Part, chosen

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
