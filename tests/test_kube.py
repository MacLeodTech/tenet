"""tenet compare against rendered Kubernetes manifests."""
import json, subprocess, sys, tempfile, unittest
from pathlib import Path

import yaml

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT / "tools"))
from drift import InputError, check
import kube


def workload(name, kind="Deployment", namespace=None, labels=None, **pod):
    labels = labels or {"app": name}
    spec = {"containers": [{"name": "c", "image": "x"}], **pod}
    meta = {"name": name, **({"namespace": namespace} if namespace else {})}
    template = {"metadata": {"labels": labels}, "spec": spec}
    if kind == "Pod":
        return {"apiVersion": "v1", "kind": kind, "metadata": {**meta, "labels": labels}, "spec": spec}
    inner = {"jobTemplate": {"spec": {"template": template}}} if kind == "CronJob" else {"template": template}
    return {"apiVersion": "apps/v1", "kind": kind, "metadata": meta, "spec": inner}


def service(name, selector, type="ClusterIP", namespace=None, annotations=None, **spec):
    meta = {"name": name, **({"namespace": namespace} if namespace else {}),
            **({"annotations": annotations} if annotations else {})}
    return {"apiVersion": "v1", "kind": "Service", "metadata": meta,
            "spec": {"type": type, "selector": selector, **spec}}


def ingress(backend):
    return {"apiVersion": "networking.k8s.io/v1", "kind": "Ingress", "metadata": {"name": "in"}, "spec": {"rules": [
        {"http": {"paths": [{"path": "/", "backend": {"service": {"name": backend, "port": {"number": 80}}}}]}}]}}


def route(backend):
    return {"apiVersion": "gateway.networking.k8s.io/v1", "kind": "HTTPRoute", "metadata": {"name": "r"},
            "spec": {"rules": [{"backendRefs": [{"name": backend, "port": 80}]}]}}


def node(name, kind="service", **runtime):
    part = {"unique-id": name, "node-type": kind}
    if runtime:
        part["metadata"] = [{"runtime": {k.replace("_", "-"): v for k, v in runtime.items()}}]
    return part


def connect(source, destination):
    return {"unique-id": f"{source}-{destination}", "relationship-type": {
        "connects": {"source": {"node": source}, "destination": {"node": destination}}}}


def inventory(*objects, files=None):
    with tempfile.TemporaryDirectory() as folder:
        for name, text in (files or {"all.yaml": yaml.safe_dump_all(objects)}).items():
            (Path(folder) / name).parent.mkdir(parents=True, exist_ok=True)
            (Path(folder) / name).write_text(text)
        return kube.inventory(folder)


def compare(*objects, nodes=(), relationships=()):
    """The findings that are not informational, as 'kind element: message'."""
    found = check({"nodes": list(nodes), "relationships": list(relationships)}, inventory(*objects), "kubernetes")
    return [f"{f['kind']} {f['element']}: {f['message']}" for f in found if f["severity"] != "info"]


class Parts(unittest.TestCase):
    def test_every_workload_kind_is_found_by_name(self):
        for kind in ("Deployment", "StatefulSet", "DaemonSet", "Job", "CronJob", "Pod"):
            with self.subTest(kind):
                self.assertEqual(compare(workload("api", kind), nodes=[node("api")]), [])

    def test_missing_and_unmodelled(self):
        found = compare(workload("worker"), nodes=[node("api")])
        self.assertIn("missing api", found[0])
        self.assertIn("unmodelled None: Deployment worker", found[1])

    def test_a_part_names_its_workload_with_or_without_a_namespace(self):
        for name in ("shop-api", "prod/shop-api"):
            with self.subTest(name):
                self.assertEqual(compare(workload("shop-api", namespace="prod"),
                                         nodes=[node("api", kubernetes_workload=name)]), [])
        found = compare(workload("shop-api", namespace="prod"), nodes=[node("api", kubernetes_workload="test/shop-api")])
        self.assertIn("missing api", found[0])

    def test_parts_deployed_elsewhere_are_not_missing(self):
        nodes = [node("api"), node("db", "database", terraform_address="x.y"), node("cache", compose_service="c"),
                 node("mail", external=True), node("user", "actor"), node("web", "system")]
        self.assertEqual(compare(workload("api"), nodes=nodes), [])

    def test_a_list_and_several_files_are_read(self):
        listed = yaml.safe_dump({"apiVersion": "v1", "kind": "List", "items": [workload("api")]})
        found = inventory(files={"a.yaml": listed, "sub/b.json": json.dumps(workload("db"))})
        self.assertEqual(sorted(w["name"] for w in found["workloads"]), ["api", "db"])


