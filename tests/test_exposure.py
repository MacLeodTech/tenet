"""SEC-EXPOSE-01: only the parts that outside actors connect to may be reachable from the internet."""
import json, sys, tempfile, unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT / "tools"))
from enforce import run
from drift import TF_TYPES

CONTROL = json.loads((ROOT / "controls/examples/sec-expose-01.control.json").read_text())
CONTROLS = {"exposure": {"requirements": [CONTROL]}}
WEB, FUNC, CONTAINER = "azurerm_linux_web_app", "azurerm_linux_function_app", "azurerm_container_app"
ENV = "azurerm_container_app_environment"


def app(name, kind=WEB, **values):
    return f"{kind}.{name}", kind, values


def site(default="Deny", *rules):
    return [{"ip_restriction_default_action": default, "ip_restriction": list(rules)}]


def allow(**what):
    return {"name": "rule", "action": "Allow", **what}


def node(name, kind="service", address=None):
    part = {"unique-id": name, "node-type": kind}
    if address:
        part["metadata"] = [{"runtime": {"terraform-address": address}}]
    return part


def connect(source, destination):
    return {"unique-id": f"{source}-{destination}", "relationship-type": {
        "connects": {"source": {"node": source}, "destination": {"node": destination}}}}


def judge(*given, nodes=(), relationships=(), on="design", unknown=None, refs=None, data=()):
    """(violations, not-verified notes), each as one string."""
    arch = {"nodes": [dict(n) for n in nodes], "relationships": list(relationships)}
    holder = arch if on == "design" else next(n for n in arch["nodes"] if n["unique-id"] == on)
    holder["controls"] = CONTROLS
    found = [{"address": a, "type": t, "mode": "managed", "values": v} for a, t, v in given]
    changes = [{"address": a, "change": {"after_unknown": u}} for a, u in (unknown or {}).items()]
    with tempfile.TemporaryDirectory() as folder:
        plan = Path(folder) / "plan.json"
        config = [{"address": a, "expressions": {"container_app_environment_id": {"references": r}}}
                  for a, r in (refs or {}).items()]
        known = [{"address": a, "type": t, "mode": "data", "values": v} for a, t, v in data]
        plan.write_text(json.dumps({"planned_values": {"root_module": {"resources": found}}, "resource_changes": changes,
                                    "configuration": {"root_module": {"resources": config}},
                                    "prior_state": {"values": {"root_module": {"resources": known}}}}))
        _, out = run(arch, Path(folder), tfshow=str(plan))
    return tuple(" | ".join(f["message"] for _, f in part) for part in (out, out.unverified))


