-- Also wake push listeners. Notifications are delivered at commit, so a listener reading the
-- change log afterwards sees the new rows; identical ones within a transaction are merged.
CREATE OR REPLACE FUNCTION jmap_log(p_account uuid, p_type text, p_object uuid, p_change text, p_counts boolean)
RETURNS void LANGUAGE plpgsql AS $$
BEGIN
  IF p_account IS NULL OR NOT EXISTS (SELECT 1 FROM mail_accounts WHERE id = p_account) THEN
    RETURN;
  END IF;
  PERFORM pg_advisory_xact_lock(hashtextextended('jmap:' || p_account::text, 0));
  INSERT INTO jmap_changes (account_id, type, object_id, change, counts_only)
  VALUES (p_account, p_type, p_object, p_change, p_counts);
  PERFORM pg_notify('jmap_changes', p_account::text);
END $$;
