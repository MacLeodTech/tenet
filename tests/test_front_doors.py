"""SEC-TLS-01: load balancers, gateways and CDNs take no plain HTTP and nothing below TLS 1.2."""
import json, re, sys, tempfile, unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT / "tools"))
from enforce import run

CONTROL = json.loads((ROOT / "controls/examples/sec-tls-01.control.json").read_text())
ARCH = {"nodes": [{"unique-id": "front", "node-type": "network", "controls": {"tls": {"requirements": [CONTROL]}}}]}
TLS = "TLS 1.2 or higher must be enforced"
UNKNOWN = object()


def ref(*names):
    return {"references": list(names)}


def to(address, attribute="id"):
    return ref(f"{address}.{attribute}", address)


def split(value):
    """A value as a plan splits it: (what is known, the mask of what is not)."""
    if value is UNKNOWN: return None, True
    if isinstance(value, dict):
        parts = {k: split(v) for k, v in value.items()}
        return ({k: known for k, (known, _) in parts.items() if value[k] is not UNKNOWN},
                {k: mask for k, (_, mask) in parts.items() if mask not in (False, {}, [])})
    if isinstance(value, list):
        parts = [split(v) for v in value]
        return [known for known, _ in parts], [mask for _, mask in parts]
    return value, False


def judge(*resources, written=True, arch=ARCH):
    """resources: (address, values, {argument: expression}). An argument with a value and no expression is written
    as a constant; UNKNOWN with no expression, or an expression of None, is not written."""
    planned, changes, config = [], [], {}
    for address, values, *rest in resources:
        kind = re.sub(r"\[.*", "", address.split(".")[-2])
        known, unknown = split(values)
        planned.append({"address": address, "mode": "managed", "type": kind, "values": known})
        changes.append({"address": address, "change": {"actions": ["create"], "after_unknown": unknown}})
        expressions = {k: {"constant_value": v} for k, v in known.items() if v is not None}
        expressions.update(rest[0] if rest else {})
        block = re.sub(r"\[[^\]]*\]", "", address)   # instances share their block
        config[block] = {"address": block, "type": kind, "mode": "managed",
                         "expressions": {k: e for k, e in expressions.items() if e is not None}}
    plan = {"planned_values": {"root_module": {"resources": planned}}, "resource_changes": changes}
    if written: plan["configuration"] = {"root_module": {"resources": list(config.values())}}
    with tempfile.TemporaryDirectory() as folder:
        (Path(folder) / "plan.json").write_text(json.dumps(plan))
        _, out = run(arch, Path(folder), tfshow=str(Path(folder) / "plan.json"))
    return ([f["message"] for _, f in out if TLS in f["message"]],
            [f["message"] for _, f in out.unverified if TLS in f["message"] and "not tied" not in f["message"]])


class Outcomes(unittest.TestCase):
    def passes(self, found):
        self.assertEqual(found, ([], []))

    def fails(self, found, saying):
        self.assertEqual(len(found[0]), 1, found)
        self.assertIn(saying, found[0][0])

    def untold(self, found, count=1):
        self.assertEqual(found[0], [], found)
        self.assertEqual(len(found[1]), count, found)


LISTENER, RULE = "aws_lb_listener.l", "aws_lb_listener_rule.r"


def redirect(protocol="HTTPS"):
    return {"type": "redirect", "redirect": [{"protocol": protocol, "status_code": "HTTP_301"}]}


FORWARD = {"type": "forward", "redirect": []}


def listener(protocol, *actions, policy=UNKNOWN, address=LISTENER):
    values = {"protocol": protocol, "default_action": list(actions or [FORWARD]), "ssl_policy": policy}
    return (address, values)


