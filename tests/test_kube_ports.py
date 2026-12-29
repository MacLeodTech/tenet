"""SEC-PORT-01 on Kubernetes manifests."""
import tempfile, unittest
from pathlib import Path

import yaml

from test_kube import service, workload
from test_kube_pins import control, judge
from enforce import run

PORTS = {"ports": control("sec-port-01")}


def db(**container):
    return workload("api", containers=[{"name": "c", "image": "x:1", **container}])


def lb(port=5432, type="LoadBalancer", annotations=None, **spec):
    ports = spec.pop("ports", [{"port": port}])
    return service("api-out", {"app": "api"}, type=type, annotations=annotations, ports=ports, **spec)


def port(*objects, **more):
    return judge(*objects, controls=PORTS, **more)


def route(kind, number=5432):
    return {"apiVersion": "gateway.networking.k8s.io/v1alpha2", "kind": kind, "metadata": {"name": "r"},
            "spec": {"rules": [{"backendRefs": [{"name": "api-out", "port": number}]}]}}


class Open(unittest.TestCase):
    def one(self, *objects):
        failed, unverified = port(*objects)
        self.assertEqual(len(failed), 1, (failed, unverified))
        return failed[0]

    def clean(self, *objects):
        self.assertEqual(port(*objects), ([], []))

    def test_each_way_in(self):
        for out, said in ((lb(), "LoadBalancer"), (lb(type="NodePort"), "NodePort"),
                          (lb(type="ClusterIP", externalIPs=["203.0.113.7"]), "externalIPs")):
            with self.subTest(said):
                found = self.one(db(), out)
                self.assertIn("5432", found); self.assertIn(said, found)

    def test_a_host_port(self):
        self.assertIn("hostPort", self.one(db(ports=[{"containerPort": 5432, "hostPort": 5432}])))
        self.assertIn("hostPort", self.one(db(ports=[{"containerPort": 6379, "hostPort": 80}])))
        self.clean(db(ports=[{"containerPort": 5432, "hostPort": 5432, "hostIP": "127.0.0.1"}]))

    def test_the_port_forwarded_to_counts(self):
        self.assertIn("5432", self.one(db(), lb(ports=[{"port": 80, "targetPort": 5432}])))
        self.assertIn("5432", self.one(db(ports=[{"name": "pg", "containerPort": 5432}]),
                                       lb(ports=[{"port": 80, "targetPort": "pg"}])))
        self.assertIn("22", self.one(db(), lb(ports=[{"port": 22, "targetPort": 8080}])))

    def test_a_name_no_container_declares_is_not_verified(self):
        failed, unverified = port(db(), lb(ports=[{"port": 80, "targetPort": "pg"}]))
        self.assertEqual(failed, [])
        self.assertTrue(any("pg" in m for m in unverified), unverified)

    def test_an_ordinary_port_passes(self):
        self.clean(db(), lb(443))

    def test_inside_the_cluster_passes(self):
        self.clean(db(), lb(type="ClusterIP"))
        self.clean(db(), lb(annotations={"service.beta.kubernetes.io/azure-load-balancer-internal": "true"}))

    def test_source_ranges_narrow_a_load_balancer_only(self):
        annotation = {"service.beta.kubernetes.io/load-balancer-source-ranges": "10.0.0.0/8, 203.0.113.0/24"}
        self.clean(db(), lb(loadBalancerSourceRanges=["10.0.0.0/8"]))
        self.clean(db(), lb(annotations=annotation))
        for ranges in (["0.0.0.0/0"], ["10.0.0.0/8", "::/0"], ["0.0.0.0/1"]):
            with self.subTest(ranges):
                self.one(db(), lb(loadBalancerSourceRanges=ranges))
        self.one(db(), lb(type="NodePort", loadBalancerSourceRanges=["10.0.0.0/8"]))
        self.one(db(), lb(loadBalancerSourceRanges=["10.0.0.0/8"], externalIPs=["203.0.113.7"]))

    def test_a_range_that_cannot_be_read_does_not_narrow(self):
        self.one(db(), lb(loadBalancerSourceRanges=["office"]))

    def test_raw_routes(self):
        for kind in ("TCPRoute", "TLSRoute", "UDPRoute"):
            with self.subTest(kind):
                self.assertIn(kind, self.one(db(), lb(type="ClusterIP"), route(kind)))
        self.clean(db(), lb(type="ClusterIP"), route("HTTPRoute"))

    def test_an_unread_route_is_not_verified(self):
        other = {"apiVersion": "traefik.io/v1alpha1", "kind": "IngressRouteTCP", "metadata": {"name": "t"}, "spec": {}}
        failed, unverified = port(db(), other)
        self.assertEqual(failed, [])
        self.assertTrue(any("IngressRouteTCP t" in m for m in unverified), unverified)

    def test_it_is_put_on_the_part(self):
        self.assertTrue(self.one(db(), lb()).startswith("api "))

    def test_a_part_terraform_names_still_owns_its_workload(self):
        for runtime, on in (({"terraform-address": "azurerm_user_assigned_identity.api"}, "api "),
                            ({"compose-service": "api"}, "None "), ({"external": True}, "None ")):
            with self.subTest(runtime):
                arch = {"nodes": [{"unique-id": "api", "node-type": "service", "metadata": [{"runtime": runtime}]}],
                        "controls": PORTS}
                with tempfile.TemporaryDirectory() as folder:
                    (Path(folder) / "k8s.yaml").write_text(yaml.safe_dump_all([db(), lb()]))
                    _, out = run(arch, Path(folder), only="kubernetes", kubernetes=str(Path(folder) / "k8s.yaml"))
                self.assertEqual([f["element"] for _, f in out], ["api" if on == "api " else None], list(out))

    def test_check_says_the_plan_is_missing_when_terraform_parts_exist(self):
        arch = {"nodes": [{"unique-id": "api", "node-type": "service",
                           "metadata": [{"runtime": {"terraform-address": "x.y"}}]}], "controls": PORTS}
        with tempfile.TemporaryDirectory() as folder:
            (Path(folder) / "k8s.yaml").write_text(yaml.safe_dump_all([db()]))
            _, out = run(arch, Path(folder), kubernetes=str(Path(folder) / "k8s.yaml"))
        self.assertTrue(any("--tfshow" in f["message"] for _, f in out.unverified), out.unverified)

    def test_compare_judges_it_and_so_does_check(self):
        for only in ("kubernetes", None):
            with self.subTest(only):
                self.assertEqual(len(port(db(), lb(), only=only)[0]), 1)

    def test_no_plan_is_not_mentioned_without_terraform_parts(self):
        self.assertEqual(port(db(), only=None), ([], []))


