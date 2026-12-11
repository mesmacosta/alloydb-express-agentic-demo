-- IdeaVault Schema for AlloyDB Express (PostgreSQL 18)
-- Prerequisite: Grant roles/aiplatform.user to your AlloyDB service agent
-- and enable flag google_ml_integration.enable_model_support = 'on'

-- 1. Enable vector & in-database Vertex AI integration extensions
CREATE EXTENSION IF NOT EXISTS pgcrypto;
CREATE EXTENSION IF NOT EXISTS vector;
CREATE EXTENSION IF NOT EXISTS google_ml_integration;
CREATE EXTENSION IF NOT EXISTS alloydb_scann CASCADE;

-- Note: `google_ml_integration.enable_model_support = 'on'` is configured as an
-- instance database flag in `scripts/provision-express.sh` (PostgreSQL rejects changing
-- it via session-level `SET`).
-- Upgrade Note: For pre-existing clusters provisioned with an older google_ml_integration
-- version that lacks ai.generate(), run: ALTER EXTENSION google_ml_integration UPDATE;

-- 2. Core ideas table with 100% in-database automatic embeddings
-- Notice: Node.js / Python / MCP agents never compute vectors in app code!
CREATE TABLE IF NOT EXISTS ideas (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    title TEXT NOT NULL,
    notes TEXT NOT NULL,
    tags TEXT[] NOT NULL DEFAULT '{}',
    source TEXT NOT NULL DEFAULT 'web' CHECK (source IN ('web', 'mcp-agent', 'sandbox-test')),
    status TEXT NOT NULL DEFAULT 'seed' CHECK (status IN ('seed', 'prototyping', 'shipped')),
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),

    -- AlloyDB automatically computes and stores a 768-dim embedding on INSERT/UPDATE
    idea_embedding vector(768) GENERATED ALWAYS AS (
        embedding('text-embedding-005', title || ': ' || notes)::vector
    ) STORED
);

-- 3. Vector Index Strategy:
-- HNSW works immediately on an empty table (0 rows) during fresh agent test runs.
CREATE INDEX IF NOT EXISTS ideas_embedding_hnsw_idx
    ON ideas USING hnsw (idea_embedding vector_cosine_ops);

-- 4. Retire legacy Mission Control swarm table and create single logged Roundtable table
-- Intentionally has NO generated vector column ($0 extra embedding spend on run persistence).
DROP INDEX IF EXISTS swarm_ephemeral_tasks_run_status_idx;
DROP TABLE IF EXISTS swarm_ephemeral_tasks;

CREATE TABLE IF NOT EXISTS roundtable_runs (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    starter_key TEXT,
    before_card JSONB NOT NULL,
    current_card JSONB NOT NULL,
    overlap_matches JSONB NOT NULL DEFAULT '[]'::jsonb,
    turns JSONB NOT NULL DEFAULT '[]'::jsonb,
    verdict TEXT CHECK (verdict IS NULL OR verdict IN ('promote', 'pivot', 'merge', 'reject')),
    status TEXT NOT NULL CHECK (status IN ('completed', 'stopped', 'failed', 'budget_capped')),
    promoted_idea_id UUID REFERENCES ideas(id) ON DELETE SET NULL,
    llm_calls INT NOT NULL DEFAULT 0,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- Idempotently upgrade existing roundtable_runs CHECK constraint to support 'reject' verdicts
DO $$
DECLARE
    c_name TEXT;
BEGIN
    FOR c_name IN
        SELECT conname
          FROM pg_constraint
         WHERE conrelid = 'roundtable_runs'::regclass
           AND contype = 'c'
           AND pg_get_constraintdef(oid) ILIKE '%verdict%'
    LOOP
        EXECUTE format('ALTER TABLE roundtable_runs DROP CONSTRAINT %I', c_name);
    END LOOP;
    ALTER TABLE roundtable_runs
        ADD CONSTRAINT roundtable_runs_verdict_check
        CHECK (verdict IS NULL OR verdict IN ('promote', 'pivot', 'merge', 'reject'));
END $$;

CREATE UNIQUE INDEX IF NOT EXISTS roundtable_runs_promoted_idea_uidx
    ON roundtable_runs (promoted_idea_id)
    WHERE promoted_idea_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS roundtable_runs_created_at_idx
    ON roundtable_runs (created_at DESC);

-- Optional Production Upgrade: Once your vault grows (or with deferred AUTO mode flags enabled),
-- AlloyDB's proprietary ScaNN index unlocks Google-grade recall and throughput:
-- CREATE INDEX ideas_embedding_scann_idx
--     ON ideas USING scann (idea_embedding cosine) WITH (MODE = 'AUTO');