class LoadBalancer(Outcomes):
    def test_plain_http(self):
        self.fails(judge(listener("HTTP")), "plain HTTP")
        self.fails(judge(listener("HTTP", redirect("#{protocol}"))), "plain HTTP")
        self.fails(judge(listener("HTTP", redirect("HTTP"))), "plain HTTP")

    def test_a_listener_that_only_redirects(self):
        self.passes(judge(listener("HTTP", redirect())))

    def test_a_rule_that_serves_what_the_listener_would_redirect(self):
        rule = (RULE, {"listener_arn": UNKNOWN, "action": [FORWARD]}, {"listener_arn": to(LISTENER, "arn")})
        self.fails(judge(listener("HTTP", redirect()), rule), RULE)
        onward = (RULE, {"listener_arn": UNKNOWN, "action": [redirect()]}, {"listener_arn": to(LISTENER, "arn")})
        self.passes(judge(listener("HTTP", redirect()), onward))

    def test_a_rule_on_a_listener_elsewhere_or_unclear(self):
        outside = (RULE, {"listener_arn": "arn:aws:elasticloadbalancing:x", "action": [FORWARD]})
        self.passes(judge(listener("HTTP", redirect()), outside))
        unclear = (RULE, {"listener_arn": UNKNOWN, "action": [FORWARD]}, {"listener_arn": ref("local.listener")})
        self.untold(judge(listener("HTTP", redirect()), unclear))

    def test_the_tls_policy(self):
        for good in ("ELBSecurityPolicy-TLS13-1-2-2021-06", "ELBSecurityPolicy-TLS-1-2-Ext-2018-06",
                     "ELBSecurityPolicy-FS-1-2-Res-2020-10", "ELBSecurityPolicy-TLS13-1-3-2021-06"):
            self.passes(judge(listener("HTTPS", policy=good)))
        for weak in ("ELBSecurityPolicy-2016-08", "ELBSecurityPolicy-TLS13-1-0-2021-06",
                     "ELBSecurityPolicy-TLS-1-1-2017-01"):
            self.fails(judge(listener("TLS", policy=weak)), weak)

    def test_an_unwritten_tls_policy_accepts_tls_1_0(self):
        self.fails(judge(listener("HTTPS")), "TLS 1.0")
        self.untold(judge((LISTENER, {"protocol": "HTTPS", "ssl_policy": UNKNOWN, "default_action": [FORWARD]},
                           {"ssl_policy": ref("var.policy")})))

    def test_protocols_that_are_not_http(self):
        self.untold(judge(listener("TCP")))
        self.untold(judge(listener(UNKNOWN)))
        self.passes(judge(listener("GENEVE")))

    def test_a_classic_load_balancer(self):
        classic = lambda protocol: judge(("aws_elb.c", {"listener": [{"lb_protocol": protocol}]}))
        self.fails(classic("http"), "plain HTTP")
        self.untold(classic("HTTPS"))
        self.untold(classic("tcp"))


