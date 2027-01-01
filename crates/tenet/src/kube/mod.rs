//! `tools/kube.py`: rendered Kubernetes manifests, the files and never a cluster. Only names,
//! labels and a few settings are kept; Secrets, ConfigMaps and environment values are not.

pub mod compare;
pub mod policy;
pub mod ports;

use crate::compose::{self, InputError, yaml_refused};
use crate::py::{self, files, truthy};
use crate::yaml11;
use serde_json::{Map, Value};
use std::cell::RefCell;
use std::collections::{BTreeMap, HashSet, VecDeque};
use std::ffi::OsStr;
use std::fmt;
use std::hash::{BuildHasher, RandomState};
use std::path::{Path, PathBuf};

const WORKLOADS: [&str; 8] = [
    "Deployment",
    "StatefulSet",
    "DaemonSet",
    "Job",
    "CronJob",
    "Pod",
    "ReplicaSet",
    "ReplicationController",
];
/// Routes of ingress controllers and meshes, which can expose a service and are not read.
const UNREAD_ROUTES: [&str; 5] = [
    "IngressRoute",
    "IngressRouteTCP",
    "IngressRouteUDP",
    "Route",
    "VirtualService",
];
/// Policies of network plugins and the cluster-wide kinds, which are not read.
const UNREAD_POLICIES: [&str; 6] = [
    "CiliumNetworkPolicy",
    "CiliumClusterwideNetworkPolicy",
    "GlobalNetworkPolicy",
    "AdminNetworkPolicy",
    "BaselineAdminNetworkPolicy",
    "ClusterNetworkPolicy",
];
const ROUTES: [&str; 5] = ["HTTPRoute", "GRPCRoute", "TLSRoute", "TCPRoute", "UDPRoute"];
/// These carry a port as it is.
const RAW_ROUTES: [&str; 3] = ["TLSRoute", "TCPRoute", "UDPRoute"];
const KUSTOMIZE: [&str; 3] = ["kustomization.yaml", "kustomization.yml", "Kustomization"];
/// Host folders that hold the Docker socket.
const HOLD_THE_SOCKET: [&str; 4] = ["/", "/run", "/var", "/var/run"];
/// Annotations by which each cloud keeps a load balancer off the internet.
const INTERNAL: [(&str, &str); 5] = [
    (
        "service.beta.kubernetes.io/azure-load-balancer-internal",
        "true",
    ),
    ("networking.gke.io/load-balancer-type", "internal"),
    ("cloud.google.com/load-balancer-type", "internal"),
    (
        "service.beta.kubernetes.io/aws-load-balancer-scheme",
        "internal",
    ),
    (
        "service.beta.kubernetes.io/aws-load-balancer-internal",
        "true",
    ),
];
const SOURCE_RANGES: &str = "service.beta.kubernetes.io/load-balancer-source-ranges";
const SCHEME: &str = "service.beta.kubernetes.io/aws-load-balancer-scheme";

/// A port as a manifest writes it. Python counts `true` as 1 and prints it `True`.
#[derive(Clone, Copy, Debug)]
pub struct Port {
    pub number: i128,
    truth: bool,
}

/// `True == 1` in Python.
impl PartialEq for Port {
    fn eq(&self, other: &Port) -> bool {
        self.number == other.number
    }
}

impl Port {
    fn whole(number: i128) -> Port {
        Port {
            number,
            truth: false,
        }
    }
}

impl fmt::Display for Port {
    fn fmt(&self, f: &mut fmt::Formatter) -> fmt::Result {
        match (self.truth, self.number) {
            (false, number) => write!(f, "{number}"),
            (true, 0) => f.write_str("False"),
            (true, _) => f.write_str("True"),
        }
    }
}

#[derive(Debug, PartialEq)]
pub struct Workload {
    pub kind: String,
    pub name: String,
    pub namespace: Option<Value>,
    pub labels: Map<String, Value>,
    pub privileged: bool,
    pub host_network: bool,
    pub mounts_docker_socket: bool,
    pub images: Vec<String>,
    /// The `hostPort`s that are not bound to the node alone, each once and in order.
    pub host_ports: Vec<Port>,
    /// (the node's port, the container's), in order.
    pub host_port_pairs: Vec<(Port, Port)>,
    pub port_names: BTreeMap<String, Port>,
}

