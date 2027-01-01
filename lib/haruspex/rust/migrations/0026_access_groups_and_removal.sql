-- removal and resource-owned access groups.
--
-- role_grantz.removed_at: an admin removed this identity from the resource. the row keeps its
-- role and expiry for an explicit restore but grants nothing while set. only identity rows use it.
--
-- groupz.resource_kind/resource_id: when set, the group is a private access group owned by that
-- exact resource. it carries a bounded json list of (scope, verb) pairs in `scopes` and never
-- appears in the existing group directory, group-local admin ops or group-subject role grants.
-- both null is the existing group kind.

ALTER TABLE role_grantz ADD COLUMN removed_at INTEGER;

ALTER TABLE groupz ADD COLUMN resource_kind TEXT;
ALTER TABLE groupz ADD COLUMN resource_id TEXT;
ALTER TABLE groupz ADD COLUMN scopes TEXT NOT NULL DEFAULT '[]';

CREATE INDEX idx_groupz_resource ON groupz(resource_kind, resource_id);
