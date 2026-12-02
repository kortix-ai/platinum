-- Web Bot Auth for browsers (browsers/webBotAuth.ts): the hash of the token a browser's guest
-- signer presents to have its requests signed. Expand-only: null (not signed) for every existing
-- browser, and a nullable column with no default is a catalog-only ADD COLUMN.
ALTER TABLE "browsers" ADD COLUMN IF NOT EXISTS "web_bot_auth_token_hash" text;
