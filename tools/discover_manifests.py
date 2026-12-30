"""Rendered Kubernetes manifests, from `helm template` or `kubectl kustomize`, given to discover.

Rendered output holds Secrets and environment values. Secrets are dropped here, and of a value only
an address is ever taken (discover_config.endpoint). Nothing said about a bad file quotes it."""
import re

import yaml

from discover_config import workload_settings
from discover_deploy import COMPOSE, TEMPLATED, WORKLOADS, at, documents, entries, items, namespace_of, text
from discover_model import Found, chosen
from drift import InputError, read
from kube import parsed

SOURCE = re.compile(r"# Source: ([\w.-]+(?:/[\w.-]+)+)\s*$")   # helm writes one above each document


def rendered(path):
    """([(file, document, chart template)], [(file, setting)]) of the file."""
    name, raw = read(path)
    try:
        docs = [d for d in yaml.compose_all(raw, Loader=yaml.SafeLoader) if d]
    except Exception:   # an error's text can quote a value
        parsed(name, raw)   # says what is wrong without doing so
        raise InputError(f"{name}: not valid YAML") from None
    sources = [(n, m[1]) for n, line in enumerate(raw.splitlines()) if (m := SOURCE.match(line))]
    found, maps, before, seen = [], {}, 0, set()
    for doc in docs:
        source = next((s for n, s in reversed(sources) if before <= n <= doc.start_mark.line), None)
        before = doc.end_mark.line
        waiting = [doc]
        while waiting:
            one = waiting.pop(0)
            kind = text(at(one, "kind")) or ""
            if kind.endswith("List"):
                if id(one) not in seen: waiting += items(at(one, "items"))   # an alias can hold itself
                seen.add(id(one))
            elif kind == "ConfigMap":
                # Kept only to follow a workload's reference to it; of a value only an address is taken.
                maps[namespace_of(one), text(at(one, "metadata", "name"))] = {
                    key: value for key, (_, value) in entries(at(one, "data")).items()}
            elif at(one, "apiVersion") is not None and kind != "Secret":
                # `name: {{ .x }}` is YAML too, a map inside a map. ConfigMaps may hold braces as text.
                named = at(one, "metadata", "name")
                if named is not None and text(named) is None:
                    raise InputError(f"{name}: is a template, not a manifest; render it first, for example with "
                                     "`helm template`")
                found.append((name, one, source))
    if not any(text(at(one, "kind")) in WORKLOADS for _, one, _ in found):
        raise InputError(f"{name}: holds no workload; give the output of `helm template` or `kubectl kustomize`")
    return found, [(name, setting) for _, one, _ in found if text(at(one, "kind")) in WORKLOADS
                   for setting in workload_settings(one, maps)]


def manifest_files(repo, files):
    """The repository's manifests and chart templates, which a rendered file takes the place of."""
    result = set()
    for file in chosen(Found(), files,   # test files are left to the reader that names them
                       lambda f: f.endswith((".yaml", ".yml")) and not COMPOSE.search(f)):
        try:
            raw = (repo / file).read_text(encoding="utf-8", errors="replace")
        except OSError:
            continue
        if "apiVersion:" not in raw: continue
        if TEMPLATED.search(raw) or any(text(at(d, "kind")) in (*WORKLOADS, "Service", "NetworkPolicy")
                                        for d in documents(repo, file) or ()):
            result.add(file)
    return result