class Exposure(unittest.TestCase):
    API, APP = workload("api"), {"app": "api"}

    def open_findings(self, *objects, entry=False):
        nodes = [node("api"), node("user", "actor")]
        return compare(self.API, *objects, nodes=nodes, relationships=[connect("user", "api")] if entry else [])

    def test_ways_in_without_an_actor(self):
        for what in ([service("s", self.APP, "LoadBalancer")], [service("s", self.APP, "NodePort")],
                     [service("s", self.APP, externalIPs=["1.2.3.4"])],
                     [service("s", self.APP), ingress("s")], [service("s", self.APP), route("s")]):
            with self.subTest(what=what):
                found = self.open_findings(*what)
                self.assertEqual(len(found), 1, found)
                self.assertIn("path api: 'api' is reachable from outside the cluster", found[0])
                self.assertEqual(self.open_findings(*what, entry=True), [])

    def test_a_cluster_service_or_an_internal_load_balancer_is_closed(self):
        self.assertEqual(self.open_findings(service("s", self.APP)), [])
        for key, value in (("service.beta.kubernetes.io/azure-load-balancer-internal", "true"),
                           ("networking.gke.io/load-balancer-type", "Internal"),
                           ("service.beta.kubernetes.io/aws-load-balancer-scheme", "internal"),
                           ("service.beta.kubernetes.io/aws-load-balancer-internal", "true")):
            with self.subTest(key):
                closed = service("s", self.APP, "LoadBalancer", annotations={key: value})
                self.assertEqual(self.open_findings(closed), [])

    def test_a_selector_must_match_all_its_labels_in_its_namespace(self):
        self.assertEqual(self.open_findings(service("s", {**self.APP, "tier": "web"}, "LoadBalancer")), [])
        found = compare(workload("api", namespace="a"), service("s", self.APP, "LoadBalancer", namespace="b"),
                        nodes=[node("api")])
        self.assertEqual(found, [])

    def test_a_namespace_left_unwritten_on_one_side_still_matches(self):
        found = compare(workload("api", namespace="a"), service("s", self.APP, "LoadBalancer"), nodes=[node("api")])
        self.assertIn("reachable from outside", found[0])

    def test_an_open_workload_outside_the_design_says_so(self):
        found = compare(workload("debug"), service("s", {"app": "debug"}, "NodePort"), nodes=[])
        self.assertIn("reachable from outside", " ".join(found))

    def test_a_way_in_that_leads_nowhere_is_said(self):
        for what in ([service("s", {"app": "gone"}, "LoadBalancer")], [ingress("gone")]):
            with self.subTest(what=what):
                found = check({"nodes": [], "relationships": []}, inventory(self.API, *what), "kubernetes")
                self.assertIn("could not be followed", " ".join(f["message"] for f in found))


class Pods(unittest.TestCase):
    def test_privileged_and_host_network_must_be_declared(self):
        privileged = {"containers": [{"name": "c", "securityContext": {"privileged": True}}]}
        init = {"initContainers": [{"name": "i", "securityContext": {"privileged": True}}]}
        for pod, key in ((privileged, "privileged"), (init, "privileged"), ({"hostNetwork": True}, "host-network")):
            with self.subTest(pod=pod):
                found = compare(workload("api", **pod), nodes=[node("api")])
                self.assertIn(f"runtime.{key}: true", found[0])
                self.assertEqual(compare(workload("api", **pod), nodes=[node("api", **{key.replace('-', '_'): True})]), [])

    def test_a_declared_property_the_pod_does_not_have(self):
        self.assertIn("drift api", compare(workload("api"), nodes=[node("api", privileged=True)])[0])

    def test_the_docker_socket(self):
        volumes = [{"name": "d", "hostPath": {"path": "/var/run/docker.sock"}}]
        found = compare(workload("api", volumes=volumes), nodes=[node("api")])
        self.assertIn("Docker socket", found[0])


