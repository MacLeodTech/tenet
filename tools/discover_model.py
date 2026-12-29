"""What the discover readers find: parts and links, each with the file and line it came from.

A fact is something a file deploys or states. A guess is anything inferred, and stays a comment in the draft."""
import re
from dataclasses import dataclass, field, replace
from urllib.parse import urlsplit

TEST_FOLDERS = {"test", "tests", "fixtures", "__tests__", "testdata", "examples", "node_modules", "vendor"}


@dataclass
class Part:
    key: str
    type: str
    file: str
    line: int
    rule: str
    certainty: str = "fact"
    runtime: dict = field(default_factory=dict)
    hosts: set = field(default_factory=set)   # names other parts reach it by
    root: str | None = None                   # the folder it is built from
    family: str | None = None                 # the kind of store it is: postgres, redis, ...


@dataclass
class Link:
    source: str   # a part's key or a host name
    target: str
    protocol: str
    file: str
    line: int
    rule: str
    certainty: str


@dataclass
class Found:
    parts: list = field(default_factory=list)
    links: list = field(default_factory=list)
    unread: list = field(default_factory=list)   # [(file, why)]


def chosen(found, files, wanted):
    """The files a reader takes, in order; those in test folders are named instead."""
    for file in sorted(files):
        if not wanted(file): continue
        if TEST_FOLDERS.intersection(file.split("/")[:-1]):
            found.unread.append((file, "test folder"))
        else:
            yield file


PROTOCOLS = {"http": "HTTP", "https": "HTTPS", "ws": "WebSocket", "wss": "WebSocket", "amqp": "AMQP", "ldap": "LDAP",
             "rediss": "TLS", "amqps": "TLS", "ldaps": "TLS"}
FAMILIES = (("postgres", "postgres|postgis"), ("mysql", "mysql|mariadb"), ("mongo", "mongo"), ("redis", "redis|valkey"),
            ("rabbitmq", "rabbitmq"), ("kafka", "kafka"))
RESERVED = ("system", "user", "true", "false", "null", "yes", "no", "on", "off")


def family(name):
    """The kind of store an image or resource type names, or None."""
    return next((kind for kind, pattern in FAMILIES if re.search(pattern, name.lower())), None)


def protocol(scheme):
    return PROTOCOLS.get(scheme.lower(), "TCP")


def address(url):
    """(scheme, host, port) of a URL and nothing else: the rest of one often holds a password. None if it has no host."""
    try:
        parts = urlsplit(url)
        host, port = parts.hostname, parts.port
    except ValueError:
        return None
    if not parts.scheme or not host or not re.fullmatch(r"[A-Za-z0-9_.-]+", host): return None
    return parts.scheme.lower(), host, port


def elsewhere(host):
    """Whether a host names something other than the machine itself or a document's schema."""
    return not (host == "localhost" or host.startswith("127.") or host == "0.0.0.0"
                or re.search(r"(^|\.)(w3\.org|schema\.org|json-schema\.org)$", host))


def identifier(key, taken):
    name = re.sub(r"[^a-z0-9]+", "-", key.lower()).strip("-") or "part"
    if name in RESERVED or name[0].isdigit(): name = f"part-{name}"
    choice, n = name, 2
    while choice in taken:
        choice, n = f"{name}-{n}", n + 1
    return choice


def same(a, b):
    """Two readers' views of one part: built from the same folder, or answering to the same name."""
    if a.root and b.root and a.root == b.root: return True
    return a.key == b.key or bool(a.hosts & b.hosts)


def merge(founds):
    """One set of parts and links. The order of `founds` decides whose evidence a part keeps."""
    groups, renamed, unread = [], [], []
    for found in founds:
        unread += found.unread
        earlier, names = len(groups), {}
        for part in found.parts:
            # Parts from one reader are distinct already: only those of earlier readers can be the same.
            mine = next((p for p in groups[:earlier] if same(p, part)), None)
            if mine is None:
                groups.append(replace(part, runtime=dict(part.runtime), hosts=set(part.hosts)))
            else:
                if mine.certainty == "guess" and part.certainty == "fact":
                    mine.file, mine.line, mine.rule, mine.certainty = part.file, part.line, part.rule, part.certainty
                if part.type == "database": mine.type = "database"
                mine.runtime = {**part.runtime, **mine.runtime}
                mine.hosts |= part.hosts
                mine.root = mine.root or part.root
                mine.family = mine.family or part.family
            names[part.key] = mine or groups[-1]
        renamed.append(names)

    taken = set()
    for part in groups:
        part.key = identifier(part.key, taken)
        taken.add(part.key)
    hosts = {}
    for part in groups:
        for host in (part.key, *sorted(part.hosts)):
            hosts.setdefault(host.lower(), part)

    def added(name, type, link, kind=None):
        part = Part(identifier(name, taken), type, link.file, link.line, link.rule, "guess", family=kind, hosts={name})
        taken.add(part.key)
        groups.append(part)
        hosts[name.lower()] = part
        return part

    def resolve(end, names, link):
        if end in names: return names[end]
        if end.startswith("@"):   # a client library: the only store of that kind, else one that must be somewhere
            stores = [p for p in groups if p.family == end[1:]]
            return stores[0] if len(stores) == 1 else hosts.get(end[1:]) or added(end[1:], "database", link, end[1:])
        return hosts.get(end.lower()) or added(end, "service", link)

    links = {}
    for found, names in zip(founds, renamed):
        for link in found.links:
            source, target = resolve(link.source, names, link), resolve(link.target, names, link)
            if source is target: continue
            known = links.get((source.key, target.key))
            if known is None or known.certainty == "guess" and link.certainty == "fact":
                links[source.key, target.key] = replace(link, source=source.key, target=target.key)
    return Found(sorted(groups, key=lambda p: p.key), [links[k] for k in sorted(links)], sorted(set(unread)))