class Gateways(Outcomes):
    def test_an_api_domain_name(self):
        domain = lambda policy: judge(("aws_api_gateway_domain_name.d", {"security_policy": policy}))
        self.passes(domain("TLS_1_2"))
        self.passes(domain("SecurityPolicy_TLS13_1_3_2025_09"))
        self.fails(domain("TLS_1_0"), "TLS_1_0")
        self.passes(domain(UNKNOWN))   # a domain name takes TLS 1.2 unless told otherwise
        self.passes(domain(None))
        self.untold(judge(("aws_api_gateway_domain_name.d", {"security_policy": UNKNOWN},
                           {"security_policy": ref("var.policy")})))

    def test_cloudfront(self):
        def site(viewer="redirect-to-https", other="https-only", **certificate):
            certificate = certificate or {"minimum_protocol_version": "TLSv1.2_2021"}
            return judge(("aws_cloudfront_distribution.c", {
                "default_cache_behavior": [{"viewer_protocol_policy": viewer}],
                "ordered_cache_behavior": [{"viewer_protocol_policy": other}],
                "viewer_certificate": [certificate]}))

        self.passes(site())
        self.fails(site(other="allow-all"), "plain HTTP")
        self.fails(site(cloudfront_default_certificate=True), "default certificate")
        self.fails(site(minimum_protocol_version="TLSv1.1_2016"), "TLSv1.1_2016")
        self.fails(site(acm_certificate_arn="arn:x"), "TLS 1.0")

    def test_application_gateway(self):
        def gateway(protocol="Http", rule=None, policy=None, **more):
            values = {"http_listener": [{"name": "l", "protocol": protocol}],
                      "request_routing_rule": [{"http_listener_name": "l", "name": "r", **(rule or {})}],
                      "ssl_policy": [policy] if policy else [], **more}
            return judge(("azurerm_application_gateway.g", values))

        away = [{"name": "away", "target_url": "https://example.invalid"}]
        self.fails(gateway(), "plain HTTP")
        self.passes(gateway(rule={"redirect_configuration_name": "away"}, redirect_configuration=away))
        self.fails(gateway(rule={"redirect_configuration_name": "away"},
                           redirect_configuration=[{"name": "away", "target_url": "http://example.invalid"}]),
                   "plain HTTP")
        paths = [{"name": "m", "default_redirect_configuration_name": "away",
                  "path_rule": [{"name": "a", "redirect_configuration_name": ""}]}]
        self.fails(gateway(rule={"url_path_map_name": "m"}, url_path_map=paths, redirect_configuration=away),
                   "plain HTTP")
        paths[0]["path_rule"][0]["redirect_configuration_name"] = "away"
        self.passes(gateway(rule={"url_path_map_name": "m"}, url_path_map=paths, redirect_configuration=away))

    def test_application_gateway_forwarding(self):
        def gateway(protocol="Http", rule=None, settings="s", maps=()):
            values = {"http_listener": [{"name": "l", "protocol": "Https"}],
                      "request_routing_rule": [{"http_listener_name": "l", "name": "r",
                                                **(rule or {"backend_http_settings_name": settings})}],
                      "url_path_map": list(maps),
                      "backend_http_settings": [{"name": "s", "protocol": protocol}, {"name": "tls", "protocol": "Https"}]}
            return judge(("azurerm_application_gateway.g", values))

        self.fails(gateway(), "forwards over plain HTTP (backend_http_settings 's')")
        self.passes(gateway("Https"))
        self.passes(gateway(settings="tls"))
        by_path = {"url_path_map_name": "m"}
        for held in ({"default_backend_http_settings_name": "s"},
                     {"default_backend_http_settings_name": "tls",
                      "path_rule": [{"name": "a", "backend_http_settings_name": "s"}]}):
            self.fails(gateway(rule=by_path, maps=[{"name": "m", **held}]), "forwards over plain HTTP")

    def test_application_gateway_forwarding_not_known(self):
        rule = {"http_listener_name": "l", "name": "r", "backend_http_settings_name": "s"}
        values = {"http_listener": [{"name": "l", "protocol": "Https"}], "request_routing_rule": [rule],
                  "backend_http_settings": [{"name": "s", "protocol": "Https"}]}
        address = "azurerm_application_gateway.g"
        for hidden in ({"backend_http_settings": [{"name": "s", "protocol": UNKNOWN}]},
                       {"backend_http_settings": UNKNOWN},
                       {"request_routing_rule": [{**rule, "backend_http_settings_name": UNKNOWN}]}):
            with self.subTest(hidden):
                faults, notes = judge((address, {**values, **hidden}))
                self.assertEqual(faults, [])
                self.assertIn("what it forwards to", " ".join(notes))
        plain = {**values, "http_listener": [{"name": "l", "protocol": "Http"}], "backend_http_settings": UNKNOWN}
        self.fails(judge((address, plain)), "serves plain HTTP")

    def test_application_gateway_policies(self):
        def gateway(**values):
            return judge(("azurerm_application_gateway.g",
                          {"http_listener": [{"name": "l", "protocol": "Https", "ssl_profile_name": values.pop("uses", "")}],
                           **values}))

        self.passes(gateway())
        self.passes(gateway(ssl_policy=[{"policy_name": "AppGwSslPolicy20220101"}]))
        self.fails(gateway(ssl_policy=[{"policy_name": "AppGwSslPolicy20170401"}]), "AppGwSslPolicy20170401")
        self.fails(gateway(ssl_policy=[{"policy_type": "Custom", "min_protocol_version": "TLSv1_1"}]), "TLSv1_1")
        profile = [{"name": "old", "ssl_policy": [{"min_protocol_version": "TLSv1_0"}]}]
        self.passes(gateway(ssl_profile=profile))
        self.fails(gateway(ssl_profile=profile, uses="old"), "TLSv1_0")

    def test_azure_front_door_and_api_management(self):
        route = lambda redirected: judge(("azurerm_cdn_frontdoor_route.r", {
            "supported_protocols": ["Http", "Https"], "https_redirect_enabled": redirected}))
        self.passes(route(True))
        self.fails(route(False), "plain HTTP")
        api = lambda protocols: judge(("azurerm_api_management_api.a", {"protocols": protocols}))
        self.passes(api(["https"]))
        self.passes(api(UNKNOWN))
        self.fails(api(["http", "https"]), "plain HTTP")
        service = lambda **security: judge(("azurerm_api_management.m", {"security": [security]}))
        self.passes(service(frontend_tls10_enabled=False))
        self.fails(service(frontend_tls10_enabled=True), "frontend_tls10_enabled")


MAP, HTTP = "google_compute_url_map.m", "google_compute_target_http_proxy.p"
HTTPS, POLICY = "google_compute_target_https_proxy.p", "google_compute_ssl_policy.s"
ONWARD = [{"https_redirect": True}]