class Review(unittest.TestCase):
    def test_other_objects_that_run_pods_are_workloads(self):
        rs = workload("api", "ReplicaSet", hostNetwork=True)
        rc = {**workload("api", hostNetwork=True), "apiVersion": "v1", "kind": "ReplicationController"}
        knative = {**workload("api", hostNetwork=True), "apiVersion": "serving.knative.dev/v1", "kind": "Service"}
        rollout = {**workload("api", hostNetwork=True), "apiVersion": "argoproj.io/v1alpha1", "kind": "Rollout"}
        for one in (rs, rc, knative, rollout):
            with self.subTest(one["kind"]):
                self.assertIn("uses the node's network", " ".join(compare(one, nodes=[node("api")])))

    def test_a_replica_set_of_a_deployment_is_not_listed_twice(self):
        owned = workload("api-1", "ReplicaSet")
        owned["metadata"]["ownerReferences"] = [{"kind": "Deployment", "name": "api"}]
        self.assertEqual(compare(workload("api"), owned, nodes=[node("api")]), [])

    def test_a_host_folder_that_holds_the_docker_socket(self):
        for path in ("/", "/var", "/var/", "/var/run", "/run", "//", "//var/run", "//run/"):
            with self.subTest(path):
                volumes = [{"name": "d", "hostPath": {"path": path}}]
                self.assertIn("Docker socket", " ".join(compare(workload("api", volumes=volumes), nodes=[node("api")])))
        volumes = [{"name": "d", "hostPath": {"path": "//var/log"}}]
        self.assertEqual(compare(workload("api", volumes=volumes), nodes=[node("api")]), [])

    def test_every_listed_workload_must_be_there(self):
        found = compare(workload("api"), nodes=[node("api", kubernetes_workload=["api", "worker"])])
        self.assertEqual(len(found), 1, found)
        self.assertIn("'worker', not deployed", found[0])

    def test_a_declared_property_holds_if_one_of_the_parts_workloads_has_it(self):
        both = (workload("api", hostNetwork=True), workload("job", "Job"))
        part = node("api", kubernetes_workload=["api", "job"], host_network=True)
        self.assertEqual(compare(*both, nodes=[part]), [])

    def test_routes_that_are_not_read_are_said(self):
        route = {"apiVersion": "traefik.io/v1alpha1", "kind": "IngressRoute", "metadata": {"name": "t"}, "spec": {}}
        found = check({"nodes": [], "relationships": []}, inventory(workload("api"), route), "kubernetes")
        self.assertIn("IngressRoute t is not read", " ".join(f["message"] for f in found))

    def test_files_that_would_be_left_out_are_refused(self):
        with tempfile.TemporaryDirectory() as folder:
            (Path(folder) / "a.yaml").write_text(yaml.safe_dump(workload("api")))
            (Path(folder) / "b.yaml").symlink_to("a.yaml")
            with self.assertRaisesRegex(InputError, "link"):
                kube.inventory(folder)
            (Path(folder) / "b.yaml").unlink()
            (Path(folder) / "sub").symlink_to(".")
            with self.assertRaisesRegex(InputError, "link"):
                kube.inventory(folder)

    def test_bad_tags_and_alias_loops_do_not_crash(self):
        for text in ("a: !!bool hunter2", "a: !!timestamp hunter2"):
            with self.subTest(text), self.assertRaises(InputError) as raised:
                inventory(files={"a.yaml": text})
            self.assertNotIn("hunter2", str(raised.exception))
        loop = "&a {apiVersion: v1, kind: List, items: [*a]}\n---\n" + yaml.safe_dump(workload("api"))
        self.assertEqual(len(inventory(files={"a.yaml": loop})["workloads"]), 1)

    def test_json_indented_with_tabs(self):
        text = json.dumps(workload("api"), indent="\t")
        self.assertEqual(len(inventory(files={"a.json": text})["workloads"]), 1)


class Files(unittest.TestCase):
    def refused(self, files, said):
        with self.assertRaisesRegex(InputError, said) as raised:
            inventory(files=files)
        self.assertNotIn("hunter2", str(raised.exception))

    def test_unrendered_templates_and_kustomize_folders_are_refused(self):
        self.refused({"a.yaml": "kind: {{ .Values.kind }}\npassword: hunter2"}, "helm template")
        self.refused({"kustomization.yaml": "resources: [a.yaml]", "a.yaml": yaml.safe_dump(workload("api"))},
                     "kubectl kustomize")

    def test_nothing_to_compare_is_refused(self):
        self.refused({"a.yaml": "password: hunter2"}, "no Kubernetes workload")

    def test_broken_yaml_is_refused_without_its_lines(self):
        self.refused({"a.yaml": "a: [hunter2"}, "not valid YAML")

    def test_secrets_are_not_kept(self):
        secret = {"apiVersion": "v1", "kind": "Secret", "metadata": {"name": "s"}, "stringData": {"p": "hunter2"}}
        self.assertNotIn("hunter2", json.dumps(inventory(workload("api"), secret)))

    def test_the_command_line(self):
        with tempfile.TemporaryDirectory() as folder:
            arch, manifests = Path(folder) / "arch.json", Path(folder) / "k.yaml"
            arch.write_text(json.dumps({"nodes": [node("api")], "relationships": []}))
            manifests.write_text(yaml.safe_dump(workload("api")))
            run = subprocess.run([sys.executable, str(ROOT / "tools/drift.py"), "--arch", str(arch),
                                  "--kubernetes", str(manifests), "--json"], capture_output=True, text=True)
            self.assertEqual(run.returncode, 0, run.stderr)
            self.assertIn("NetworkPolicy", run.stdout)


if __name__ == "__main__":
    unittest.main()
