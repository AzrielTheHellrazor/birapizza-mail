CREATE TABLE "domain_catch_all" (
	"domain" text PRIMARY KEY NOT NULL,
	"app_id" uuid NOT NULL,
	"account_id" uuid NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "mail_accounts" ADD COLUMN "plus_addressing" boolean DEFAULT true NOT NULL;--> statement-breakpoint
ALTER TABLE "domain_catch_all" ADD CONSTRAINT "domain_catch_all_app_id_apps_id_fk" FOREIGN KEY ("app_id") REFERENCES "public"."apps"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "domain_catch_all" ADD CONSTRAINT "domain_catch_all_account_id_mail_accounts_id_fk" FOREIGN KEY ("account_id") REFERENCES "public"."mail_accounts"("id") ON DELETE cascade ON UPDATE no action;