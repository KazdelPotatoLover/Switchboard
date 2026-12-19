-- B1: Multi-user accounts, persistent browser sessions, one-time tickets,
-- project memberships, invitations, per-project agent credentials, and security audit log.

CREATE TABLE instance_settings (
  id BOOLEAN PRIMARY KEY DEFAULT true CHECK (id),
  auth_mode TEXT NOT NULL CHECK (auth_mode IN ('local', 'accounts')),
  instance_id UUID,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE users (
  id UUID PRIMARY KEY,
  username TEXT NOT NULL UNIQUE CHECK (username ~ '^[a-z][a-z0-9_-]{2,31}$'),
  display_name TEXT NOT NULL CHECK (length(trim(display_name)) BETWEEN 1 AND 80),
  password_hash TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'disabled')),
  token_version INT NOT NULL DEFAULT 1 CHECK (token_version > 0),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  disabled_at TIMESTAMPTZ
);

CREATE TABLE web_sessions (
  id UUID PRIMARY KEY,
  user_id UUID NOT NULL REFERENCES users(id),
  token_hash TEXT NOT NULL UNIQUE CHECK (token_hash ~ '^[a-f0-9]{64}$'),
  csrf_token TEXT NOT NULL CHECK (length(csrf_token) >= 32),
  user_agent TEXT,
  ip_hint TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  last_active_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  last_auth_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  idle_expires_at TIMESTAMPTZ NOT NULL,
  absolute_expires_at TIMESTAMPTZ NOT NULL,
  revoked_at TIMESTAMPTZ
);
CREATE INDEX web_sessions_user_active_idx ON web_sessions(user_id, last_active_at DESC) WHERE revoked_at IS NULL;
CREATE INDEX web_sessions_expiry_idx ON web_sessions(idle_expires_at) WHERE revoked_at IS NULL;

CREATE TABLE account_tickets (
  id UUID PRIMARY KEY,
  purpose TEXT NOT NULL CHECK (purpose IN ('register', 'reset')),
  target_user_id UUID REFERENCES users(id),
  reserved_username TEXT CHECK (reserved_username IS NULL OR reserved_username ~ '^[a-z][a-z0-9_-]{2,31}$'),
  token_hash TEXT NOT NULL UNIQUE CHECK (token_hash ~ '^[a-f0-9]{64}$'),
  note TEXT,
  created_by TEXT NOT NULL DEFAULT 'admin-cli',
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  expires_at TIMESTAMPTZ NOT NULL,
  consumed_at TIMESTAMPTZ,
  consumed_by_user_id UUID REFERENCES users(id),
  revoked_at TIMESTAMPTZ,
  CHECK (
    (purpose = 'register' AND target_user_id IS NULL)
    OR (purpose = 'reset' AND target_user_id IS NOT NULL AND reserved_username IS NULL)
  )
);
CREATE INDEX account_tickets_active_idx ON account_tickets(purpose, expires_at) WHERE consumed_at IS NULL AND revoked_at IS NULL;

ALTER TABLE projects
  ADD COLUMN repo_normalized TEXT,
  ADD COLUMN repo_binding_version INT NOT NULL DEFAULT 0 CHECK (repo_binding_version >= 0),
  ADD COLUMN authz_version INT NOT NULL DEFAULT 1 CHECK (authz_version > 0),
  ADD COLUMN created_by_user_id UUID REFERENCES users(id),
  ADD COLUMN pending_transfer_to_user_id UUID REFERENCES users(id),
  ADD COLUMN pending_transfer_initiated_at TIMESTAMPTZ,
  ADD COLUMN updated_at TIMESTAMPTZ NOT NULL DEFAULT now();

CREATE INDEX projects_repo_normalized_idx ON projects(repo_normalized) WHERE repo_normalized IS NOT NULL;

CREATE TABLE project_memberships (
  id UUID PRIMARY KEY,
  project_id UUID NOT NULL REFERENCES projects(id),
  user_id UUID NOT NULL REFERENCES users(id),
  role TEXT NOT NULL CHECK (role IN ('owner', 'member')),
  joined_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  left_at TIMESTAMPTZ,
  leave_reason TEXT CHECK (leave_reason IS NULL OR leave_reason IN ('left', 'removed', 'user_disabled'))
);
CREATE UNIQUE INDEX project_memberships_active_user_idx
  ON project_memberships(project_id, user_id) WHERE left_at IS NULL;
CREATE UNIQUE INDEX project_memberships_active_owner_idx
  ON project_memberships(project_id) WHERE role = 'owner' AND left_at IS NULL;
CREATE INDEX project_memberships_user_lookup_idx
  ON project_memberships(user_id, joined_at DESC) WHERE left_at IS NULL;

CREATE TABLE project_invitations (
  id UUID PRIMARY KEY,
  project_id UUID NOT NULL REFERENCES projects(id),
  invited_by_user_id UUID NOT NULL REFERENCES users(id),
  invitee_user_id UUID NOT NULL REFERENCES users(id),
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'accepted', 'declined', 'revoked', 'expired')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  expires_at TIMESTAMPTZ NOT NULL,
  responded_at TIMESTAMPTZ
);
CREATE UNIQUE INDEX project_invitations_pending_idx
  ON project_invitations(project_id, invitee_user_id) WHERE status = 'pending';
CREATE INDEX project_invitations_invitee_idx
  ON project_invitations(invitee_user_id, status, created_at DESC);

CREATE TABLE agent_credentials (
  id UUID PRIMARY KEY,
  project_id UUID NOT NULL REFERENCES projects(id),
  membership_id UUID NOT NULL REFERENCES project_memberships(id),
  user_id UUID NOT NULL REFERENCES users(id),
  repo_binding_version INT NOT NULL CHECK (repo_binding_version > 0),
  label TEXT NOT NULL CHECK (length(trim(label)) BETWEEN 1 AND 80),
  public_id TEXT NOT NULL UNIQUE,
  token_last4 TEXT NOT NULL CHECK (length(token_last4) = 4),
  token_hash TEXT NOT NULL UNIQUE CHECK (token_hash ~ '^[a-f0-9]{64}$'),
  can_plan BOOLEAN NOT NULL DEFAULT false,
  planning_granted_by_user_id UUID REFERENCES users(id),
  planning_granted_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  expires_at TIMESTAMPTZ NOT NULL,
  last_used_at TIMESTAMPTZ,
  revoked_at TIMESTAMPTZ,
  revoked_by_user_id UUID REFERENCES users(id),
  revoke_reason TEXT
);
CREATE INDEX agent_credentials_project_active_idx
  ON agent_credentials(project_id, created_at DESC) WHERE revoked_at IS NULL;
CREATE INDEX agent_credentials_membership_active_idx
  ON agent_credentials(membership_id) WHERE revoked_at IS NULL;
CREATE INDEX agent_credentials_user_active_idx
  ON agent_credentials(user_id) WHERE revoked_at IS NULL;

CREATE TABLE audit_events (
  id UUID PRIMARY KEY,
  actor_user_id UUID REFERENCES users(id),
  actor_label TEXT NOT NULL,
  project_id UUID REFERENCES projects(id),
  action TEXT NOT NULL,
  target_type TEXT,
  target_id TEXT,
  outcome TEXT NOT NULL CHECK (outcome IN ('success', 'denied', 'failure')),
  request_id TEXT,
  metadata JSONB NOT NULL DEFAULT '{}',
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX audit_events_project_idx ON audit_events(project_id, created_at DESC);
CREATE INDEX audit_events_actor_idx ON audit_events(actor_user_id, created_at DESC);