class Apps(unittest.TestCase):
    def test_open_to_the_internet(self):
        for kind in (WEB, "azurerm_windows_web_app", FUNC, "azurerm_windows_function_app",
                     "azurerm_function_app_flex_consumption", "azurerm_linux_web_app_slot"):
            with self.subTest(kind):
                self.assertIn(f"{kind}.api", judge(app("api", kind))[0])

    def test_public_access_off_is_restricted(self):
        self.assertEqual(judge(app("api", public_network_access_enabled=False)), ("", ""))

    def test_deny_by_default_is_restricted(self):
        self.assertEqual(judge(app("api", site_config=site())), ("", ""))
        found, notes = judge(app("api", site_config=site("Deny", allow(virtual_network_subnet_id=None))))
        self.assertEqual(found, "")
        self.assertIn("allow rules", notes)

    def test_an_allow_rule_open_to_everyone(self):
        for what in ({"ip_address": "0.0.0.0/0"}, {"ip_address": "::/0"}, {"ip_address": "128.0.0.0/1"},
                     {"service_tag": "Internet"}, {"service_tag": "AzureCloud"}):
            with self.subTest(what):
                self.assertIn("lets everyone in", judge(app("api", site_config=site("Deny", allow(**what))))[0])
        closed = {"name": "block", "action": "Deny", "ip_address": "0.0.0.0/0"}
        self.assertEqual(judge(app("api", site_config=site("Deny", closed)))[0], "")

    def test_a_default_not_known_until_apply(self):
        found, _ = judge(app("api"), unknown={f"{WEB}.api": {"site_config": True}})
        self.assertIn("not known until apply", found)

    def test_container_apps(self):
        self.assertEqual(judge(app("n", CONTAINER)), ("", ""))
        self.assertEqual(judge(app("n", CONTAINER, ingress=[{"external_enabled": False}]))[0], "")
        external = app("n", CONTAINER, ingress=[{"external_enabled": True}])
        self.assertIn("external_enabled", judge(external)[0])
        narrow = [{"external_enabled": True, "ip_security_restriction": [{"action": "Allow", "ip_address_range": "10.0.0.0/16"}]}]
        self.assertEqual(judge(app("n", CONTAINER, ingress=narrow))[0], "")
        wide = [{"external_enabled": True, "ip_security_restriction": [{"action": "Allow", "ip_address_range": "0.0.0.0/0"}]}]
        self.assertIn("lets everyone in", judge(app("n", CONTAINER, ingress=wide))[0])
        deny = [{"external_enabled": True, "ip_security_restriction": [{"action": "Deny", "ip_address_range": "1.2.3.4/32"}]}]
        self.assertIn("external_enabled", judge(app("n", CONTAINER, ingress=deny))[0])

    def test_external_is_fine_only_in_its_own_internal_environment(self):
        external = app("n", CONTAINER, ingress=[{"external_enabled": True}])
        inside = (f"{ENV}.a", ENV, {"internal_load_balancer_enabled": True})
        outside = (f"{ENV}.b", ENV, {})
        own = lambda name: {f"{CONTAINER}.n": [f"{name}.id", name]}
        self.assertEqual(judge(external, inside, outside, refs=own(f"{ENV}.a")), ("", ""))
        self.assertIn("external_enabled", judge(external, inside, outside, refs=own(f"{ENV}.b"))[0])
        # An internal environment elsewhere in the plan says nothing about this app.
        for refs in (None, own("var.environment"), {f"{CONTAINER}.n": [f"{ENV}.a.id", "var.other"]}):
            with self.subTest(refs=refs):
                self.assertIn("external_enabled", judge(external, inside, refs=refs)[0])

    def test_an_environment_read_as_data_or_named_by_id(self):
        external = app("n", CONTAINER, ingress=[{"external_enabled": True}])
        closed = {"internal_load_balancer_enabled": True, "id": "/env/x"}
        read = (f"data.{ENV}.x", ENV, closed)
        self.assertEqual(judge(external, data=[read], refs={f"{CONTAINER}.n": [f"data.{ENV}.x.id"]})[0], "")
        literal = app("n", CONTAINER, ingress=[{"external_enabled": True}], container_app_environment_id="/env/x")
        self.assertEqual(judge(literal, data=[read])[0], "")

    def test_unknown_ingress_and_rules_fail(self):
        for unknown in ({"ingress": True}, {"ingress": [{"ip_security_restriction": True}]}):
            with self.subTest(unknown):
                ingress = [{"external_enabled": True}]
                found, _ = judge(app("n", CONTAINER, ingress=ingress), unknown={f"{CONTAINER}.n": unknown})
                self.assertIn("not known until apply", found)

    def test_app_types_that_are_not_judged_are_said(self):
        for kind in ("azurerm_app_service", "azurerm_function_app", "azurerm_logic_app_standard",
                     "azurerm_static_web_app", "azurerm_container_group"):
            with self.subTest(kind):
                _, notes = judge((f"{kind}.x", kind, {}), app("ok", public_network_access_enabled=False))
                self.assertIn(f"{kind}.x: this type is not checked", notes)
                self.assertIn(kind, TF_TYPES)


RUN, RUN1, GEN2, GEN1 = ("google_cloud_run_v2_service", "google_cloud_run_service",
                         "google_cloudfunctions2_function", "google_cloudfunctions_function")


def google(kind, ingress):
    """The values of a Google Cloud resource with its ingress set, or left out when None."""
    if kind == RUN: return {"ingress": ingress}
    if kind == RUN1: return {"metadata": [{"annotations": {"run.googleapis.com/ingress": ingress} if ingress else {}}]}
    if kind == GEN2: return {"service_config": [{"ingress_settings": ingress}]}
    return {"ingress_settings": ingress}


