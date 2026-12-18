ALTER TABLE "apps" ADD COLUMN "default_quota_bytes" bigint;--> statement-breakpoint
ALTER TABLE "apps" ADD COLUMN "max_storage_bytes" bigint;--> statement-breakpoint
ALTER TABLE "mail_accounts" ADD COLUMN "quota_bytes" bigint;--> statement-breakpoint
ALTER TABLE "mail_accounts" ADD COLUMN "used_bytes" bigint DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "mail_accounts" ADD COLUMN "message_count" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "mail_accounts" ADD COLUMN "quota_warned_at" timestamp with time zone;--> statement-breakpoint
UPDATE "mail_accounts" a SET "used_bytes" = u.bytes, "message_count" = u.n
FROM (SELECT account_id, coalesce(sum(size), 0)::bigint AS bytes, count(*)::integer AS n
      FROM "messages" GROUP BY account_id) u
WHERE a.id = u.account_id;--> statement-breakpoint
-- Usage counters follow every stored and deleted message, whoever writes it.
CREATE FUNCTION quota_count() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'INSERT' THEN
    UPDATE mail_accounts SET used_bytes = used_bytes + NEW.size, message_count = message_count + 1
    WHERE id = NEW.account_id;
  ELSE
    UPDATE mail_accounts SET used_bytes = greatest(used_bytes - OLD.size, 0),
      message_count = greatest(message_count - 1, 0)
    WHERE id = OLD.account_id;
  END IF;
  RETURN NULL;
END $$;--> statement-breakpoint
CREATE TRIGGER messages_quota_count AFTER INSERT OR DELETE ON messages
FOR EACH ROW EXECUTE FUNCTION quota_count();
