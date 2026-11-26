-- CreateTable
CREATE TABLE "scheduled_posts" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "alias" TEXT NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'pending',
    "media_type" TEXT NOT NULL DEFAULT 'IMAGE',
    "image_urls" JSONB NOT NULL,
    "caption" TEXT NOT NULL DEFAULT '',
    "scheduled_for" TIMESTAMPTZ(6) NOT NULL,
    "template_id" TEXT,
    "source" TEXT NOT NULL DEFAULT 'n8n',
    "ig_container_id" TEXT,
    "ig_media_id" TEXT,
    "error_message" TEXT,
    "published_at" TIMESTAMPTZ(6),
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(6) NOT NULL,

    CONSTRAINT "scheduled_posts_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "scheduled_posts_status_scheduled_for_idx" ON "scheduled_posts"("status", "scheduled_for");

-- CreateIndex
CREATE INDEX "scheduled_posts_alias_scheduled_for_idx" ON "scheduled_posts"("alias", "scheduled_for");
