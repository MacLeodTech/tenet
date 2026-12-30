#!/usr/bin/env python3
"""Draft a design from the files of a repository. `tenet discover` chooses the files; nothing in them is run.

The same files give the same output. Facts are written; anything inferred is a comment for a person to enable."""
import argparse, json, sys
from pathlib import Path

from discover_arm import BICEP, arm, template_files
from discover_cloudformation import cloudformation
from discover_code import code
from discover_config import config, routes
from discover_deploy import compose, dockerfiles, kubernetes, terraform
from discover_groups import grouped
from discover_manifests import manifest_files, rendered
from discover_model import Found, Link, Part, merge
from drift import InputError


AGENT = "found by the agent"


def added(claims):
    """What the agent found. Its quotes have been checked before they get here."""
    found = Found()
    for c in claims:
        if c["kind"] == "part":
            found.parts.append(Part(c["id"], c["type"], c["file"], c["line"], AGENT))
        else:
            found.links.append(Link(c["from"], c["to"], c["protocol"], c["file"], c["line"], AGENT, "fact"))
    return found


def discover(repo, files, plan=None, claims=(), manifests=None, arm_file=None, templates=()):
    stacks, read = cloudformation(repo, files, templates)
    files = [f for f in files if f not in read]   # another reader would take a template for something else
    given, replaced = [], set()
    if manifests:   # as a plan does for Terraform: what is really deployed, in place of the repository's manifests
        documents, given = rendered(manifests)
        cluster = kubernetes(repo, files, documents)
        replaced = manifest_files(repo, files)
        cluster.unread += [(f, "--manifests is read instead") for f in sorted(replaced)]
    else:
        cluster = kubernetes(repo, files)
    founds = [compose(repo, files), cluster, terraform(repo, files, plan), stacks,
              dockerfiles(repo, files), code(repo, files), arm(repo, files, arm_file)]
    parts = merge(founds).parts
    skipped = replaced | set(template_files(repo, files))    # the values in a template are not settings
    rest = [f for f in files if f not in skipped]
    founds += [config(repo, rest, parts, given), routes(repo, files, parts)]
    return showcased(merge(founds, added(claims)))


# Folders of things to try the system with, or to measure it with.
SHOWCASE = {"lab", "labs", "demo", "demos", "bench", "benchmark", "benchmarks"}


def showcased(found):
    """What is declared in such a folder is not what is deployed, unless there is nothing else."""
    inside = {p.key: next(iter(SHOWCASE.intersection(p.file.split("/")[:-1])), None) for p in found.parts}
    if any(p.certainty == "fact" and not inside[p.key] for p in found.parts):
        for part in found.parts:
            if part.certainty == "fact" and inside[part.key]:
                part.certainty, part.rule = "guess", f"{part.rule}, in a {inside[part.key]} folder"
    return found


def comment(text):
    """Text for a comment: on one line, whatever a file name holds."""
    return "".join(c if c.isprintable() else " " for c in text)


def where(item):
    return f"{item.file}:{item.line} {item.rule}" if item.line else f"{item.file} {item.rule}"


def written(found):
    """(design YAML, evidence) of what was found."""
    facts = {p.key for p in found.parts if p.certainty == "fact"}
    if not facts:
        guessed = "".join(f"\n  {p.key} ({comment(where(p))})" for p in found.parts)
        raise InputError("nothing that deploys was found, so there is nothing to draw" +
                         (f". {BICEP}" if any(why == BICEP for _, why in found.unread) else "") +
                         (f". Code that may be part of a system:{guessed}" if guessed else ""))
    evidence = []
    lines = ["# DRAFT found in a repository. It is not an approved design: check every line.",
             "# Each entry ends with where it came from. What is commented out is a guess: remove the '# ' if it is true.",
             "title: Discovered from the repository",
             "nodes:"]

    def line(mark, body, item, source=None):
        return f"{mark}{body}".ljust(52) + comment(f" # {source or where(item)}")

    for p in found.parts:
        runtime = {k: v for k, v in sorted(p.runtime.items())}
        extra = f", runtime: {json.dumps(runtime)}" if runtime else ""
        lines.append(line("  " if p.key in facts else "  # ", f"{p.key}: {{type: {p.type}{extra}}}", p))
        evidence.append({"id": p.key, "kind": "part", "certainty": p.certainty, "file": p.file, "line": p.line, "rule": p.rule})
    for g in grouped(found.parts):
        called = "" if g.key == g.name else f"name: {json.dumps(g.name)}, "
        mark = "  " if g.certainty == "fact" else "  # "
        lines.append(line(mark, f"{g.key}: {{type: system, {called}contains: [{', '.join(g.parts)}]}}", g, f"{g.rule} {g.file}"))
        evidence.append({"id": g.key, "kind": "group", "certainty": g.certainty, "file": g.file, "line": g.line, "rule": g.rule})
    drawn = []
    for l in found.links:
        sure = l.certainty == "fact" and l.source in facts and l.target in facts
        drawn.append((sure, l))
        evidence.append({"id": f"{l.source} -> {l.target}", "kind": "link", "certainty": "fact" if sure else "guess",
                         "file": l.file, "line": l.line, "rule": l.rule})
    if drawn:
        lines.append("connects:" if any(sure for sure, _ in drawn) else "# connects:")
        lines += [line("  - " if sure else "  # - ", f"{l.source} -> {l.target}: {l.protocol}", l) for sure, l in drawn]
    return "\n".join(lines) + "\n", [{**item, "by": "agent" if item["rule"] == AGENT else "script"} for item in evidence]


def main():
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--repo", required=True)
    ap.add_argument("--files", required=True, help="a JSON list of the files that may be read, from --repo")
    ap.add_argument("--tfshow", help="path to `terraform|tofu show -json` output")
    ap.add_argument("--manifests", help="path to `helm template` or `kubectl kustomize` output")
    ap.add_argument("--arm", help="path to an ARM template, such as `az bicep build` writes")
    ap.add_argument("--cloudformation", action="append", default=[], help="a template Git does not track, such as CDK output")
    ap.add_argument("--add", help="a JSON list of the agent's claims, already checked")
    a = ap.parse_args()
    try:
        found = discover(Path(a.repo), json.loads(Path(a.files).read_text(encoding="utf-8")),
                         Path(a.tfshow) if a.tfshow else None,
                         json.loads(Path(a.add).read_text(encoding="utf-8")) if a.add else (),
                         Path(a.manifests) if a.manifests else None,
                         Path(a.arm) if a.arm else None,
                         [Path(t) for t in a.cloudformation])
        design, items = written(found)
    except InputError as error:
        print(error, file=sys.stderr)
        sys.exit(2)
    print(json.dumps({"yaml": design, "items": items, "unread": found.unread}))


if __name__ == "__main__":
    main()
