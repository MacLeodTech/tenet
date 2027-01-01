#!/usr/bin/env python3
"""Runs the old tests and keeps a copy of what every call of `enforce` and `drift` was given, for
tests/compare/enforce.mjs. Development only, while tenet is being rewritten in Rust.

    python3 tests/compare/record.py <empty folder>

Each case is a folder: case.json (which tool, its options, the environment a test had set, the
design) and repo/ (the repository, links and .git kept). Calls on a folder of this repository are
left out: the script that compares runs the examples itself."""
import json, os, shutil, subprocess, sys, tempfile, unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
sys.path[:0] = [str(ROOT / "tools"), str(ROOT / "tests"), str(ROOT)]
import drift, enforce, kube  # noqa: E402

STARTED_WITH = dict(os.environ)
RUN = subprocess.run
out_dir = None
count = 0
loaded = None  # the last Compose file drift read


def under(path, folder):
    try:
        return Path(path).resolve().relative_to(Path(folder).resolve()).as_posix()
    except ValueError:
        return None


def ignore(folder, names):
    """Sockets and pipes cannot be copied."""
    return [n for n in names if not (os.path.islink(p := os.path.join(folder, n))
                                     or os.path.isfile(p) or os.path.isdir(p))]


def record(tool, arch, repo, options):
    """Keep one call. Paths among the options become paths from the repository."""
    global count
    repo = Path(repo)
    if not repo.is_dir() or under(repo, ROOT) is not None:
        return
    for name in ("compose", "tfshow", "terraform", "kubernetes", "tf_dir"):
        given = options.get(name)
        if given is None:
            options.pop(name, None)
            continue
        if isinstance(given, (list, tuple)):
            options[name] = [str(g) for g in given]
            continue
        if Path(given).is_absolute():
            inside = under(given, repo)
            if inside is None:
                return
            options[name] = inside
        else:
            options[name] = str(given)
    case = out_dir / f"{count:04d}"
    try:
        shutil.copytree(repo, case / "repo", symlinks=True, ignore=ignore)
    except (OSError, shutil.Error) as error:
        print(f"record: a call was not kept: {error}", file=sys.__stderr__)
        shutil.rmtree(case, ignore_errors=True)
        return
    env = {k: v for k, v in os.environ.items() if STARTED_WITH.get(k) != v}
    (case / "case.json").write_text(json.dumps({"tool": tool, "options": options, "env": env, "arch": arch}))
    count += 1


real_run, real_load, real_check = enforce.run, drift.load_compose, drift.check


def run(arch, repo, compose=None, tfshow=None, model_only=False, only=None, tf_dir=None, kubernetes=None):
    record("enforce", arch, repo, {"compose": compose, "tfshow": tfshow, "model_only": model_only,
                                   "only": only, "tf_dir": tf_dir, "kubernetes": kubernetes})
    return real_run(arch, repo, compose, tfshow, model_only, only, tf_dir, kubernetes)


def load_compose(path):
    global loaded
    loaded = Path(path)
    return real_load(path)


def terraform_check(arch, report_types=None, plan=None, tf_dir=None):
    """A comparison with a plan, kept as the command would be given it."""
    folder = Path(tempfile.mkdtemp(dir=held_dir.name))
    (folder / "show.json").write_text(json.dumps(plan), encoding="utf-8")
    options = {"terraform": "show.json"}
    if report_types:
        options["tf_types"] = list(report_types)
    if tf_dir is not None:
        if not Path(tf_dir).is_dir():
            return
        shutil.copytree(tf_dir, folder / "tf", ignore=ignore)
        options["tf_dir"] = "tf"
    record("drift", arch, folder, options)


def check(arch, inv, kind, *args, **kwargs):
    if kind == "terraform":
        given = dict(zip(("report_types", "plan", "tf_dir"), args), **kwargs)
        if given.get("plan") is not None:
            terraform_check(arch, **given)
    if kind == "compose" and loaded is not None and loaded.exists():
        record("drift", arch, loaded.parent, {"compose": loaded.name})
    return real_check(arch, inv, kind, *args, **kwargs)


