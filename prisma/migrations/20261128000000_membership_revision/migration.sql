ALTER TABLE "organization_memberships"
  ADD COLUMN "revision" INTEGER NOT NULL DEFAULT 1,
  ADD CONSTRAINT "organization_memberships_revision_positive" CHECK ("revision" > 0);
