//! `tools/fronts.py`: what faces clients. Load balancers, gateways and CDNs take no plain HTTP
//! and nothing below TLS 1.2. A default that accepts TLS 1.0 fails like a written one. A value
//! the plan knows is what counts, written or not.

use crate::py::{self, truthy};
use crate::terraform::refs::{Configuration, arguments, traced, unindexed};
use crate::terraform::tied::referred;
use crate::terraform::{Plan, items, mark, object};
use fancy_regex::Regex;
use indexmap::IndexMap;
use serde_json::{Value, json};
use std::collections::{HashMap, HashSet};
use std::sync::LazyLock;

/// (faults, notes).
pub type Told = Result<(Vec<String>, Vec<String>), String>;

const PLAIN: &str = "it serves plain HTTP";
const PASSES: &str = "passes traffic through: whether it is encrypted cannot be told";
const OLD_GATEWAY_POLICIES: [&str; 2] = ["AppGwSslPolicy20150501", "AppGwSslPolicy20170401"];
const OLD_VERSIONS: [&str; 2] = ["TLSv1_0", "TLSv1_1"];
/// What says where a gateway's listeners lead.
const GATEWAY_FIELDS: [&str; 8] = [
    "name",
    "protocol",
    "http_listener_name",
    "redirect_configuration_name",
    "url_path_map_name",
    "target_url",
    "target_listener_name",
    "default_redirect_configuration_name",
];
const BACKEND_FIELDS: [&str; 2] = [
    "backend_http_settings_name",
    "default_backend_http_settings_name",
];
const LISTENERS: [&str; 2] = ["aws_lb_listener", "aws_alb_listener"];
const LISTENER_RULES: [&str; 2] = ["aws_lb_listener_rule", "aws_alb_listener_rule"];
const URL_MAPS: [&str; 2] = ["google_compute_url_map", "google_compute_region_url_map"];
const SSL_POLICIES: [&str; 2] = [
    "google_compute_ssl_policy",
    "google_compute_region_ssl_policy",
];
const FORWARDING: [&str; 2] = [
    "google_compute_forwarding_rule",
    "google_compute_global_forwarding_rule",
];
/// The proxies that are judged themselves, so a rule leading to one needs no word.
const PROXIES: [&str; 6] = [
    "google_compute_target_http_proxy",
    "google_compute_target_https_proxy",
    "google_compute_target_ssl_proxy",
    "google_compute_region_target_http_proxy",
    "google_compute_region_target_https_proxy",
    "google_compute_region_target_ssl_proxy",
];

/// What is held in a resource of its own, and so judged with the part that names what it hangs
/// off: the argument that names it, and the types it can name.
pub fn hangs_off(kind: &str) -> Option<(&'static str, &'static [&'static str])> {
    Some(match kind {
        "aws_lb_listener" | "aws_alb_listener" => ("load_balancer_arn", &["aws_lb", "aws_alb"]),
        "azurerm_cdn_frontdoor_route" => (
            "cdn_frontdoor_endpoint_id",
            &["azurerm_cdn_frontdoor_endpoint"],
        ),
        "azurerm_lb_rule" => ("loadbalancer_id", &["azurerm_lb"]),
        "azurerm_api_management_api" => ("api_management_name", &["azurerm_api_management"]),
        _ => return None,
    })
}

fn regex(pattern: &str) -> Regex {
    Regex::new(pattern).expect("a pattern of ours")
}

/// Predefined AWS load balancer policies whose lowest version is TLS 1.2 or 1.3.
static ELB: LazyLock<Regex> =
    LazyLock::new(|| regex(r"^ELBSecurityPolicy-(TLS13-1-[23]|TLS-1-2|FS-1-2)-"));
static API_DOMAIN: LazyLock<Regex> =
    LazyLock::new(|| regex(r"^(?:TLS_1_2(?=\n?\z)|SecurityPolicy_TLS1[23]_)"));
static CLOUDFRONT: LazyLock<Regex> = LazyLock::new(|| regex(r"^TLSv1\.[23](_\d{4})?(?=\n?\z)"));
static PROXY_PATH: LazyLock<Regex> = LazyLock::new(|| regex(r"/target(Http|Https|Ssl)Proxies/"));

fn matched(pattern: &Regex, value: &Value) -> Result<bool, String> {
    let text = value.as_str().ok_or("a TLS policy's name must be text")?;
    pattern.is_match(text).map_err(|e| e.to_string())
}

const NOTHING: &Value = &Value::Null;

/// The one block of a list of blocks, or nothing.
fn first(value: &Value) -> &Value {
    value.get(0).filter(|v| v.is_object()).unwrap_or(NOTHING)
}

fn unknown_in(mask: &Value) -> bool {
    match mask {
        Value::Object(map) => map.values().any(unknown_in),
        Value::Array(items) => items.iter().any(unknown_in),
        other => *other == Value::Bool(true),
    }
}

/// Python cannot look a map or a list up by itself, so neither is read as a name.
fn named_by(value: &Value) -> Result<&Value, String> {
    if value.is_object() || value.is_array() {
        return Err("a name in the plan must not be a map or a list".into());
    }
    Ok(value)
}

/// Python's `item in value`.
fn has(value: &Value, item: &str) -> bool {
    match value {
        Value::Array(items) => items.iter().any(|v| v == item),
        Value::String(text) => text.contains(item),
        Value::Object(map) => map.contains_key(item),
        _ => false,
    }
}

fn blocks<'a>(value: &'a Value, name: &str) -> Result<&'a [Value], String> {
    let found = items(&value[name], &format!("\"{name}\""))?;
    for block in found {
        object(block, &format!("a \"{name}\" block"))?;
    }
    Ok(found)
}

