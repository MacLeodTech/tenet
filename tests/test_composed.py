"""Compose projects split across files with `include`. Run: python3 -m unittest tests.test_composed"""
import json, os, subprocess, sys, tempfile, unittest
from pathlib import Path
from unittest import mock

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT / "tools"))
from drift import InputError, load_compose
from enforce import compose_project


class Project(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.dir = Path(tmp.name)

    def write(self, **files):
        """Names use __ for a folder: a__compose is a/compose.yaml."""
        for name, text in files.items():
            path = self.dir / (name.replace("__", "/") + ".yaml")
            path.parent.mkdir(parents=True, exist_ok=True)
            path.write_text(text)

    def load(self):
        return load_compose(self.dir / "compose.yaml")

    def refused(self, *words):
        with self.assertRaises(InputError) as caught:
            self.load()
        for word in words:
            self.assertIn(word, str(caught.exception))
        return str(caught.exception)


class Include(Project):
    def test_both_forms_and_no_services_of_its_own(self):
        self.write(compose="include:\n  - a/compose.yaml\n  - path: b/compose.yaml\n    env_file: b/none.env\n",
                   a__compose="services: {x: {image: a}}", b__compose="services: {y: {image: b}}")
        self.assertEqual(set(self.load()["services"]), {"x", "y"})

    def test_nested_and_paths_from_the_file_that_names_them(self):
        self.write(compose="include: [a/compose.yaml]", a__compose="include: [../b/compose.yaml]\nservices: {x: {}}",
                   b__compose="services: {y: {}}")
        self.assertEqual(set(self.load()["services"]), {"x", "y"})

    def test_project_directory(self):
        self.write(compose="include:\n  - path: a/compose.yaml\n    project_directory: b\n",
                   a__compose="include: [more.yaml]\nservices: {x: {}}", b__more="services: {y: {}}")
        self.assertEqual(set(self.load()["services"]), {"x", "y"})

    def test_a_cycle_ends(self):
        self.write(compose="include: [a.yaml]\nservices: {x: {}}", a="include: [compose.yaml]\nservices: {y: {}}")
        self.assertEqual(set(self.load()["services"]), {"x", "y"})

    def test_what_adds_up_and_what_wins(self):
        self.write(compose="include: [a.yaml, b.yaml]\nservices: {r: {image: root}}",
                   a="services:\n  x: {image: a, networks: [p], ports: ['1:1'], volumes: ['/a:/a']}\n  r: {image: a}",
                   b="services:\n  x: {image: b, networks: {q: null}, ports: ['2:2'], volumes: ['/b:/b']}")
        services = self.load()["services"]
        self.assertEqual(services["r"]["image"], "root")
        x = services["x"]
        self.assertEqual((x["image"], sorted(x["networks"]), sorted(x["ports"]), sorted(x["volumes"])),
                         ("a", ["p", "q"], ["1:1", "2:2"], ["/a:/a", "/b:/b"]))

    def test_a_later_file_in_one_path_list_wins(self):
        self.write(compose="include:\n  - path: [a.yaml, b.yaml]\n",
                   a="services: {x: {image: a}}", b="services: {x: {image: b}}")
        self.assertEqual(self.load()["services"]["x"]["image"], "b")

    def test_internal_in_any_file_stays(self):
        for order in ("a.yaml, b.yaml", "b.yaml, a.yaml"):
            with self.subTest(order):
                self.write(compose=f"include: [{order}]", a="services: {x: {}}\nnetworks: {n: {internal: true}}",
                           b="services: {y: {}}\nnetworks: {n: }")
                self.assertTrue(self.load()["networks"]["n"]["internal"])

    def test_the_higher_file_can_open_an_internal_network(self):
        self.write(compose="include: [a.yaml]\nnetworks: {n: {internal: false}}",
                   a="services: {x: {}}\nnetworks: {n: {internal: true}}")
        self.assertFalse(self.load()["networks"]["n"]["internal"])

    def test_an_empty_value_erases_nothing(self):
        self.write(compose="include: [a.yaml]\nservices: {x: {image: , network_mode: }}",
                   a="services: {x: {image: a, network_mode: host}}")
        x = self.load()["services"]["x"]
        self.assertEqual((x["image"], x["network_mode"]), ("a", "host"))

    def test_one_file_in_two_project_directories_is_read_twice(self):
        self.write(compose="include:\n  - path: m.yaml\n    project_directory: a\n"
                           "  - path: m.yaml\n    project_directory: b\n",
                   m="include: [s.yaml]", a__s="services: {x: {}}", b__s="services: {y: {}}")
        self.assertEqual(set(self.load()["services"]), {"x", "y"})

    def test_a_path_list_uses_the_folder_of_its_first_file(self):
        self.write(compose="include:\n  - path: [a/a.yaml, b/b.yaml]\n", a__a="services: {x: {}}",
                   b__b="include: [m.yaml]", a__m="services: {right: {}}", b__m="services: {wrong: {}}")
        self.assertEqual(set(self.load()["services"]), {"x", "right"})

    def test_a_symlink_is_followed_from_where_it_is(self):
        self.write(compose="include: [a/link.yaml]", real__file="include: [m.yaml]",
                   a__m="services: {right: {}}", real__m="services: {wrong: {}}")
        (self.dir / "a/link.yaml").symlink_to(self.dir / "real/file.yaml")
        self.assertEqual(set(self.load()["services"]), {"right"})

    def test_a_file_read_again_later_still_wins_and_adds_nothing_twice(self):
        self.write(compose="include:\n  - path: [c.yaml, a.yaml, b.yaml]\n",
                   c="services: {x: {image: c, ports: ['1:1'], volumes: ['/c:/c']}}",
                   a="services: {x: {image: a}}", b="include: [c.yaml]")
        x = self.load()["services"]["x"]
        self.assertEqual((x["image"], x["ports"], x["volumes"]), ("c", ["1:1"], ["/c:/c"]))

    def test_a_missing_file_is_shown_as_written_without_a_variable_value(self):
        self.write(compose="include: ['${TOK}/a.yaml']")
        with mock.patch.dict(os.environ, {"TOK": "s3cret"}):
            self.assertNotIn("s3cret", self.refused("${TOK}/a.yaml", "no such file"))

    def test_variables(self):
        self.write(compose="include:\n  - ${STACKS}/compose.yaml\n  - ${OTHER:-b}/compose.yaml\n  - $THIRD/compose.yaml\n",
                   a__compose="services: {x: {}}", b__compose="services: {y: {}}", c__compose="services: {z: {}}")
        with mock.patch.dict(os.environ, {"STACKS": "a", "THIRD": str(self.dir / "c")}):
            os.environ.pop("OTHER", None)
            self.assertEqual(set(self.load()["services"]), {"x", "y", "z"})

    def test_an_unknown_variable_is_named(self):
        self.write(compose="include: ['${STACKS}/compose.yaml']")
        (self.dir / ".env").write_text("STACKS=a\n")
        with mock.patch.dict(os.environ):
            os.environ.pop("STACKS", None)
            self.refused("STACKS", "set it in the shell")

    def test_what_cannot_be_read_stops_it(self):
        for text, words in (("include: [gone.yaml]", ["gone.yaml"]), ("include: ['oci://x/y']", ["remote"]),
                            ("include: ['https://x.test/y.git']", ["remote"]), ("include: [{}]", ["include"]),
                            ("include: [a.yaml]", ["a.yaml", "extends"])):
            with self.subTest(text):
                self.write(compose=text, a="services: {x: {extends: {service: y}}}")
                self.refused(*words)

    def test_a_broken_included_file_is_named_and_not_quoted(self):
        self.write(compose="include: [a.yaml]", a="services: {x: {password: hunter2}\n  : :")
        self.assertNotIn("hunter2", self.refused("a.yaml"))


class Checks(Project):
    def test_control_checks_see_an_included_service(self):
        self.write(compose="include: [a.yaml]",
                   a="services: {x: {image: nginx, volumes: ['/var/run/docker.sock:/var/run/docker.sock']}}")
        holder = {"unique-id": "g", "node-type": "service", "name": "g", "description": "g", "controls": {"c": {
            "requirements": [{"config": {"control-id": "SEC-1", "enforcement": [
                {"check": "compose-socket-holders", "message": "socket"}]}}]}}}
        arch = {"nodes": [holder], "relationships": []}
        (self.dir / "a.json").write_text(json.dumps(arch))
        run = subprocess.run([sys.executable, "-B", ROOT / "tools/enforce.py", "--arch", self.dir / "a.json",
                              "--repo", self.dir], capture_output=True, text=True)
        self.assertIn("service 'x' mounts docker.sock", run.stdout, run.stderr)

    def test_a_default_that_was_used_is_said_once_by_each_command(self):
        self.write(compose="include: ['${NAMED_HERE:-a}.yaml']", a="services: {x: {image: nginx:1}}")
        check = {"unique-id": "g", "node-type": "service", "name": "g", "description": "g", "controls": {"c": {
            "requirements": [{"config": {"control-id": f"SEC-{i}", "enforcement": [
                {"check": "compose-images-pinned", "message": "pinned"}]}} for i in (1, 2)]}}}
        (self.dir / "a.json").write_text(json.dumps({"nodes": [check], "relationships": []}))
        env = {k: v for k, v in os.environ.items() if k != "NAMED_HERE"}
        for command in (["drift.py", "--compose", self.dir / "compose.yaml"], ["enforce.py", "--repo", self.dir]):
            for given, times in ((env, 1), ({**env, "NAMED_HERE": "a"}, 0)):
                with self.subTest(command[0], times=times):
                    run = subprocess.run([sys.executable, "-B", ROOT / "tools" / command[0], "--arch",
                                          self.dir / "a.json", "--json", *command[1:]],
                                         capture_output=True, text=True, env=given)
                    said = [f for f in json.loads(run.stdout) if "NAMED_HERE is not set" in f["message"]]
                    self.assertEqual([f["severity"] for f in said], ["info"] * times, run.stderr)

    def test_networks_that_cannot_be_read_are_refused_not_crashed_on(self):
        for given in ("5", "[{q: 1}]", "front"):
            with self.subTest(given):
                self.write(compose=f"services: {{x: {{image: a, networks: {given}}}}}")
                self.refused("compose.yaml", "networks")
                self.write(compose="services: {x: {image: a}}",
                           compose__override=f"services: {{x: {{networks: {given}}}}}")
                (self.dir / "compose/override.yaml").replace(self.dir / "compose.override.yaml")
                with self.assertRaises(InputError):
                    compose_project(self.dir, None)

    def test_reset_and_override_tags_are_named(self):
        for tag in ("!reset", "!override"):
            with self.subTest(tag):
                self.write(compose=f"include: [a.yaml]\nservices:\n  x:\n    ports: {tag} []\n",
                           a="services: {x: {image: a, ports: ['1:1']}}")
                self.assertNotIn("not valid YAML", self.refused(tag, "docker compose config"))

    def test_an_empty_value_in_an_override_file_erases_nothing(self):
        self.write(compose="services: {x: {image: a, network_mode: host}}\nnetworks: {n: {internal: true}}")
        (self.dir / "compose.override.yaml").write_text(
            "services: {x: {image: , network_mode: }}\nnetworks: {n: {internal: }}")
        data = compose_project(self.dir, None)[1]
        x = data["services"]["x"]
        self.assertEqual((x["image"], x["network_mode"], data["networks"]["n"]["internal"]), ("a", "host", True))


if __name__ == "__main__":
    unittest.main()
