//! the dataset registry: which datasets a bundle may hold, each one's cap and whether it is in
//! the light bundle. apps register their own (`owner:name`), as with `ExtRegistry`.

use std::collections::BTreeMap;

use serde_json::Value;

/// the plaintext datasets of a bundle, by name: what the stores hand to `build` and what
/// `import` hands back.
pub type Datasets = BTreeMap<String, Value>;

#[derive(Debug, Clone)]
#[non_exhaustive]
pub struct DatasetSpec {
    pub dataset: &'static str,
    pub owner: &'static str,
    /// cap on the dataset's canonical json, in bytes.
    pub max_bytes: usize,
    pub light: bool,
    pub validate: fn(&Value) -> bool,
}

impl DatasetSpec {
    pub const fn new(
        dataset: &'static str,
        owner: &'static str,
        max_bytes: usize,
        light: bool,
        validate: fn(&Value) -> bool,
    ) -> Self {
        Self {
            dataset,
            owner,
            max_bytes,
            light,
            validate,
        }
    }
}

const KIB: usize = 1024;

fn any(_: &Value) -> bool {
    true
}

// assumption (CHAT): the per-dataset caps are not in the plan; these fit inside the 1 MiB
// default bundle cap (the identity log is about 0.5 MB at `MAX_DEVICE_HISTORY`).
static STANDARD: [DatasetSpec; 7] = [
    DatasetSpec::new("identity", "haruspex", 640 * KIB, true, any),
    DatasetSpec::new("profile", "haruspex", 16 * KIB, true, any),
    DatasetSpec::new("settings", "haruspex", 64 * KIB, true, any),
    DatasetSpec::new("friends", "haruspex", 512 * KIB, false, any),
    DatasetSpec::new("groups", "haruspex", 512 * KIB, false, any),
    DatasetSpec::new("apps", "haruspex", 64 * KIB, false, any),
    DatasetSpec::new(
        super::CONTROL_DATASET,
        "haruspex",
        16 * KIB,
        true,
        super::control::valid,
    ),
];

#[derive(Debug, Clone, PartialEq, Eq)]
#[non_exhaustive]
pub enum DatasetRegistryError {
    Duplicate(&'static str),
    /// an app dataset is not named `owner:name` with its own owner.
    InvalidName(&'static str),
}

#[derive(Debug, Clone, Default)]
pub struct DatasetRegistry {
    specs: BTreeMap<&'static str, &'static DatasetSpec>,
}

impl DatasetRegistry {
    /// identity, profile, settings, friends, groups, apps and the backup control record.
    pub fn standard() -> Self {
        let specs = STANDARD.iter().map(|spec| (spec.dataset, spec)).collect();
        Self { specs }
    }

    pub fn register(&mut self, spec: &'static DatasetSpec) -> Result<(), DatasetRegistryError> {
        let named = spec.dataset.split_once(':').is_some_and(|(owner, name)| {
            owner == spec.owner && !owner.is_empty() && !name.is_empty()
        });
        if !named {
            return Err(DatasetRegistryError::InvalidName(spec.dataset));
        }
        if self.specs.contains_key(spec.dataset) {
            return Err(DatasetRegistryError::Duplicate(spec.dataset));
        }
        self.specs.insert(spec.dataset, spec);
        Ok(())
    }

    pub fn get(&self, dataset: &str) -> Option<&'static DatasetSpec> {
        self.specs.get(dataset).copied()
    }
}

/// the size policy: the cap on the serialized bundle and whether only light datasets go in.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct SizePolicy {
    pub max_bundle_bytes: usize,
    pub light: bool,
}

impl Default for SizePolicy {
    fn default() -> Self {
        Self {
            max_bundle_bytes: 1024 * KIB,
            light: false,
        }
    }
}
