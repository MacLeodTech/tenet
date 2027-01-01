//! What a design is held against besides itself: `checkRepo` and `checkDeployment` of `check.mjs`.

use std::path::{Path, PathBuf};

use serde_json::Value;

use super::failure;
use crate::design::load::Failed;
use crate::design::zones;
use crate::drift;
use crate::enforce::{self, Input};
use crate::py;

/// What a run holds a design against. Paths are absolute, but for the Compose file of a repository.
pub enum Against {
    /// The design alone, as `render` checks it.
    Design,
    /// A repository: `check`.
    Repo(Repo),
    /// One deployment file: `compare`.
    Deployment(Deployment),
}

pub struct Repo {
    pub repo: PathBuf,
    /// Relative to the repository.
    pub compose: Option<String>,
    pub tfshow: Option<PathBuf>,
    pub kubernetes: Option<PathBuf>,
}

pub struct Deployment {
    pub file: Deployed,
    /// Compare only this environment's parts.
    pub environment: Option<String>,
}

pub enum Deployed {
    Compose(PathBuf),
    Terraform {
        plan: PathBuf,
        tf_dir: Option<PathBuf>,
    },
    Kubernetes(PathBuf),
}

/// What the checks found, and whether all of them ran.
pub(super) type Found = (Vec<Value>, bool);

fn enforced(arch: &Value, options: &enforce::Options) -> Found {
    match enforce::run(arch, options) {
        Ok(report) => {
            let all = report.violations.into_iter().chain(report.unverified);
            (all.map(|f| f.json).collect(), true)
        }
        Err(why) => (vec![failure("enforce", &why)], false),
    }
}

/// Every check of `enforce`, against a repository.
pub(super) fn repository(arch: &Value, repo: &Repo) -> Found {
    let options = enforce::Options {
        repo: repo.repo.clone(),
        compose: repo.compose.clone(),
        tfshow: repo.tfshow.clone(),
        kubernetes: repo.kubernetes.clone(),
        ..enforce::Options::default()
    };
    enforced(arch, &options)
}

/// How a Compose file, Terraform plan or Kubernetes manifests differ from the design, plus the controls' checks of
/// that file. A file that cannot be compared is an error, so an empty or wrong one never reads as "no differences".
pub(super) fn deployment(arch: &Value, deployment: &Deployment) -> Result<Found, Failed> {
    let one;
    let arch = match &deployment.environment {
        Some(id) => {
            one = zones::only_environment(arch, id)?;
            &one
        }
        None => arch,
    };
    let (differences, file) = match &deployment.file {
        Deployed::Compose(file) => (drift::compose(arch, file), file),
        Deployed::Terraform { plan, tf_dir } => {
            (drift::terraform(arch, plan, None, tf_dir.as_deref()), plan)
        }
        Deployed::Kubernetes(path) => (drift::kubernetes(arch, path), path),
    };
    let differences = match differences {
        Ok(found) => found,
        Err(drift::Failed::Input(error)) => return Err(Failed::Other(py::shown(&error.0))),
        Err(drift::Failed::Design(why)) => return Ok((vec![failure("drift", &why)], false)),
    };
    let mut options = enforce::Options {
        repo: file.parent().unwrap_or(Path::new(".")).into(),
        ..enforce::Options::default()
    };
    match &deployment.file {
        Deployed::Compose(file) => {
            options.only = Some(Input::Compose);
            options.compose = Some(file.to_string_lossy().into_owned());
        }
        Deployed::Terraform { plan, tf_dir } => {
            options.only = Some(Input::Terraform);
            options.tfshow = Some(plan.clone());
            options.tf_dir = tf_dir.clone();
        }
        Deployed::Kubernetes(path) => {
            options.only = Some(Input::Kubernetes);
            options.kubernetes = Some(path.clone());
        }
    }
    let (checks, ran) = enforced(arch, &options);
    let mut found: Vec<Value> = differences.into_iter().map(|f| f.json).collect();
    found.extend(checks);
    Ok((found, ran))
}
