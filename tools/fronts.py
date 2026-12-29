#!/usr/bin/env python3
"""SEC-TLS-01 on what faces clients: load balancers, gateways and CDNs take no plain HTTP and nothing below TLS 1.2.

A default that accepts TLS 1.0 fails like a written one. A value the plan knows is what counts, written or not."""
import re

from access import arguments, traced, unindexed
from tied import referred
from tlspolicy import unknown_in

PLAIN = "it serves plain HTTP"
# Predefined AWS load balancer policies whose lowest version is TLS 1.2 or 1.3.
ELB = re.compile(r"ELBSecurityPolicy-(TLS13-1-[23]|TLS-1-2|FS-1-2)-")
API_DOMAIN = re.compile(r"TLS_1_2$|SecurityPolicy_TLS1[23]_")
CLOUDFRONT = re.compile(r"TLSv1\.[23](_\d{4})?$")
OLD_GATEWAY_POLICIES = ("AppGwSslPolicy20150501", "AppGwSslPolicy20170401")
OLD_VERSIONS = ("TLSv1_0", "TLSv1_1")
# What says where a gateway's listeners lead.
GATEWAY_FIELDS = ("name", "protocol", "http_listener_name", "redirect_configuration_name", "url_path_map_name",
                  "target_url", "target_listener_name", "default_redirect_configuration_name")
LISTENERS = ("aws_lb_listener", "aws_alb_listener")
LISTENER_RULES = ("aws_lb_listener_rule", "aws_alb_listener_rule")
URL_MAPS = ("google_compute_url_map", "google_compute_region_url_map")
SSL_POLICIES = ("google_compute_ssl_policy", "google_compute_region_ssl_policy")
FORWARDING = ("google_compute_forwarding_rule", "google_compute_global_forwarding_rule")
# The proxies that are judged themselves, so a rule leading to one needs no word.
PROXIES = tuple(f"google_compute_{region}target_{what}_proxy" for region in ("", "region_")
                for what in ("http", "https", "ssl"))
PASSES = "passes traffic through: whether it is encrypted cannot be told"
PROXY_PATH = re.compile(r"/target(Http|Https|Ssl)Proxies/")
# Held in a resource of its own, and so judged with the part that names what it hangs off:
# {type: (the argument that names it, the types it can name)}.
HANGS_OFF = {**{kind: ("load_balancer_arn", ("aws_lb", "aws_alb")) for kind in LISTENERS},
             "azurerm_cdn_frontdoor_route": ("cdn_frontdoor_endpoint_id", ("azurerm_cdn_frontdoor_endpoint",)),
             "azurerm_lb_rule": ("loadbalancer_id", ("azurerm_lb",)),
             "azurerm_api_management_api": ("api_management_name", ("azurerm_api_management",))}


def first(value):
    """The one block of a list of blocks, or an empty one."""
    return value[0] if isinstance(value, list) and value and isinstance(value[0], dict) else {}


def untold(what):
    return [], [f"{what} cannot be told from the plan"]


BACKEND_FIELDS = ("backend_http_settings_name", "default_backend_http_settings_name")

