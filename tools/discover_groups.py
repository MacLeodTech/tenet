"""The stacks of what was found: a Compose folder, a Kubernetes namespace or Helm chart, a Terraform or Bicep module,
or a CloudFormation template."""
import posixpath, re
from dataclasses import dataclass

from discover_model import identifier


@dataclass
class Group:
    key: str
    name: str
    parts: list       # the keys of the parts it holds
    rule: str
    file: str         # the folder, namespace or module
    line: int = 0
    certainty: str = "fact"


def place(part):
    """(kind, path) of the stack a part is in, or None. The top folder of the repository is not one, and neither is a
    Bicep template outside its modules."""
    def declared(kind):
        paths = sorted(i[1] for i in part.ids if i[0] == kind and i[1])
        own = posixpath.dirname(part.file)
        if paths: return kind, own if own in paths else paths[0]

    return (declared("compose") or declared("kubernetes") or (("chart", part.chart) if part.chart else None)
            or (("terraform", part.module) if part.module else None) or declared("arm") or declared("cloudformation"))


def short(kind, path):
    if kind == "terraform" and path.startswith("module."):
        return "/".join(re.findall(r"module\.([^.\[]+)", path))
    name = posixpath.basename(path)
    return name.split(".")[0] if kind == "cloudformation" else name


RULES = {"compose": "compose folder", "kubernetes": "kubernetes namespace", "chart": "helm chart",
         "terraform": "terraform module", "arm": "bicep module", "cloudformation": "cloudformation template"}


def grouped(parts):
    """The groups of these parts. One holds what is written as fact; a stack that is all guesses holds those, and is
    itself a guess. A stack with one part is none, and so is the only stack."""
    placed = [(part, where) for part in parts if (where := place(part))]
    # Modules of one name in two templates are two stacks.
    templates = {}
    for part, where in placed:
        if where[0] == "arm": templates.setdefault(where, set()).add(part.file)
    stacks = {}
    for part, where in placed:
        if len(templates.get(where, ())) > 1: where = ("arm", f"{part.file}/{where[1]}")
        stacks.setdefault(where, []).append(part)
    kept = []
    for where, members in stacks.items():
        facts = [p for p in members if p.certainty == "fact"]
        if len(facts or members) > 1:
            kept.append((where, facts or members, "fact" if facts else "guess"))
    if len(kept) < 2: return []
    names = [short(*where) for where, _, _ in kept]
    ids, taken, groups = {p.key for p in parts}, {p.key for p in parts}, []
    for (kind, path), members, certainty in sorted(kept, key=lambda k: k[0]):
        name = short(kind, path)
        wanted = path if names.count(name) > 1 else name
        key = identifier(wanted, ())
        key = identifier(f"{key}-stack" if key in ids else key, taken)
        taken.add(key)
        groups.append(Group(key, name, sorted(p.key for p in members), RULES[kind], path, certainty=certainty))
    return sorted(groups, key=lambda g: g.key)