class Google(unittest.TestCase):
    CASES = ((RUN, "INGRESS_TRAFFIC_INTERNAL_ONLY", "INGRESS_TRAFFIC_INTERNAL_LOAD_BALANCER", "INGRESS_TRAFFIC_ALL"),
             (RUN1, "internal", "internal-and-cloud-load-balancing", "all"),
             (GEN2, "ALLOW_INTERNAL_ONLY", "ALLOW_INTERNAL_AND_GCLB", "ALLOW_ALL"),
             (GEN1, "ALLOW_INTERNAL_ONLY", "ALLOW_INTERNAL_AND_GCLB", "ALLOW_ALL"))

    def test_ingress(self):
        for kind, internal, balancer, everyone in self.CASES:
            with self.subTest(kind):
                self.assertEqual(judge(app("s", kind, **google(kind, internal))), ("", ""))
                found, notes = judge(app("s", kind, **google(kind, balancer)))
                self.assertEqual(found, "")
                self.assertIn("load balancer", notes)
                for open_value in (everyone, None):   # unwritten means all traffic
                    self.assertIn(f"{kind}.s", judge(app("s", kind, **google(kind, open_value)))[0])

    def test_an_entry_point_on_google_cloud_may_be_public(self):
        web = node("web", "webclient", f"{RUN}.web")
        self.assertEqual(judge(app("web", RUN, ingress="INGRESS_TRAFFIC_ALL"), nodes=(ACTOR, web),
                               relationships=(connect("user", "web"),)), ("", ""))

    def test_ingress_given_but_not_known_until_apply(self):
        for kind, unknown in ((RUN, {"ingress": True}), (GEN2, {"service_config": True})):
            found, _ = judge(app("s", kind), unknown={f"{kind}.s": unknown})
            self.assertIn("internet", found)

    def test_a_cloud_run_instance_is_judged_like_a_service(self):
        kind = "google_cloud_run_v2_instance"
        self.assertIn(f"{kind}.s", judge(app("s", kind, ingress="INGRESS_TRAFFIC_ALL"))[0])
        self.assertEqual(judge(app("s", kind, ingress="INGRESS_TRAFFIC_INTERNAL_ONLY")), ("", ""))

    def test_app_hosting_is_said_not_to_be_checked(self):
        _, notes = judge(("google_firebase_app_hosting_backend.x", "google_firebase_app_hosting_backend", {}))
        self.assertIn("this type is not checked", notes)

    def test_an_ingress_the_plan_cannot_show_names_both_causes(self):
        # A plan marks an unwritten ingress and one computed elsewhere the same way.
        for kind, unknown in ((RUN, {"ingress": True}), (GEN2, {"service_config": True}), (GEN1, {})):
            with self.subTest(kind):
                found, _ = judge(app("s", kind), unknown={f"{kind}.s": unknown})
                self.assertIn("unwritten (which means all traffic) or not known until apply", found)

    def test_an_annotation_set_outside_the_configuration_counts(self):
        values = {"metadata": [{"annotations": {},
                                "effective_annotations": {"run.googleapis.com/ingress": "internal"}}]}
        self.assertEqual(judge(app("s", RUN1, **values)), ("", ""))

    def test_app_engine_is_said_not_to_be_checked(self):
        _, notes = judge(("google_app_engine_standard_app_version.x", "google_app_engine_standard_app_version", {}))
        self.assertIn("this type is not checked", notes)


LB, ECS, URL, RUNNER = "aws_lb", "aws_ecs_service", "aws_lambda_function_url", "aws_apprunner_service"
HTTP_API, REST_API, EC2 = "aws_apigatewayv2_api", "aws_api_gateway_rest_api", "aws_instance"


def public_ip(value):
    return {"network_configuration": [{"assign_public_ip": value}]}


def runner(value):
    return {"network_configuration": [{"ingress_configuration": [{"is_publicly_accessible": value}]}]}