fn plain() -> Told {
    Ok((vec![PLAIN.into()], Vec::new()))
}

fn fine() -> Told {
    Ok((Vec::new(), Vec::new()))
}

fn untold(what: &str) -> Told {
    Ok((
        Vec::new(),
        vec![format!("{what} cannot be told from the plan")],
    ))
}

fn fault(text: String) -> Told {
    Ok((vec![text], Vec::new()))
}

fn note(text: String) -> Told {
    Ok((Vec::new(), vec![text]))
}

fn kind_of(r: &Value) -> &str {
    r["type"].as_str().unwrap_or_default()
}

fn address_of(r: &Value) -> &str {
    r["address"].as_str().unwrap_or_default()
}

pub struct Fronts<'a> {
    managed: &'a [&'a Value],
    unknown: &'a HashMap<&'a str, &'a Value>,
    written: &'a HashMap<String, HashSet<String>>,
    configuration: Configuration,
    of: IndexMap<&'a str, &'a Value>,
}

impl<'a> Fronts<'a> {
    pub fn new(
        managed: &'a [&'a Value],
        plan: &'a Plan,
        unknown: &'a HashMap<&'a str, &'a Value>,
        written: &'a HashMap<String, HashSet<String>>,
    ) -> Result<Fronts<'a>, String> {
        let configuration = if truthy(plan.configuration()) {
            traced(plan, &arguments(plan, &[], &[])?, None)?.0
        } else {
            Configuration::new()
        };
        Ok(Fronts {
            managed,
            unknown,
            written,
            configuration,
            of: managed.iter().map(|r| (address_of(r), *r)).collect(),
        })
    }

    /// Whether the configuration sets it; true without one, as then only the value can say.
    fn wrote(&self, r: &Value, argument: &str) -> bool {
        self.configuration.is_empty()
            || self
                .written
                .get(&unindexed(address_of(r)))
                .is_some_and(|w| w.contains(argument))
    }

    fn mask(&self, r: &Value) -> &'a Value {
        self.unknown.get(address_of(r)).copied().unwrap_or(NOTHING)
    }

    fn hidden(&self, r: &Value, argument: &str) -> bool {
        unknown_in(&self.mask(r)[argument])
    }

    fn refs(&self, r: &Value, argument: &str) -> &[String] {
        self.configuration
            .get(&unindexed(address_of(r)))
            .and_then(|e| e.named.get(argument))
            .map_or(&[], Vec::as_slice)
    }

    /// The resources of these kinds the argument names: empty when it is one outside the plan,
    /// `None` when which cannot be told. A known value says which, whatever else its expression
    /// mentions.
    fn named(&self, r: &Value, argument: &str, kinds: &[&str]) -> Option<Vec<&'a str>> {
        let value = &r["values"][argument];
        let some = self.of.iter().filter(|(_, x)| kinds.contains(&kind_of(x)));
        if let Some(value) = value.as_str()
            && !value.is_empty()
            && !self.hidden(r, argument)
        {
            let mut keys = vec!["id", "arn", "self_link"];
            if !value.contains('/') {
                keys.push("name");
            }
            return Some(
                some.filter(|(_, x)| keys.iter().any(|k| x["values"][k] == value))
                    .map(|(a, _)| *a)
                    .collect(),
            );
        }
        // A local can stand for one of these as well as what is named beside it.
        if self
            .refs(r, argument)
            .iter()
            .any(|x| x.starts_with("local."))
        {
            return None;
        }
        let some: Vec<&'a str> = some.map(|(a, _)| *a).collect();
        referred(&self.configuration, &some, address_of(r), argument, kinds)
            .filter(|found| !found.is_empty())
    }

    /// The resources that are part of these: what hangs off them, and the proxies their
    /// forwarding rules point at. One whose owner cannot be told counts for every part of the
    /// owner's type.
    pub fn under(&self, mine: &[&Value]) -> Result<Vec<&'a Value>, String> {
        let addresses: HashSet<&str> = mine.iter().map(|r| address_of(r)).collect();
        let kinds: HashSet<&str> = mine.iter().map(|r| kind_of(r)).collect();
        let mut found: IndexMap<&str, &'a Value> = IndexMap::new();
        for &r in self.managed {
            let Some((argument, owners)) = hangs_off(kind_of(r)) else {
                continue;
            };
            if !owners.iter().any(|o| kinds.contains(o)) {
                continue;
            }
            let named = self.named(r, argument, owners);
            // One looked up as data already exists, so it is none of the plan's own.
            let refs = self.refs(r, argument);
            if named.is_none() && !refs.is_empty() && refs.iter().all(|x| x.starts_with("data.")) {
                continue;
            }
            if named.is_none_or(|n| n.iter().any(|a| addresses.contains(a))) {
                found.insert(address_of(r), r);
            }
        }
        for &rule in mine {
            if !FORWARDING.contains(&kind_of(rule)) || !self.may_lead_to_a_proxy(rule) {
                continue;
            }
            let named = self.named(rule, "target", &PROXIES);
            for &x in self.managed {
                if PROXIES.contains(&kind_of(x))
                    && named.as_ref().is_none_or(|n| n.contains(&address_of(x)))
                {
                    found.insert(address_of(x), x);
                }
            }
        }
        Ok(found.into_values().collect())
    }

    /// Whether a forwarding rule's target can be an HTTP, HTTPS or SSL proxy.
    fn may_lead_to_a_proxy(&self, rule: &Value) -> bool {
        if let Some(target) = rule["values"]["target"].as_str()
            && !target.is_empty()
        {
            return !target.contains("/target") || PROXY_PATH.is_match(target).unwrap_or(true);
        }
        if !(self.hidden(rule, "target") && self.wrote(rule, "target")) {
            return false;
        }
        let kinds: HashSet<&str> = self
            .refs(rule, "target")
            .iter()
            .filter(|x| x.starts_with("google_"))
            .filter_map(|x| x.split('.').next())
            .collect();
        kinds.is_empty() || kinds.iter().any(|k| PROXIES.contains(k))
    }

    pub fn judge(&self, r: &Value) -> Told {
        let (values, kind) = (&r["values"], kind_of(r));
        if LISTENERS.contains(&kind) {
            return self.listener(r, values);
        }
        match kind {
            "aws_elb" => self.classic(r, values),
            "aws_api_gateway_domain_name" => self.api_domain(r, values),
            "aws_cloudfront_distribution" => self.cloudfront(r, values),
            "azurerm_application_gateway" => self.gateway(r, values),
            "azurerm_cdn_frontdoor_route" => {
                if self.hidden(r, "supported_protocols") || self.hidden(r, "https_redirect_enabled")
                {
                    return untold("whether it serves plain HTTP");
                }
                let supported = &values["supported_protocols"];
                if supported.is_number() && truthy(supported) || *supported == Value::Bool(true) {
                    return Err("\"supported_protocols\" of the plan is not a list".into());
                }
                if has(supported, "Http") && values["https_redirect_enabled"] == Value::Bool(false)
                {
                    plain()
                } else {
                    fine()
                }
            }
            "azurerm_api_management_api" => {
                // Unwritten, Azure takes HTTPS only.
                if self.hidden(r, "protocols") && self.wrote(r, "protocols") {
                    return untold("which protocols it takes");
                }
                let protocols = &values["protocols"];
                for protocol in protocols.as_array().into_iter().flatten() {
                    named_by(protocol)?;
                }
                if truthy(protocols) && (protocols.is_number() || protocols.is_boolean()) {
                    return Err("\"protocols\" of the plan is not a list".into());
                }
                // Python makes a set of them, so a text is its letters.
                if !protocols.is_string() && (has(protocols, "http") || has(protocols, "ws")) {
                    plain()
                } else {
                    fine()
                }
            }
            "azurerm_cdn_endpoint" => self.cdn(r, values),
            "azurerm_frontdoor" => self.front_door(r, values),
            "azurerm_lb_rule" => note(format!("a load balancer rule {PASSES}")),
            _ if FORWARDING.contains(&kind) => self.forwarding(r, values),
            _ if kind.ends_with("target_http_proxy") => self.http_proxy(r),
            _ if kind.starts_with("google_compute_") && kind.ends_with("_proxy") => {
                self.tls_proxy(r, values)
            }
            _ => fine(),
        }
    }

    fn listener(&self, r: &Value, values: &Value) -> Told {
        let protocol = &values["protocol"];
        if self.hidden(r, "protocol") || !truthy(protocol) {
            return untold("which protocol it takes");
        }
        match protocol.as_str() {
            Some("GENEVE" | "QUIC") => return fine(),
            Some(protocol @ ("TCP" | "UDP" | "TCP_UDP" | "TCP_QUIC")) => {
                return note(format!("a {protocol} listener {PASSES}"));
            }
            Some("HTTP") => return self.plain_listener(r),
            _ => {}
        }
        let policy = &values["ssl_policy"];
        if !truthy(policy) && !(self.wrote(r, "ssl_policy") && self.hidden(r, "ssl_policy")) {
            return fault("it sets no ssl_policy, and the default accepts TLS 1.0".into());
        }
        if !policy.is_string() || self.hidden(r, "ssl_policy") {
            return untold("which TLS policy it has");
        }
        if matched(&ELB, policy)? {
            return fine();
        }
        let policy = py::string(policy);
        fault(format!(
            "its TLS policy '{policy}' accepts versions below 1.2"
        ))
    }

    fn cdn(&self, r: &Value, values: &Value) -> Told {
        if self.hidden(r, "is_http_allowed") && self.wrote(r, "is_http_allowed") {
            return untold("whether it serves plain HTTP");
        }
        if values["is_http_allowed"] == Value::Bool(false) {
            return fine();
        }
        let mask = self.mask(r);
        // (rule, what it redirects to, or `None` when that is not known) for each rule.
        let rules = |name: &str| -> Result<Vec<(&Value, Option<&Value>)>, String> {
            let marks = &mask[name];
            blocks(values, name)?
                .iter()
                .enumerate()
                .map(|(i, rule)| {
                    let hidden = mark(marks, i)?;
                    let murky = unknown_in(&first(&hidden["url_redirect_action"])["protocol"]);
                    let to = &first(&rule["url_redirect_action"])["protocol"];
                    Ok((rule, (!murky && !to.is_null()).then_some(to)))
                })
                .collect()
        };
        if ["global_delivery_rule", "delivery_rule"]
            .iter()
            .any(|name| mask[*name] == Value::Bool(true))
        {
            return untold("whether its rules send HTTP to HTTPS");
        }
        let https = |to: &Option<&Value>| to.is_some_and(|to| to == "Https");
        let everything = rules("global_delivery_rule")?;
        if everything.iter().any(|(_, to)| https(to)) {
            return fine();
        }
        let chosen = rules("delivery_rule")?;
        if everything.iter().chain(&chosen).any(|(_, to)| to.is_none()) {
            return untold("whether its rules send HTTP to HTTPS");
        }
        // Whether the rule's one condition is that the request came over HTTP.
        let all_plain_http = |rule: &Value| {
            let conditions: Vec<(&String, &Value)> = rule
                .as_object()
                .into_iter()
                .flatten()
                .filter(|(name, block)| name.ends_with("_condition") && truthy(block))
                .collect();
            let [(name, block)] = conditions.as_slice() else {
                return false;
            };
            let scheme = first(block);
            *name == "request_scheme_condition"
                && scheme.get("operator").is_none_or(|o| o == "Equal")
                && scheme["match_values"] == json!(["HTTP"])
                && !truthy(&scheme["negate_condition"])
        };
        if chosen
            .iter()
            .any(|(rule, to)| https(to) && all_plain_http(rule))
        {
            return fine();
        }
        // Any other delivery rule redirects what meets its condition, which is not followed.
        if chosen.iter().any(|(_, to)| https(to)) {
            return note("whether a delivery rule redirects all plain HTTP cannot be told".into());
        }
        plain()
    }

    fn front_door(&self, r: &Value, values: &Value) -> Told {
        if values["load_balancer_enabled"] == Value::Bool(false) {
            return fine();
        }
        let marks = &self.mask(r)["routing_rule"];
        if *marks == Value::Bool(true) {
            return untold("what its routing rules accept");
        }
        let mut notes = Vec::new();
        for (i, rule) in blocks(values, "routing_rule")?.iter().enumerate() {
            let hidden = mark(marks, i)?;
            let accepted = &rule["accepted_protocols"];
            if truthy(accepted) && !accepted.is_array() {
                return Err("\"accepted_protocols\" of the plan is not a list".into());
            }
            if rule["enabled"] == Value::Bool(false) {
                continue;
            }
            // A rule that takes only HTTPS is fine whether or not it is on.
            if !has(accepted, "Http") {
                let null = accepted.as_array().is_some_and(|a| a.contains(NOTHING));
                if unknown_in(&hidden["accepted_protocols"]) || null {
                    notes = untold("what its routing rules accept")?.1;
                }
                continue;
            }
            let redirect = first(&rule["redirect_configuration"]);
            if redirect["redirect_protocol"] == "HttpsOnly" {
                continue;
            }
            if unknown_in(&hidden["enabled"]) || unknown_in(&hidden["redirect_configuration"]) {
                notes = untold("whether it serves plain HTTP")?.1;
                continue;
            }
            return plain();
        }
        Ok((Vec::new(), notes))
    }

    fn forwarding(&self, r: &Value, values: &Value) -> Told {
        // Empty is a Private Service Connect endpoint; ESP and AH are IPsec.
        if values["load_balancing_scheme"] == ""
            || values["ip_protocol"] == "ESP"
            || values["ip_protocol"] == "AH"
        {
            return fine();
        }
        let known = values["target"].as_str().filter(|t| !t.is_empty());
        if known.is_some_and(|t| t.contains("/targetVpnGateways/")) {
            return fine();
        }
        if known.is_some() || self.hidden(r, "target") && self.wrote(r, "target") {
            let led = |kinds: &[&str]| {
                self.named(r, "target", kinds)
                    .is_some_and(|n| !n.is_empty())
            };
            if led(&PROXIES) || led(&["google_compute_vpn_gateway"]) {
                return fine();
            }
            if known.is_some_and(|t| PROXY_PATH.is_match(t).unwrap_or(true)) {
                return note(
                    "the proxy it leads to is not in the plan, so what it accepts is not judged"
                        .into(),
                );
            }
            let written = self.refs(r, "target");
            if known.is_none()
                && written.iter().any(|x| {
                    ["local.", "var.", "module."]
                        .iter()
                        .any(|p| x.starts_with(p))
                })
            {
                return untold("what it leads to");
            }
        }
        note(format!("it {PASSES}"))
    }

    /// Whether all the actions send the client to HTTPS; `None` when that is not known.
    fn redirects(&self, r: &Value, argument: &str) -> Result<Option<bool>, String> {
        let mask = &self.mask(r)[argument];
        if *mask == Value::Bool(true) {
            return Ok(None);
        }
        let actions = blocks(&r["values"], argument)?;
        let mut results: Vec<Option<bool>> = Vec::new();
        for (i, action) in actions.iter().enumerate() {
            let hidden = mark(mask, i)?;
            let to = first(&action["redirect"]);
            let murky =
                unknown_in(&hidden["type"]) || unknown_in(&first(&hidden["redirect"])["protocol"]);
            results
                .push((!murky).then(|| action["type"] == "redirect" && to["protocol"] == "HTTPS"));
        }
        Ok(if results.contains(&Some(false)) {
            Some(false)
        } else if results.contains(&None) || results.is_empty() {
            None
        } else {
            Some(true)
        })
    }

    fn plain_listener(&self, r: &Value) -> Told {
        match self.redirects(r, "default_action")? {
            None => return untold("whether it only redirects to HTTPS"),
            Some(false) => return plain(),
            Some(true) => {}
        }
        let (mut faults, mut notes) = (Vec::new(), Vec::new());
        for &rule in self.managed {
            if !LISTENER_RULES.contains(&kind_of(rule))
                || self.redirects(rule, "action")? == Some(true)
            {
                continue;
            }
            let on = self.named(rule, "listener_arn", &LISTENERS);
            let here = address_of(r);
            let name = py::string(&rule["address"]);
            if on.as_deref() == Some(&[here]) && self.redirects(rule, "action")? == Some(false) {
                faults.push(format!("{name} serves plain HTTP on it"));
            } else if on.is_none_or(|on| on.contains(&here)) {
                notes.push(format!(
                    "whether {name} serves plain HTTP on it cannot be told from the plan"
                ));
            }
        }
        Ok((faults, notes))
    }

    fn classic(&self, r: &Value, values: &Value) -> Told {
        if self.hidden(r, "listener") {
            return untold("which protocols it takes");
        }
        let protocols: HashSet<String> = blocks(values, "listener")?
            .iter()
            .map(|x| {
                x.get("lb_protocol")
                    .map_or(String::new(), py::string)
                    .to_lowercase()
            })
            .collect();
        let mut faults = Vec::new();
        let mut notes = Vec::new();
        if protocols.contains("http") {
            faults.push(PLAIN.to_string());
        }
        if protocols.contains("https") || protocols.contains("ssl") {
            notes.push("which TLS versions a Classic Load Balancer accepts is set by a policy that is not read".to_string());
        }
        if protocols.contains("tcp") {
            notes.push(format!("a TCP listener {PASSES}"));
        }
        Ok((faults, notes))
    }

    fn api_domain(&self, r: &Value, values: &Value) -> Told {
        let policy = &values["security_policy"];
        if self.hidden(r, "security_policy") && self.wrote(r, "security_policy") {
            return untold("which TLS policy it has");
        }
        // Unwritten, a domain name takes TLS 1.2 (an API's own default endpoint does not).
        if !truthy(policy) || matched(&API_DOMAIN, policy)? {
            return fine();
        }
        let policy = py::string(policy);
        fault(format!(
            "its security policy '{policy}' accepts versions below 1.2"
        ))
    }

    fn cloudfront(&self, r: &Value, values: &Value) -> Told {
        let (mut faults, mut notes) = (Vec::new(), Vec::new());
        let behaviors = ["default_cache_behavior", "ordered_cache_behavior"];
        let mut allow_all = false;
        for name in behaviors {
            for cache in blocks(values, name)? {
                allow_all |= cache["viewer_protocol_policy"] == "allow-all";
            }
        }
        let mask = self.mask(r);
        let hidden = |block: &str, name: &str| {
            mask[block] == Value::Bool(true)
                || mask[block]
                    .as_array()
                    .is_some_and(|x| x.iter().any(|x| unknown_in(&x[name])))
        };
        if allow_all {
            faults.push(PLAIN.to_string());
        } else if behaviors
            .iter()
            .any(|b| hidden(b, "viewer_protocol_policy"))
        {
            notes.push("whether it serves plain HTTP cannot be told from the plan".to_string());
        }
        let certificate = first(&values["viewer_certificate"]);
        let minimum = &certificate["minimum_protocol_version"];
        let empty = json!("");
        if truthy(&certificate["cloudfront_default_certificate"]) {
            faults.push(
                "its default certificate accepts TLS 1.0; use a certificate of your own".into(),
            );
        } else if hidden("viewer_certificate", "cloudfront_default_certificate")
            || hidden("viewer_certificate", "minimum_protocol_version")
        {
            notes.push("which TLS versions it accepts cannot be told from the plan".into());
        } else if !matched(&CLOUDFRONT, if truthy(minimum) { minimum } else { &empty })? {
            faults.push(if truthy(minimum) {
                format!("its lowest TLS version is '{}'", py::string(minimum))
            } else {
                "it sets no minimum_protocol_version, and the default accepts TLS 1.0".into()
            });
        }
        Ok((faults, notes))
    }

    fn gateway(&self, r: &Value, values: &Value) -> Told {
        let mask = self.mask(r);
        let held = [
            "http_listener",
            "request_routing_rule",
            "redirect_configuration",
            "url_path_map",
            "listener",
        ];
        if held.iter().any(|name| mask[*name] == Value::Bool(true)) {
            return untold("what its listeners do");
        }
        // The last block of a name is the one it stands for.
        let every = |name: &str| -> Result<Vec<&Value>, String> {
            let found = blocks(values, name)?;
            for block in found {
                named_by(&block["name"])?;
            }
            Ok(found.iter().rev().collect())
        };
        fn get<'v>(all: &[&'v Value], name: &Value) -> Result<&'v Value, String> {
            named_by(name)?;
            Ok(all
                .iter()
                .find(|x| py::equal(&x["name"], name))
                .copied()
                .unwrap_or(NOTHING))
        }
        let listeners = every("http_listener")?;
        let redirections = every("redirect_configuration")?;
        let maps = every("url_path_map")?;
        let profiles = every("ssl_profile")?;
        let to_https = |name: &Value| -> Result<bool, String> {
            let to = get(&redirections, name)?;
            let target = get(&listeners, &to["target_listener_name"])?;
            let url = &to["target_url"];
            Ok(target["protocol"] == "Https"
                || truthy(url) && py::string(url).to_lowercase().starts_with("https://"))
        };
        let only_redirects = |rule: &Value| -> Result<bool, String> {
            let used = get(&maps, &rule["url_path_map_name"])?;
            if !truthy(used) {
                return to_https(&rule["redirect_configuration_name"]);
            }
            if !to_https(&used["default_redirect_configuration_name"])? {
                return Ok(false);
            }
            for p in blocks(used, "path_rule")? {
                if !to_https(&p["redirect_configuration_name"])? {
                    return Ok(false);
                }
            }
            Ok(true)
        };
        let (mut faults, mut notes, mut old) = (Vec::new(), Vec::new(), Vec::new());
        // Not the whole mask: a new gateway's computed ids are always unknown.
        let mut parts: Vec<&Value> = held
            .iter()
            .filter_map(|block| mask[*block].as_array())
            .flatten()
            .filter(|x| x.is_object())
            .collect();
        let paths: Vec<&Value> = parts
            .iter()
            .filter_map(|x| x["path_rule"].as_array())
            .flatten()
            .filter(|p| p.is_object())
            .collect();
        parts.extend(paths);
        let murky = parts.iter().any(|x| {
            x["path_rule"] == Value::Bool(true) || GATEWAY_FIELDS.iter().any(|f| unknown_in(&x[*f]))
        });
        if murky {
            notes = untold("what its listeners do")?.1;
        }
        let none: &[Value] = &[];
        let http = if murky {
            none
        } else {
            blocks(values, "http_listener")?
        };
        let rules = blocks(values, "request_routing_rule")?;
        for listener in http {
            let name = &listener["name"];
            if listener["protocol"] != "Http" {
                continue;
            }
            let mut any = false;
            let mut all = true;
            for rule in rules {
                if py::equal(&rule["http_listener_name"], name) {
                    any = true;
                    all = all && only_redirects(rule)?;
                }
            }
            if !any || !all {
                faults.push(format!("listener '{}' serves plain HTTP", py::string(name)));
            }
        }
        let backends = every("backend_http_settings")?;
        let mut used: Vec<&Value> = Vec::new();
        let settings = &mask["backend_http_settings"];
        let chosen = parts
            .iter()
            .any(|x| BACKEND_FIELDS.iter().any(|f| unknown_in(&x[*f])));
        let hidden_protocol = settings
            .as_array()
            .is_some_and(|s| s.iter().any(|x| unknown_in(&x["protocol"])));
        if *settings == Value::Bool(true) || chosen || hidden_protocol {
            notes.extend(untold("what it forwards to")?.1);
        }
        for rule in if murky { none } else { rules } {
            let paths = get(&maps, &rule["url_path_map_name"])?;
            used.push(&rule["backend_http_settings_name"]);
            used.push(&paths["default_backend_http_settings_name"]);
            used.extend(
                blocks(paths, "path_rule")?
                    .iter()
                    .map(|p| &p["backend_http_settings_name"]),
            );
        }
        let mut seen: Vec<&Value> = Vec::new();
        for name in used {
            named_by(name)?;
            if seen.iter().any(|s| py::equal(s, name)) {
                continue;
            }
            seen.push(name);
            if get(&backends, name)?["protocol"] == "Http" {
                faults.push(format!(
                    "it forwards over plain HTTP (backend_http_settings '{}')",
                    py::string(name)
                ));
            }
        }
        // A `listener` block takes TCP or TLS, which is not HTTP.
        let others = blocks(values, "listener")?;
        if others.iter().any(|x| x["protocol"] == "Tcp") {
            notes.push(format!("a TCP listener {PASSES}"));
        }
        let secure: Vec<&Value> = blocks(values, "http_listener")?
            .iter()
            .filter(|x| x["protocol"] == "Https")
            .chain(others.iter().filter(|x| x["protocol"] == "Tls"))
            .collect();
        for listener in &secure {
            let profile = get(&profiles, &listener["ssl_profile_name"])?;
            let from = if truthy(&profile["ssl_policy"]) {
                profile
            } else {
                values
            };
            for policy in blocks(from, "ssl_policy")? {
                for (field, old_ones) in [
                    ("policy_name", OLD_GATEWAY_POLICIES),
                    ("min_protocol_version", OLD_VERSIONS),
                ] {
                    let value = &policy[field];
                    if old_ones.iter().any(|o| value == o) {
                        old.push(py::string(value));
                    }
                }
                // A policy that only names what it turns off leaves every other version on.
                let disabled = &policy["disabled_protocols"];
                if truthy(disabled)
                    && !disabled.as_array().is_some_and(|d| d.contains(NOTHING))
                    && !(truthy(&policy["policy_name"]) || truthy(&policy["min_protocol_version"]))
                {
                    old.extend(
                        OLD_VERSIONS
                            .iter()
                            .filter(|v| !has(disabled, v))
                            .map(|v| v.to_string()),
                    );
                }
            }
        }
        let mut said = HashSet::new();
        faults.extend(
            old.iter()
                .filter(|v| said.insert(v.as_str()))
                .map(|v| format!("its TLS policy '{v}' accepts versions below 1.2")),
        );
        let murky_policy = ["ssl_policy", "ssl_profile"]
            .iter()
            .any(|name| unknown_in(&mask[*name]));
        if !secure.is_empty()
            && murky_policy
            && old.is_empty()
            && (self.wrote(r, "ssl_policy") || self.wrote(r, "ssl_profile"))
        {
            notes.push("which TLS policy it has cannot be told from the plan".into());
        }
        Ok((faults, notes))
    }

    fn http_proxy(&self, r: &Value) -> Told {
        let maps = self.named(r, "url_map", &URL_MAPS).unwrap_or_default();
        let results = maps
            .iter()
            .map(|a| self.redirecting(a))
            .collect::<Result<Vec<_>, _>>()?;
        match results.first() {
            Some(first) if results.iter().all(|r| r == first) => match first {
                Some(true) => fine(),
                Some(false) => fault(format!(
                    "{PLAIN}: its URL map does not only redirect to HTTPS"
                )),
                None => untold("whether its URL map only redirects to HTTPS"),
            },
            _ => untold("whether its URL map only redirects to HTTPS"),
        }
    }

    /// Whether a URL map sends everything to HTTPS; `None` when that is not known.
    fn redirecting(&self, address: &str) -> Result<Option<bool>, String> {
        let r = self.of.get(address).copied().unwrap_or(NOTHING);
        let values = &r["values"];
        let mask = self.mask(r);
        if truthy(&values["default_service"]) || truthy(&values["default_route_action"]) {
            return Ok(Some(false));
        }
        let one = |blocks: &Value, hidden: &Value| {
            if *hidden == Value::Bool(true) || unknown_in(&first(hidden)["https_redirect"]) {
                None
            } else {
                Some(first(blocks)["https_redirect"] == Value::Bool(true))
            }
        };
        if mask["path_matcher"] == Value::Bool(true) {
            return Ok(None);
        }
        let mut results = vec![one(
            &values["default_url_redirect"],
            &mask["default_url_redirect"],
        )];
        for (i, matcher) in blocks(values, "path_matcher")?.iter().enumerate() {
            let hidden = mark(&mask["path_matcher"], i)?;
            results.push(one(
                &matcher["default_url_redirect"],
                &hidden["default_url_redirect"],
            ));
            for name in ["path_rule", "route_rules"] {
                for (j, rule) in blocks(matcher, name)?.iter().enumerate() {
                    if hidden[name] == Value::Bool(true) {
                        return Err("\"after_unknown\" of the plan is not a map".into());
                    }
                    let marks = mark(&hidden[name], j)?;
                    results.push(one(&rule["url_redirect"], &marks["url_redirect"]));
                }
            }
        }
        Ok(if results.contains(&Some(false)) {
            Some(false)
        } else if results.contains(&None) {
            None
        } else {
            Some(true)
        })
    }

    fn tls_proxy(&self, r: &Value, values: &Value) -> Told {
        if !self.wrote(r, "ssl_policy")
            || !truthy(&values["ssl_policy"]) && !self.hidden(r, "ssl_policy")
        {
            return fault("it has no SSL policy, and the default accepts TLS 1.0".into());
        }
        let found = self
            .named(r, "ssl_policy", &SSL_POLICIES)
            .unwrap_or_default();
        let mut minimums: Vec<Option<String>> = Vec::new();
        for a in found {
            let policy = self.of.get(a).copied().unwrap_or(NOTHING);
            if self.hidden(policy, "min_tls_version") {
                minimums.push(None);
                continue;
            }
            let version = &policy["values"]["min_tls_version"];
            minimums.push(Some(if truthy(version) {
                py::string(named_by(version)?)
            } else {
                "TLS_1_0".into()
            }));
        }
        let only = |these: [&str; 2]| {
            !minimums.is_empty()
                && minimums
                    .iter()
                    .all(|m| m.as_deref().is_some_and(|m| these.contains(&m)))
        };
        if only(["TLS_1_2", "TLS_1_3"]) {
            return fine();
        }
        if only(["TLS_1_0", "TLS_1_1"])
            && let Some(Some(lowest)) = minimums.iter().min()
        {
            return fault(format!("its SSL policy accepts {lowest}"));
        }
        untold("which TLS versions its SSL policy accepts")
    }
}
