-- AlterTable: capa 4:5 opcional nos Reels
ALTER TABLE "scheduled_posts" ADD COLUMN "cover_url" TEXT;

-- CreateTable: idempotência e histórico de Comentário -> Direct (Auto-DM)
CREATE TABLE "auto_dm_logs" (
    "comment_id" TEXT NOT NULL,
    "alias" TEXT NOT NULL,
    "media_id" TEXT,
    "username" TEXT,
    "comment_text" TEXT NOT NULL,
    "keyword" TEXT NOT NULL,
    "dm_sent" BOOLEAN NOT NULL DEFAULT false,
    "public_replied" BOOLEAN NOT NULL DEFAULT false,
    "error_message" TEXT,
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "auto_dm_logs_pkey" PRIMARY KEY ("comment_id")
);

CREATE INDEX "auto_dm_logs_alias_created_at_idx" ON "auto_dm_logs"("alias", "created_at");
