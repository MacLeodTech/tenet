#!/usr/bin/env python3
"""Run the enforcement checks declared inside an architecture's controls against a repository.

Each control config may carry  "enforcement": [ {check: ...}, ... ].  Exit 1 on any violation.

Checks
  forbid-pattern          paths[], exclude[]?, code-extensions[]?, regex, message
                                                                  no matching file may contain the regex; with
                                                                  code-extensions, nor any source file with one
                                                                  of them, and with none to read it is not verified
  require-pattern         paths[], regex, message                 at least one matching file must contain it;
                                                                  with no matching file it is not verified
  forbid-file             paths[], message                        no file may match these globs
  compose-socket-holders  message                                 only modelled nodes may mount docker.sock
  compose-images-pinned   require-digest?, message                every compose or manifest image has a tag (not latest), or a digest
  tf-attribute            resource-type, attribute, equals|in, message
                                                                  every such resource in the plan JSON must match
  tf-settings             resources[{resource-type, attribute?, equals|in?, absent-ok?}], message
                                                                  every listed resource in the plan must be set
                                                                  as listed, and the plan must hold at least one
  compose-not-published   message                                 the part's Compose service publishes no port
                                                                  beyond loopback and is not on the host network

                                                                  an entry may also say: present (any value will
                                                                  do), one-of (another name for the same setting),
                                                                  inherits (taken from that attribute's source),
                                                                  unverifiable (say that it cannot be told)
  tf-encrypted            resources[as tf-settings], message            the same for encryption at rest; with nothing
                                                                  to judge it is reported as not verified
  tf-tls                  resources[as tf-settings], message      the same for encryption in transit; on a
                                                                  connection, its destination is judged. A rule
                                                                  may give when{name} for a setting held by name,
                                                                  and each (the list of blocks holding it)

  tf-ports                resources[{resource-type}], message     no firewall or security group rule in the plan
                                                                  lets the internet reach a database or admin
                                                                  port; goes on the design only

  tf-settings and compose-not-published are two sources for one question: at least one must be able to
  judge the part; one that cannot is reported as not verified.
  paths-must-traverse     from, to, must-pass-type[]?, must-pass-id[]?, message
                                                                  every path in the model must cross these hops
  zone-rule               rule, message                           a rule on the borders between zones and
                                                                  environments; on a connection it judges that
                                                                  one, on the design every one

  --only X      compose or terraform: run only the checks that read that input, and note as
                not verified every control that has none
  --json        print the violations as a JSON list of findings instead of text
  --model-only  run only the checks that need no repository (paths-must-traverse)
"""
import subprocess
import argparse, fnmatch, functools, json, os, re, sys
from pathlib import Path
import composed
from access import agrees, block_named, in_module, key_of, picked, unindexed
from exposure import check as exposure_check, modules
import follow
import kube
from kubeports import open_ports
from exposure import inside
import tlspolicy
import fronts
from network import check as port_check
from drift import InputError, addresses, holds_true, instances, load_compose, load_plan, parse_yaml, read, refuse_composed, runtime

# Checks that judge one property of the listed resources, with what to call it when it cannot be told.
PROPERTY = {"tf-encrypted": "encryption at rest", "tf-tls": "encryption in transit"}

def controls(arch):
    """Every control of the design and of each part, with its checks (there may be none)."""
    for kind, items in (("design", [arch]), ("node", arch.get("nodes", [])), ("relationship", arch.get("relationships", [])), ("flow", arch.get("flows", []))):
        for el in items:
            # An entry that is not a map is the schema check's to report.
            for domain in ((el or {}).get("controls") or {}).values():
                for req in domain.get("requirements", []):
                    cfg = req.get("config") or {}
                    yield kind, None if kind == "design" else el["unique-id"], cfg.get("control-id", "?"), cfg.get("enforcement") or [], cfg

def excluded(rel, exclude):
    """A pattern ending /** leaves out the whole folder; any other is matched from the right of the path."""
    return any(rel.startswith(e[:-2]) if e.endswith("/**") else Path(rel).match(e) or rel == e for e in exclude)

def git(repo, *args, given=None):
    """The output of a read-only git command in a repository that is not trusted, or None.

    Nothing its configuration names may run: no file system monitor, and no fetch of a missing object."""
    env = {k: v for k, v in os.environ.items() if k not in ("GIT_DIR", "GIT_WORK_TREE", "GIT_COMMON_DIR", "GIT_INDEX_FILE")}
    try:
        done = subprocess.run(["git", "-C", str(repo), "-c", "core.fsmonitor=false", "-c", "protocol.ext.allow=never",
                               "-c", "core.sshCommand=false", *args], input=given, capture_output=True,
                              env={**env, "GIT_NO_LAZY_FETCH": "1"})
    except OSError:
        return None
    return done.stdout if done.returncode == 0 else None

def ignored_folders(repo):
    """The folders Git ignores by name, each ending in /: build output and installed packages. Nothing in them
    is committed. Empty outside a Git repository."""
    listed = git(repo, "ls-files", "-z", "--others", "--ignored", "--exclude-standard", "--directory")
    # "./" is the repository itself being ignored by one around it: then everything is what was asked for.
    folders = [n for n in (listed or b"").split(b"\0") if n.endswith(b"/") and n != b"./"]
    if not folders: return ()
    # A folder is also listed when only its files are ignored (a lone .env): keep those a rule names.
    named = git(repo, "check-ignore", "-z", "--stdin", given=b"\0".join(folders) + b"\0")
    return tuple(n.decode(errors="surrogateescape") for n in (named or b"").split(b"\0") if n)

def left_to_git(repo, patterns):
    """(ignored folders a search with these patterns leaves out, what to say of them)."""
    folders = ignored_folders(repo) if any(p.startswith("**/") for p in patterns) else ()
    if not folders: return (), []
    more = f" and {len(folders) - 6} more" if len(folders) > 6 else ""
    return folders, [f"folders Git ignores were not searched: {', '.join(f.rstrip('/') for f in folders[:6])}{more}"]

def files(repo, patterns, exclude=(), ignored=()):
    seen = set()
    for p in patterns:
        for f in sorted(repo.glob(p)):
            rel = f.relative_to(repo).as_posix()
            if p.startswith("**/") and rel.startswith(ignored): continue
            if f.is_file() and rel not in seen and not excluded(rel, exclude):
                seen.add(rel); yield rel, f

# Not the project's own code: installed, vendored, built or test code. Hidden directories are skipped too.
SKIPPED_DIRS = {"node_modules", "bower_components", "site-packages", "third_party", "vendor", "venv", "dist", "build",
                "target", "test", "tests", "__tests__", "testdata"}
TEST_FILES = ("*_test.*", "test_*.py", "*.test.*", "*.spec.*")
# A project may carry a copy of this checker (templates/init.sh). Reading it is not reading the project's code.
CHECKER_FILES = {p.name for p in Path(__file__).resolve().parent.glob("*.py")}
CHECKER_MARK = "Run the enforcement checks declared inside an architecture's controls"

def copied_checker(folder, names):
    return "enforce.py" in names and CHECKER_MARK in (folder / "enforce.py").read_text(errors="ignore")

def unlisted_folders(repo):
    """The folders whose files cannot be listed: a check of every file has not read them."""
    found = []
    for _, dirs, _ in os.walk(repo, onerror=lambda error: found.append(Path(error.filename).relative_to(repo).as_posix())):
        dirs[:] = [d for d in dirs if d != ".git"]
    return sorted(found)

