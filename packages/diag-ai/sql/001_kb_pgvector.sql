CREATE EXTENSION IF NOT EXISTS vector;

CREATE TABLE IF NOT EXISTS kb_documents (
  id text PRIMARY KEY,
  code text NOT NULL,
  content text NOT NULL,
  kb_version text NOT NULL,
  embedding_model text NOT NULL,
  embedding vector(384) NOT NULL,
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS kb_documents_embedding_hnsw
  ON kb_documents USING hnsw (embedding vector_cosine_ops);

CREATE INDEX IF NOT EXISTS kb_documents_model ON kb_documents (embedding_model);
