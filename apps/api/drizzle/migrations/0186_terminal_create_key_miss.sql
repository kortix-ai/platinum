-- Only the actor-scoped MISS may flow into a terminal CREATE. The first
-- unlocked lookup is a latency hint, never authority. A hit rolls this attempt
-- back before host booking; the ordinary keyed transaction then decides replay,
-- mismatch and corpse replacement. The unique key index still arbitrates a
-- writer arriving after this statement's snapshot.
CREATE OR REPLACE FUNCTION sandbox_spawn_terminal_key_miss(p_org text, p_actor text, p_key text)
RETURNS void LANGUAGE plpgsql VOLATILE AS $$
BEGIN
  IF EXISTS (SELECT 1 FROM sandbox_idempotency_keys
      WHERE org_id = p_org AND actor_key = p_actor AND key = p_key) THEN
    RAISE EXCEPTION USING ERRCODE = 'PTA04', MESSAGE = 'terminal create key requires resolution';
  END IF;
END $$;
