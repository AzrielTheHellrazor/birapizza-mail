ALTER TABLE "mailboxes" ADD COLUMN "uid_validity" integer DEFAULT (extract(epoch from now()))::integer NOT NULL;--> statement-breakpoint
ALTER TABLE "mailboxes" ADD COLUMN "uid_next" integer DEFAULT 1 NOT NULL;--> statement-breakpoint
ALTER TABLE "message_mailboxes" ADD COLUMN "uid" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
-- Existing messages get UIDs in arrival order, and each mailbox's UIDNEXT follows them.
UPDATE "message_mailboxes" mm SET "uid" = n.uid
FROM (
  SELECT mm2.message_id, mm2.mailbox_id,
         row_number() OVER (PARTITION BY mm2.mailbox_id ORDER BY m.received_at, m.id)::integer AS uid
  FROM "message_mailboxes" mm2 JOIN "messages" m ON m.id = mm2.message_id
) n
WHERE mm.message_id = n.message_id AND mm.mailbox_id = n.mailbox_id;--> statement-breakpoint
UPDATE "mailboxes" b SET "uid_next" = COALESCE(
  (SELECT max(uid) + 1 FROM "message_mailboxes" WHERE mailbox_id = b.id), 1);--> statement-breakpoint
CREATE UNIQUE INDEX "message_mailboxes_mailbox_uid_unique" ON "message_mailboxes" USING btree ("mailbox_id","uid");--> statement-breakpoint
-- Every writer (MX, API, JMAP, IMAP) gets a UID from the mailbox's counter. The account's
-- change-log lock is taken first (the same lock jmap_log takes right after), so a UID is assigned
-- and committed in the same order as the change log, and the two locks are always taken in
-- the same order. UIDs are strictly ascending in commit order per mailbox.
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
  RETURN NEW;
END $$;--> statement-breakpoint
CREATE TRIGGER message_mailboxes_imap_uid BEFORE INSERT ON message_mailboxes
FOR EACH ROW EXECUTE FUNCTION imap_assign_uid();
