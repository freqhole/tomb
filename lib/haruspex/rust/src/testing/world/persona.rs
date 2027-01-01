use serde::Deserialize;

#[derive(Clone, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct CastPersona {
    #[serde(default)]
    pub friend_request: Option<CastPersonaFriendRequest>,
    #[serde(default)]
    pub chat: Option<CastPersonaChat>,
    #[serde(default)]
    pub presence: Option<CastPersonaPresence>,
    #[serde(default)]
    pub app_use: Option<Vec<CastPersonaAppUse>>,
}

#[derive(Clone, Copy, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub enum CastPersonaAnswer {
    Accept,
    Decline,
    Never,
    Delayed,
}

#[derive(Clone, Copy, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum CastPersonaDecision {
    Accept,
    Decline,
}

#[derive(Clone, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct CastPersonaFriendRequest {
    pub answer: CastPersonaAnswer,
    #[serde(default)]
    pub decision: Option<CastPersonaDecision>,
    #[serde(default)]
    pub after: Option<String>,
}

#[derive(Clone, Copy, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub enum CastPersonaChatBehavior {
    Reply,
    NoReply,
    Emoji,
    Cycle,
}

#[derive(Clone, Copy, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum CastPersonaCommandScope {
    Anyone,
    Owner,
}

#[derive(Clone, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct CastPersonaCommands {
    pub scope: CastPersonaCommandScope,
    pub enabled: Vec<String>,
}

#[derive(Clone, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct CastPersonaChat {
    pub behavior: CastPersonaChatBehavior,
    #[serde(default)]
    pub replies: Option<Vec<String>>,
    #[serde(default)]
    pub reactions: Option<Vec<String>>,
    #[serde(default)]
    pub commands: Option<CastPersonaCommands>,
    #[serde(default)]
    pub triggers: Option<Vec<CastPersonaTrigger>>,
}

#[derive(Clone, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct CastPersonaTrigger {
    pub phrase: String,
    #[serde(rename = "match")]
    pub match_kind: CastPersonaTriggerMatch,
    #[serde(default)]
    pub reply: Option<String>,
    #[serde(default)]
    pub reaction: Option<String>,
}

#[derive(Clone, Copy, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum CastPersonaTriggerMatch {
    Exact,
    Word,
}

#[derive(Clone, Copy, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum CastPersonaPresenceBehavior {
    Flap,
}

#[derive(Clone, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct CastPersonaPresence {
    pub behavior: CastPersonaPresenceBehavior,
    pub online_for: String,
    pub offline_for: String,
}

#[derive(Clone, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct CastPersonaAppUse {
    pub app: String,
    pub action: String,
    pub every: String,
}
