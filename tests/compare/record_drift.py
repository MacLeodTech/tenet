#!/usr/bin/env python3
"""Runs the Python tests of `drift --terraform` and keeps, for every comparison of a plan, what was
given and what the tool prints. Rust replays them (crates/tenet/tests/common/recorded_drift.rs), so the
port is held to them without Python. Development only, while tenet is being rewritten in Rust.

    python3 tests/compare/record_drift.py [module ...]

Writes crates/tenet/tests/data/drift_terraform/<module>.json. What is recorded is what the command
prints: the inventory is read from the plan itself, not the one a test built by hand."""
import json, os, subprocess, sys, tempfile, unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
sys.path[:0] = [str(ROOT / "tools"), str(ROOT / "tests"), str(ROOT / "tests/compare"), str(ROOT)]
sys.dont_write_bytecode = True
import drift  # noqa: E402

OUT = ROOT / "crates/tenet/tests/data/drift_terraform"
MODULES = ("test_drift", "test_shared_service", "test_access", "test_access_named_identity", "test_access_forms",
           "test_access_forms_instances", "test_access_wide", "test_access_wide_ambiguous",
           "test_access_wide_instances", "test_access_wide_modules", "test_netrules", "focus_terraform")
real_check, real_run = drift.check, subprocess.run
kept, running = {}, [None, None]   # (module, its cases), (module, test)


def folder_files(folder):
    folder = Path(folder)
    return {p.relative_to(folder).as_posix(): p.read_text(errors="replace")
            for p in sorted(folder.rglob("*")) if p.is_file()} if folder.is_dir() else {}


def keep(arch, plan_text, types, tf_dir):
    module, test = running
    case = {"test": test, "arch": arch, "plan": plan_text, "types": types,
            "tf": folder_files(tf_dir) if tf_dir is not None else None}
    with tempfile.TemporaryDirectory() as held:
        path = Path(held, "show.json")
        path.write_text(plan_text, encoding="utf-8")
        try:
            inv, plan = drift.terraform_inventory(path), drift.load_plan(path)[1]
            found = real_check(arch, inv, "terraform", types, plan, tf_dir)
            case["lines"] = [drift.shown(drift.LABELS[f.pop("kind")] + f["message"]) for f in found]
            case["json"] = found
        except drift.InputError as error:
            case["refused"] = drift.shown(error)
        except Exception as error:   # the tool ends with a traceback; Rust says one line
            case["traceback"] = type(error).__name__
    cases = kept.setdefault(module, [])
    if not any(all(c[k] == case[k] for k in ("arch", "plan", "types", "tf")) for c in cases):
        cases.append(case)


def check(arch, inv, kind, report_types=None, plan=None, tf_dir=None):
    if kind == "terraform" and plan is not None:
        keep(arch, json.dumps(plan), list(report_types) if report_types else None, tf_dir)
    return real_check(arch, inv, kind, report_types, plan, tf_dir)


def run(args, *rest, **kwargs):
    words = [str(a) for a in args] if isinstance(args, (list, tuple)) else []
    value = lambda flag: words[words.index(flag) + 1] if flag in words[:-1] else None
    if any(w.endswith("drift.py") for w in words) and value("--terraform") and value("--arch"):
        cwd = Path(kwargs.get("cwd") or os.getcwd())
        try:
            arch = json.loads((cwd / value("--arch")).read_text())
            text = (cwd / value("--terraform")).read_bytes()
            text = text.decode("utf-16" if text[:2] in (b"\xff\xfe", b"\xfe\xff") else "utf-8-sig")
        except (OSError, ValueError):
            pass
        else:
            types = value("--tf-types")
            keep(arch, text, types.split(",") if types else None,
                 cwd / value("--tf-dir") if value("--tf-dir") else None)
    return real_run(args, *rest, **kwargs)


class Named(unittest.TextTestResult):
    def startTest(self, test):
        running[1] = test.id().split(".", 1)[1]
        super().startTest(test)


if __name__ == "__main__":
    drift.check, subprocess.run = check, run   # before the tests import them
    OUT.mkdir(parents=True, exist_ok=True)
    failed = False
    for module in sys.argv[1:] or MODULES:
        running[0] = module
        suite = unittest.defaultTestLoader.loadTestsFromName(module)
        with open(os.devnull, "w") as quiet:
            result = unittest.TextTestRunner(stream=quiet, resultclass=Named).run(suite)
        failed = failed or not result.wasSuccessful()
        cases = kept.get(module, [])
        body = ",\n".join(json.dumps(c, ensure_ascii=False, separators=(",", ":")) for c in cases)
        (OUT / f"{module}.json").write_text(f"[\n{body}\n]\n", encoding="utf-8")
        print(f"{module}: {result.testsRun} tests, {len(cases)} cases, {len(result.errors)} errors, "
              f"{len(result.failures)} failures")
    sys.exit(failed)
