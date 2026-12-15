CREATE TABLE "jmap_submissions" (
	"id" uuid PRIMARY KEY NOT NULL,
	"account_id" uuid NOT NULL,
	"identity_id" text NOT NULL,
	"email_id" uuid NOT NULL,
	"thread_id" uuid NOT NULL,
	"envelope" jsonb NOT NULL,
	"send_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "jmap_submissions" ADD CONSTRAINT "jmap_submissions_id_outbound_messages_id_fk" FOREIGN KEY ("id") REFERENCES "public"."outbound_messages"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "jmap_submissions" ADD CONSTRAINT "jmap_submissions_account_id_mail_accounts_id_fk" FOREIGN KEY ("account_id") REFERENCES "public"."mail_accounts"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "jmap_submissions_account_idx" ON "jmap_submissions" USING btree ("account_id","send_at");--> statement-breakpoint
CREATE FUNCTION jmap_submissions_changed() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'INSERT' THEN
    PERFORM jmap_log(NEW.account_id, 'EmailSubmission', NEW.id, 'created', false);
  ELSE
    PERFORM jmap_log(OLD.account_id, 'EmailSubmission', OLD.id, 'destroyed', false);
  END IF;
  RETURN NULL;
END $$;
--> statement-breakpoint
CREATE TRIGGER jmap_submissions_changed AFTER INSERT OR DELETE ON jmap_submissions
FOR EACH ROW EXECUTE FUNCTION jmap_submissions_changed();
--> statement-breakpoint
-- Delivery progress changes the submission's deliveryStatus.
CREATE FUNCTION jmap_delivery_changed() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  acct uuid;
BEGIN
  IF (NEW.status, NEW.last_response) IS DISTINCT FROM (OLD.status, OLD.last_response) THEN
    SELECT account_id INTO acct FROM jmap_submissions WHERE id = NEW.message_id;
    IF acct IS NOT NULL THEN
      PERFORM jmap_log(acct, 'EmailSubmission', NEW.message_id, 'updated', false);
    END IF;
  END IF;
  RETURN NULL;
END $$;
--> statement-breakpoint
CREATE TRIGGER jmap_delivery_changed AFTER UPDATE ON outbound_recipients
FOR EACH ROW EXECUTE FUNCTION jmap_delivery_changed();
--> statement-breakpoint
-- The account's display name is its Identity's name.
CREATE FUNCTION jmap_identity_changed() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.display_name IS DISTINCT FROM OLD.display_name THEN
    PERFORM jmap_log(NEW.id, 'Identity', NEW.id, 'updated', false);
  END IF;
  RETURN NULL;
END $$;
--> statement-breakpoint
CREATE TRIGGER jmap_identity_changed AFTER UPDATE ON mail_accounts
FOR EACH ROW EXECUTE FUNCTION jmap_identity_changed();
