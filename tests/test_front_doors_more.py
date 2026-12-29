"""SEC-TLS-01: classic Azure CDN and Front Door, pass-through load balancers and Application Gateway extras."""
import unittest

from test_front_doors import UNKNOWN, judge, to

CDN, CLASSIC = "azurerm_cdn_endpoint.c", "azurerm_frontdoor.f"
AG, LB = "azurerm_application_gateway.g", "azurerm_lb_rule.r"
FWD, GLOBAL = "google_compute_forwarding_rule.f", "google_compute_global_forwarding_rule.f"
PROXY = "google_compute_target_https_proxy.p"
APIM = "azurerm_api_management.a"


def redirect(protocol):
    return [{"url_redirect_action": [{"protocol": protocol, "redirect_type": "Found"}]}]


def route(*accepted, redirected=None, **other):
    extra = {"redirect_configuration": [{"redirect_protocol": redirected}]} if redirected else {}
    return {"routing_rule": [{"name": "r", "accepted_protocols": list(accepted), **extra, **other}]}


def gateway(**values):
    return (AG, {"http_listener": [], "request_routing_rule": [], **values})


class Fronts(unittest.TestCase):
    def check(self, found, fault=None, note=None):
        self.assertEqual(len(found[0]), 1 if fault else 0, found)
        self.assertEqual(len(found[1]), 1 if note else 0, found)
        if fault: self.assertIn(fault, found[0][0])
        if note: self.assertIn(note, found[1][0])

    def test_classic_cdn(self):
        self.check(judge((CDN, {})), fault="plain HTTP")
        self.check(judge((CDN, {"is_http_allowed": False})))
        self.check(judge((CDN, {"global_delivery_rule": redirect("Https")})))
        self.check(judge((CDN, {"delivery_rule": redirect("Https")})), note="delivery rule")
        self.check(judge((CDN, {"global_delivery_rule": redirect("Http")})), fault="plain HTTP")
        self.check(judge((CDN, {"is_http_allowed": UNKNOWN}, {"is_http_allowed": {"references": ["var.x"]}})),
                   note="cannot be told")

    def test_classic_front_door(self):
        self.check(judge((CLASSIC, route("Http", "Https"))), fault="plain HTTP")
        self.check(judge((CLASSIC, route("Https"))))
        self.check(judge((CLASSIC, route("Http", redirected="HttpsOnly"))))
        self.check(judge((CLASSIC, route("Http", redirected="MatchRequest"))), fault="plain HTTP")
        self.check(judge((CLASSIC, route("Http", enabled=False))))
        self.check(judge((CLASSIC, {**route("Http"), "load_balancer_enabled": False})))
        self.check(judge((CLASSIC, {"routing_rule": UNKNOWN}, {"routing_rule": {"references": ["var.x"]}})),
                   note="cannot be told")

    def test_a_load_balancer_rule_passes_traffic_through(self):
        self.check(judge((LB, {"protocol": "Tcp", "frontend_port": 443})), note="passes traffic through")

    def test_a_forwarding_rule(self):
        for address in (FWD, GLOBAL):
            with self.subTest(address):
                self.check(judge((address, {"backend_service": "b"})), note="passes traffic through")
                proxied = (address, {"target": UNKNOWN}, {"target": to(PROXY)})
                secured = (PROXY, {"ssl_policy": UNKNOWN}, {"ssl_policy": to("google_compute_ssl_policy.s")})
                policy = ("google_compute_ssl_policy.s", {"min_tls_version": "TLS_1_2"})
                self.check(judge(proxied, secured, policy))
        self.check(judge((FWD, {"load_balancing_scheme": "", "target": "x/serviceAttachments/a"})))
        self.check(judge((FWD, {"load_balancing_scheme": "INTERNAL", "backend_service": "b"})),
                   note="passes traffic through")

    def test_an_application_gateway_listener_block(self):
        listener = lambda protocol: {"listener": [{"name": "l", "protocol": protocol}]}
        self.check(judge(gateway(**listener("Tcp"))), note="passes traffic through")
        old = [{"policy_name": "AppGwSslPolicy20150501"}]
        self.check(judge(gateway(ssl_policy=old, **listener("Tls"))), fault="below 1.2")
        self.check(judge(gateway(**listener("Tls"))))

    def test_disabled_protocols_that_leave_an_old_version_on(self):
        secure = {"http_listener": [{"name": "l", "protocol": "Https"}]}
        for disabled, fails in ((["TLSv1_0"], True), (["TLSv1_0", "TLSv1_1"], False)):
            with self.subTest(disabled):
                found = judge(gateway(ssl_policy=[{"disabled_protocols": disabled}], **secure))
                self.check(found, fault="TLSv1_1" if fails else None)

    def test_a_tcp_proxy_is_not_judged_elsewhere(self):
        proxy = "google_compute_target_tcp_proxy.t"
        self.check(judge((FWD, {"target": UNKNOWN}, {"target": to(proxy)}), (proxy, {})), note="passes traffic through")
        self.check(judge((FWD, {"target": "projects/p/global/targetTcpProxies/t"})), note="passes traffic through")

    def test_a_proxy_known_by_its_id(self):
        name = "projects/p/global/targetHttpsProxies/web"
        proxy = (PROXY, {"id": name, "self_link": "https://x/" + name, "ssl_policy": UNKNOWN},
                 {"ssl_policy": to("google_compute_ssl_policy.s")})
        policy = ("google_compute_ssl_policy.s", {"min_tls_version": "TLS_1_2"})
        self.check(judge((FWD, {"target": name}), proxy, policy))

    def test_a_vpn_gateway_is_not_a_plain_listener(self):
        self.check(judge((FWD, {"ip_protocol": "ESP", "target": "projects/p/regions/r/targetVpnGateways/g"})))
        self.check(judge((FWD, {"ip_protocol": "UDP", "target": "projects/p/regions/r/targetVpnGateways/g"})))

    def test_classic_front_door_values_not_known(self):
        for values in (route(UNKNOWN), route("Https", UNKNOWN), route("Http", redirected=UNKNOWN),
                       route("Http", enabled=UNKNOWN)):
            with self.subTest(values=str(values)):
                self.check(judge((CLASSIC, values, {"routing_rule": {"references": ["var.x"]}})), note="cannot be told")

    def test_the_usual_cdn_redirect_of_http(self):
        scheme = {"operator": "Equal", "match_values": ["HTTP"], "negate_condition": False}
        rule = {**redirect("Https")[0], "request_scheme_condition": [scheme]}
        self.check(judge((CDN, {"delivery_rule": [rule]})))
        for other in ({**rule, "url_path_condition": [{"operator": "Any"}]},
                      {**rule, "request_scheme_condition": [{**scheme, "negate_condition": True}]}):
            self.check(judge((CDN, {"delivery_rule": [other]})), note="delivery rule")

    def test_an_unknown_that_does_not_matter_or_does(self):
        action = {"protocol": "Https", "redirect_type": "Found", "hostname": UNKNOWN}
        self.check(judge((CDN, {"global_delivery_rule": [{"url_redirect_action": [action]}]},
                          {"global_delivery_rule": {"references": ["var.h"]}})))
        secure = {"http_listener": [{"name": "l", "protocol": "Https"}]}
        found = judge(gateway(ssl_policy=[{"disabled_protocols": ["TLSv1_0", UNKNOWN]}], **secure))
        self.check(found, note="cannot be told")

    def test_api_management_under_azurerm_3(self):
        self.check(judge((APIM, {"security": [{"enable_frontend_tls10": True}]})), fault="enable_frontend_tls10")


if __name__ == "__main__":
    unittest.main()