def holds_source(repo, folder, extensions, exclude, already):
    """Whether a folder that is being skipped holds source that nothing else searched, or cannot be read."""
    failed = []
    for top, _, names in os.walk(folder, onerror=failed.append):
        for name in names:
            rel = (Path(top) / name).relative_to(repo).as_posix()
            if Path(name).suffix.lower() in extensions and rel not in already and not excluded(rel, exclude):
                return True
    return bool(failed)

def source_files(repo, extensions, exclude=(), unreadable=None, already=(), left_out=None):
    """The project's source files with one of these extensions, wherever they are.
    Folders that cannot be listed are added to unreadable. What is left out, other than what is already being
    searched, is added to left_out as (kind, path)."""
    def failed(error):
        if unreadable is not None: unreadable.append(str(error.filename))
    for top, dirs, names in os.walk(repo, onerror=failed):
        folder = Path(top)
        kept = []
        for d in sorted(dirs):
            rel = (folder / d).relative_to(repo).as_posix()
            link = (folder / d).is_symlink()
            skip = d.startswith(".") or d.lower() in SKIPPED_DIRS or os.path.isfile(folder / d / "pyvenv.cfg")
            if not skip: kept.append(d)
            if left_out is None or d == ".git" or excluded(rel, exclude) or not (skip or link): continue
            # A link to somewhere inside the repository adds nothing: that place is searched or named itself.
            if link and (folder / d).resolve().is_relative_to(Path(repo).resolve()): continue
            if holds_source(repo, folder / d, extensions, exclude, already):
                left_out.append(("link" if link else "folder", rel))
        dirs[:] = kept
        ours = CHECKER_FILES if copied_checker(folder, names) else set()
        for name in sorted(names):
            f = folder / name
            rel = f.relative_to(repo).as_posix()
            if name in ours or f.suffix.lower() not in extensions or not f.is_file() or excluded(rel, exclude):
                continue
            if not any(fnmatch.fnmatchcase(name.lower(), t) for t in TEST_FILES):
                yield rel, f
            elif left_out is not None and rel not in already:
                left_out.append(("test", rel))

def unsearched(left_out):
    """One line saying what a source search left out, or None."""
    def named(label, paths):
        more = f" and {len(paths) - 6} more" if len(paths) > 6 else ""
        return f"{label} {', '.join(paths[:6])}{more}"
    of = {kind: [path for k, path in left_out if k == kind] for kind in ("folder", "test", "link")}
    parts = []
    if of["folder"]: parts.append(named("folders", of["folder"]))
    if of["test"]: parts.append(f"{len(of['test'])} test file{'s' if len(of['test']) != 1 else ''}")
    if of["link"]: parts.append(named("linked folders", of["link"]))
    return f"source that was not searched: {'; '.join(parts)}" if parts else None

# What counts as source in a folder a part names as its code.
CODE_EXTENSIONS = tuple(f".{x}" for x in "py go js mjs cjs jsx ts tsx java kt cs rb php rs mts cts vue svelte kts scala swift".split())

# The controls whose parts may say where their code is. Another control may mean something else by these words.
PART_CODE = ("SEC-AUTHN-01", "SEC-LOG-01")

def one_line(text):
    return isinstance(text, str) and bool(text.strip()) and text.isprintable()

# Installed packages are not the project's handlers, whatever a pattern says.
INSTALLED_DIRS = {".git", ".venv", "venv", "node_modules", "bower_components", "site-packages", "__pycache__"}
MOST_PARTS = 20  # of a handler pattern

def match_parts(names, pattern, whole=True):
    """Whether a path, as its parts, matches a pattern's parts; `**` stands for any number of them. Without
    `whole`, whether a folder's path could lead to a match."""
    @functools.lru_cache(maxsize=None)
    def at(i, j):
        if i == len(names): return all(p == "**" for p in pattern[j:]) if whole else j < len(pattern)
        if j == len(pattern): return False
        if pattern[j] == "**": return at(i, j + 1) or at(i + 1, j)
        return fnmatch.fnmatchcase(names[i], pattern[j]) and at(i + 1, j + 1)
    return at(0, 0)

def handler_files(root, patterns):
    """(the source files the patterns name, those among them that are test, build or hidden files, and what stopped
    the search from being complete). Linked folders are not followed, so nothing outside is listed."""
    wanted = {p: Path(p).parts for p in patterns}
    found, left_out, problems, matched = {}, {}, [], set()
    def inside(path):
        return path.relative_to(root).parts
    def reached(parts, whole=False):
        return [p for p, w in wanted.items() if match_parts(parts, w, whole)]
    def unlisted(error):
        folder = Path(error.filename)
        if folder == root or reached(inside(folder)): problems.append(f"cannot read the folder {folder.as_posix()}")
    for top, dirs, names in os.walk(root, onerror=unlisted):
        folder = Path(top)
        dirs[:] = sorted(d for d in dirs if d not in INSTALLED_DIRS and reached(inside(folder / d)))
        for d in dirs:
            if os.path.islink(folder / d):
                problems.append(f"{'/'.join(inside(folder / d))} is a linked folder, so it was not looked in")
        for name in sorted(names):
            parts = inside(folder / name)
            hit = reached(parts, whole=True)
            if not hit or not name.lower().endswith(CODE_EXTENSIONS): continue
            matched.update(hit)
            skipped = any(p.startswith(".") or p.lower() in SKIPPED_DIRS for p in parts[:-1]) \
                or any(fnmatch.fnmatchcase(name.lower(), t) for t in TEST_FILES) or name.startswith(".")
            if os.path.isfile(folder / name): (left_out if skipped else found)["/".join(parts)] = folder / name
            else: problems.append(f"{'/'.join(parts)} is not a file that can be read")
    problems += [f"no source file matches {p}" for p in patterns if p not in matched]
    return found, left_out, problems

def decorator_only(line):
    """Whether a line holds decorators and nothing else but a comment. A line that also holds what they decorate
    belongs to that, not to what comes after."""
    rest = line.strip()
    if not rest.startswith("@"): return False
    while rest.startswith("@"):
        rest = re.sub(r"^@[\w$.]*", "", rest).lstrip()
        if not rest.startswith("("): continue
        depth, quote, escaped = 0, "", False
        for i, c in enumerate(rest):
            if quote:
                if escaped: escaped = False
                elif c == "\\": escaped = True
                elif c == quote: quote = ""
            elif c in "\"'`": quote = c
            elif c == "(": depth += 1
            elif c == ")":
                depth -= 1
                if not depth: break
        if depth: return False
        rest = rest[i + 1:].lstrip()
    return not rest or rest.startswith(("#", "//"))

def route_blocks(text, routes):
    """(line number, route text, the code belonging to the route) for each place a route text is found. A route's
    code runs to the next one; the decorator lines directly above it are part of it."""
    starts = []
    for m in re.finditer("|".join(map(re.escape, sorted(routes, key=len, reverse=True))), text):
        start = text.rfind("\n", 0, m.start()) + 1
        while start > 0:
            above = text.rfind("\n", 0, start - 1) + 1
            if not decorator_only(text[above:start]): break
            start = above
        if starts and start <= starts[-1][0]:
            # Stacked decorators make one route; a second route further along a line of code is its own.
            if text[text.rfind("\n", 0, m.start()) + 1:].lstrip().startswith("@"): continue
            start = m.start()
        starts.append((start, m))
    ends = [start for start, _ in starts[1:]] + [len(text)]
    return [(text.count("\n", 0, m.start()) + 1, m.group(), text[start:end]) for (start, m), end in zip(starts, ends)]

