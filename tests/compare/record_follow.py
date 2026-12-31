#!/usr/bin/env python3
"""Records what tools/access.py's `arguments` and `traced`, and follow's `plainly`, answer while the
Python tests run, for crates/tenet/tests/follow.rs.

    python tests/compare/record_follow.py crates/tenet/tests/data/follow.json"""
import io, json, sys, tempfile, unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
sys.path[:0] = [str(ROOT / "tools"), str(ROOT / "tests")]
import access, follow

real, cases, seen = access.traced, [], set()


def tree(folder):
    found = {}
    for file in sorted(Path(folder).rglob("*.tf")):
        found[file.relative_to(folder).as_posix()] = file.read_text(encoding="utf-8", errors="replace")
    return found


def recording(plan, configuration, tf_dir=None):
    out, notes = real(plan, configuration, tf_dir)
    files = None if tf_dir is None else tree(tf_dir)
    modules = follow.Modules(plan, tf_dir)
    plainly = [[prefix, name, argument, modules.plainly(prefix, name, argument)]
               for prefix, texts in sorted(modules.texts.items()) for (kind, name), body in sorted(texts.items())
               if kind == "resource" for argument in sorted(body) if not argument.startswith("__")]
    listed = lambda found: {b: [p, k, a] for b, (p, k, a) in found.items()}
    case = {"configuration": plan.get("configuration") or {}, "files": files, "from": listed(configuration),
            "traced": listed(out), "notes": notes, "plainly": plainly, "arguments": listed(access.arguments(plan)),
            "documents": listed(access.arguments(plan, data=("aws_iam_policy_document",)))}
    text = json.dumps(case, sort_keys=True)
    if text not in seen:
        seen.add(text)
        cases.append(case)
    return out, notes


# How `.tf` files may write one name, or something that only looks like one.
WRITTEN = [
    'aws_a.one.id', 'aws_a . one . id', 'aws_a.one[0].id', 'aws_a.one [ "k" ] .id', 'aws_a.one[*].id', 'aws_a.one.*.id',
    'one(aws_a.one[*].id)', 'one( aws_a.one.*.id )', '"${aws_a.one.id}"', '"${ aws_a.one.id }"', '"x-${aws_a.one.id}"',
    '"$${aws_a.one.id}"', '"aws_a.one.id"', '"${upper("aws_a.one.id")}"', '"${lookup(local.m, "web")}"',
    'var.x ? aws_a.one.id : aws_a.two.id', 'aws_a.one[1 - count.index].id', 'aws_a.one[count.index].id',
    'aws_a.one[each.key].id', 'aws_a.one[each.value].id', 'aws_a.one[each.value.n].id', 'local.m[each.value.k]',
    'local.m["web"]', 'local.m.web', 'local.m.api-1', 'local.m["api-1"]', '[aws_a.one.id, aws_a.two.id][0]',
    '{ web = aws_a.one.id, "api-1" = aws_a.two.id }', '[for s in aws_a.one : s.id if s.on]', '{for k, v in local.m : k => v}',
    '<<EOT\n${aws_a.one.id}\nEOT', '<<-EOT\n  a ${aws_a.one.id} b\n  EOT', '(aws_a.one.id)', 'aws_a.one.id # not aws_a.two.id',
    'aws_a.one.id // x', 'concat([aws_a.one.id], [aws_a.two.id])', 'format("%s", aws_a.one.id)',
    'aws_a.one.id == "" ? "" : aws_a.one.id', '!var.x', '-1', '1.5', 'true', 'null', 'each.value', 'each.value.server', 'each.key',
    'module.m.id', 'var.v', 'aws_a.one[local.m.web].id', 'aws_a.one[var.v["a"]].id', 'aws_a.one[var.v + 1].id', 'data.aws_a.d.id',
    '"%{if var.x}${aws_a.one.id}%{endif}"', '[\n  aws_a.one.id,\n  # aws_a.two.id\n  aws_a.two.id,\n]',
    '{\n  web : aws_a.one.id\n  (var.k) = aws_a.two.id\n}', 'aws_a.one[0]["id"]', '"é ${aws_a.one.id} \\" }"', '[]', '{}',
]


def extras():
    for i, written in enumerate(WRITTEN):
        main = f'locals {{\n  v = {written}\n  m = {{ web = aws_a.web.id, "api-1" = aws_a.api.id }}\n}}\n' \
               f'resource "aws_b" "r" {{\n  for_each = local.m\n  a = {written}\n  b = local.v\n}}\n' \
               f'module "m" {{\n  source = "./m"\n  v = {written}\n}}\n'
        child = 'variable "v" {}\nresource "aws_b" "c" {\n  a = var.v\n}\noutput "id" {\n  value = aws_a.one.id\n}\n'
        resource = lambda address, **named: {"address": address, "type": address.split(".")[0], "mode": "managed",
                                             "expressions": {k: {"references": v} for k, v in named.items()}}
        inner = {"resources": [resource("aws_b.c", a=["var.v"])], "outputs": {"id": {"expression": {"references": ["aws_a.one.id"]}}}}
        root = {"resources": [resource(f"aws_a.{n}") for n in ("one", "two", "web", "api")]
                + [resource("aws_b.r", a=["local.v"], b=["local.v"])],
                "module_calls": {"m": {"source": "./m", "expressions": {"v": {"references": ["local.v"]}}, "module": inner}}}
        plan = {"configuration": {"root_module": root}}
        with tempfile.TemporaryDirectory() as folder:
            (Path(folder) / "m").mkdir()
            (Path(folder) / "main.tf").write_text(main, encoding="utf-8")
            (Path(folder) / "m" / "main.tf").write_text(child, encoding="utf-8")
            access.traced(plan, access.arguments(plan), folder)


access.traced = recording
suite = unittest.defaultTestLoader.discover(str(ROOT / "tests"), "test_*.py", top_level_dir=str(ROOT / "tests"))
result = unittest.TextTestRunner(stream=io.StringIO()).run(suite)
assert result.wasSuccessful(), result.failures + result.errors
extras()
Path(sys.argv[1]).parent.mkdir(parents=True, exist_ok=True)
Path(sys.argv[1]).write_text(json.dumps(cases, separators=(",", ":")) + "\n", encoding="utf-8")
print(len(cases), "cases,", sum(c["files"] is not None for c in cases), "with .tf files")
