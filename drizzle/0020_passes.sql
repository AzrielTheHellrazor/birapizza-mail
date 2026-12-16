CREATE TYPE "public"."pass_status" AS ENUM('active', 'suspended', 'revoked');--> statement-breakpoint
CREATE TABLE "passes" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"code_hash" text NOT NULL,
	"code_hint" text NOT NULL,
	"note" text,
	"email" text,
	"bound_at" timestamp with time zone,
	"max_apps" integer DEFAULT 1 NOT NULL,
	"features" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"max_daily_send_limit" integer DEFAULT 200 NOT NULL,
	"max_accounts" integer,
	"base_domain_access" boolean DEFAULT false NOT NULL,
	"status" "pass_status" DEFAULT 'active' NOT NULL,
	"expires_at" timestamp with time zone,
	"last_login_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "passes_code_hash_unique" UNIQUE("code_hash"),
	CONSTRAINT "passes_email_unique" UNIQUE("email")
);
--> statement-breakpoint
ALTER TABLE "apps" ADD COLUMN "owner_pass_id" uuid;--> statement-breakpoint
ALTER TABLE "apps" ADD COLUMN "suspended_by_pass" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "apps" ADD CONSTRAINT "apps_owner_pass_id_passes_id_fk" FOREIGN KEY ("owner_pass_id") REFERENCES "public"."passes"("id") ON DELETE restrict ON UPDATE no action;