def part_code(out, element, control, message, repo, check, config):
    """A require-pattern check of a part that says where its code is (`code`: a folder or a list), what shows it
    is protected (`marker`: plain text), or which files handle requests (`handlers`: patterns, from the code folder;
    each file must then hold the marker), or what starts a route (`routes`: plain texts; each route must then hold the
    marker, in any file of the code folder). What the part does not say stays as the control has it."""
    code, marker = config.get("code"), config.get("marker")
    folders = [code] if isinstance(code, str) else code
    if "marker" in config and not one_line(marker):
        out.add(element, control, message, "marker must be one line of text to look for"); return
    if "code" in config and not (isinstance(folders, list) and folders and all(map(one_line, folders))):
        out.add(element, control, message, "code must be a folder or a list of folders"); return
    handlers = config.get("handlers")
    patterns = [handlers] if isinstance(handlers, str) else handlers
    if "handlers" in config and not (isinstance(patterns, list) and patterns and all(
            one_line(p) and not Path(p).anchor and ".." not in Path(p).parts
            and 0 < len(Path(p).parts) <= MOST_PARTS for p in patterns)):
        out.add(element, control, message, "handlers must be a file pattern, or a list, that stays in the code folder")
        return
    routes = config.get("routes")
    routes = [routes] if isinstance(routes, str) else routes
    if "routes" in config and not (isinstance(routes, list) and routes and all(map(one_line, routes))):
        out.add(element, control, message, "routes must be the text that starts a route, or a list of them"); return
    if sum(c["check"] == "require-pattern" for c in config.get("enforcement") or []) > 1:
        out.add(element, control, message, "code and marker need a control with one require-pattern check"); return
    top = repo.resolve()
    quoted = ", ".join(f"'{r}'" for r in routes or [])
    rx = re.compile(re.escape(marker) if marker else check["regex"])
    sought = f"'{marker}'" if marker else f"/{check['regex']}/"
    # A message that quotes the control's own pattern would ask for what this part is not asked for.
    if marker: message = message.replace(check["regex"], marker)
    for folder in folders if "code" in config else [None]:
        left_out, problems, prefix = {}, [], ""
        # `named` must hold the marker even without a route in them; `every` is the folder, for routes elsewhere.
        named, every, every_left_out = set(), {}, {}
        if folder is None and "handlers" not in config:
            found, place = dict(files(repo, check["paths"])), str(check["paths"])
        elif folder is None:
            (found, left_out, problems), place = handler_files(repo, patterns), ", ".join(patterns)
        else:
            root, place = (repo / folder).resolve(), folder
            if Path(folder).is_absolute() or not root.is_relative_to(top):
                out.add(element, control, message, f"code folder {folder} must be inside the repository"); continue
            if any(p.startswith(".") or p.lower() in SKIPPED_DIRS for p in root.relative_to(top).parts):
                out.add(element, control, message, f"code folder {folder} is a test, build, installed or hidden folder, "
                                                   "which is never counted"); continue
            unlisted = []
            if "handlers" in config or routes:
                prefix = "" if root == top else f"{root.relative_to(top).as_posix()}/"
                def search_for(wanted):
                    found, left_out, problems = handler_files(root, wanted) if root.is_dir() else ({}, {}, [])
                    return ({prefix + name: f for name, f in found.items()},
                            {prefix + name: f for name, f in left_out.items()}, problems)
                found = {}
                if "handlers" in config:
                    found, left_out, problems = search_for(patterns)
                    place = f"{', '.join(patterns)} in {folder}"
                if routes:
                    every, every_left_out, unsearched_ = search_for(["**"])
                    problems += [p for p in unsearched_ if p not in problems and p != "no source file matches **"]
            else:
                found = dict(source_files(root, CODE_EXTENSIONS, (), unlisted)) if root.is_dir() else {}
            for bad in unlisted: out.skipped(element, control, message, f"cannot read the folder {bad}")
        named = set(found) if "handlers" in config else set()
        for problem in problems:
            out.skipped(element, control, message, f"{problem} (in {folder})" if folder else problem)
        # A link must not take the search out of the repository: pass or fail would tell what a file there holds.
        outside = set()
        for name, f in [*found.items(), *left_out.items(), *every.items(), *every_left_out.items()]:
            if f.resolve().is_relative_to(top): continue
            for held in (found, left_out, every, every_left_out): held.pop(name, None)
            named.discard(name)
            outside.add(name)
        for name in sorted(outside):
            out.skipped(element, control, message, f"{name} links outside the repository, so it was not read")
        def text_of(f):
            try: return f.read_text(errors="ignore")
            except OSError: return None
        if routes:
            # Elsewhere in the folder, only a file that holds a route is a handler.
            for have, extra in ((found, every), (left_out, every_left_out)):
                for name, f in extra.items():
                    if name in found or name in left_out: continue
                    text = text_of(f)
                    if text is None: out.skipped(element, control, message, f"cannot read {name}")
                    elif route_blocks(text, routes): have[name] = f
        def lacks(f):
            text = f.read_text(errors="ignore")
            blocks = route_blocks(text, routes) if routes else []
            return any(not rx.search(block) for _, _, block in blocks) if blocks else not rx.search(text)
        # A file that can only be a test is noted; one that could be a route (`build/`, `test_x.py`) is not verified.
        without = []
        tests = [n for n in left_out if any(p in ("tests", "__tests__", "testdata") for p in n.split("/")[:-1])
                 or any(fnmatch.fnmatchcase(n.rsplit("/", 1)[-1].lower(), t) for t in TEST_FILES if t != "test_*.py")]
        if tests:
            out.assumed([f"{control} ({where(element)}): test files {'with routes' if routes else 'the handlers pattern also matches'} were not "
                         f"asked for {sought}: {', '.join(tests[:5])}{f' and {len(tests) - 5} more' * (len(tests) > 5)}"])
        for name, f in [(n, f) for n, f in left_out.items() if n not in tests]:
            try:
                if lacks(f): without.append(name)
            except OSError:
                without.append(name)
        if without:
            more = f" and {len(without) - 5} more" if len(without) > 5 else ""
            out.skipped(element, control, message, f"not counted as handlers, being test, build or hidden files, and "
                                                   f"without {sought}: {', '.join(without[:5])}{more}")
        if not found and ("handlers" in config or routes) and (problems or without): continue
        if not found:
            none = f"no route ({quoted}) found" if routes else "no source files"
            if routes and left_out: none += ", outside test, build and hidden files,"
            out.skipped(element, control, message, f"{none} in {place}"); continue
        each = "each file of " if "handlers" in config else ""
        looked = f"each route ({quoted}) of " if routes else each
        out.assumed([f"{control} ({where(element)}): looked for {sought} in {looked}{place}, as the design says"])
        if routes:
            seen = False
            for name, f in found.items():
                text = text_of(f)
                if text is None:
                    out.skipped(element, control, message, f"cannot read {name}"); continue
                blocks = route_blocks(text, routes)
                seen = seen or bool(blocks)
                for line, route, block in blocks:
                    if not rx.search(block):
                        out.add(element, control, message, f"no {sought} for {route} in {name}:{line}", name, line)
                if not blocks and name in named and not rx.search(text):
                    out.add(element, control, message, f"no {sought} in {name}", name)
            if not seen:
                aside = ", outside test, build and hidden files," if left_out else ""
                out.skipped(element, control, message, f"no route ({quoted}) found{aside} in {place}")
            continue
        if each:
            for name, f in found.items():
                try:
                    if not rx.search(f.read_text(errors="ignore")):
                        out.add(element, control, message, f"no {sought} in {name}", name)
                except OSError:
                    out.skipped(element, control, message, f"cannot read {name}")
            continue
        for f in found.values():
            try:
                if rx.search(f.read_text(errors="ignore")): break
            except OSError:
                out.skipped(element, control, message, f"cannot read {f.name}")
        else:
            out.add(element, control, message, f"no {sought} in {place}")

