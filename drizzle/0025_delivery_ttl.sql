ALTER TYPE "public"."outbound_recipient_status" ADD VALUE 'expired';--> statement-breakpoint
ALTER TABLE "outbound_messages" ADD COLUMN "expires_at" timestamp with time zone;