CREATE TABLE "imap_expunged" (
	"mailbox_id" uuid NOT NULL,
	"uid" integer NOT NULL,
	"modseq" bigint NOT NULL,
	CONSTRAINT "imap_expunged_mailbox_id_uid_pk" PRIMARY KEY("mailbox_id","uid")
);
--> statement-breakpoint
ALTER TABLE "message_mailboxes" ADD COLUMN "modseq" bigint DEFAULT 1 NOT NULL;--> statement-breakpoint
ALTER TABLE "imap_expunged" ADD CONSTRAINT "imap_expunged_mailbox_id_mailboxes_id_fk" FOREIGN KEY ("mailbox_id") REFERENCES "public"."mailboxes"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "imap_expunged_mailbox_modseq" ON "imap_expunged" USING btree ("mailbox_id","modseq");--> statement-breakpoint
-- One sequence for every mailbox: a mod-sequence only has to grow within a mailbox. Values are
-- taken under the account's change-log lock (as UIDs are), so per account they grow in commit
-- order and a CHANGEDSINCE client never misses a change that commits late.
CREATE SEQUENCE "imap_modseq_seq" START WITH 2;--> statement-breakpoint
CREATE OR REPLACE FUNCTION imap_assign_uid() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  acct uuid;
BEGIN
  SELECT account_id INTO acct FROM mailboxes WHERE id = NEW.mailbox_id;
  IF acct IS NOT NULL THEN
    PERFORM pg_advisory_xact_lock(hashtextextended('jmap:' || acct::text, 0));
  END IF;
  UPDATE mailboxes SET uid_next = uid_next + 1 WHERE id = NEW.mailbox_id
  RETURNING uid_next - 1 INTO NEW.uid;
  NEW.modseq := nextval('imap_modseq_seq');
  RETURN NEW;
END $$;--> statement-breakpoint
CREATE FUNCTION imap_keywords_modseq() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  PERFORM pg_advisory_xact_lock(hashtextextended('jmap:' || NEW.account_id::text, 0));
  UPDATE message_mailboxes SET modseq = nextval('imap_modseq_seq') WHERE message_id = NEW.id;
  RETURN NULL;
END $$;--> statement-breakpoint
CREATE TRIGGER messages_imap_modseq AFTER UPDATE OF keywords ON messages
FOR EACH ROW WHEN (NEW.keywords IS DISTINCT FROM OLD.keywords)
EXECUTE FUNCTION imap_keywords_modseq();--> statement-breakpoint
-- Removals are remembered for QRESYNC. When the mailbox itself is being deleted it is already
-- gone here, and nothing needs remembering.
CREATE FUNCTION imap_remember_expunge() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  acct uuid;
BEGIN
  SELECT account_id INTO acct FROM mailboxes WHERE id = OLD.mailbox_id;
  IF acct IS NULL THEN
    RETURN NULL;
  END IF;
  PERFORM pg_advisory_xact_lock(hashtextextended('jmap:' || acct::text, 0));
  INSERT INTO imap_expunged (mailbox_id, uid, modseq)
  VALUES (OLD.mailbox_id, OLD.uid, nextval('imap_modseq_seq'))
  ON CONFLICT DO NOTHING;
  RETURN NULL;
END $$;--> statement-breakpoint
CREATE TRIGGER message_mailboxes_imap_expunged AFTER DELETE ON message_mailboxes
FOR EACH ROW EXECUTE FUNCTION imap_remember_expunge();