def search(repo, check):
    """A forbid-pattern check: (matches as (file, line), why parts of the code went unread, anything read at all,
    notes on what was left out)."""
    rx = re.compile(check["regex"])
    exclude, extensions = check.get("exclude", []), check.get("code-extensions")
    ignored, said = left_to_git(repo, check["paths"])
    found, unread, left_out = dict(files(repo, check["paths"], exclude, ignored)), [], []
    if extensions:
        unlisted = []
        source = dict(source_files(repo, extensions, exclude, unlisted, found, left_out))
        # A Compose or config file that matched is not the code having been read.
        if not source and not any(Path(rel).suffix.lower() in extensions for rel in found):
            unread.append("no source files to search")
        unread += [f"cannot read the folder {folder}" for folder in unlisted]
        found.update(source)
    hits = []
    for rel, f in found.items():
        try:
            text = f.read_text(errors="ignore")
        except OSError:
            unread.append(f"cannot read {rel}")
            continue
        hits += [(rel, n) for n, line in enumerate(text.splitlines(), 1) if rx.search(line)]
    if not extensions and any(p.startswith("**/") for p in check["paths"]):
        unread += [f"cannot read the folder {folder}" for folder in unlisted_folders(repo)]
    note = unsearched(left_out)
    return hits, unread, bool(found), [*([note] if note else []), *said]

def graph_paths(arch, src, dst):
    g = {}
    for r in arch.get("relationships", []):
        c = r["relationship-type"].get("connects")
        if c: g.setdefault(c["source"]["node"], []).append(c["destination"]["node"])
    out = []
    def dfs(n, path):
        if n == dst: out.append(path); return
        for m in g.get(n, []):
            if m not in path: dfs(m, path + [m])
    dfs(src, [src]); return out

def tf_resources(plan):
    res = []
    def walk(m):
        res.extend(m.get("resources", []))
        for c in m.get("child_modules", []): walk(c)
    walk((plan.get("values") or plan.get("planned_values") or {}).get("root_module", {}))
    return res

def where(element):
    """How a finding's text names what it is about: a part, or the design as a whole."""
    kind, eid = element
    return f"{kind} '{eid}'" if eid else kind

NO_PLAN = "no --tfshow plan JSON given"

class Violations(list):
    """Findings, each also carrying the line of text printed for it."""
    def __init__(self, only=None):
        super().__init__(); self.unverified = []; self.only = only
    def not_compared(self, element, control, only):
        message = f"not verified: no check of this control reads a {INPUT_NAMES[only]}"
        self.unverified.append((f"NOT VERIFIED {control} ({where(element)}): {message}",
                                {"severity": "info", "source": "enforce", "element": element[1], "control": control,
                                 "message": message, "file": None, "line": None}))
    def assumed(self, notes):
        """What was assumed while reading a file: said once, however many checks read it."""
        for note in notes:
            finding = (f"NOTE {note}", {"severity": "info", "source": "enforce", "element": None, "control": None,
                                        "message": note, "file": None, "line": None})
            if finding not in self.unverified: self.unverified.append(finding)
    def unchecked(self, element, control, message, patterns):
        detail = f"not verified: no files match {patterns}"
        self.unverified.append((f"NOT VERIFIED {control} ({where(element)}): {message}  [{detail}]",
                                {"severity": "warning", "unverified": True, "source": "enforce", "element": element[1], "control": control,
                                 "message": f"{message} [{detail}]", "file": None, "line": None}))
    def skipped(self, element, control, message, reason):
        self.unverified.append((f"NOT VERIFIED {control} ({where(element)}): {message}  [not verified: {reason}]",
                                {"severity": "warning", "unverified": True, "source": "enforce", "element": element[1], "control": control,
                                 "message": f"{message} [not verified: {reason}]", "file": None, "line": None}))
        # A Compose comparison takes no plan: saying so is right, failing --strict for it would leave no way out.
        if self.only == "compose" and reason == NO_PLAN: del self.unverified[-1][1]["unverified"]
    def add(self, element, control, message, detail="", file=None, line=None):
        head = f"VIOLATION {control} ({where(element)}): {message}"
        self.append((f"{head}  [{detail}]" if detail else head,
                     {"severity": "error", "source": "enforce", "element": element[1], "control": control,
                      "message": f"{message} [{detail}]" if detail else message, "file": file, "line": line}))

def at(value, path):
    """Every value at a dotted path, through nested blocks. None stands for "not set"."""
    values = [value]
    for name in path.split("."):
        found = (block.get(name) if isinstance(block, dict) else None for block in values)
        values = [x for v in found for x in (v or [None] if isinstance(v, list) else [v])]
    return values

def applies(resource, rules, unknown):
    """The (values, sensitive marks, unknown marks, rules) a resource is judged by, and what hides a setting.

    A rule with `when` is about one setting held by name; `each` says that name sits in a list of blocks."""
    values, marks = resource.get("values") or {}, resource.get("sensitive_values") or {}
    out, hidden = [(values, marks, unknown, [r for r in rules if "when" not in r])], set()
    for rule in (r for r in rules if "when" in r):
        block = rule.get("each")
        if block and unknown.get(block) is True: hidden.add(block); continue
        items = listed(values.get(block)) if block else [values]
        for i, item in enumerate(items):
            if not isinstance(item, dict): continue
            beside = lambda tree: tree if not block else (listed(tree.get(block)) + [{}] * len(items))[i]
            if (beside(unknown) or {}).get("name") is True: hidden.add("name"); continue
            if item.get("name") != rule["when"]["name"]: continue
            out.append((item, beside(marks) or {}, beside(unknown) or {}, [rule]))
    return [part for part in out if part[3]], sorted(hidden)

def written_names(plan):
    """For each resource block of the configuration, by address: the arguments someone wrote."""
    found = {}
    def walk(module, prefix):
        for r in module.get("resources", []): found[prefix + r["address"]] = set(r.get("expressions") or {})
        for name, call in (module.get("module_calls") or {}).items():
            walk(call.get("module") or {}, f"{prefix}module.{name}.")
    walk((plan.get("configuration") or {}).get("root_module", {}), "")
    return found

def settings(values_of, marks_of, unknown, rules, what, written):
    """(why a resource is not set as its rules ask, what cannot be told): texts."""
    # Every rule must hold, except those marked one-of: one of them is enough.
    faults, notes, either, met = [], [], [], False
    for rule in rules:
        if rule.get("unverifiable"):
            notes.append(f"{what} cannot be told from the plan"); continue
        name = rule.get("attribute")
        if name is None: continue
        values = at(values_of, name)
        # A value that was written but is not known yet. A block never written is marked whole, not here.
        pending = True in at(unknown, name)
        if rule.get("present"):
            if not (pending or all(v is not None for v in values)):
                faults.append(f"{name} is not set, or not known until apply")
            continue
        source = rule.get("inherits")
        # An id the provider fills in reads as unknown whether or not anyone wrote it.
        if source and all(v is None for v in values) and (values_of.get(source) or source in written and True in at(unknown, source)):
            notes.append(f"{name} comes from {source}"); continue
        right = [v == rule["equals"] if "equals" in rule else v in rule["in"] for v in values]
        marks = at(marks_of, name)
        shown = f"{values_of['name']}" if "when" in rule else name
        wrong = [f"{shown} = {'(sensitive)' if holds_true(marks) else repr(value)}"
                 for value, ok in zip(values, right) if value is not None and not ok]
        faults += wrong
        holds = all(ok or (v is None and rule.get("absent-ok", False)) for v, ok in zip(values, right))
        if rule.get("one-of"):
            either.append(shown); met = met or holds
        elif pending: faults.append(f"{shown} is not known until apply")
        elif not holds and not wrong: faults.append(f"{shown} is not set, or not known until apply")
        elif None in values and any(True in at(unknown, name.rsplit(".", n)[0]) for n in range(1, name.count(".") + 1)):
            notes.append(f"{name} cannot be told from the plan: its block is not known until apply")
    if either and not met and not faults: faults = [f"{' or '.join(either)} is not set, or not known until apply"]
    return faults, notes

