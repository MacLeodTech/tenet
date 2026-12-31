//! Reading a design file into CALM, as `tenet/src/yaml-to-calm.mjs` and the files it uses do.

pub mod js;
pub mod yaml;

/// A design that cannot be read, and the line that says why.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DesignError {
    pub message: String,
    pub line: Option<usize>,
}

impl DesignError {
    pub fn new(message: impl Into<String>, line: Option<usize>) -> Self {
        DesignError {
            message: message.into(),
            line,
        }
    }
}
