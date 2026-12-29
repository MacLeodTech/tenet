"""SEC-TLS-01 on a part that names a load balancer or endpoint: what hangs off it is judged too."""
import unittest

from test_front_doors import ARCH, UNKNOWN, judge, to

LB, ALB_LISTENER = "aws_lb.a", "aws_lb_listener.l"
ENDPOINT, ROUTE = "azurerm_cdn_frontdoor_endpoint.e", "azurerm_cdn_frontdoor_route.r"
AZ_LB, AZ_RULE = "azurerm_lb.a", "azurerm_lb_rule.r"
APIM, API = "azurerm_api_management.a", "azurerm_api_management_api.i"
FWD, PROXY = "google_compute_global_forwarding_rule.f", "google_compute_target_https_proxy.p"


def part(*addresses):
    node = {**ARCH["nodes"][0], "metadata": [{"runtime": {"terraform-address": list(addresses)}}]}
    return {"nodes": [node]}


def listener(of, address=ALB_LISTENER, protocol="HTTP"):
    values = {"protocol": protocol, "default_action": [{"type": "forward", "redirect": []}],
              "load_balancer_arn": UNKNOWN}
    return (address, values, {"load_balancer_arn": to(of, "arn")})


def route(of):
    values = {"supported_protocols": ["Http", "Https"], "https_redirect_enabled": False,
              "cdn_frontdoor_endpoint_id": UNKNOWN}
    return (ROUTE, values, {"cdn_frontdoor_endpoint_id": to(of)})


class Parts(unittest.TestCase):
    def fails(self, found, saying):
        self.assertEqual(len(found[0]), 1, found)
        self.assertIn(saying, found[0][0])

    def test_a_listener_of_the_named_load_balancer(self):
        self.fails(judge((LB, {}), listener(LB), arch=part(LB)), "plain HTTP")

    def test_another_load_balancers_listener_is_not_this_parts(self):
        found = judge((LB, {}), ("aws_lb.other", {}), listener("aws_lb.other"), arch=part(LB))
        self.assertEqual(found[0], [], found)

    def test_a_front_door_route(self):
        self.fails(judge((ENDPOINT, {}), route(ENDPOINT), arch=part(ENDPOINT)), "plain HTTP")

    def test_a_load_balancer_rule(self):
        rule = (AZ_RULE, {"protocol": "Tcp", "loadbalancer_id": UNKNOWN}, {"loadbalancer_id": to(AZ_LB)})
        found = judge((AZ_LB, {}), rule, arch=part(AZ_LB))
        self.assertTrue(any("passes traffic through" in m for m in found[1]), found)

    def test_an_api_of_the_named_service(self):
        api = (API, {"protocols": ["http"], "api_management_name": "shop"})
        self.fails(judge((APIM, {"name": "shop"}), api, arch=part(APIM)), "plain HTTP")

    def test_the_proxy_a_forwarding_rule_points_at(self):
        rule = (FWD, {"load_balancing_scheme": "EXTERNAL", "target": UNKNOWN}, {"target": to(PROXY)})
        self.fails(judge(rule, (PROXY, {}), arch=part(FWD)), "no SSL policy")

    def test_a_forwarding_rule_without_a_proxy_takes_no_other_parts_proxy(self):
        rules = {"no target": ({"load_balancing_scheme": "INTERNAL", "backend_service": "b"}, {}),
                 "vpn": ({"load_balancing_scheme": "EXTERNAL", "target": UNKNOWN},
                         {"target": to("google_compute_vpn_gateway.v")}),
                 "tcp proxy": ({"load_balancing_scheme": "EXTERNAL",
                                "target": "projects/p/global/targetTcpProxies/t"}, {})}
        for name, (values, expressions) in rules.items():
            with self.subTest(name):
                found = judge((FWD, values, expressions), ("google_compute_target_https_proxy.other", {}), arch=part(FWD))
                self.assertEqual(found[0], [], found)

    def test_a_proxy_two_rules_point_at_is_said_once(self):
        second = "google_compute_global_forwarding_rule.six"
        rules = [(a, {"load_balancing_scheme": "EXTERNAL", "target": UNKNOWN}, {"target": to(PROXY)})
                 for a in (FWD, second)]
        self.fails(judge(*rules, (PROXY, {}), arch=part(FWD, second)), "no SSL policy")

    def test_a_listener_on_a_load_balancer_that_is_not_in_the_plan(self):
        found = judge((LB, {}), listener("data.aws_lb.x"), arch=part(LB))
        self.assertEqual(found[0], [], found)


if __name__ == "__main__":
    unittest.main()