LOOPBACK = re.compile(r"(127(\.\d{1,3}){3}|\[::1\]|::1):")

def listed(value):
    return value if isinstance(value, list) else [] if value is None else [value]

# Docker's own order. Without -f it also merges the override file beside the one it picks.
COMPOSE_NAMES = ("compose.yaml", "compose.yml", "docker-compose.yaml", "docker-compose.yml")

def stated(values):
    """What an override file says: an empty value there erases nothing."""
    return {key: value for key, value in (values or {}).items() if value is not None}

def compose_project(repo, named):
    """(file name, the Compose document as `docker compose` would see it), or (name, None) if absent."""
    name = named or next((n for n in COMPOSE_NAMES if (repo / n).exists()), COMPOSE_NAMES[0])
    if not (repo / name).exists(): return name, None
    data = load_compose(repo / name)
    services = {n: s or {} for n, s in data["services"].items()}
    networks = {}
    def merge_networks(found, file):
        if not isinstance(found, dict) or not all(v is None or isinstance(v, dict) for v in found.values()):
            raise InputError(f"{file}: not a Compose file")
        for key, spec in found.items():   # an override adds to a network, it does not replace it
            networks[key] = {**(networks.get(key) or {}), **stated(spec)}
    merge_networks(data.get("networks") or {}, name)
    for other in [] if named else COMPOSE_NAMES:
        over_path = repo / other.replace("compose.", "compose.override.")
        if not over_path.exists(): continue
        over = parse_yaml(read(over_path)[1], over_path.name) or {}
        given = over.get("services") or {} if isinstance(over, dict) else None
        if not isinstance(given, dict) or not all(s is None or isinstance(s, dict) for s in given.values()):
            raise InputError(f"{over_path.name}: not a Compose file")
        refuse_composed(over, over_path.name)
        try: composed.named_networks(given, over_path.name)
        except composed.Unread as error: raise InputError(str(error)) from None
        merge_networks(over.get("networks") or {}, over_path.name)
        for n, s in given.items():
            base, s = services.get(n, {}), stated(s)
            merged = {**base, **s}
            for key in ("ports", "volumes"):
                merged[key] = listed(base.get(key)) + listed(s.get(key))
            merged["networks"] = list(base.get("networks") or []) + list(s.get("networks") or [])
            services[n] = merged
    return name, {"services": services, "networks": networks, "notes": data["notes"]}

def published(port):
    """Whether a Compose port entry is reachable from another machine."""
    if isinstance(port, dict):
        return not LOOPBACK.match(f"{port.get('host_ip')}:")
    return not LOOPBACK.match(str(port))

def exposure(data, name):
    """(why this service is reachable, why that cannot be told, what to mention): None where nothing."""
    services, networks, seen, note = data["services"], data["networks"], set(), None
    while name not in seen:
        seen.add(name)
        service = services.get(name)
        if service is None: return None, f"service '{name}' is not in this file", None
        mode = str(service.get("network_mode") or "")
        if "$" in mode: return None, f"network_mode {mode} depends on a variable", None
        if mode.startswith("container:"): return None, f"{mode} is not in this file", None
        if mode == "host": return f"service '{name}' uses the host network", None, None
        ports = [p for p in listed(service.get("ports")) if published(p)]
        if ports: return f"service '{name}' publishes {', '.join(map(str, ports))}", None, None
        for net in service.get("networks") or []:
            spec = networks.get(net) or {}
            if spec.get("driver") in ("macvlan", "ipvlan", "host"):
                return f"service '{name}' is on the {spec['driver']} network '{net}'", None, None
            if spec.get("external"):
                note = f"service '{name}' joins external network '{net}', whose kind this file does not show"
        if not mode.startswith("service:"): break
        name = mode[len("service:"):]
    return None, None, note

def targets(node, found):
    """The plan resources that are this node: (resources, addresses not there, why none can be told).

    A node that names no address is judged by every resource of the listed types."""
    rt = runtime(node) or {} if node else {}
    if "terraform-address" not in rt:
        if "compose-service" in rt: return [], [], "the node runs in Compose (runtime.compose-service)"
        return found, [], None
    by_address = {}
    for r in found: by_address.setdefault(r["address"], []).append(r)   # a deposed object shares its address
    mine, missing = [], []
    for address in addresses(rt["terraform-address"]):
        matched = instances(by_address, address)
        if not matched: missing.append(address)
        mine += [r for a in matched for r in by_address[a]]
    return mine, missing, None

# The servers each kind of settings resource can configure. Kept here, not in the control, so a design
# cannot narrow it.
CONFIGURES = {
    "azurerm_postgresql_flexible_server_configuration": ("azurerm_postgresql_flexible_server",),
    "azurerm_mysql_flexible_server_configuration": ("azurerm_mysql_flexible_server",),
    "aws_db_parameter_group": ("aws_db_instance", "aws_rds_cluster", "aws_rds_cluster_instance"),
    "aws_rds_cluster_parameter_group": ("aws_rds_cluster", "aws_rds_cluster_instance"),
    "aws_docdb_cluster_parameter_group": ("aws_docdb_cluster", "aws_docdb_cluster_instance"),
    "aws_neptune_cluster_parameter_group": ("aws_neptune_cluster", "aws_neptune_cluster_instance"),
    "aws_redshift_parameter_group": ("aws_redshift_cluster",),
}

MODEL_CHECKS = ("paths-must-traverse", "zone-rule")
# Checks that answer one question from different inputs.
SOURCES = ("tf-settings", "compose-not-published")
INPUT_CHECKS = {"compose": ("compose-socket-holders", "compose-images-pinned", "compose-not-published", "tf-encrypted"), "terraform": ("tf-attribute", "tf-settings", "tf-encrypted", "tf-tls", "tf-exposure", "tf-ports"),
                "kubernetes": ("compose-images-pinned", "tf-ports")}
INPUT_NAMES = {"compose": "Compose file", "terraform": "Terraform plan", "kubernetes": "Kubernetes manifest"}

def pinned(image, require_digest):
    """Whether an image carries a version tag other than latest, or a digest."""
    if not re.fullmatch(r"\S+", image): return False   # not the name of an image at all
    if "@sha256:" in image: return True
    last = image.split("/")[-1].split("@")[0]
    tag = last.partition(":")[2]
    # A tag still to be filled in ("${TAG}") says nothing about which version runs.
    return not require_digest and tag not in ("", "latest") and "$" not in tag and "{" not in tag

def manifest_images(arch, kind, part, manifests, require_digest):
    """(faults, not verified, notes) for the images of the workloads a control is on: all of them for one on the
    design."""
    workloads = kube.inventory(manifests)["workloads"]
    missing, elsewhere = [], []
    if kind != "design":
        nodes = {n["unique-id"]: n for n in arch.get("nodes", [])}
        members, found = inside(arch, part), []
        for node_id in [part, *members]:
            node = nodes.get(node_id) or {}
            rt = runtime(node) or {}
            declared = "kubernetes-workload" in rt
            if not declared and (rt.get("external") or "compose-service" in rt or "terraform-address" in rt):
                elsewhere.append(node_id)
                continue
            named = rt.get("kubernetes-workload", node_id)
            for given in named if isinstance(named, list) else [named]:
                mine = [w for w in workloads if kube.matches(w, given)]
                found += [w for w in mine if w not in found]
                # What a container holds is asked for by its own name; the container need not run anything itself.
                expected = declared or node.get("node-type") == "service" or node_id == part and not members
                if not mine and expected: missing.append(given)
        workloads = found
    faults = [f"{kube.label(w)} image '{image}'" for w in workloads for image in w["images"]
              if not pinned(image, require_digest)]
    unverified = [f"no workload in the manifests is '{name}'" for name in missing]
    notes = [f"{', '.join(elsewhere)}: deployed by other means than Kubernetes, so no image of it was judged"] \
        if elsewhere else []
    return faults, unverified, notes

