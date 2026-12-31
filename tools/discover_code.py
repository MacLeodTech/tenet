"""Guesses from application code: what each program is, the client libraries it uses and the addresses it names.

Python is parsed, never imported; JavaScript and TypeScript are matched as text."""
import ast, json, posixpath, re, warnings

from discover_model import Found, Link, Part, address, chosen, elsewhere, protocol, reading, unique

MANIFEST = re.compile(r"(^|/)(package\.json|pyproject\.toml|requirements[\w.-]*\.txt)$")
SOURCE = re.compile(r"\.(py|js|mjs|cjs|jsx|ts|tsx)$")
# Client libraries, and the kind of store or broker each one talks to.
CLIENTS = {"psycopg": "postgres", "psycopg2": "postgres", "psycopg2-binary": "postgres", "asyncpg": "postgres",
           "pg": "postgres", "postgres": "postgres", "pymysql": "mysql", "mysqlclient": "mysql", "mysql2": "mysql",
           "mysql": "mysql", "pymongo": "mongo", "motor": "mongo", "mongoose": "mongo", "mongodb": "mongo",
           "redis": "redis", "ioredis": "redis", "pika": "rabbitmq", "aio-pika": "rabbitmq", "aio_pika": "rabbitmq",
           "amqplib": "rabbitmq", "kafka": "kafka", "kafka-python": "kafka", "confluent_kafka": "kafka",
           "confluent-kafka": "kafka", "kafkajs": "kafka"}
IMPORT = re.compile(r"""(?:\bfrom\s+|\brequire\(\s*|\bimport\(\s*|^\s*import\s+)["']([^"'\n]+)["']""")
# To the end of its string, not of what looks like a URL: a password can hold a space or a quote.
URL = re.compile(r"""(["'`])((?:https?|wss?|amqps?|rediss?|postgres(?:ql)?|mongodb(?:\+srv)?|mysql|kafka)://(?:(?!\1).)+)""")


def declared(repo, file, found):
    """[(library, line)] of the client libraries a manifest asks for."""
    text = (repo / file).read_text(encoding="utf-8", errors="replace")
    name = posixpath.basename(file)
    try:
        if name == "package.json":
            names = list(json.loads(text).get("dependencies") or {})
        elif name == "pyproject.toml":
            import tomllib
            data = tomllib.loads(text)
            names = [*data.get("project", {}).get("dependencies", []), *data.get("tool", {}).get("poetry", {}).get("dependencies", {})]
        else:
            names = [line for line in text.splitlines() if line[:1].isalnum()]
    except Exception:   # not only ValueError: deep nesting raises others
        found.unread.append((file, "not read as a manifest"))
        return []
    lines = text.splitlines()
    wanted = dict.fromkeys(re.split(r"[\s\[=<>~!;@]", str(name), maxsplit=1)[0].lower() for name in names)
    return [(library, next((n for n, l in enumerate(lines, 1) if library in l.lower()), 1)) for library in wanted if library in CLIENTS]


def imported(file, text):
    """[(library, line)] the source imports; None if a Python file does not parse."""
    if not file.endswith(".py"):
        return [(("/".join(m[1].split("/")[:2]) if m[1].startswith("@") else m[1].split("/")[0]), n)
                for n, line in enumerate(text.splitlines(), 1) for m in IMPORT.finditer(line)]
    try:
        with warnings.catch_warnings():   # about the code, not about what is found; they would show above an error
            warnings.simplefilter("ignore")
            tree = ast.parse(text)
    except Exception:   # not only SyntaxError: deep nesting raises others
        return None
    result = []
    for node in ast.walk(tree):
        if isinstance(node, ast.Import): result += [(a.name.split(".")[0], node.lineno) for a in node.names]
        elif isinstance(node, ast.ImportFrom) and node.module and not node.level:
            result.append((node.module.split(".")[0], node.lineno))
    return sorted(result, key=lambda r: r[1])


def code(repo, files):
    found = Found()
    manifests = {}
    for file in chosen(found, files, MANIFEST.search):
        manifests.setdefault(posixpath.dirname(file) or ".", []).append(file)
    sources = {}
    for file in chosen(found, files, lambda f: SOURCE.search(f) and not f.endswith(".d.ts")):
        root = posixpath.dirname(file) or "."
        while root not in manifests and root != ".":
            root = posixpath.dirname(root) or "."
        if root in manifests: sources.setdefault(root, []).append(file)
    taken = set()
    for root in sorted(sources):
        name = posixpath.basename(root) if root != "." else "app"
        key = unique(name, posixpath.dirname(root), taken)
        found.parts.append(Part(key, "service", manifests[root][0], 1, "source code", "guess", root=root, name=name))
        clients, urls = {}, {}
        for file in sources[root]:
            text = (repo / file).read_text(encoding="utf-8", errors="replace")
            libraries = imported(file, text)
            if libraries is None:
                found.unread.append((file, "not Python that parses"))
                libraries = []
            for library, line in libraries:
                if library in CLIENTS: clients.setdefault(CLIENTS[library], (file, line, f"imports {library}"))
            for n, line in enumerate(text.splitlines(), 1):
                for match in URL.finditer(line):
                    where = address(match[2])
                    if where and elsewhere(where[1]):
                        urls.setdefault(where[1], (protocol(where[0]), file, n))
        for file in manifests[root]:
            for library, line in declared(repo, file, found):
                clients.setdefault(CLIENTS[library], (file, line, f"depends on {library}"))
        for kind, (file, line, rule) in sorted(clients.items()):
            found.links.append(Link(key, f"@{kind}", "AMQP" if kind == "rabbitmq" else "TCP", file, line, rule, "guess"))
        for host, (scheme, file, line) in sorted(urls.items()):
            found.links.append(Link(key, host, scheme, file, line, "address in code", "guess"))
    return found
