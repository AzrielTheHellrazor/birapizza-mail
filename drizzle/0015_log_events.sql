CREATE TABLE "log_events" (
	"id" bigint PRIMARY KEY GENERATED ALWAYS AS IDENTITY (sequence name "log_events_id_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 9223372036854775807 START WITH 1 CACHE 1),
	"time" timestamp with time zone DEFAULT now() NOT NULL,
	"level" text NOT NULL,
	"category" text NOT NULL,
	"message" text NOT NULL,
	"app_id" uuid,
	"account_id" uuid,
	"fields" jsonb DEFAULT '{}'::jsonb NOT NULL
);
--> statement-breakpoint
CREATE INDEX "log_events_time_idx" ON "log_events" USING btree ("time");--> statement-breakpoint
CREATE INDEX "log_events_app_time_idx" ON "log_events" USING btree ("app_id","time");--> statement-breakpoint
CREATE INDEX "log_events_category_time_idx" ON "log_events" USING btree ("category","time");