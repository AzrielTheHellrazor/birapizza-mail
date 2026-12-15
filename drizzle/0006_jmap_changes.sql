CREATE TABLE "jmap_changes" (
	"modseq" bigint PRIMARY KEY GENERATED ALWAYS AS IDENTITY (sequence name "jmap_changes_modseq_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 9223372036854775807 START WITH 1 CACHE 1),
	"account_id" uuid NOT NULL,
	"type" text NOT NULL,
	"object_id" uuid NOT NULL,
	"change" text NOT NULL,
	"counts_only" boolean DEFAULT false NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE INDEX "jmap_changes_account_type_modseq" ON "jmap_changes" USING btree ("account_id","type","modseq");--> statement-breakpoint
-- Writes one change row. Changes of one account are serialized by a transaction-scoped advisory
-- lock, so modseq order equals commit order per account and a client never skips a change that
-- commits late. Rows for an account that is being deleted are not written.
CREATE FUNCTION jmap_log(p_account uuid, p_type text, p_object uuid, p_change text, p_counts boolean)
RETURNS void LANGUAGE plpgsql AS $$
BEGIN
  IF p_account IS NULL OR NOT EXISTS (SELECT 1 FROM mail_accounts WHERE id = p_account) THEN
    RETURN;
  END IF;
  PERFORM pg_advisory_xact_lock(hashtextextended('jmap:' || p_account::text, 0));
  INSERT INTO jmap_changes (account_id, type, object_id, change, counts_only)
  VALUES (p_account, p_type, p_object, p_change, p_counts);
END $$;
--> statement-breakpoint
CREATE FUNCTION jmap_mailboxes_changed() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'INSERT' THEN
    PERFORM jmap_log(NEW.account_id, 'Mailbox', NEW.id, 'created', false);
  ELSIF TG_OP = 'DELETE' THEN
    PERFORM jmap_log(OLD.account_id, 'Mailbox', OLD.id, 'destroyed', false);
  ELSIF (NEW.name, NEW.parent_id, NEW.role, NEW.sort_order)
        IS DISTINCT FROM (OLD.name, OLD.parent_id, OLD.role, OLD.sort_order) THEN
    PERFORM jmap_log(NEW.account_id, 'Mailbox', NEW.id, 'updated', false);
  END IF;
  RETURN NULL;
END $$;
--> statement-breakpoint
CREATE TRIGGER jmap_mailboxes_changed AFTER INSERT OR UPDATE OR DELETE ON mailboxes
FOR EACH ROW EXECUTE FUNCTION jmap_mailboxes_changed();
--> statement-breakpoint
CREATE FUNCTION jmap_messages_changed() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  others boolean;
  mb uuid;
BEGIN
  IF TG_OP = 'INSERT' THEN
    PERFORM jmap_log(NEW.account_id, 'Email', NEW.id, 'created', false);
    others := EXISTS (SELECT 1 FROM messages
                      WHERE account_id = NEW.account_id AND thread_id = NEW.thread_id AND id <> NEW.id);
    PERFORM jmap_log(NEW.account_id, 'Thread', NEW.thread_id,
                     CASE WHEN others THEN 'updated' ELSE 'created' END, false);
  ELSIF TG_OP = 'DELETE' THEN
    PERFORM jmap_log(OLD.account_id, 'Email', OLD.id, 'destroyed', false);
    others := EXISTS (SELECT 1 FROM messages
                      WHERE account_id = OLD.account_id AND thread_id = OLD.thread_id);
    PERFORM jmap_log(OLD.account_id, 'Thread', OLD.thread_id,
                     CASE WHEN others THEN 'updated' ELSE 'destroyed' END, false);
  ELSIF NEW.keywords IS DISTINCT FROM OLD.keywords THEN
    PERFORM jmap_log(NEW.account_id, 'Email', NEW.id, 'updated', false);
    -- Unread counts of its mailboxes change with $seen.
    IF ('$seen' = ANY (NEW.keywords)) IS DISTINCT FROM ('$seen' = ANY (OLD.keywords)) THEN
      FOR mb IN SELECT mailbox_id FROM message_mailboxes WHERE message_id = NEW.id LOOP
        PERFORM jmap_log(NEW.account_id, 'Mailbox', mb, 'updated', true);
      END LOOP;
    END IF;
  END IF;
  RETURN NULL;
END $$;
--> statement-breakpoint
CREATE TRIGGER jmap_messages_changed AFTER INSERT OR UPDATE OR DELETE ON messages
FOR EACH ROW EXECUTE FUNCTION jmap_messages_changed();
--> statement-breakpoint
CREATE FUNCTION jmap_message_mailboxes_changed() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  r message_mailboxes%ROWTYPE;
  acct uuid;
BEGIN
  IF TG_OP = 'INSERT' THEN r := NEW; ELSE r := OLD; END IF;
  SELECT account_id INTO acct FROM mailboxes WHERE id = r.mailbox_id;
  IF acct IS NOT NULL THEN
    PERFORM jmap_log(acct, 'Mailbox', r.mailbox_id, 'updated', true);
  ELSE
    SELECT account_id INTO acct FROM messages WHERE id = r.message_id;
  END IF;
  IF EXISTS (SELECT 1 FROM messages WHERE id = r.message_id) THEN
    PERFORM jmap_log(acct, 'Email', r.message_id, 'updated', false);
  END IF;
  RETURN NULL;
END $$;
--> statement-breakpoint
CREATE TRIGGER jmap_message_mailboxes_changed AFTER INSERT OR DELETE ON message_mailboxes
FOR EACH ROW EXECUTE FUNCTION jmap_message_mailboxes_changed();
--> statement-breakpoint
CREATE FUNCTION jmap_account_deleted() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  DELETE FROM jmap_changes WHERE account_id = OLD.id;
  RETURN NULL;
END $$;
--> statement-breakpoint
CREATE TRIGGER jmap_account_deleted AFTER DELETE ON mail_accounts
FOR EACH ROW EXECUTE FUNCTION jmap_account_deleted();
