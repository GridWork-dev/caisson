// The account-membership schema (adopter accounts are multi-user organizations). The tenant key
// stays the opaque `account_id` (nothing downstream changed); this table is the ONLY new schema —
// it resolves which users belong to an account and with what role. In prod this is a numbered
// Drizzle migration; the DDL is owned here (the credits/schema.ts pattern).
//
// RLS is dual-GUC:
//   • member-list path  — `withTenant(accountId)` binds the account GUC → an owner lists their account's
//     members;
//   • login path        — `withUser(userId)` binds the user GUC → a signed-in user reads their OWN
//     memberships across accounts to resolve the active one (the account GUC is empty on this path, so
//     the account clause is false — the two paths never widen each other).
// Writes are account-scoped only: a member row can be inserted, changed or deleted only by a caller
// holding the account GUC (an owner via withTenant, or the user themselves for their personal account
// where account_id == user_id). The login path has a SELECT policy and nothing else. That has to be a
// policy of its own: a DELETE is checked against USING alone, so one policy for all commands would let
// a signed-in user delete memberships in every account they belong to.
import { TENANT_GUC, USER_GUC } from "@caisson-sh/tenancy-rls";

// `NULLIF(…, '')`: some poolers reset a custom GUC to '' instead of unsetting it, and '' must not match
// a row whose id is the empty string (see `buildTenantPolicySql`).
const POLICIES = `
CREATE POLICY account_member_isolation ON account_member
  USING (account_id = NULLIF(current_setting('${TENANT_GUC}', true), ''))
  WITH CHECK (account_id = NULLIF(current_setting('${TENANT_GUC}', true), ''));
CREATE POLICY account_member_own_rows ON account_member FOR SELECT
  USING (user_id = NULLIF(current_setting('${USER_GUC}', true), ''));
`;

/**
 * For a database that already has the table: replaces the single policy that earlier versions of
 * {@link ACCOUNT_MEMBER_SCHEMA_SQL} created. Run it once, as a new migration, in one transaction. A new
 * database does not need it. Rows and grants stay as they are.
 */
export const ACCOUNT_MEMBER_POLICY_MIGRATION_SQL = `
DROP POLICY IF EXISTS account_member_isolation ON account_member;
DROP POLICY IF EXISTS account_member_own_rows ON account_member;
${POLICIES}`;

export const ACCOUNT_MEMBER_SCHEMA_SQL = `
CREATE TABLE account_member (
  account_id text NOT NULL,
  user_id text NOT NULL,
  role text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (account_id, user_id),
  CONSTRAINT account_member_role_valid CHECK (role IN ('owner', 'seat'))
);

-- The login-resolution lookup is keyed by user_id (spans accounts).
CREATE INDEX account_member_user_idx ON account_member (user_id);

ALTER TABLE account_member ENABLE ROW LEVEL SECURITY;
ALTER TABLE account_member FORCE ROW LEVEL SECURITY;
GRANT SELECT, INSERT, UPDATE, DELETE ON account_member TO app;
${POLICIES}`;