class Fronts:
    def __init__(self, managed, plan, unknown, written):
        self.managed, self.unknown, self.written = managed, unknown, written
        configured = (plan.get("configuration") or {}).get("root_module")
        self.configuration = traced(plan, arguments(plan))[0] if configured else {}
        self.of = {r["address"]: r for r in managed}

    def wrote(self, r, argument):
        """Whether the configuration sets it; True without one, as then only the value can say."""
        return not self.configuration or argument in self.written.get(unindexed(r["address"]), set())

    def hidden(self, r, argument):
        return unknown_in((self.unknown.get(r["address"]) or {}).get(argument))

    def named(self, r, argument, kinds):
        """The resources of these kinds the argument names: empty when it is one outside the plan, None when which
        cannot be told. A known value says which, whatever else its expression mentions."""
        value = (r.get("values") or {}).get(argument)
        some = {a: x for a, x in self.of.items() if x["type"] in kinds}
        if isinstance(value, str) and value and not self.hidden(r, argument):
            keys = ("id", "arn", "self_link", *(("name",) if "/" not in value else ()))
            return [a for a, x in some.items() if value in [(x.get("values") or {}).get(k) for k in keys]]
        written = self.configuration.get(unindexed(r["address"]), ("", "", {}))[2].get(argument, [])
        # A local can stand for one of these as well as what is named beside it.
        if any(x.startswith("local.") for x in written): return None
        return referred(self.configuration, some, r["address"], argument, kinds) or None

    def under(self, mine):
        """The resources that are part of these: what hangs off them, and the proxies their forwarding rules point at.

        One whose owner cannot be told counts for every part of the owner's type."""
        addresses, kinds = {r["address"] for r in mine}, {r["type"] for r in mine}
        found = {}
        for r in self.managed:
            argument, owners = HANGS_OFF.get(r["type"], (None, ()))
            if not argument or not kinds & set(owners): continue
            named = self.named(r, argument, owners)
            # One looked up as data already exists, so it is none of the plan's own.
            refs = self.refs(r, argument)
            if named is None and refs and all(x.startswith("data.") for x in refs): continue
            if named is None or addresses & set(named): found[r["address"]] = r
        for rule in mine:
            if rule["type"] not in FORWARDING or not self.may_lead_to_a_proxy(rule): continue
            named = self.named(rule, "target", PROXIES)
            found.update({x["address"]: x for x in self.managed
                          if x["type"] in PROXIES and (named is None or x["address"] in named)})
        return list(found.values())

    def refs(self, r, argument):
        return self.configuration.get(unindexed(r["address"]), ("", "", {}))[2].get(argument, [])

    def may_lead_to_a_proxy(self, rule):
        """Whether a forwarding rule's target can be an HTTP, HTTPS or SSL proxy."""
        target = (rule.get("values") or {}).get("target")
        if isinstance(target, str) and target:
            return "/target" not in target or bool(PROXY_PATH.search(target))
        if not (self.hidden(rule, "target") and self.wrote(rule, "target")): return False
        kinds = {x.split(".")[0] for x in self.refs(rule, "target") if x.startswith("google_")}
        return not kinds or bool(kinds & set(PROXIES))

    def judge(self, r):
        """(faults, notes) for one resource."""
        values, kind = r.get("values") or {}, r["type"]
        if kind in LISTENERS: return self.listener(r, values)
        if kind == "aws_elb": return self.classic(r, values)
        if kind == "aws_api_gateway_domain_name": return self.api_domain(r, values)
        if kind == "aws_cloudfront_distribution": return self.cloudfront(r, values)
        if kind == "azurerm_application_gateway": return self.gateway(r, values)
        if kind == "azurerm_cdn_frontdoor_route":
            if self.hidden(r, "supported_protocols") or self.hidden(r, "https_redirect_enabled"):
                return untold("whether it serves plain HTTP")
            plain = "Http" in (values.get("supported_protocols") or []) and values.get("https_redirect_enabled") is False
            return ([PLAIN], []) if plain else ([], [])
        if kind == "azurerm_api_management_api":
            # Unwritten, Azure takes HTTPS only.
            if self.hidden(r, "protocols") and self.wrote(r, "protocols"): return untold("which protocols it takes")
            return ([PLAIN], []) if {"http", "ws"} & set(values.get("protocols") or []) else ([], [])
        if kind == "azurerm_cdn_endpoint": return self.cdn(r, values)
        if kind == "azurerm_frontdoor": return self.front_door(r, values)
        if kind == "azurerm_lb_rule": return [], [f"a load balancer rule {PASSES}"]
        if kind in FORWARDING: return self.forwarding(r, values)
        if kind.endswith("target_http_proxy"): return self.http_proxy(r)
        if kind.startswith("google_compute_") and kind.endswith("_proxy"): return self.tls_proxy(r, values)
        return [], []

    def listener(self, r, values):
        protocol = values.get("protocol")
        if self.hidden(r, "protocol") or not protocol: return untold("which protocol it takes")
        if protocol in ("GENEVE", "QUIC"): return [], []
        if protocol in ("TCP", "UDP", "TCP_UDP", "TCP_QUIC"):
            return [], [f"a {protocol} listener passes traffic through: whether it is encrypted cannot be told"]
        if protocol == "HTTP": return self.plain_listener(r, values)
        policy = values.get("ssl_policy")
        if not policy and not (self.wrote(r, "ssl_policy") and self.hidden(r, "ssl_policy")):
            return ["it sets no ssl_policy, and the default accepts TLS 1.0"], []
        if not isinstance(policy, str) or self.hidden(r, "ssl_policy"): return untold("which TLS policy it has")
        if ELB.match(policy): return [], []
        return [f"its TLS policy '{policy}' accepts versions below 1.2"], []

    def cdn(self, r, values):
        if self.hidden(r, "is_http_allowed") and self.wrote(r, "is_http_allowed"):
            return untold("whether it serves plain HTTP")
        if values.get("is_http_allowed") is False: return [], []
        mask = self.unknown.get(r["address"]) or {}

        def rules(name):
            """(rule, what it redirects to, or None when that is not known) for each rule of this block."""
            marks = mask.get(name)
            for i, rule in enumerate(values.get(name) or []):
                hidden = marks[i] if isinstance(marks, list) and i < len(marks) else {}
                murky = unknown_in(first(hidden.get("url_redirect_action")).get("protocol"))
                yield rule, None if murky else first(rule.get("url_redirect_action")).get("protocol")

        if any(mask.get(name) is True for name in ("global_delivery_rule", "delivery_rule")):
            return untold("whether its rules send HTTP to HTTPS")
        everything = [to for _, to in rules("global_delivery_rule")]
        if "Https" in everything: return [], []
        chosen = list(rules("delivery_rule"))
        if None in everything or any(to is None for _, to in chosen):
            return untold("whether its rules send HTTP to HTTPS")

        def all_plain_http(rule):
            """Whether the rule's one condition is that the request came over HTTP."""
            conditions = [(name, block) for name, block in rule.items() if name.endswith("_condition") and block]
            if [name for name, _ in conditions] != ["request_scheme_condition"]: return False
            scheme = first(conditions[0][1])
            return (scheme.get("operator", "Equal") == "Equal" and scheme.get("match_values") == ["HTTP"]
                    and not scheme.get("negate_condition"))

        if any(to == "Https" and all_plain_http(rule) for rule, to in chosen): return [], []
        # Any other delivery rule redirects what meets its condition, which is not followed.
        if any(to == "Https" for _, to in chosen):
            return [], ["whether a delivery rule redirects all plain HTTP cannot be told"]
        return [PLAIN], []

    def front_door(self, r, values):
        if values.get("load_balancer_enabled") is False: return [], []
        mask = self.unknown.get(r["address"]) or {}
        marks = mask.get("routing_rule")
        if marks is True: return untold("what its routing rules accept")
        notes = []
        for i, rule in enumerate(values.get("routing_rule") or []):
            hidden = marks[i] if isinstance(marks, list) and i < len(marks) else {}
            accepted = rule.get("accepted_protocols") or []
            if rule.get("enabled") is False: continue
            # A rule that takes only HTTPS is fine whether or not it is on.
            if "Http" not in accepted:
                if unknown_in(hidden.get("accepted_protocols")) or None in accepted:
                    notes = untold("what its routing rules accept")[1]
                continue
            redirect = first(rule.get("redirect_configuration"))
            if redirect.get("redirect_protocol") == "HttpsOnly": continue
            if unknown_in(hidden.get("enabled")) or unknown_in(hidden.get("redirect_configuration")):
                notes = untold("whether it serves plain HTTP")[1]
                continue
            return [PLAIN], []
        return [], notes

    def forwarding(self, r, values):
        # Empty is a Private Service Connect endpoint; ESP and AH are IPsec.
        if values.get("load_balancing_scheme") == "" or values.get("ip_protocol") in ("ESP", "AH"): return [], []
        target = values.get("target")
        known = isinstance(target, str) and target
        if known and "/targetVpnGateways/" in target: return [], []
        if (known or self.hidden(r, "target") and self.wrote(r, "target")):
            if self.named(r, "target", PROXIES) or self.named(r, "target", ("google_compute_vpn_gateway",)):
                return [], []
            if known and any(f"/target{p}Proxies/" in target for p in ("Http", "Https", "Ssl")):
                return [], ["the proxy it leads to is not in the plan, so what it accepts is not judged"]
            written = self.configuration.get(unindexed(r["address"]), ("", "", {}))[2].get("target", [])
            if not known and any(x.startswith(("local.", "var.", "module.")) for x in written):
                return untold("what it leads to")
        return [], [f"it {PASSES}"]

    def redirects(self, r, argument):
        """Whether all the actions send the client to HTTPS; None when that is not known."""
        actions = (r.get("values") or {}).get(argument) or []
        mask = (self.unknown.get(r["address"]) or {}).get(argument)
        if mask is True: return None
        results = []
        for i, action in enumerate(actions):
            hidden = mask[i] if isinstance(mask, list) and i < len(mask) else {}
            to = first(action.get("redirect"))
            if unknown_in(hidden.get("type")) or unknown_in(first(hidden.get("redirect")).get("protocol")):
                results.append(None)
            else: results.append(action.get("type") == "redirect" and to.get("protocol") == "HTTPS")
        return False if False in results else None if None in results or not results else True

    def plain_listener(self, r, values):
        default = self.redirects(r, "default_action")
        if default is None: return untold("whether it only redirects to HTTPS")
        if not default: return [PLAIN], []
        faults, notes = [], []
        for rule in self.managed:
            if rule["type"] not in LISTENER_RULES or self.redirects(rule, "action"): continue
            on = self.named(rule, "listener_arn", LISTENERS)
            if on == [r["address"]] and self.redirects(rule, "action") is False:
                faults.append(f"{rule['address']} serves plain HTTP on it")
            elif on is None or r["address"] in on:
                notes.append(f"whether {rule['address']} serves plain HTTP on it cannot be told from the plan")
        return faults, notes

    def classic(self, r, values):
        if self.hidden(r, "listener"): return untold("which protocols it takes")
        protocols = {str(x.get("lb_protocol", "")).lower() for x in values.get("listener") or []}
        faults = [PLAIN] if "http" in protocols else []
        notes = []
        if protocols & {"https", "ssl"}:
            notes.append("which TLS versions a Classic Load Balancer accepts is set by a policy that is not read")
        if "tcp" in protocols:
            notes.append("a TCP listener passes traffic through: whether it is encrypted cannot be told")
        return faults, notes

    def api_domain(self, r, values):
        policy = values.get("security_policy")
        if self.hidden(r, "security_policy") and self.wrote(r, "security_policy"): return untold("which TLS policy it has")
        # Unwritten, a domain name takes TLS 1.2 (an API's own default endpoint does not).
        if not policy or API_DOMAIN.match(policy): return [], []
        return [f"its security policy '{policy}' accepts versions below 1.2"], []

    def cloudfront(self, r, values):
        faults, notes = [], []
        caches = [*(values.get("default_cache_behavior") or []), *(values.get("ordered_cache_behavior") or [])]
        mask = self.unknown.get(r["address"]) or {}
        hidden = lambda block, name: mask.get(block) is True or any(
            unknown_in(x.get(name)) for x in mask.get(block) or [] if isinstance(x, dict))
        if any(c.get("viewer_protocol_policy") == "allow-all" for c in caches): faults.append(PLAIN)
        elif any(hidden(b, "viewer_protocol_policy") for b in ("default_cache_behavior", "ordered_cache_behavior")):
            notes.append("whether it serves plain HTTP cannot be told from the plan")
        certificate = first(values.get("viewer_certificate"))
        minimum = certificate.get("minimum_protocol_version")
        if certificate.get("cloudfront_default_certificate"):
            faults.append("its default certificate accepts TLS 1.0; use a certificate of your own")
        elif hidden("viewer_certificate", "cloudfront_default_certificate") or (
                hidden("viewer_certificate", "minimum_protocol_version")):
            notes.append("which TLS versions it accepts cannot be told from the plan")
        elif not CLOUDFRONT.match(minimum or ""):
            faults.append(f"its lowest TLS version is '{minimum}'" if minimum else
                          "it sets no minimum_protocol_version, and the default accepts TLS 1.0")
        return faults, notes

    def gateway(self, r, values):
        mask = self.unknown.get(r["address"]) or {}
        blocks = ("http_listener", "request_routing_rule", "redirect_configuration", "url_path_map", "listener")
        if any(mask.get(name) is True for name in blocks): return untold("what its listeners do")
        every = lambda name: {x.get("name"): x for x in values.get(name) or []}
        listeners, redirections = every("http_listener"), every("redirect_configuration")
        maps, profiles = every("url_path_map"), every("ssl_profile")

        def to_https(name):
            to = redirections.get(name) or {}
            target = listeners.get(to.get("target_listener_name")) or {}
            return target.get("protocol") == "Https" or str(to.get("target_url") or "").lower().startswith("https://")

        def only_redirects(rule):
            used = maps.get(rule.get("url_path_map_name"))
            if not used: return to_https(rule.get("redirect_configuration_name"))
            return all(map(to_https, [used.get("default_redirect_configuration_name"),
                                      *(p.get("redirect_configuration_name") for p in used.get("path_rule") or [])]))

        faults, notes, old = [], [], []
        # Not the whole mask: a new gateway's computed ids are always unknown.
        parts = [x for block in blocks for x in mask.get(block) or [] if isinstance(x, dict)]
        parts += [p for x in parts if isinstance(x.get("path_rule"), list) for p in x["path_rule"] if isinstance(p, dict)]
        murky = any(x.get("path_rule") is True or any(unknown_in(x.get(f)) for f in GATEWAY_FIELDS) for x in parts)
        if murky: notes = untold("what its listeners do")[1]
        for listener in [] if murky else values.get("http_listener") or []:
            name = listener.get("name")
            if listener.get("protocol") != "Http": continue
            rules = [x for x in values.get("request_routing_rule") or [] if x.get("http_listener_name") == name]
            if not rules or not all(map(only_redirects, rules)): faults.append(f"listener '{name}' serves plain HTTP")
        backends, used = every("backend_http_settings"), []
        settings = mask.get("backend_http_settings")
        chosen = [x for x in parts if any(unknown_in(x.get(f)) for f in BACKEND_FIELDS)]
        if settings is True or chosen or any(unknown_in(x.get("protocol")) for x in settings or [] if isinstance(x, dict)):
            notes = [*notes, *untold("what it forwards to")[1]]
        for rule in [] if murky else values.get("request_routing_rule") or []:
            paths = maps.get(rule.get("url_path_map_name")) or {}
            used += [rule.get("backend_http_settings_name"), paths.get("default_backend_http_settings_name"),
                     *(p.get("backend_http_settings_name") for p in paths.get("path_rule") or [])]
        faults += [f"it forwards over plain HTTP (backend_http_settings '{name}')" for name in dict.fromkeys(used)
                   if (backends.get(name) or {}).get("protocol") == "Http"]
        # A `listener` block takes TCP or TLS, which is not HTTP.
        others = values.get("listener") or []
        if any(x.get("protocol") == "Tcp" for x in others): notes = [*notes, f"a TCP listener {PASSES}"]
        secure = [x for x in values.get("http_listener") or [] if x.get("protocol") == "Https"]
        secure += [x for x in others if x.get("protocol") == "Tls"]
        policies = []
        for listener in secure:
            profile = profiles.get(listener.get("ssl_profile_name")) or {}
            policies += profile.get("ssl_policy") or values.get("ssl_policy") or []
        for policy in policies:
            old += [v for v in (policy.get("policy_name"),) if v in OLD_GATEWAY_POLICIES]
            old += [v for v in (policy.get("min_protocol_version"),) if v in OLD_VERSIONS]
            # A policy that only names what it turns off leaves every other version on.
            disabled = policy.get("disabled_protocols")
            if disabled and None not in disabled and not (policy.get("policy_name") or policy.get("min_protocol_version")):
                old += [v for v in OLD_VERSIONS if v not in disabled]
        faults += [f"its TLS policy '{v}' accepts versions below 1.2" for v in dict.fromkeys(old)]
        if secure and any(unknown_in(mask.get(name)) for name in ("ssl_policy", "ssl_profile")) and not old:
            if self.wrote(r, "ssl_policy") or self.wrote(r, "ssl_profile"):
                notes.append("which TLS policy it has cannot be told from the plan")
        return faults, notes

    def http_proxy(self, r):
        maps = self.named(r, "url_map", URL_MAPS)
        results = {self.redirecting(x) for x in maps or []}
        if results == {True}: return [], []
        if results == {False}: return [f"{PLAIN}: its URL map does not only redirect to HTTPS"], []
        return untold("whether its URL map only redirects to HTTPS")

    def redirecting(self, address):
        """Whether a URL map sends everything to HTTPS; None when that is not known."""
        values, mask = self.of[address].get("values") or {}, self.unknown.get(address) or {}
        if values.get("default_service") or values.get("default_route_action"): return False

        def one(blocks, hidden):
            if hidden is True or unknown_in(first(hidden).get("https_redirect")): return None
            return first(blocks).get("https_redirect") is True

        def every(results):
            return False if False in results else None if None in results else True

        def of(hidden, i):
            return hidden if hidden is True else hidden[i] if isinstance(hidden, list) and i < len(hidden) else {}

        if mask.get("path_matcher") is True: return None
        results = [one(values.get("default_url_redirect"), mask.get("default_url_redirect"))]
        for i, matcher in enumerate(values.get("path_matcher") or []):
            hidden = of(mask.get("path_matcher"), i)
            results.append(one(matcher.get("default_url_redirect"), hidden.get("default_url_redirect")))
            for name in ("path_rule", "route_rules"):
                for j, rule in enumerate(matcher.get(name) or []):
                    results.append(one(rule.get("url_redirect"), of(hidden.get(name), j).get("url_redirect")))
        return every(results)

    def tls_proxy(self, r, values):
        if not self.wrote(r, "ssl_policy") or not values.get("ssl_policy") and not self.hidden(r, "ssl_policy"):
            return ["it has no SSL policy, and the default accepts TLS 1.0"], []
        found = self.named(r, "ssl_policy", SSL_POLICIES)
        minimums = {None if self.hidden(self.of[a], "min_tls_version")
                    else (self.of[a].get("values") or {}).get("min_tls_version") or "TLS_1_0" for a in found or []}
        if minimums and minimums <= {"TLS_1_2", "TLS_1_3"}: return [], []
        if minimums and minimums <= {"TLS_1_0", "TLS_1_1"}:
            return [f"its SSL policy accepts {min(minimums)}"], []
        return untold("which TLS versions its SSL policy accepts")
