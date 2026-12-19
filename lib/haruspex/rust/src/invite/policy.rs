//! invite availability rules, independent of storage and transport.

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum InviteAvailability {
    Available,
    Expired,
    Exhausted,
    Inactive,
}

#[derive(Debug, Clone, Copy)]
pub struct InviteUsage {
    pub is_active: bool,
    pub expires_at: Option<i64>,
    pub max_uses: i64,
    pub use_count: i64,
}

impl InviteUsage {
    pub fn availability(&self, now: i64) -> InviteAvailability {
        if self.expires_at.is_some_and(|expires_at| now > expires_at) {
            InviteAvailability::Expired
        } else if self.max_uses > 0 && self.use_count >= self.max_uses {
            InviteAvailability::Exhausted
        } else if !self.is_active {
            InviteAvailability::Inactive
        } else {
            InviteAvailability::Available
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn availability_preserves_expiry_quota_and_error_precedence() {
        let mut usage = InviteUsage {
            is_active: true,
            expires_at: Some(100),
            max_uses: 1,
            use_count: 0,
        };
        assert_eq!(usage.availability(100), InviteAvailability::Available);
        assert_eq!(usage.availability(101), InviteAvailability::Expired);
        usage.use_count = 1;
        usage.is_active = false;
        assert_eq!(usage.availability(101), InviteAvailability::Expired);
        assert_eq!(usage.availability(100), InviteAvailability::Exhausted);
        usage.max_uses = 0;
        assert_eq!(usage.availability(100), InviteAvailability::Inactive);
        usage.is_active = true;
        assert_eq!(usage.availability(100), InviteAvailability::Available);
        usage.max_uses = -1;
        assert_eq!(usage.availability(100), InviteAvailability::Available);
    }
}
