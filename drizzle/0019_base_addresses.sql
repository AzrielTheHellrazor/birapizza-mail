CREATE TABLE "base_addresses" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"app_id" uuid NOT NULL,
	"local_part" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "base_addresses_local_part_unique" UNIQUE("local_part")
);
--> statement-breakpoint
ALTER TABLE "base_addresses" ADD CONSTRAINT "base_addresses_app_id_apps_id_fk" FOREIGN KEY ("app_id") REFERENCES "public"."apps"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "base_addresses_app_id_idx" ON "base_addresses" USING btree ("app_id");