def gateway(number, protocol="TCP", name="gw"):
    return {"apiVersion": "gateway.networking.k8s.io/v1", "kind": "Gateway", "metadata": {"name": name},
            "spec": {"listeners": [{"name": "l", "protocol": protocol, "port": number}]}}


def attached(number=9000, kind="TCPRoute", parent=None, **backend):
    made = route(kind, number)
    made["spec"]["parentRefs"] = [parent or {"name": "gw"}]
    made["spec"]["rules"][0]["backendRefs"][0].update(backend)
    return made


class Review(unittest.TestCase):
    def test_a_host_network_pod_opens_its_ports(self):
        pod = workload("api", hostNetwork=True, containers=[
            {"name": "c", "image": "x:1", "ports": [{"containerPort": 5432, "hostIP": "127.0.0.1"}]}])
        failed = port(pod)[0]
        self.assertEqual(len(failed), 1, failed)
        self.assertIn("host network", failed[0])

    def test_a_host_network_pod_that_names_no_port_is_not_verified(self):
        failed, unverified = port(workload("api", hostNetwork=True))
        self.assertEqual(failed, [])
        self.assertTrue(any("host network" in m for m in unverified), unverified)

    def test_a_route_to_a_service_that_is_not_there(self):
        for objects in ((db(), attached(5432)), (db(), lb(80, type="ClusterIP"), attached(5432))):
            failed = port(*objects, gateway(443))[0]
            self.assertEqual(len(failed), 1, failed)
            self.assertIn("5432", failed[0])
        failed, unverified = port(db(), attached(9000), gateway(443))
        self.assertEqual(failed, [])
        self.assertTrue(any("api-out" in m for m in unverified), unverified)

    def test_a_backend_of_another_kind_is_not_verified(self):
        made = attached(9000)
        made["spec"]["rules"][0]["backendRefs"][0]["kind"] = "ServiceImport"
        unverified = port(db(), made, gateway(443))[1]
        self.assertTrue(any("ServiceImport" in m for m in unverified), unverified)

    def test_the_listener_port_is_the_one_open(self):
        for number in (5432, 22):
            failed = port(db(), lb(9000, type="ClusterIP"), gateway(number), attached())[0]
            self.assertEqual(len(failed), 1, failed)
            self.assertIn(f"listener port {number}", failed[0])
        self.assertEqual(port(db(), lb(9000, type="ClusterIP"), gateway(443, "TLS"), attached()), ([], []))

    def test_a_gateway_that_is_not_there_is_not_verified(self):
        failed, unverified = port(db(), lb(9000, type="ClusterIP"), attached())
        self.assertEqual(failed, [])
        self.assertTrue(any("gw" in m for m in unverified), unverified)

    def test_a_mesh_route_stays_inside(self):
        mesh = attached(5432, parent={"group": "", "kind": "Service", "name": "api-out"})
        self.assertEqual(port(db(), lb(type="ClusterIP"), mesh), ([], []))

    def test_an_empty_protocol_is_tcp(self):
        for protocol in (None, ""):
            self.assertEqual(len(port(db(), lb(ports=[{"port": 5432, "protocol": protocol}]))[0]), 1)

    def test_an_internet_facing_scheme_wins(self):
        both = {"service.beta.kubernetes.io/aws-load-balancer-scheme": "internet-facing",
                "service.beta.kubernetes.io/aws-load-balancer-internal": "true"}
        self.assertEqual(len(port(db(), lb(annotations=both))[0]), 1)

    def test_a_target_port_of_the_wrong_shape_does_not_stop_the_run(self):
        failed, unverified = port(db(), lb(ports=[{"port": 80, "targetPort": [5432]}]))
        self.assertEqual(failed, [])
        self.assertTrue(any("targetPort" in m for m in unverified), unverified)


if __name__ == "__main__":
    unittest.main()