#[derive(Debug)]
pub struct Service {
    pub name: String,
    pub namespace: Option<Value>,
    pub selector: Map<String, Value>,
    /// (how it is open, whether source ranges narrow that way)
    pub ways: Vec<(&'static str, bool)>,
    pub source_ranges: Vec<Value>,
    /// The entries whose `port` is a whole number, with that number.
    pub ports: Vec<(Port, Map<String, Value>)>,
}

/// What an Ingress or a route leads to.
#[derive(Debug)]
pub struct Backend {
    pub source: String,
    pub target: String,
    pub namespace: Option<Value>,
}

/// A backend of a route that carries a port as it is.
#[derive(Debug)]
pub struct RawRoute {
    pub route: String,
    pub name: String,
    pub namespace: Option<Value>,
    pub own: Option<Value>,
    pub port: Value,
    pub kind: Value,
    pub parents: Vec<Map<String, Value>>,
}

#[derive(Debug)]
pub struct Gateway {
    pub name: String,
    pub namespace: Option<Value>,
    pub listeners: Vec<Map<String, Value>>,
}

/// The workloads, and what leads into the cluster.
#[derive(Debug, Default)]
pub struct Inventory {
    pub workloads: Vec<Workload>,
    pub services: Vec<Service>,
    pub backends: Vec<Backend>,
    pub unread: Vec<String>,
    pub policies: Vec<policy::Policy>,
    pub namespaces: Map<String, Value>,
    pub unjudged: Vec<String>,
    pub raw_routes: Vec<RawRoute>,
    pub gateways: Vec<Gateway>,
}

fn mapping(value: &Value) -> Map<String, Value> {
    value.as_object().cloned().unwrap_or_default()
}

fn listing(value: &Value) -> &[Value] {
    value.as_array().map_or(&[], Vec::as_slice)
}

/// The maps of a list; what is not one counts as an empty one.
fn maps(value: &Value) -> impl Iterator<Item = Map<String, Value>> {
    listing(value).iter().map(mapping)
}

fn name_of(path: &Path) -> String {
    path.file_name()
        .map(|n| n.to_string_lossy().into_owned())
        .unwrap_or_default()
}

/// The documents of one file. No error quotes a line or value of it.
fn parsed(name: &str, text: &str) -> Result<Vec<Value>, InputError> {
    if name.to_lowercase().ends_with(".json")
        && let Ok(value) = py::json(text)
    {
        return Ok(vec![value]);
    }
    yaml11::load_all(text).map_err(|error| {
        if text.contains("{{") {
            return InputError(format!(
                "{name}: is a template, not a manifest; render it first, for example with `helm template`"
            ));
        }
        yaml_refused(&error, name)
    })
}

/// The objects of one file.
fn objects(name: &str, text: &str) -> Result<Vec<Value>, InputError> {
    let mut pending: VecDeque<Value> = parsed(name, text)?.into();
    let mut found = Vec::new();
    // An alias can name one list many times. Python knows it is the same one; here a copy is
    // known by what it says, so a list written out twice is opened once too.
    let (mut opened, hasher) = (HashSet::new(), RandomState::new());
    while let Some(mut one) = pending.pop_front() {
        if !one.is_object() || !truthy(&one["apiVersion"]) {
            continue;
        }
        let Some(kind) = one["kind"].as_str() else {
            continue;
        };
        if kind.ends_with("List") && one.get("items").is_some() {
            if opened.insert(hasher.hash_one(&one))
                && let Value::Array(items) = one["items"].take()
            {
                pending.extend(items);
            }
        } else {
            found.push(one);
        }
    }
    Ok(found)
}

fn manifest(name: &OsStr) -> bool {
    let name = name.to_string_lossy().to_lowercase();
    [".yaml", ".yml", ".json"]
        .iter()
        .any(|end| name.ends_with(end))
}

/// The manifests of a folder and those below it, or the one file named.
fn manifests(path: &Path) -> Result<Vec<PathBuf>, InputError> {
    if !path.is_dir() {
        return Ok(vec![path.to_path_buf()]);
    }
    // The first thing wrong, in the order of the walk, is the one said.
    let (mut found, wrong) = (Vec::new(), RefCell::new(None));
    files::walk(
        path,
        &mut |folder, folders, names| {
            if wrong.borrow().is_some() {
                folders.clear();
                return;
            }
            folders.retain(|f| !f.to_string_lossy().starts_with('.'));
            if names
                .iter()
                .any(|n| KUSTOMIZE.iter().any(|k| n.as_os_str() == OsStr::new(k)))
            {
                *wrong.borrow_mut() = Some(format!(
                    "{}: holds a kustomization, whose files are not what is deployed; compare the output of `kubectl kustomize` instead",
                    name_of(folder)
                ));
                return;
            }
            let wanted = names
                .into_iter()
                .filter(|n| manifest(n))
                .collect::<Vec<_>>();
            if let Some(link) = folders
                .iter()
                .chain(&wanted)
                .find(|n| folder.join(n).is_symlink())
            {
                *wrong.borrow_mut() = Some(format!(
                    "{}: is a link, which is not followed; compare a folder of real files",
                    link.to_string_lossy()
                ));
                return;
            }
            found.extend(wanted.iter().map(|n| folder.join(n)));
        },
        &mut |folder| {
            let kind = match std::fs::read_dir(folder).map_err(|e| e.kind()) {
                Err(std::io::ErrorKind::PermissionDenied) => "PermissionError",
                _ => "OSError",
            };
            wrong
                .borrow_mut()
                .get_or_insert_with(|| format!("{}: cannot be read ({kind})", name_of(folder)));
        },
    );
    match wrong.into_inner() {
        Some(why) => Err(InputError(why)),
        None => Ok(found),
    }
}

/// A whole number, as Python's `isinstance(value, int)` takes one.
fn port(value: Option<&Value>) -> Result<Option<Port>, ()> {
    match value {
        Some(Value::Bool(truth)) => Ok(Some(Port {
            number: i128::from(*truth),
            truth: true,
        })),
        Some(Value::Number(number)) => {
            let text = number.to_string();
            if text.contains(['.', 'e', 'E']) {
                return Ok(None);
            }
            let number = text.parse().map_err(|_| ())?;
            Ok(Some(Port {
                number,
                truth: false,
            }))
        }
        _ => Ok(None),
    }
}

/// `posixpath.normpath`, with any slashes at the start as one: the node takes `//var` for `/var`.
fn normalized(path: &str) -> String {
    let rooted = path.starts_with('/');
    let mut parts: Vec<&str> = Vec::new();
    for part in path.split('/') {
        match part {
            "" | "." => {}
            ".." if parts.last().is_some_and(|last| *last != "..") => {
                parts.pop();
            }
            ".." if rooted => {}
            part => parts.push(part),
        }
    }
    let root = if rooted { "/" } else { "" };
    let joined = format!("{root}{}", parts.join("/"));
    if joined.is_empty() {
        ".".into()
    } else {
        joined
    }
}

fn holds_socket(volume: &Value) -> bool {
    let Some(path) = volume["hostPath"]["path"].as_str() else {
        return false;
    };
    path.contains("docker.sock") || HOLD_THE_SOCKET.contains(&normalized(path).as_str())
}

/// (labels, pod spec) of a workload.
fn pod_of(one: &Value) -> (Map<String, Value>, Value) {
    if one["kind"] == "Pod" {
        return (mapping(&one["metadata"]["labels"]), one["spec"].clone());
    }
    let mut spec = &one["spec"];
    if one["kind"] == "CronJob" {
        spec = &spec["jobTemplate"]["spec"];
    }
    let template = &spec["template"];
    (
        mapping(&template["metadata"]["labels"]),
        template["spec"].clone(),
    )
}

fn workload(
    one: &Value,
    kind: &str,
    name: String,
    namespace: Option<Value>,
) -> Result<Workload, ()> {
    let (labels, pod) = pod_of(one);
    let containers: Vec<Map<String, Value>> = ["containers", "initContainers"]
        .iter()
        .flat_map(|key| maps(&pod[*key]))
        .collect();
    let ports: Vec<Map<String, Value>> = containers
        .iter()
        .flat_map(|c| maps(c.get("ports").unwrap_or(&Value::Null)))
        .collect();
    let host_network = pod["hostNetwork"] == true;
    let (mut outside, mut opened) = (Vec::new(), Vec::new());
    let mut port_names = BTreeMap::new();
    for entry in &ports {
        let host = port(entry.get("hostPort"))?;
        let container = port(entry.get("containerPort"))?;
        let ip = entry.get("hostIP").map(py::string).unwrap_or_default();
        let open = host.filter(|h| {
            h.number != 0 && !["127.", "::1"].iter().any(|local| ip.starts_with(local))
        });
        outside.extend(open);
        if let Some(container) = container {
            // A pod on the node's network listens on its interfaces, whatever hostIP says.
            if host_network {
                opened.push((container, container));
            } else if let Some(host) = open {
                opened.push((host, container));
            }
            if let Some(name) = entry.get("name").filter(|n| truthy(n)) {
                port_names.insert(py::string(name), container);
            }
        }
    }
    outside.sort_by_key(|p| p.number);
    outside.dedup_by_key(|p| p.number);
    opened.sort_by_key(|(h, c)| (h.number, c.number));
    opened.dedup_by_key(|(h, c)| (h.number, c.number));
    let images = containers
        .iter()
        .cloned()
        .chain(maps(&pod["ephemeralContainers"]))
        .filter_map(|c| c.get("image").filter(|i| truthy(i)).map(py::string))
        .collect();
    Ok(Workload {
        kind: kind.into(),
        name,
        namespace,
        labels,
        privileged: containers.iter().any(|c| {
            c.get("securityContext")
                .is_some_and(|s| s["privileged"] == true)
        }),
        host_network,
        mounts_docker_socket: listing(&pod["volumes"]).iter().any(holds_socket),
        images,
        host_ports: outside,
        host_port_pairs: opened,
        port_names,
    })
}

fn service(
    meta: &Value,
    spec: &Value,
    name: String,
    namespace: Option<Value>,
) -> Result<Service, ()> {
    let annotations = mapping(&meta["annotations"]);
    let said = |key: &str| py::string(annotations.get(key).unwrap_or(&Value::Null)).to_lowercase();
    let internal = INTERNAL.iter().any(|(k, v)| said(k) == *v) && said(SCHEME) != "internet-facing";
    let mut ways = Vec::new();
    if !listing(&spec["externalIPs"]).is_empty() {
        ways.push(("has externalIPs", false));
    }
    if spec["type"] == "NodePort" {
        ways.push(("is a NodePort", false));
    } else if spec["type"] == "LoadBalancer" && !internal {
        ways.push(("is a LoadBalancer", true));
    }
    let mut source_ranges = listing(&spec["loadBalancerSourceRanges"]).to_vec();
    if source_ranges.is_empty() {
        let written = annotations.get(SOURCE_RANGES).filter(|v| truthy(v));
        source_ranges = written
            .map(py::string)
            .unwrap_or_default()
            .split(',')
            .map(py::strip)
            .filter(|r| !r.is_empty())
            .map(Value::from)
            .collect();
    }
    let mut ports = Vec::new();
    for entry in maps(&spec["ports"]) {
        if let Some(number) = port(entry.get("port"))? {
            ports.push((number, entry));
        }
    }
    Ok(Service {
        name,
        namespace,
        selector: mapping(&spec["selector"]),
        ways,
        source_ranges,
        ports,
    })
}

impl Inventory {
    /// Takes what one object says.
    fn add(&mut self, one: Value) -> Result<(), ()> {
        let meta = &one["metadata"];
        let spec = &one["spec"];
        let kind = py::string(&one["kind"]);
        let kind = kind.as_str();
        let version = py::string(&one["apiVersion"]);
        let named = [&meta["name"], &meta["generateName"]];
        let named = py::string(if truthy(named[0]) { named[0] } else { named[1] });
        let namespace = Some(&meta["namespace"])
            .filter(|n| truthy(n))
            .map(|n| Value::from(py::string(n)));
        // Whatever has a pod template runs pods: a Rollout, a Knative service.
        if WORKLOADS.contains(&kind) || !listing(&pod_of(&one).1["containers"]).is_empty() {
            if kind == "ReplicaSet" && truthy(&meta["ownerReferences"]) {
                return Ok(());
            }
            self.workloads.push(workload(&one, kind, named, namespace)?);
        } else if kind == "NetworkPolicy"
            && ["networking.k8s.io/", "extensions/"]
                .iter()
                .any(|p| version.starts_with(p))
        {
            self.policies.push(policy::Policy::read(&one));
        } else if UNREAD_POLICIES.contains(&kind) || kind == "NetworkPolicy" {
            self.unjudged.push(format!("{kind} {named}"));
        } else if kind == "Namespace" {
            self.namespaces
                .insert(named, Value::Object(mapping(&meta["labels"])));
        } else if kind == "Gateway" {
            self.gateways.push(Gateway {
                name: named,
                namespace,
                listeners: maps(&spec["listeners"]).collect(),
            });
        } else if UNREAD_ROUTES.contains(&kind) {
            self.unread.push(format!("{kind} {named}"));
        } else if kind == "Service" && one["apiVersion"] == "v1" {
            self.services.push(service(meta, spec, named, namespace)?);
        } else if kind == "Ingress" {
            let paths = listing(&spec["rules"])
                .iter()
                .flat_map(|rule| listing(&rule["http"]["paths"]))
                .map(|path| &path["backend"]);
            for backend in std::iter::once(&spec["defaultBackend"]).chain(paths) {
                let new = &backend["service"]["name"];
                let target = if truthy(new) {
                    new
                } else {
                    &backend["serviceName"]
                };
                if truthy(target) {
                    self.backends.push(Backend {
                        source: format!("Ingress {named}"),
                        target: py::string(target),
                        namespace: namespace.clone(),
                    });
                }
            }
        } else if ROUTES.contains(&kind) {
            for rule in listing(&spec["rules"]) {
                for backend in maps(&rule["backendRefs"]) {
                    let get = |key: &str| backend.get(key).filter(|v| truthy(v));
                    let Some(target) = get("name").map(py::string) else {
                        continue;
                    };
                    let there = get("namespace").cloned().or_else(|| namespace.clone());
                    if RAW_ROUTES.contains(&kind) {
                        self.raw_routes.push(RawRoute {
                            route: format!("{kind} {named}"),
                            name: target.clone(),
                            namespace: there.clone(),
                            own: namespace.clone(),
                            port: backend.get("port").cloned().unwrap_or_default(),
                            kind: get("kind").cloned().unwrap_or_else(|| "Service".into()),
                            parents: maps(&spec["parentRefs"]).collect(),
                        });
                    }
                    if backend
                        .get("kind")
                        .is_none_or(|k| k.is_null() || k == "Service")
                    {
                        self.backends.push(Backend {
                            source: format!("{kind} {named}"),
                            target,
                            namespace: there,
                        });
                    }
                }
            }
        }
        Ok(())
    }
}

/// What the manifests at `path`, a file or a folder, deploy.
pub fn inventory(path: &Path) -> Result<Inventory, InputError> {
    let mut found = Inventory::default();
    for file in manifests(path)? {
        let (name, text) = compose::read(&file)?;
        for one in objects(&name, &text)? {
            found.add(one).map_err(|()| {
                InputError(format!("{name}: holds a port number too large to read"))
            })?;
        }
    }
    if found.workloads.is_empty() {
        return Err(InputError(format!(
            "{}: no Kubernetes workload in it",
            name_of(path)
        )));
    }
    Ok(found)
}

/// A namespace left unwritten may be any: manifests often get theirs when they are applied.
pub fn same_namespace(one: Option<&Value>, other: Option<&Value>) -> bool {
    match (one, other) {
        (Some(one), Some(other)) => py::equal(one, other),
        _ => true,
    }
}

/// The workloads a Service sends to.
pub fn selected<'i>(inventory: &'i Inventory, service: &Service) -> Vec<&'i Workload> {
    let picks = |workload: &&Workload| {
        !service.selector.is_empty()
            && same_namespace(workload.namespace.as_ref(), service.namespace.as_ref())
            && service.selector.iter().all(|(key, value)| {
                py::equal(workload.labels.get(key).unwrap_or(&Value::Null), value)
            })
    };
    inventory.workloads.iter().filter(picks).collect()
}

pub fn label(workload: &Workload) -> String {
    let namespace = workload
        .namespace
        .as_ref()
        .map(|n| format!("{}/", py::string(n)))
        .unwrap_or_default();
    format!("{} {namespace}{}", workload.kind, workload.name)
}

/// Whether `name` or `namespace/name` is this workload.
pub fn matches(workload: &Workload, given: &Value) -> bool {
    let given = py::string(given);
    let (namespace, name) = given.rsplit_once('/').unwrap_or(("", &given));
    let there = Value::from(namespace);
    workload.name == name
        && (namespace.is_empty() || same_namespace(workload.namespace.as_ref(), Some(&there)))
}
