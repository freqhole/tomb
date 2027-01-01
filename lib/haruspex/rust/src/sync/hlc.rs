pub const MAX_CLOCK_SKEW_MS: u64 = 86_400_000;
pub(super) const MAX_WIRE_COUNTER: u64 = 0x3fff_ffff;
const MAX: u64 = (1 << 53) - 1;

pub type Hlc = (u64, u64, String);

pub fn encode_hlc((wall, counter, origin): &Hlc) -> Option<String> {
    let text = format!("{wall:016}:{counter:016}:{origin}");
    parse_hlc(&text)?;
    Some(text)
}

pub fn parse_hlc(text: &str) -> Option<Hlc> {
    let mut parts = text.splitn(3, ':');
    fn part(text: &str) -> Option<u64> {
        if text.len() != 16 || !text.bytes().all(|byte| byte.is_ascii_digit()) {
            return None;
        }
        text.parse().ok().filter(|&value| value <= MAX)
    }
    let wall = part(parts.next()?)?;
    let counter = part(parts.next()?)?;
    let origin = parts.next()?;
    if origin.is_empty() || origin.len() > 256 || !origin.bytes().all(|b| b.is_ascii_graphic()) {
        return None;
    }
    Some((wall, counter, origin.into()))
}

pub fn tick(local: &Hlc, now: u64) -> Option<Hlc> {
    advance(local, now, None)
}

pub fn receive(local: &Hlc, remote: &Hlc, now: u64) -> Option<Hlc> {
    advance(
        local,
        now,
        Some((
            remote.0.min(now.saturating_add(MAX_CLOCK_SKEW_MS)),
            remote.1,
        )),
    )
}

fn advance(local: &Hlc, now: u64, remote: Option<(u64, u64)>) -> Option<Hlc> {
    let wall = now.max(local.0).max(remote.map_or(0, |stamp| stamp.0));
    let counter = [(local.0, local.1)]
        .into_iter()
        .chain(remote)
        .filter_map(|(time, counter)| (time == wall).then_some(counter))
        .max()
        .map_or(0, |counter| counter.saturating_add(1));
    (wall <= MAX && counter <= MAX).then(|| (wall, counter, local.2.clone()))
}
