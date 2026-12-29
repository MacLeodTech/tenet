"""What the discover readers find: parts and links, each with the file and line it came from.

A fact is something a file deploys or states. A guess is anything inferred, and stays a comment in the draft."""
from dataclasses import dataclass, field

TEST_FOLDERS = {"test", "tests", "fixtures", "__tests__", "testdata", "examples", "node_modules", "vendor"}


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
    """The files a reader takes, in order; those in test folders are named instead."""
    for file in sorted(files):
        if not wanted(file): continue
        if TEST_FOLDERS.intersection(file.split("/")[:-1]):
            found.unread.append((file, "test folder"))
        else:
            yield file
