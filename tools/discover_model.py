"""What the discover readers find: parts and links, each with the file and line it came from.

A fact is something a file deploys or states. A guess is anything inferred, and stays a comment in the draft."""
import posixpath, re
from contextlib import contextmanager
from dataclasses import dataclass, field, replace
from urllib.parse import urlsplit

# Folders whose files are not read, each with what is said of it.
SKIPPED_FOLDERS = {**dict.fromkeys(("test", "tests", "fixtures", "__tests__", "testdata", "e2e", "conformance"), "test folder"),
                   "examples": "example folder", "node_modules": "third-party code", "vendor": "third-party code",
                   ".devcontainer": "development container"}
# a test kept beside the code it tests: links.test.ts, links.spec.jsx, store_test.go, test_client.py
TEST_FILE = re.compile(r"(\.(test|spec)\.[cm]?[jt]sx?|_test\.(go|py)|(^|/)test_[^/]*\.py)$")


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
    name: str = ""                            # what its file calls it; the key can say more, to tell two apart
    build: str | None = None                  # the Dockerfile it is built with
    off: bool = False                         # declared, but left out of what is deployed
    ids: set = field(default_factory=set)     # where it is declared: (compose, folder, name), (kubernetes, namespace, name, kind)
    module: str = ""                          # the Terraform module or folder that declares it
    chart: str = ""                           # the Helm chart or subchart it was rendered from
    image: str = ""                           # the name of the image it runs without building, or of the one it builds

    def __post_init__(self):
        self.name = self.name or self.key

    def folders(self):
        """The folders its code can be in."""
        return {f for f in (self.root, self.build and (posixpath.dirname(self.build) or ".")) if f}

    def names(self):
        return {n.lower() for n in (self.name, *self.hosts)}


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
    """The files a reader takes, in order; tests are named instead."""
    for file in sorted(files):
        if not wanted(file): continue
        skipped = next((SKIPPED_FOLDERS[f] for f in file.split("/")[:-1] if f in SKIPPED_FOLDERS), None)
        if skipped:
            found.unread.append((file, skipped))
        elif TEST_FILE.search(file):
            found.unread.append((file, "test file"))
        else:
            yield file


@contextmanager
def reading(found, file):
    """Whatever one file does to its reader, the rest are still read; this one is named."""
    try:
        yield
    except Exception:   # never shown: its text can quote the file
        found.unread.append((file, "could not be read"))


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
    netloc = re.split(r"[/?#]", url.partition("://")[2], maxsplit=1)
    # An @ further on: a password holding one of those has cut the address short, and what looks like a host is part of it.
    if "@" in "".join(netloc[1:]) or re.search(r"[\s'\"`\\]", netloc[0]): return None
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


def unique(name, prefix, taken):
    """The name, or one saying where it is from if another part has it."""
    key, n = name, 2
    if key in taken and prefix: key = f"{prefix}/{name}"
    while key in taken:
        key, n = f"{name}-{n}", n + 1
    taken.add(key)
    return key


def same(parts, part):
    """The one of `parts`, from other readers, that is this part as another file shows it; None if that is not clear."""
    if part.build:
        for p in parts:
            if p.build and built(p.build) == built(part.build): return p
        # Compose can run by name the image that a Dockerfile elsewhere in the repository builds.
        for p in parts:
            if part.image and p.image == part.image and not p.build and p.type != "database": return p
    elif part.root:
        for has in (lambda p: p.build and (posixpath.dirname(p.build) or ".") == part.root, lambda p: p.root == part.root):
            here = [p for p in parts if has(p)]
            if here: return next((p for p in here if p.name == part.name), here[0])

    def place(p):
        return next((f for f in (p.root, p.build and posixpath.dirname(p.build)) if f and f != "."), None)

    def alike(p):
        if (p.type == "database") != (part.type == "database"): return False   # a queue and the service that reads it
        if place(p) and place(part) and place(p) != place(part): return False
        if p.build and part.build: return False
        return bool(p.names() & part.names())

    found = [p for p in parts if alike(p)]
    # One Dockerfile can be deployed several times; several deployments are not one part.
    return found[0] if len(found) == 1 or found and part.root else None


# A Dockerfile named for one of these is another way to build the same program.
VARIANTS = {"dev", "development", "prod", "production", "test", "tests", "ci", "local", "debug", "release", "staging",
            "alpine", "slim", "debian", "ubuntu", "arm64", "amd64", "base"}


