//! what an app registration shows on the connected apps screen: the one place
//! its description and icon are checked.

pub const APP_DESCRIPTION_MAX_CHARS: usize = 140;
pub const APP_ICON_MAX_BYTES: usize = 64 * 1024;
/// svg is left out: avatars do not accept it either.
pub const APP_ICON_MIME_TYPES: [&str; 3] = ["image/png", "image/jpeg", "image/webp"];

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
#[non_exhaustive]
pub enum AppDisplayError {
    DescriptionTooLong,
    DescriptionControlCharacter,
    IconNotDataUrl,
    IconMimeNotAllowed,
    IconTooLarge,
}

#[derive(Debug, Clone, Default, PartialEq, Eq)]
#[non_exhaustive]
pub struct AppDisplay {
    pub description: Option<String>,
    pub icon: Option<String>,
}

impl AppDisplay {
    pub fn new(description: Option<String>, icon: Option<String>) -> Self {
        Self { description, icon }
    }
}

/// the description trimmed (dropped when blank) and the icon checked; counts
/// characters as code points. trimming matches javascript `String.trim`.
pub fn validate_app_display(display: &AppDisplay) -> Result<AppDisplay, AppDisplayError> {
    let trimmed = display.description.as_deref().map(|description| {
        description.trim_matches(|c: char| c == '\u{feff}' || (c.is_whitespace() && c != '\u{85}'))
    });
    if let Some(trimmed) = trimmed {
        if trimmed.chars().any(char::is_control) {
            return Err(AppDisplayError::DescriptionControlCharacter);
        }
        if trimmed.chars().count() > APP_DESCRIPTION_MAX_CHARS {
            return Err(AppDisplayError::DescriptionTooLong);
        }
    }
    if let Some(icon) = &display.icon {
        let (mime, payload) = icon
            .strip_prefix("data:")
            .and_then(|rest| rest.split_once(";base64,"))
            .filter(|(mime, _)| !mime.contains([';', ',']))
            .ok_or(AppDisplayError::IconNotDataUrl)?;
        let digits = payload.trim_end_matches('=');
        let padding = payload.len() - digits.len();
        let alphabet = |c: u8| c.is_ascii_alphanumeric() || c == b'+' || c == b'/';
        if padding > 2
            || !digits.bytes().all(alphabet)
            || payload.is_empty()
            || payload.len() % 4 != 0
        {
            return Err(AppDisplayError::IconNotDataUrl);
        }
        if !APP_ICON_MIME_TYPES.contains(&mime) {
            return Err(AppDisplayError::IconMimeNotAllowed);
        }
        if payload.len() / 4 * 3 - padding > APP_ICON_MAX_BYTES {
            return Err(AppDisplayError::IconTooLarge);
        }
    }
    Ok(AppDisplay {
        description: trimmed.filter(|value| !value.is_empty()).map(str::to_owned),
        icon: display.icon.clone(),
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::inbox::{AppEntry, InboxRegistry, RegistryError};

    /// the base64 of `bytes` zero bytes.
    fn base64_of(bytes: usize) -> String {
        "AAAA".repeat(bytes / 3) + ["", "AA==", "AAA="][bytes % 3]
    }

    fn description(value: &str) -> Result<AppDisplay, AppDisplayError> {
        validate_app_display(&AppDisplay::new(Some(value.to_owned()), None))
    }

    fn icon(value: &str) -> Result<AppDisplay, AppDisplayError> {
        validate_app_display(&AppDisplay::new(None, Some(value.to_owned())))
    }

    #[test]
    fn accepts_a_description_at_the_limit_counted_in_code_points_and_trims_it() {
        let at_limit = "\u{1F3B5}".repeat(APP_DESCRIPTION_MAX_CHARS);
        assert_eq!(
            description(&format!(" {at_limit} ")),
            Ok(AppDisplay::new(Some(at_limit), None))
        );
        assert_eq!(
            description(&"a".repeat(APP_DESCRIPTION_MAX_CHARS + 1)),
            Err(AppDisplayError::DescriptionTooLong)
        );
    }

    #[test]
    fn drops_a_blank_description_and_refuses_control_characters() {
        assert_eq!(description("   "), Ok(AppDisplay::default()));
        assert_eq!(
            description("two\nlines"),
            Err(AppDisplayError::DescriptionControlCharacter)
        );
        assert_eq!(
            description("bell\u{7}"),
            Err(AppDisplayError::DescriptionControlCharacter)
        );
    }

    #[test]
    fn accepts_png_jpeg_and_webp_data_urls_up_to_the_decoded_limit() {
        for mime in APP_ICON_MIME_TYPES {
            let value = format!("data:{mime};base64,{}", base64_of(APP_ICON_MAX_BYTES));
            assert_eq!(icon(&value), Ok(AppDisplay::new(None, Some(value.clone()))));
        }
        let over = format!(
            "data:image/png;base64,{}",
            base64_of(APP_ICON_MAX_BYTES + 1)
        );
        assert_eq!(icon(&over), Err(AppDisplayError::IconTooLarge));
    }

    #[test]
    fn refuses_other_image_types_and_anything_that_is_not_a_base64_data_url() {
        assert_eq!(
            icon("data:image/svg+xml;base64,PHN2Zy8+"),
            Err(AppDisplayError::IconMimeNotAllowed)
        );
        assert_eq!(
            icon("data:image/gif;base64,R0lGOD=="),
            Err(AppDisplayError::IconMimeNotAllowed)
        );
        for value in [
            "https://example.com/icon.png",
            "data:image/png;base64,",
            "data:image/png;base64,abc",
            "data:image/png,plain",
            "data:image/png;base64,a===",
        ] {
            assert_eq!(icon(value), Err(AppDisplayError::IconNotDataUrl), "{value}");
        }
    }

    #[test]
    fn is_what_the_registry_checks() {
        let mut entry = AppEntry::new("a", "a", 1);
        entry.icon = Some("data:image/gif;base64,R0lGOD==".to_owned());
        assert_eq!(
            InboxRegistry::new().register_app(entry),
            Err(RegistryError::InvalidDisplay(
                AppDisplayError::IconMimeNotAllowed
            ))
        );
    }
}
