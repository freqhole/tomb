use crate::peer::IdSource;

/// generates collision-resistant ids with a purpose prefix.
#[derive(Debug, Clone, Copy, Default)]
pub struct RandomIds;

impl IdSource for RandomIds {
    fn next(&self, purpose: &str) -> String {
        let mut bytes = [0; 16];
        rand::fill(&mut bytes);
        format!("{purpose}:{}", hex::encode(bytes))
    }
}

#[cfg(test)]
mod tests {
    use std::collections::HashSet;

    use crate::peer::IdSource;

    use super::RandomIds;

    #[test]
    fn generates_unique_ids_with_the_requested_purpose_prefix() {
        let ids = RandomIds;
        let generated: Vec<_> = (0..10_000).map(|_| ids.next("peer:decision")).collect();

        assert_eq!(generated.iter().collect::<HashSet<_>>().len(), 10_000);
        assert!(generated.iter().all(|id| id.starts_with("peer:decision:")));
    }
}
