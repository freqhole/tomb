use super::*;

#[test]
fn every_message_key_has_a_fluent_message() {
    let catalog = include_str!("../../../i18n/en-US/haruspex.ftl");
    for error in [
        InviteManagementError::NotAuthorized,
        InviteManagementError::AccountNotFound,
        InviteManagementError::InviteNotFound,
        InviteManagementError::RootNotGrantable,
        InviteManagementError::LinkForRoot,
        InviteManagementError::InvalidLinkTarget,
        InviteManagementError::Unavailable(InviteAvailability::Expired),
        InviteManagementError::Unavailable(InviteAvailability::Exhausted),
        InviteManagementError::Unavailable(InviteAvailability::Inactive),
        InviteManagementError::NotRegistrationCode,
        InviteManagementError::UsernameRequired,
        InviteManagementError::LinkConflict(String::new()),
        InviteManagementError::Account(AccountManagementError::UsernameTaken),
        InviteManagementError::Store(StoreError::NotFound),
    ] {
        let key = error.message_key();
        assert!(
            catalog
                .lines()
                .any(|line| line.starts_with(&format!("{key} = "))),
            "missing fluent message {key}"
        );
    }
}

fn code(overrides: impl FnOnce(InviteCode) -> InviteCode) -> InviteCode {
    overrides(InviteCode {
        id: Uuid::new_v4(),
        code: "AAAA-BBBB-CCCC-DDDD".to_string(),
        code_type: InviteCodeType::Invite,
        grants_role: Role::Member,
        link_for_user_id: None,
        link_expires_at: None,
        created_at: 100,
        used_at: None,
        used_by: None,
        is_active: true,
        max_uses: 1,
        use_count: 0,
        resource: None,
        recipient: None,
    })
}

#[test]
fn generate_invite_code_has_the_expected_shape() {
    let generated = generate_invite_code();
    let parts: Vec<&str> = generated.split('-').collect();
    assert_eq!(parts.len(), 4);
    for part in parts {
        assert_eq!(part.len(), 4);
        assert!(part
            .chars()
            .all(|c| c.is_ascii_uppercase() || c.is_ascii_digit()));
        assert!(!part.contains(['0', 'O', '1', 'I']));
    }
}

#[test]
fn generate_invite_code_is_not_trivially_repeated() {
    // not a statistical proof, just a smoke check that we aren't
    // returning a constant string.
    let a = generate_invite_code();
    let b = generate_invite_code();
    assert_ne!(a, b);
}

#[test]
fn fresh_invite_is_valid_for_use() {
    let c = code(|c| c);
    assert!(c.is_valid_for_use(1000));
}

#[test]
fn used_invite_is_not_valid_for_use() {
    let c = code(|c| InviteCode {
        used_at: Some(500),
        used_by: Some(Uuid::new_v4()),
        use_count: 1,
        ..c
    });
    assert!(!c.is_valid_for_use(1000));
}

#[test]
fn multi_use_invite_stays_valid_under_quota() {
    let c = code(|c| InviteCode {
        max_uses: 3,
        use_count: 2,
        ..c
    });
    assert!(c.is_valid_for_use(1000));
}

#[test]
fn multi_use_invite_is_invalid_once_quota_reached() {
    let c = code(|c| InviteCode {
        max_uses: 3,
        use_count: 3,
        ..c
    });
    assert!(!c.is_valid_for_use(1000));
}

#[test]
fn non_positive_max_uses_means_unlimited() {
    let c = code(|c| InviteCode {
        max_uses: 0,
        use_count: 1000,
        ..c
    });
    assert!(c.is_valid_for_use(1000));
}

#[test]
fn deactivated_invite_is_not_valid_for_use() {
    let c = code(|c| InviteCode {
        is_active: false,
        ..c
    });
    assert!(!c.is_valid_for_use(1000));
}

#[test]
fn expired_account_link_is_not_valid_for_use() {
    let c = code(|c| InviteCode {
        code_type: InviteCodeType::AccountLink,
        link_expires_at: Some(500),
        ..c
    });
    assert!(!c.is_valid_for_use(1000));
    assert!(c.is_expired(1000));
}

#[test]
fn account_link_before_expiry_is_valid() {
    let c = code(|c| InviteCode {
        code_type: InviteCodeType::AccountLink,
        link_expires_at: Some(1500),
        ..c
    });
    assert!(c.is_valid_for_use(1000));
    assert!(!c.is_expired(1000));
}

#[test]
fn is_account_link_reflects_code_type() {
    let invite = code(|c| c);
    assert!(!invite.is_account_link());

    let link = code(|c| InviteCode {
        code_type: InviteCodeType::AccountLink,
        ..c
    });
    assert!(link.is_account_link());
}
