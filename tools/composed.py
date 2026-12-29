"""One Compose document from a project that `include`s other files, merged the way `docker compose` 5.5 does.

No env file is read: a variable in an include path comes from the shell or from its own `:-default`."""
import os, re
from pathlib import Path

# $$, ${NAME}, ${NAME:-default}, ${NAME-default}, ${NAME:?message}, ${NAME?message} and $NAME
VARIABLE = re.compile(r"\$(?:(\$)|\{([A-Za-z_]\w*)(?:(:?[-?])([^{}$]*))?\}|([A-Za-z_]\w*))")


class Unread(Exception):
    """An include that cannot be read. The text names a file or a variable, never a line of a file."""


def filled(path, file, notes):
    def value(match):
        if match[1]: return "$"
        name, op, given = match[2] or match[5], match[3], match[4]
        found = os.environ.get(name)
        missing = found is None or (op or "").startswith(":") and not found
        if op and op.endswith("-") and missing:
            notes.append(f"{file}: {name} is not set in the shell, so an include path used the default "
                         f"'{given}'; no .env file is read")
            return given
        if not found:
            raise Unread(f"{file}: an include path needs {name}; set it in the shell, for example {name}=<folder>")
        return found

    result = VARIABLE.sub(value, path)
    if "${" in result: raise Unread(f"{file}: an include path holds a variable that cannot be read")
    return result


def listed(value):
    return value if isinstance(value, list) else [] if value is None else [value]


def once(values):
    """The same port or volume named by two files is one."""
    return [v for i, v in enumerate(values) if v not in values[:i]]


def merge(low, high):
    """Two documents: `high` wins for a single value; networks, ports and volumes add up.

    An empty value in `high` erases nothing, and an explicit `internal: false` there does win."""
    services = dict(low["services"])
    for name, over in high["services"].items():
        base, over = services.get(name) or {}, over or {}
        both = {**base, **{k: v for k, v in over.items() if v is not None}}
        for key in ("ports", "volumes"):
            if key in base or key in over: both[key] = once(listed(base.get(key)) + listed(over.get(key)))
        if "networks" in base or "networks" in over:
            both["networks"] = list(dict.fromkeys([*(base.get("networks") or []), *(over.get("networks") or [])]))
        services[name] = both
    networks = dict(low["networks"])
    for name, over in high["networks"].items():
        networks[name] = {**(networks.get(name) or {}), **{k: v for k, v in (over or {}).items() if v is not None}}
    return {"services": services, "networks": networks}


def named_networks(services, file):
    """A service names its networks in a list or a map."""
    for service in services.values():
        given = (service or {}).get("networks")
        if not (given is None or isinstance(given, dict) or
                isinstance(given, list) and all(isinstance(n, str) for n in given)):
            raise Unread(f"{file}: a service's networks is not a list or a map of names")


def document(data, file):
    """The services and networks of one parsed file, refused when it is not a Compose file."""
    if not isinstance(data, dict): raise Unread(f"{file}: not a Compose file")
    services, networks = data.get("services") or {}, data.get("networks") or {}
    for found in (services, networks):
        if not isinstance(found, dict) or not all(v is None or isinstance(v, dict) for v in found.values()):
            raise Unread(f"{file}: not a Compose file")
    if any("extends" in (s or {}) for s in services.values()):
        raise Unread(f"{file}: uses extends; compare the output of `docker compose config --no-interpolate` instead")
    named_networks(services, file)
    return {"services": services, "networks": networks}


def joined(base, path):
    """As `docker compose` joins them: `..` is taken as written, and a link is not followed."""
    return Path(os.path.normpath(base / path))


def assemble(path, data, load):
    """The whole project of the file at `path`, whose parsed content is `data`. `load(path)` parses another.

    Also returns "notes": what was assumed on the way."""
    root, notes = Path(os.path.abspath(path)), []

    def whole(name, data, base, chain):
        """What a file includes, with its own content on top. Its paths are relative to `base`.

        `name` is the file as it was written, and `chain` the files being read, so a cycle ends."""
        result = {"services": {}, "networks": {}}
        for entry in listed(data.get("include") if isinstance(data, dict) else None):
            entry = entry if isinstance(entry, dict) else {"path": entry}
            paths, directory = listed(entry.get("path")), entry.get("project_directory")
            if not paths or not all(isinstance(p, str) for p in paths) or \
                    not isinstance(directory, (str, type(None))):
                raise Unread(f"{name}: an include entry that cannot be read")
            # Every file of one entry shares a folder: the one given, or that of the first file.
            folder = joined(base, filled(directory, name, notes)) if directory else None
            group = {"services": {}, "networks": {}}
            for written in paths:
                value = filled(written, name, notes)
                if "://" in value or value.startswith("git@"):
                    raise Unread(f"{name}: remote includes are not read")
                target = joined(base, value)
                folder = folder or target.parent
                real = target.resolve()
                if real in chain: continue
                if not target.is_file():
                    raise Unread(f"{written}: included by {name}, but there is no such file")
                group = merge(group, whole(written, load(target), folder, chain | {real}))
            # An earlier include wins over a later one.
            result = merge(group, result)
        return merge(result, document(data, name))

    project = whole(root.name, data, root.parent, {root.resolve()})
    return {**project, "notes": list(dict.fromkeys(notes))}
