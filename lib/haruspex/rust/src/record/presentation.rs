use serde::{Deserialize, Serialize};
use zod_gen::{zod_number, zod_object, ZodSchema};

use super::ExtSpec;

pub const PRESENTATION_SPEC: ExtSpec = ExtSpec {
    namespace: "presentation",
    owner: "haruspex",
    version: 1,
    carriage_kinds: &[
        "social.pending_request",
        "social.outbound_request",
        "social.relayed_request",
        "social.relayed_outcome",
        "social.profile_card",
    ],
    max_bytes: 4096,
    validate_v1: |value| {
        let Ok(value) = serde_json::from_value::<PresentationV1>(value.clone()) else {
            return false;
        };
        value.v == 1
            && value.accent.map_or(true, |accent| {
                (-9_007_199_254_740_991..=9_007_199_254_740_991).contains(&accent)
            })
    },
};

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[non_exhaustive]
pub struct PresentationV1 {
    pub v: u32,
    pub accent: Option<i64>,
}

impl PresentationV1 {
    pub fn new(accent: Option<i64>) -> Self {
        Self { v: 1, accent }
    }
}

impl ZodSchema for PresentationV1 {
    fn zod_schema() -> String {
        zod_object(&[
            ("v", zod_number()),
            ("accent", &format!("{}.nullable()", zod_number())),
        ])
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn version_one_carries_accent() {
        let presentation = PresentationV1::new(Some(-1));
        assert_eq!(
            serde_json::to_value(presentation).unwrap(),
            serde_json::json!({"v": 1, "accent": -1})
        );
    }
}