class Aws(unittest.TestCase):
    CLOSED = ((LB, {"internal": True}), ("aws_alb", {"internal": True}), ("aws_elb", {"internal": True}),
              (ECS, public_ip(False)), (ECS, {}), (RUNNER, runner(False)),
              (REST_API, {"endpoint_configuration": [{"types": ["PRIVATE"]}]}), (EC2, {"associate_public_ip_address": False}))
    OPEN = ((LB, {"internal": False}), ("aws_alb", {"internal": False}), ("aws_elb", {"internal": False}),
            (ECS, public_ip(True)), (URL, {"authorization_type": "NONE"}), (RUNNER, runner(True)),
            (HTTP_API, {"disable_execute_api_endpoint": False}), (REST_API, {"endpoint_configuration": [{"types": ["REGIONAL"]}]}),
            (EC2, {"associate_public_ip_address": True}))

    def test_closed(self):
        for kind, values in self.CLOSED:
            with self.subTest(kind=kind, values=values):
                self.assertEqual(judge(app("s", kind, **values)), ("", ""))

    def test_open(self):
        for kind, values in self.OPEN:
            with self.subTest(kind=kind, values=values):
                self.assertIn(f"{kind}.s: reachable from the internet", judge(app("s", kind, **values))[0])

    def test_unwritten_or_unknown_where_the_default_is_public(self):
        for kind in (LB, "aws_elb", RUNNER, HTTP_API, REST_API):
            with self.subTest(kind):
                self.assertIn("may be reachable from the internet", judge(app("s", kind))[0])

    def test_an_ecs_public_ip_not_known_until_apply_fails(self):
        for unknown in ({"network_configuration": True}, {"network_configuration": [{"assign_public_ip": True}]}):
            found, _ = judge(app("s", ECS), unknown={f"{ECS}.s": unknown})
            self.assertIn("not known until apply", found)

    def test_noted_and_not_failed(self):
        for kind, values, said in ((URL, {"authorization_type": "AWS_IAM"}, "signed"),
                                   (HTTP_API, {"disable_execute_api_endpoint": True}, "custom domain"),
                                   (EC2, {}, "its subnet")):
            with self.subTest(kind):
                found, notes = judge(app("s", kind, **values))
                self.assertEqual(found, "")
                self.assertIn(said, notes)

    def test_a_gateway_load_balancer_cannot_face_the_internet(self):
        self.assertEqual(judge(app("s", LB, load_balancer_type="gateway")), ("", ""))

    def test_a_spot_instance_is_judged_like_an_instance(self):
        kind = "aws_spot_instance_request"
        self.assertIn("internet", judge(app("s", kind, associate_public_ip_address=True))[0])

    def test_a_public_ip_the_plan_cannot_show_names_both_causes(self):
        # A plan marks an unwritten one and one computed elsewhere the same way, so it is noted, not failed.
        found, notes = judge(app("s", EC2), unknown={f"{EC2}.s": {"associate_public_ip_address": True}})
        self.assertEqual(found, "")
        self.assertIn("unwritten (then its subnet decides) or not known until apply", notes)

    def test_a_load_balancer_that_actors_connect_to_may_be_public(self):
        entry = node("lb", "service", f"{LB}.public")
        api = node("api", "service", f"{ECS}.api")
        given = (app("public", LB, internal=False), app("api", ECS, **public_ip(False)))
        nodes, links = (ACTOR, entry, api), (connect("user", "lb"), connect("lb", "api"))
        self.assertEqual(judge(*given, nodes=nodes, relationships=links), ("", ""))

    def test_what_is_not_judged_is_said(self):
        for kind in ("aws_cloudfront_distribution", "aws_globalaccelerator_accelerator", "aws_eip", "aws_eks_cluster",
                     "aws_ecs_express_gateway_service", "aws_launch_configuration", "aws_spot_fleet_request",
                     "aws_ec2_fleet", "aws_appsync_api", "aws_globalaccelerator_custom_routing_accelerator",
                     "aws_lightsail_distribution"):
            with self.subTest(kind):
                self.assertIn("this type is not checked", judge((f"{kind}.x", kind, {}))[1])


ACTOR, WEB_NODE = node("user", "actor"), node("web", "webclient", f"{WEB}.web")
API_NODE = node("api", address=f"{WEB}.api")
NODES, LINKS = (ACTOR, WEB_NODE, API_NODE), (connect("user", "web"), connect("web", "api"))
OPEN_WEB, OPEN_API, CLOSED_API = app("web"), app("api"), app("api", public_network_access_enabled=False)