class Google(Outcomes):
    def http(self, **url_map):
        return judge((HTTP, {"url_map": UNKNOWN}, {"url_map": to(MAP)}), (MAP, url_map, {}))

    def test_an_http_proxy_passes_only_when_its_map_redirects_everything(self):
        self.passes(self.http(default_url_redirect=ONWARD))
        self.fails(self.http(default_service="projects/p/global/backendServices/b"), "plain HTTP")
        matcher = {"name": "m", "default_url_redirect": ONWARD,
                   "path_rule": [{"url_redirect": [], "service": "b"}]}
        self.fails(self.http(default_url_redirect=ONWARD, path_matcher=[matcher]), "plain HTTP")
        matcher["path_rule"] = [{"url_redirect": ONWARD}]
        self.passes(self.http(default_url_redirect=ONWARD, path_matcher=[matcher]))
        self.untold(self.http(default_url_redirect=[{"https_redirect": UNKNOWN}]))

    def test_a_map_outside_the_plan(self):
        self.untold(judge((HTTP, {"url_map": "projects/p/global/urlMaps/x"})))

    def https(self, minimum):
        return judge((HTTPS, {"ssl_policy": UNKNOWN}, {"ssl_policy": to(POLICY)}),
                     (POLICY, {"min_tls_version": minimum}))

    def test_the_ssl_policy_of_a_proxy(self):
        self.passes(self.https("TLS_1_2"))
        self.fails(self.https("TLS_1_0"), "TLS_1_0")
        self.fails(judge((HTTPS, {})), "TLS 1.0")
        self.untold(judge((HTTPS, {"ssl_policy": "projects/p/global/sslPolicies/elsewhere"})))

    def test_a_deployed_proxy_names_its_policy_by_link(self):
        link = "https://www.googleapis.com/compute/v1/projects/p/global/sslPolicies/s"
        self.passes(judge((HTTPS, {"ssl_policy": link}), (POLICY, {"min_tls_version": "TLS_1_2", "self_link": link}),
                          written=False))


class WhatThePlanHolds(Outcomes):
    def test_a_deployed_value_counts_though_it_is_not_written(self):
        deployed = (LISTENER, {"protocol": "HTTPS", "default_action": [FORWARD],
                               "ssl_policy": "ELBSecurityPolicy-TLS13-1-2-2021-06"}, {"ssl_policy": None})
        plan_without_it = judge(deployed)
        self.passes(plan_without_it)

    def test_a_known_value_is_not_overridden_by_what_the_expression_mentions(self):
        elsewhere = "projects/p/global/sslPolicies/elsewhere"
        choice = ref("var.policy", f"{POLICY}.id", POLICY)
        self.untold(judge((HTTPS, {"ssl_policy": elsewhere}, {"ssl_policy": choice}),
                          (POLICY, {"min_tls_version": "TLS_1_2"})))
        rule = (RULE, {"listener_arn": "arn:aws:elsewhere", "action": [FORWARD]},
                {"listener_arn": ref("var.arn", f"{LISTENER}.arn", LISTENER)})
        self.passes(judge(listener("HTTP", redirect()), rule))

    def test_a_policy_named_by_its_name(self):
        self.passes(judge((HTTPS, {"ssl_policy": "modern"}), (POLICY, {"name": "modern", "min_tls_version": "TLS_1_2"})))

    def test_a_local_can_stand_for_another_map(self):
        self.untold(judge((HTTP, {"url_map": UNKNOWN}, {"url_map": ref("var.r", f"{MAP}.self_link", MAP, "local.m")}),
                          (MAP, {"default_url_redirect": ONWARD}, {})))

    def test_an_instance_picked_by_a_value_of_the_loop(self):
        a, b = f'{LISTENER}["a"]', f'{LISTENER}["b"]'
        rules = (f'{RULE}["a"]', {"listener_arn": UNKNOWN, "action": [FORWARD]},
                 {"listener_arn": ref(f"{LISTENER}", "each.value.on", "each.value")})
        found = judge(listener("HTTP", redirect(), address=a), listener("HTTP", redirect(), address=b), rules)
        self.assertEqual((found[0], len(found[1])), ([], 2), found)

    def gateway(self, **values):
        base = {"http_listener": [{"name": "l", "protocol": "Http"}],
                "request_routing_rule": [{"http_listener_name": "l", "redirect_configuration_name": "away"}],
                "redirect_configuration": [{"name": "away", "target_url": "https://example.invalid"}]}
        return judge(("azurerm_application_gateway.g", {**base, **values}))

    def test_a_gateway_with_unknown_parts(self):
        self.passes(self.gateway())
        self.passes(self.gateway(redirect_configuration=[{"name": "away", "target_url": "HTTPS://example.invalid"}]))
        self.untold(self.gateway(redirect_configuration=[{"name": "away", "target_url": UNKNOWN}]))
        self.untold(self.gateway(request_routing_rule=[{"http_listener_name": "l",
                                                        "redirect_configuration_name": UNKNOWN}]))
        self.untold(self.gateway(http_listener=[{"name": "l", "protocol": UNKNOWN}]))
        self.passes(self.gateway(http_listener=[{"name": "l", "protocol": "Http", "id": UNKNOWN}]))

    def test_a_certificate_minimum_not_known_yet(self):
        self.untold(judge(("aws_cloudfront_distribution.c",
                           {"viewer_certificate": [{"minimum_protocol_version": UNKNOWN}]})))


if __name__ == "__main__":
    unittest.main()