def built(dockerfile):
    """(folder, program) a Dockerfile builds; the program is "" unless its name says one."""
    folder, name = posixpath.split(dockerfile)
    program = re.sub(r"(^|\.)dockerfile(\.|$)", "", name.lower())
    return folder, "" if program in VARIANTS else program


class Names:
    """Which part a host name reaches."""

    def __init__(self, parts=()):
        self.parts = list(parts)

    def find(self, host, near=None):
        """(part, whether it can be no other). Parts declared beside `near` come first, and a part's own name before
        a host name it was given."""
        host = host.lower()
        beside = {i[:2] for i in near.ids} if near else set()
        named = sorted((p for p in self.parts if host in (p.name.lower(), p.key)), key=lambda p: p.key != host)
        hosted = [p for p in self.parts if host in p.names()]
        local = lambda pool: [p for p in pool if beside & {i[:2] for i in p.ids}]
        for pool in (local(named), local(hosted), named, hosted):
            if pool: return pool[0], len(pool) == 1
        return None, False


def merge(founds, agent=None):
    """One set of parts and links. The order of `founds` decides whose evidence a part keeps. `agent` holds what was
    claimed after an earlier run, so its names are the ids of that run."""
    groups, renamed, unread, taken = [], [], {}, set()

    def join(mine, part):
        # A Dockerfile says how to build a program, not that one left out is deployed after all.
        if mine.certainty == "guess" and part.certainty == "fact" and not (mine.off and part.rule == "dockerfile"):
            mine.file, mine.line, mine.rule, mine.certainty = part.file, part.line, part.rule, part.certainty
        mine.runtime = {**part.runtime, **mine.runtime}
        mine.hosts |= part.hosts
        mine.ids |= part.ids
        mine.root = mine.root or part.root
        mine.build = mine.build or part.build
        mine.family = mine.family or part.family
        mine.module = mine.module or part.module
        mine.chart = mine.chart or part.chart

    def new(part):
        part = replace(part, key=identifier(part.key, taken), runtime=dict(part.runtime), hosts=set(part.hosts), ids=set(part.ids))
        taken.add(part.key)
        groups.append(part)
        return part

    for found in founds:
        for file, why in found.unread: unread.setdefault(file, why)
        # Parts from one reader are distinct already: each can only be one that an earlier reader found, and no two the
        # same one, except that a program can have code in several folders.
        earlier, names = list(groups), {}
        for part in found.parts:
            mine = same(earlier, part)
            if mine is None:
                mine = new(part)
            else:
                join(mine, part)
                if not part.root: earlier = [p for p in earlier if p is not mine]
            names[part.key] = mine
        renamed.append(names)
    for part in agent.parts if agent else ():
        mine = next((p for p in groups if p.key == part.key), None)
        if mine: join(mine, part)
        else: new(part)
    known = Names(groups)

    def added(name, type, link, kind=None):
        part = new(Part(name, type, link.file, link.line, link.rule, "guess", family=kind, hosts={name}))
        known.parts.append(part)
        return part

    def resolve(end, names, link, near=None):
        """(part, whether it is certain)"""
        if end in names: return names[end], True
        exact = next((p for p in groups if p.key == end), None)
        if exact and not names: return exact, True   # settings and the agent use the ids of the merged parts
        kind = end[1:] if end.startswith("@") else None
        if kind:   # a client library: the only store of that kind, else one that must be somewhere
            stores = [p for p in groups if p.family == kind and p.certainty == "fact"]
            if len(stores) == 1: return stores[0], True
        part, sure = known.find(kind or end, near)
        if part is None: part = next((p for p in groups if p.key == identifier(kind or end, ())), None)
        return (part, sure) if part else (added(kind or end, "database" if kind else "service", link, kind), False)

    links = {}

    def connect(source, target, link, sure=True):
        if source is target: return
        link = replace(link, source=source.key, target=target.key, certainty=link.certainty if sure else "guess")
        before = links.get((source.key, target.key))
        if before is None or before.certainty == "guess" and link.certainty == "fact":
            links[source.key, target.key] = link

    for found, names in zip(founds, renamed):
        for link in found.links:
            source, one = resolve(link.source, names, link)
            target, other = resolve(link.target, names, link, source)
            connect(source, target, link, one and other)
    for link in agent.links if agent else ():
        ends = [next((p for p in groups if p.key == end), None) for end in (link.source, link.target)]
        if all(ends): connect(*ends, link)
    return Found(sorted(groups, key=lambda p: p.key), [links[k] for k in sorted(links)], sorted(unread.items()))
