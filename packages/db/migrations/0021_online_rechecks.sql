CREATE TABLE IF NOT EXISTS online_rechecks (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org uuid NOT NULL REFERENCES organizations(id),
  document_id uuid NOT NULL REFERENCES documents(id),
  rechecked boolean NOT NULL DEFAULT true,
  rechecked_by text NOT NULL,
  rechecked_at timestamptz NOT NULL DEFAULT now(),
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE UNIQUE INDEX IF NOT EXISTS online_rechecks_org_doc_idx ON online_rechecks (org, document_id);
