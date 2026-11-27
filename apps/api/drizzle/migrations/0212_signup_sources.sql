CREATE TABLE "signup_sources" (
	"user_id" text PRIMARY KEY NOT NULL,
	"heard_from" text,
	"heard_from_other" text,
	"utm_source" text,
	"utm_medium" text,
	"utm_campaign" text,
	"referrer_host" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"presented_at" timestamp with time zone,
	"answered_at" timestamp with time zone,
	CONSTRAINT "signup_sources_source" CHECK ("signup_sources"."heard_from" IN ('ChatGPT', 'Claude', 'Perplexity', 'Google search', 'Gemini or Google AI', 'GitHub', 'LangChain or another framework''s docs', 'MCP Registry or a directory', 'X (Twitter)', 'Hacker News', 'Reddit', 'YouTube', 'A friend or colleague', 'Kortix', 'Other')),
	CONSTRAINT "signup_sources_other" CHECK ("signup_sources"."heard_from_other" IS NULL OR "signup_sources"."heard_from" = 'Other'),
	CONSTRAINT "signup_sources_lengths" CHECK (length("signup_sources"."heard_from_other") <= 100 AND length("signup_sources"."utm_source") <= 200 AND length("signup_sources"."utm_medium") <= 200 AND length("signup_sources"."utm_campaign") <= 200 AND length("signup_sources"."referrer_host") <= 253)
);
--> statement-breakpoint
ALTER TABLE "signup_sources" ADD CONSTRAINT "signup_sources_user_id_bauth_user_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."bauth_user"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "signup_sources_created_idx" ON "signup_sources" USING btree ("created_at");