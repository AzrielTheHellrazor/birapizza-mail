CREATE TABLE "jmap_uploads" (
	"account_id" uuid NOT NULL,
	"blob_id" text NOT NULL,
	"type" text NOT NULL,
	"size" integer NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "jmap_uploads_account_id_blob_id_pk" PRIMARY KEY("account_id","blob_id")
);
--> statement-breakpoint
ALTER TABLE "jmap_uploads" ADD CONSTRAINT "jmap_uploads_account_id_mail_accounts_id_fk" FOREIGN KEY ("account_id") REFERENCES "public"."mail_accounts"("id") ON DELETE cascade ON UPDATE no action;