class Design(unittest.TestCase):
    def test_an_entry_point_may_be_public_and_the_rest_may_not(self):
        self.assertEqual(judge(OPEN_WEB, CLOSED_API, nodes=NODES, relationships=LINKS), ("", ""))
        found, _ = judge(OPEN_WEB, OPEN_API, nodes=NODES, relationships=LINKS)
        self.assertIn(f"{WEB}.api", found)
        self.assertNotIn(f"{WEB}.web:", found)

    def test_interacts_makes_an_entry_point(self):
        interacts = {"unique-id": "i", "relationship-type": {"interacts": {"actor": "user", "nodes": ["web"]}}}
        self.assertEqual(judge(OPEN_WEB, nodes=NODES, relationships=(interacts,))[0], "")

    def test_an_app_left_out_of_the_design_is_judged(self):
        found, _ = judge(app("forgotten"), OPEN_WEB, CLOSED_API, nodes=NODES, relationships=LINKS)
        self.assertIn(f"{WEB}.forgotten", found)

    def test_on_a_part(self):
        self.assertIn(f"{WEB}.api", judge(OPEN_API, nodes=NODES, relationships=LINKS, on="api")[0])
        self.assertEqual(judge(OPEN_WEB, nodes=NODES, relationships=LINKS, on="web"), ("", ""))
        _, notes = judge(OPEN_API, nodes=(node("api"),), on="api")
        self.assertIn("terraform-address", notes)
        self.assertIn("is not in the plan", judge(OPEN_WEB, nodes=NODES, on="api")[0])

    def test_on_a_part_that_contains_others(self):
        shop = node("shop", "system")
        holds = {"unique-id": "c", "relationship-type": {"composed-of": {"container": "shop", "nodes": ["web", "api"]}}}
        found, _ = judge(OPEN_WEB, OPEN_API, app("other"), nodes=(*NODES, shop), relationships=(*LINKS, holds), on="shop")
        self.assertIn(f"{WEB}.api", found)
        self.assertNotIn(f"{WEB}.other", found)
        self.assertNotIn(f"{WEB}.web:", found)

    def test_only_an_actor_makes_an_entry_point(self):
        interacts = {"unique-id": "i", "relationship-type": {"interacts": {"actor": "web", "nodes": ["api"]}}}
        self.assertIn(f"{WEB}.api", judge(OPEN_API, nodes=NODES, relationships=(interacts,))[0])

    def test_a_containing_part_with_its_own_address_still_judges_what_it_holds(self):
        shop = node("shop", "system", "azurerm_service_plan.p")
        holds = {"unique-id": "c", "relationship-type": {"composed-of": {"container": "shop", "nodes": ["api"]}}}
        plan = ("azurerm_service_plan.p", "azurerm_service_plan", {})
        found, _ = judge(plan, OPEN_API, nodes=(*NODES, shop), relationships=(*LINKS, holds), on="shop")
        self.assertIn(f"{WEB}.api", found)

    def test_a_held_part_without_an_address_is_said(self):
        shop, admin = node("shop", "system"), node("admin")
        holds = {"unique-id": "c", "relationship-type": {"composed-of": {"container": "shop", "nodes": ["api", "admin"]}}}
        _, notes = judge(CLOSED_API, app("admin"), nodes=(*NODES, shop, admin), relationships=(*LINKS, holds), on="shop")
        self.assertIn("'admin'", notes)

    def test_an_actor_connected_to_the_container_is_told_to_name_the_part(self):
        shop = node("shop", "system")
        found, _ = judge(OPEN_WEB, nodes=(ACTOR, WEB_NODE, shop), relationships=(connect("user", "shop"),))
        self.assertIn("connect an actor to that part itself", found)

    def test_a_file_that_is_not_a_plan(self):
        with tempfile.TemporaryDirectory() as folder:
            (Path(folder) / "p.json").write_text("{}")
            _, out = run({"controls": CONTROLS, "nodes": []}, Path(folder), tfshow=str(Path(folder) / "p.json"))
        self.assertIn("not `tofu show -json`", " ".join(f["message"] for _, f in out))

    def test_a_control_on_a_relationship_that_names_no_part(self):
        interacts = {"unique-id": "i", "controls": CONTROLS,
                     "relationship-type": {"interacts": {"actor": "user", "nodes": ["web"]}}}
        with tempfile.TemporaryDirectory() as folder:
            (Path(folder) / "p.json").write_text(json.dumps({"planned_values": {"root_module": {"resources": [
                {"address": OPEN_API[0], "type": WEB, "mode": "managed", "values": {}}]}}}))
            _, out = run({"nodes": [dict(ACTOR), dict(WEB_NODE)], "relationships": [interacts]}, Path(folder),
                         tfshow=str(Path(folder) / "p.json"))
        self.assertEqual(list(out), [])
        self.assertIn("names no part", out.unverified[0][0])

    def test_nothing_to_judge_is_said(self):
        _, notes = judge(("aws_lambda_function.f", "aws_lambda_function", {}))
        self.assertIn("no listed app", notes)

    def test_without_a_plan_it_says_so(self):
        with tempfile.TemporaryDirectory() as folder:
            _, out = run({"controls": CONTROLS, "nodes": []}, Path(folder))
        self.assertEqual(list(out), [])
        self.assertIn("no --tfshow", out.unverified[0][0])
