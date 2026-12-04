"""Add import_sources and immutable imported_observations tables.

Revision ID: 0002_imported_observations
Revises: 0001_initial_schema
Create Date: 2026-12-04 19:40:00+06:00
"""
from __future__ import annotations

from alembic import op
import sqlalchemy as sa

revision = "0002_imported_observations"
down_revision = "0001_initial_schema"
branch_labels = None
depends_on = None


def upgrade() -> None:
    op.create_table(
        "import_sources",
        sa.Column("source_key", sa.String(128), primary_key=True),
        sa.Column("fixture_family", sa.String(32), nullable=False),
        sa.Column("scenario_id", sa.String(64), nullable=False),
        sa.Column("file_path", sa.Text(), nullable=False),
        sa.Column("sha256", sa.String(64), nullable=False),
        sa.Column("reading_mode", sa.String(32), nullable=False),
        sa.Column("window_start_original", sa.String(64), nullable=True),
        sa.Column("window_start_utc", sa.String(64), nullable=True),
        sa.Column("window_end_original", sa.String(64), nullable=True),
        sa.Column("window_end_utc", sa.String(64), nullable=True),
        sa.Column("imported_at_utc", sa.String(64), nullable=False),
        sa.Column("unknown_identifiers_json", sa.Text(), nullable=False, server_default="[]"),
        sa.Column("requires_manual_review", sa.Boolean(), nullable=False, server_default=sa.false()),
        sa.Column("metadata_json", sa.Text(), nullable=False, server_default="{}"),
    )
    op.create_table(
        "imported_observations",
        sa.Column("dedup_key", sa.String(64), primary_key=True),
        sa.Column("source_key", sa.String(128), sa.ForeignKey("import_sources.source_key"), nullable=False),
        sa.Column("kind", sa.String(32), nullable=False),
        sa.Column("record_id", sa.String(128), nullable=False),
        sa.Column("entity_service", sa.String(128), nullable=False, index=True),
        sa.Column("original_timestamp", sa.String(64), nullable=True),
        sa.Column("timestamp_utc", sa.String(64), nullable=True),
        sa.Column("is_unknown_entity", sa.Boolean(), nullable=False, server_default=sa.false()),
        sa.Column("raw_payload_json", sa.Text(), nullable=False),
        sa.Column("raw_sha256", sa.String(64), nullable=False),
    )
    op.create_index("idx_obs_source_kind", "imported_observations", ["source_key", "kind"])


def downgrade() -> None:
    op.drop_index("idx_obs_source_kind", table_name="imported_observations")
    op.drop_table("imported_observations")
    op.drop_table("import_sources")
