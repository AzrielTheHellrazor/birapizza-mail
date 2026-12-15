CREATE TABLE "app_domains" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"app_id" uuid NOT NULL,
	"domain" text NOT NULL,
	"verification_token" text NOT NULL,
	"verified_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "app_domains_app_domain_unique" UNIQUE("app_id","domain")
);
--> statement-breakpoint
ALTER TABLE "dkim_keys" DROP CONSTRAINT "dkim_keys_domain_selector_unique";--> statement-breakpoint
ALTER TABLE "mail_accounts" DROP CONSTRAINT "mail_accounts_app_local_part_unique";--> statement-breakpoint
ALTER TABLE "app_domains" ADD CONSTRAINT "app_domains_app_id_apps_id_fk" FOREIGN KEY ("app_id") REFERENCES "public"."apps"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "app_domains_verified_domain_unique" ON "app_domains" USING btree ("domain") WHERE "app_domains"."verified_at" is not null;--> statement-breakpoint
CREATE INDEX "mail_accounts_app_id_idx" ON "mail_accounts" USING btree ("app_id");--> statement-breakpoint
ALTER TABLE "dkim_keys" ADD CONSTRAINT "dkim_keys_app_domain_selector_unique" UNIQUE("app_id","domain","selector");