real_inventory, real_compare = kube.inventory, kube.compare


held_dir = None


def kube_inventory(path):
    """The tests delete the manifests before they compare, so a copy is held with what was read."""
    inv = real_inventory(path)
    held = tempfile.mkdtemp(dir=held_dir.name)
    source = Path(path)
    if source.is_dir():
        shutil.copytree(source, Path(held) / "k8s", symlinks=True, ignore=ignore)
    else:
        shutil.copy(source, Path(held) / "k8s")
    inv["held"] = held
    return inv


def kube_compare(arch, inv, *args):
    if "held" in inv:
        record("drift", arch, inv["held"], {"kubernetes": "k8s"})
    return real_compare(arch, inv, *args)


def subprocess_run(args, *rest, **kwargs):
    """The tests that run the tools as commands."""
    words = [str(a) for a in args] if isinstance(args, (list, tuple)) else []
    tool = next((n for n in ("enforce", "drift") if any(w.endswith(f"tools/{n}.py") or
                 w.endswith(f"tools\\{n}.py") for w in words)), None)
    if tool:
        value = lambda flag: words[words.index(flag) + 1] if flag in words[:-1] else None
        cwd = Path(kwargs.get("cwd") or os.getcwd())
        arch_file = value("--arch")
        try:
            arch = json.loads((cwd / arch_file).read_text()) if arch_file else None
        except (OSError, ValueError):
            arch = None
        if arch is not None and tool == "enforce" and value("--repo"):
            only = next((n for n in ("compose", "terraform", "kubernetes") if value("--only") == n), None)
            record(tool, arch, cwd / value("--repo"),
                   {"compose": value("--compose"), "tfshow": value("--tfshow"), "only": only,
                    "model_only": "--model-only" in words, "kubernetes": value("--kubernetes")})
        elif arch is not None and tool == "drift" and value("--kubernetes"):
            given = (cwd / value("--kubernetes")).resolve()
            if given.exists():
                record(tool, arch, given.parent, {"kubernetes": given.name})
        elif arch is not None and tool == "drift" and value("--terraform"):
            try:
                text = (cwd / value("--terraform")).read_bytes()
                plan = json.loads(text.decode("utf-16" if text[:2] in (b"\xff\xfe", b"\xfe\xff") else "utf-8-sig"))
            except (OSError, ValueError):
                pass
            else:
                types = value("--tf-types")
                terraform_check(arch, types.split(",") if types else None, plan,
                                cwd / value("--tf-dir") if value("--tf-dir") else None)
        elif arch is not None and tool == "drift" and value("--compose"):
            given = (cwd / value("--compose")).resolve()
            if given.is_file():
                record(tool, arch, given.parent, {"compose": given.name})
    return RUN(args, *rest, **kwargs)


if __name__ == "__main__":
    out_dir = Path(sys.argv[1]).resolve()
    out_dir.mkdir(parents=True, exist_ok=True)
    if any(out_dir.iterdir()):
        sys.exit(f"{out_dir} is not empty")
    enforce.run, drift.load_compose, drift.check, subprocess.run = run, load_compose, check, subprocess_run
    kube.inventory, kube.compare = kube_inventory, kube_compare
    held_dir = tempfile.TemporaryDirectory()
    os.chdir(ROOT)
    suite = unittest.defaultTestLoader.discover("tests", top_level_dir=".") if (ROOT / "tests/__init__.py").exists() \
        else unittest.defaultTestLoader.discover("tests")
    result = unittest.TextTestRunner(stream=open(os.devnull, "w"), verbosity=0).run(suite)
    print(f"{result.testsRun} tests, {len(result.failures)} failed, {len(result.errors)} errors, {count} calls kept")
