CREATE TABLE resource_admission_policyz (
    resource_kind TEXT NOT NULL,
    resource_id TEXT NOT NULL,
    policy_json TEXT NOT NULL,
    PRIMARY KEY (resource_kind, resource_id)
);
