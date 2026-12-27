use std::collections::BTreeMap;

pub(crate) fn paint(
    member: &str,
    args: &BTreeMap<String, String>,
) -> Result<(usize, usize, String), String> {
    let default = member
        .bytes()
        .fold(0usize, |sum, byte| sum.wrapping_add(byte as usize));
    let coordinate = |name: &str, fallback: usize| -> Result<usize, String> {
        match args.get(name) {
            Some(value) => value
                .parse::<usize>()
                .ok()
                .filter(|n| *n < 64)
                .ok_or_else(|| format!("invalid wall {name}")),
            None => Ok(fallback % 64),
        }
    };
    Ok((
        coordinate("x", default)?,
        coordinate("y", default / 64)?,
        args.get("color")
            .cloned()
            .unwrap_or_else(|| "#c00080".to_owned()),
    ))
}
