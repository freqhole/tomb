use crate::social::MAX_UNIX_MILLIS;

/// accepts only positive integer durations in seconds, minutes, hours or days.
pub(crate) fn parse_duration(text: &str) -> Result<i64, String> {
    fn millis(text: &str) -> Option<i64> {
        let (digits, unit) = text.split_at_checked(text.len().checked_sub(1)?)?;
        let factor = match unit {
            "s" => 1_000,
            "m" => 60_000,
            "h" => 3_600_000,
            "d" => 86_400_000,
            _ => return None,
        };
        if !matches!(digits.as_bytes().first(), Some(b'1'..=b'9'))
            || !digits.bytes().all(|byte| byte.is_ascii_digit())
        {
            return None;
        }
        digits
            .parse::<i64>()
            .ok()?
            .checked_mul(factor)
            .filter(|&ms| ms <= MAX_UNIX_MILLIS)
    }

    millis(text).ok_or_else(|| format!("invalid scenario duration: {text}"))
}