def manifest_ports(arch, manifests):
    """([(the parts a fault is on, the fault)], not verified) for the ports the manifests open."""
    inv = kube.inventory(manifests)
    faults, unverified = open_ports(inv, functools.partial(kube.selected, inv))
    placed = []
    for workload, text in faults:
        on = []
        for node in arch.get("nodes", []) if workload else []:
            rt = runtime(node) or {}
            # A terraform-address beside a workload is the identity it signs in as, so it does not rule one out.
            if "kubernetes-workload" not in rt and (rt.get("external") or "compose-service" in rt): continue
            named = rt.get("kubernetes-workload", node["unique-id"])
            if any(kube.matches(workload, n) for n in (named if isinstance(named, list) else [named])):
                on.append(("node", node["unique-id"]))
        placed.append((on, f"{kube.label(workload)}: {text}" if workload else text))
    return placed, unverified

def configured_server(setting, resources, plan, sources):
    """The one server a setting held apart is for, by the server_id (or MySQL's server_name) it holds or what it writes
    there. None where that cannot be told: a plan shows db[1 - count.index] as it shows db[count.index], so a loop is
    paired only where the .tf files say how it is written."""
    types = CONFIGURES.get(setting["type"], ())
    servers = [r for r in resources if r["type"] in types]
    argument, held = ("server_name", "name") if "mysql" in setting["type"] else ("server_id", "id")
    given = (setting.get("values") or {}).get(argument)
    if isinstance(given, str):
        same = [r["address"] for r in servers if (r.get("values") or {}).get(held) == given]
        if same: return same[0] if len(same) == 1 else None
    block = unindexed(setting["address"])
    prefix = in_module(block)
    expression = next((r.get("expressions") or {} for at_, module in modules((plan.get("configuration") or {})
                       .get("root_module") or {}) if at_ == prefix
                       for r in module.get("resources", []) if prefix + r["address"] == block), {})
    refs = (expression.get(argument) or {}).get("references") or []
    named = {block_named(prefix, r) for r in refs if r.split(".")[0] == (types or ("",))[0]}
    if len(named) != 1: return None
    target = named.pop()
    loops = [r for r in refs if r in ("each.key", "count.index")]
    # Anything else beside it (a variable, a condition) may pick another server.
    if any(block_named(prefix, r) != target and r not in loops for r in refs): return None
    written = sources.plainly(prefix, block[len(prefix):], argument)
    if written is False: return None
    some = [r for r in servers if unindexed(r["address"]) == target and agrees(setting["address"], r["address"])]
    keys = picked(refs, target[len(prefix):])
    if keys:
        some = [r for r in some if key_of(r["address"]) in keys]
    elif loops:
        if written is not True or len(loops) != 1: return None
        some = [r for r in some if key_of(r["address"]) == key_of(setting["address"])]
    return some[0]["address"] if len(some) == 1 else None

def naming(nodes, resources, address):
    """The parts whose runtime.terraform-address names this resource: a waiver for one covers only it."""
    everything = {r["address"]: r for r in resources}
    return [("node", nid) for nid, node in nodes.items()
            if (given := (runtime(node) or {}).get("terraform-address"))
            and any(address in instances(everything, a) for a in addresses(given))]

ENCRYPTED = {"https", "tls", "mtls", "sftp", "ssh", "ldaps", "ftps", "amqps", "mqtts", "wss"}
CLEAR = {"http", "ftp", "ldap", "amqp", "mqtt", "ws", "telnet", "smtp"}

def meta(element, key):
    """A value tenet keeps in metadata, which CALM allows as one map or a list of them."""
    held = element.get("metadata") or []
    return next((m[key] for m in (held if isinstance(held, list) else [held]) if isinstance(m, dict) and key in m), None)

def broken(rule, hop, protocol):
    """True if a connection's hop breaks the rule, None if that cannot be told."""
    start, end, borders = hop["from"], hop["to"], hop["borders"]
    if rule == "non-production-to-production":
        return bool(start["environment"] and not start["production"] and not start["shared"] and end["production"])
    if rule == "internet-to-dmz":
        return start["zone"] == "internet" and not end["dmz"]
    if rule == "crossing-firewall":
        return bool(borders) and not hop["firewalls"]
    if not borders: return False
    name = str(protocol or "").lower()
    return False if name in ENCRYPTED else True if name in CLEAR else None

def zone_rule(out, arch, element, control, check):
    """Judge one connection, or for a control of the whole design each of them."""
    message = check["message"]
    if meta(arch, "tenet-zones") is None:
        out.skipped(element, control, message, "the design has no zones"); return
    for r in arch.get("relationships", []):
        if element[1] not in (None, r["unique-id"]): continue
        for hop in meta(r, "tenet-crossing") or []:
            verdict = broken(check["rule"], hop, r.get("protocol"))
            connection = ("relationship", r["unique-id"])
            path = f"{hop['from']['id']} -> {hop['to']['id']}"
            if verdict: out.add(connection, control, message, path)
            elif verdict is None:
                out.skipped(connection, control, message, f"it cannot be told whether {r.get('protocol') or 'no protocol'} is encrypted")

def shown(text):
    """One line for a terminal or a build log: there "::" at the start and "##[" are commands."""
    line = "".join(c if c.isprintable() else " " for c in str(text)).replace("##[", "## [")
    return line.replace("::", ": :", 1) if line.lstrip().startswith("::") else line


