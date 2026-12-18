CREATE TABLE "vacation_replies" (
	"account_id" uuid NOT NULL,
	"sender" text NOT NULL,
	"sent_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "vacation_replies_account_id_sender_pk" PRIMARY KEY("account_id","sender")
);
--> statement-breakpoint
CREATE TABLE "vacation_responses" (
	"account_id" uuid PRIMARY KEY NOT NULL,
	"is_enabled" boolean DEFAULT false NOT NULL,
	"from_date" timestamp with time zone,
	"to_date" timestamp with time zone,
	"subject" text,
	"text_body" text,
	"html_body" text,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "mail_accounts" ADD COLUMN "rules" jsonb DEFAULT '[]'::jsonb NOT NULL;--> statement-breakpoint
ALTER TABLE "vacation_replies" ADD CONSTRAINT "vacation_replies_account_id_mail_accounts_id_fk" FOREIGN KEY ("account_id") REFERENCES "public"."mail_accounts"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "vacation_responses" ADD CONSTRAINT "vacation_responses_account_id_mail_accounts_id_fk" FOREIGN KEY ("account_id") REFERENCES "public"."mail_accounts"("id") ON DELETE cascade ON UPDATE no action;