def run(arch, repo, compose=None, tfshow=None, model_only=False, only=None, tf_dir=None, kubernetes=None):
    out, ran, searched = Violations(only), 0, {}
    manifests_read = False
    # Server settings a part that names its server has judged, and what parts that name nothing said of them.
    answered, unnamed, sources = set(), [], None
    nodes = {n["unique-id"]: n for n in arch.get("nodes", [])}
    ends = {r["unique-id"]: ((r.get("relationship-type") or {}).get("connects") or {}).get("destination", {}).get("node")
            for r in arch.get("relationships", [])}
    for kind, eid, cid, checks, config in controls(arch):
        # A connection is judged at the end that accepts it.
        part = eid if kind == "node" else ends.get(eid) if kind == "relationship" else None
        if only:
            checks = [c for c in checks if c["check"] in INPUT_CHECKS[only]]
            if not checks: out.not_compared((kind, eid), cid, only)
        judged, skipped, unsaid = False, [], []
        for c in checks:
            t = c["check"]; el = (kind, eid); msg = c.get("message", "")
            if model_only and t not in MODEL_CHECKS: continue
            ran += 1
            if t == "forbid-pattern":
                key = json.dumps([c.get(k) for k in ("paths", "exclude", "code-extensions", "regex")])
                if key not in searched: searched[key] = search(repo, c)   # the same on every part that carries it
                hits, unread, anything, noted = searched[key]
                out.assumed(noted)
                if not anything and not c.get("code-extensions"): out.unchecked(el, cid, msg, c["paths"])
                for reason in unread: out.skipped(el, cid, msg, reason)
                for rel, n in hits: out.add(el, cid, msg, f"{rel}:{n}", rel, n)
            elif t == "require-pattern" and cid in PART_CODE and any(k in config for k in ("code", "marker", "handlers", "routes")):
                part_code(out, el, cid, msg, repo, c, config)
            elif t == "require-pattern":
                rx = re.compile(c["regex"])
                found = list(files(repo, c["paths"]))
                if not found: out.unchecked(el, cid, msg, c["paths"])
                elif not any(rx.search(f.read_text(errors="ignore")) for _, f in found):
                    out.add(el, cid, msg, f"no match for /{c['regex']}/ in {c['paths']}")
            elif t == "forbid-file":
                ignored, said = left_to_git(repo, c["paths"])
                out.assumed(said)
                for rel, _ in files(repo, c["paths"], ignored=ignored): out.add(el, cid, msg, rel, rel)
                if any(p.startswith("**/") for p in c["paths"]):
                    for folder in unlisted_folders(repo): out.skipped(el, cid, msg, f"cannot read the folder {folder}")
            elif t in ("compose-socket-holders", "compose-images-pinned"):
                if t == "compose-images-pinned" and kubernetes:
                    manifests_read = True
                    if kind != "design" and part is None:
                        out.assumed([f"{cid} ({where(el)}): it names no part, so no image was judged for it"])
                    else:
                        try: faults, unverified, notes = manifest_images(arch, kind, part, kubernetes, c.get("require-digest"))
                        except InputError as error: out.add(el, cid, msg, str(error)); continue
                        for fault in faults: out.add(el, cid, msg, fault, Path(kubernetes).name)
                        for note in unverified: out.skipped((kind, eid), cid, msg, note)
                        out.assumed([f"{cid} ({where(el)}): {note}" for note in notes])
                    # The manifests are the deployment; a Compose file beside them is read as well.
                    if only == "kubernetes" or not compose and not any((repo / n).exists() for n in COMPOSE_NAMES):
                        continue
                try: name, data = compose_project(repo, compose)
                except InputError as error: out.add(el, cid, msg, str(error)); continue
                cp = repo / name
                if data is None: out.add(el, cid, msg, f"{name} not found"); continue
                svc = data["services"]
                if not only: out.assumed(data["notes"])   # comparing a file, drift.py has said it
                if t == "compose-socket-holders":
                    allowed = {rt.get("compose-service", nid) for nid, n in nodes.items() if (rt := runtime(n) or {}).get("mounts-docker-socket")}
                    for name, s in svc.items():
                        if any("docker.sock" in str(v) for v in s.get("volumes", [])) and name not in allowed:
                            out.add(el, cid, msg, f"service '{name}' mounts docker.sock", cp.name)
                else:
                    for name, s in svc.items():
                        img = s.get("image")
                        if not img: continue
                        if not pinned(img, c.get("require-digest")):
                            out.add(el, cid, msg, f"service '{name}' image '{img}'", cp.name)
            elif t == "tf-attribute":
                if not tfshow: out.add(el, cid, msg, "no --tfshow plan JSON given"); continue
                try: plan = load_plan(tfshow)[1]
                except InputError as error: out.add(el, cid, msg, str(error)); continue
                found = [r for r in tf_resources(plan) if r["type"] == c["resource-type"]]
                if not found: out.add(el, cid, msg, f"no {c['resource-type']} in plan")
                for r in found:
                    v = r["values"].get(c["attribute"])
                    ok = (v == c["equals"]) if "equals" in c else (v in c["in"])
                    shown = "(sensitive)" if holds_true((r.get("sensitive_values") or {}).get(c["attribute"])) else repr(v)
                    if not ok: out.add(el, cid, msg, f"{r['address']}: {c['attribute']} = {shown}")
            elif t == "compose-not-published":
                if kind != "node": skipped.append((msg, "the control is not on a part")); continue
                try: file, data = compose_project(repo, compose)
                except InputError as error: out.add(el, cid, msg, str(error)); judged = True; continue
                if data is None:
                    if compose: out.add(el, cid, msg, f"{file} not found"); judged = True
                    else: skipped.append((msg, f"no {file}"))
                    continue
                service = (runtime(nodes[eid]) or {}).get("compose-service", eid)
                if not isinstance(service, str):
                    out.add(el, cid, msg, "runtime.compose-service is one service name"); judged = True; continue
                if not only: out.assumed(data["notes"])
                reachable, unknown, note = exposure(data, service)
                if unknown: skipped.append((msg, f"{file}: {unknown}")); continue
                judged = True
                if reachable: out.add(el, cid, msg, reachable, file)
                elif note: out.skipped((kind, eid), cid, msg, note)
            elif t == "tf-ports":
                if kind != "design":
                    out.add(el, cid, msg, "SEC-PORT-01 reads every rule in the plan: put it on the design"); continue
                if kubernetes:
                    manifests_read = True
                    try: faults, unverified = manifest_ports(arch, kubernetes)
                    except InputError as error: out.add(el, cid, msg, str(error)); continue
                    for on, text in faults:
                        for element in on or [el]: out.add(element, cid, msg, text, Path(kubernetes).name)
                    for text in unverified: out.skipped(el, cid, msg, text)
                if not tfshow:
                    # The manifests stand alone unless the design says Terraform deploys something too.
                    if only != "kubernetes" and (not kubernetes or any("terraform-address" in (runtime(n) or {})
                                                                       for n in nodes.values())):
                        out.skipped(el, cid, msg, "no --tfshow plan JSON given")
                    continue
                try: plan = load_plan(tfshow)[1]
                except InputError as error: out.add(el, cid, msg, str(error)); continue
                if not isinstance(plan.get("planned_values", plan.get("values")), dict):
                    out.add(el, cid, msg, "the file holds no planned or deployed resources: it is not `tofu show -json` output"); continue
                managed = [r for r in tf_resources(plan) if r.get("mode") != "data"]
                types = {rule["resource-type"] for rule in c["resources"]}
                faults, notes = port_check(
                    managed, {c["address"]: c["change"].get("after_unknown") or {}
                              for c in plan.get("resource_changes") or [] if not c.get("deposed")}, plan, types)
                if not any(r["type"] in types for r in managed):
                    notes.append((None, "no firewall or security group rules in the plan"))
                for address, text in faults:
                    for element in naming(nodes, managed, address) or [el]:
                        out.add(element, cid, msg, f"{address}: {text}")
                for address, text in notes:
                    for element in naming(nodes, managed, address) or [el]:
                        out.skipped(element, cid, msg, f"{address}: {text}" if address else text)
            elif t == "tf-exposure":
                if not tfshow: out.skipped((kind, eid), cid, msg, "no --tfshow plan JSON given"); continue
                try: plan = load_plan(tfshow)[1]
                except InputError as error: out.add(el, cid, msg, str(error)); continue
                if not isinstance(plan.get("planned_values", plan.get("values")), dict):
                    out.add(el, cid, msg, "the file holds no planned or deployed resources: it is not `tofu show -json` output"); continue
                if kind == "relationship" and part is None:
                    out.skipped((kind, eid), cid, msg, "the control is on a relationship that names no part"); continue
                faults, notes = exposure_check(
                    arch, None if kind == "design" else part, [r for r in tf_resources(plan) if r.get("mode") != "data"],
                    {c["address"]: c["change"].get("after_unknown") or {}
                     for c in plan.get("resource_changes") or [] if not c.get("deposed")},
                    {rule["resource-type"] for rule in c["resources"]}, plan)
                for fault in faults: out.add(el, cid, msg, fault)
                for note in notes: out.skipped((kind, eid), cid, msg, note)
            elif t in ("tf-settings", *PROPERTY):
                one_property = t in PROPERTY
                cannot = unsaid if one_property else skipped
                if t == "tf-tls" and config.get("minimum-tls-version") == "1.3":
                    out.skipped((kind, eid), cid, msg, "only TLS 1.2 or higher is checked, not 1.3")
                if not tfshow: cannot.append((msg, NO_PLAN)); continue
                try: plan = load_plan(tfshow)[1]
                except InputError as error: out.add(el, cid, msg, str(error)); judged |= not one_property; continue
                rules = {}
                for rule in c["resources"]: rules.setdefault(rule["resource-type"], []).append(rule)
                managed = [r for r in tf_resources(plan) if r.get("mode") != "data"]
                mine, missing, reason = targets(nodes.get(part), managed)
                if reason: cannot.append((msg, reason)); continue
                for address in missing:
                    out.add(el, cid, msg, f"{address} is not in the plan"); judged |= not one_property
                unknown = {c["address"]: c["change"].get("after_unknown") or {}
                           for c in plan.get("resource_changes") or [] if not c.get("deposed")}
                written = written_names(plan)
                # A setting held in its own resource is not reliably tied to a server, so all of them count
                # for a part that is such a server, or that names no resource at all.
                kinds = {r["type"] for r in mine}
                apart = [r for r in managed if any("when" in rule for rule in rules.get(r["type"], []))
                         and (mine == managed or r in mine or kinds & set(CONFIGURES.get(r["type"], (r["type"],))))]
                # A server's own setting is for the parts that name that server. A part that names nothing is not
                # judged by one that another part with this control answers for.
                named_part = "terraform-address" in ((runtime(nodes[part]) or {}) if part in nodes else {})
                sources = sources or follow.Modules(plan, tf_dir)
                server_of = {r["address"]: configured_server(r, managed, plan, sources)
                             for r in apart if r["type"] in CONFIGURES}
                names = {x["address"] for x in mine}
                others = {r["address"] for r in apart if named_part and r not in mine and server_of.get(r["address"])
                          and server_of[r["address"]] not in names and kinds & set(CONFIGURES[r["type"]])}
                untied = mine == managed
                apart = [r for r in apart if r["address"] not in others]
                facing = None
                # A part that names a load balancer or endpoint is also its listeners, routes and proxies.
                if any(rule.get("front-door") for of in rules.values() for rule in of):
                    facing = fronts.Fronts(managed, plan, unknown, written)
                    apart += [r for r in facing.under(mine) if r not in mine and r not in apart]
                found = [(r, judged_by) for r in [*(x for x in mine if x not in apart), *apart] if r["type"] in rules
                         and any(judged_by := applies(r, rules[r["type"]], unknown.get(r["address"], {})))]
                if found and part in nodes and "terraform-address" not in (runtime(nodes[part]) or {}):
                    out.skipped((kind, eid), cid, msg, "not tied to a resource, so every listed data store in the "
                                "plan was judged; set runtime.terraform-address")
                # A settings resource alone judges no data store.
                if not missing and all(r in apart and r["type"] not in fronts.HANGS_OFF for r, _ in found):
                    scope = "plan" if untied else "the node's resources"
                    cannot.append((msg, f"no listed data store in {scope}"))
                if not found: continue
                judged |= not one_property
                buckets = None
                for r, (judged_by, hidden) in found:
                    before = len(out)
                    for what in hidden: out.add(el, cid, msg, f"{r['address']}: {what} is not known until apply")
                    block = re.sub(r"\[[^\]]*\]", "", r["address"])   # instances share their block
                    results = [settings(*each, PROPERTY.get(t), written.get(block, set())) for each in judged_by]
                    faults, notes = ([x for result in results for x in result[i]] for i in (0, 1))
                    # Set by policies kept apart from the bucket, so no attribute of it says.
                    if any(rule.get("tls-only-policy") for rule in rules[r["type"]]):
                        buckets = buckets or tlspolicy.Buckets(managed, plan, unknown, written)
                        more = buckets.judge(r)
                        faults, notes = faults + more[0], notes + more[1]
                    # What a client connects to: judged by what it does, not by one attribute.
                    if any(rule.get("front-door") for rule in rules[r["type"]]):
                        more = facing.judge(r)
                        faults, notes = faults + more[0], notes + more[1]
                    for fault in faults: out.add(el, cid, msg, f"{r['address']}: {fault}")
                    for note in notes: out.skipped((kind, eid), cid, msg, f"{r['address']}: {note}")
                    if server_of.get(r["address"]):
                        key = cid, r["address"], json.dumps(rules[r["type"]], sort_keys=True)
                        if named_part: answered.add(key)
                        else: unnamed.append((key, out[before:]))
            elif t == "zone-rule":
                zone_rule(out, arch, el, cid, c)
            elif t == "paths-must-traverse":
                ps = graph_paths(arch, c["from"], c["to"])
                if not ps: out.add(el, cid, msg, f"no path {c['from']} -> {c['to']} in the model")
                for p in ps:
                    types = {nodes[x]["node-type"] for x in p if x in nodes}
                    if any(x not in types for x in c.get("must-pass-type", [])) or any(x not in p for x in c.get("must-pass-id", [])):
                        out.add(el, cid, msg, f"path skips a required hop: {' -> '.join(p)}")
            else:
                out.add(el, cid, f"unknown check type '{t}'")
        for message, reason in unsaid: out.skipped((kind, eid), cid, message, reason)
        if skipped and (judged or only == "compose"):
            for message, reason in skipped: out.skipped((kind, eid), cid, message, reason)
        elif skipped:
            out.add((kind, eid), cid, skipped[0][0], f"could not be judged: {'; '.join(r for _, r in skipped)}")
    if kubernetes and not manifests_read:
        out.assumed(["no control here reads the Kubernetes manifests (SEC-PIN-01 and SEC-PORT-01 do)"])
    # A part that names nothing need not repeat what the server's own parts were told.
    repeated = [entry for key, added in unnamed if key in answered for entry in added]
    out[:] = [entry for entry in out if not any(entry is each for each in repeated)]
    return ran, out

if __name__ == "__main__":
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--arch", required=True); ap.add_argument("--repo")
    ap.add_argument("--json", action="store_true"); ap.add_argument("--model-only", action="store_true")
    ap.add_argument("--compose", help="compose file, relative to --repo (default compose.yaml)")
    ap.add_argument("--tfshow", help="path to `terraform|tofu show -json` output")
    ap.add_argument("--tf-dir", help="folder of the root .tf files, to check how a server setting names its server")
    ap.add_argument("--kubernetes", help="rendered manifests, a file or a folder, for the image and port checks")
    ap.add_argument("--only", choices=sorted(INPUT_CHECKS))
    ap.add_argument("--strict", action="store_true", help="fail when a check is not verified")
    a = ap.parse_args()
    if not a.repo and not a.model_only: ap.error("--repo is required unless --model-only is given")
    if a.repo and not Path(a.repo).is_dir(): ap.error(f"--repo is not a directory: {a.repo}")
    ran, v = run(json.load(open(a.arch)), Path(a.repo or "."), a.compose, a.tfshow, a.model_only, a.only, a.tf_dir, a.kubernetes)
    if a.json: print(json.dumps([finding for _, finding in [*v, *v.unverified]]))
    else:
        unverified = sum(1 for _, f in v.unverified if f.get("unverified"))
        summary = f"No violations; {unverified} not verified" if unverified else f"All {ran} enforcement checks pass"
        print("\n".join(shown(text) for text, _ in v) if v else summary)
        for text, _ in v.unverified: print(shown(text))
    sys.exit(1 if v or a.strict and any(f.get("unverified") for _, f in v.unverified) else 0)
