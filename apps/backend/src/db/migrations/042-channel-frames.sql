-- 042: the cross-pod channel frame relay (#271, M28 item 28.2). A frame the
-- console API sends to an agent whose session channel lives on ANOTHER pod
-- (a permission answer, a save-point request, a skill confirmation) is
-- written here and announced on `jukebox_channel`; the pod holding the
-- channel reads, sends and deletes it. Additive and re-runnable.
--
-- The payload is a session frame: conversation-adjacent content. It is
-- never logged or audited (invariant 9), and it cascades with the agent so a
-- deletion does not leave frames behind. `id` is the delivery order; the
-- drain reads in id order and deletes exactly the ids it sent.
CREATE TABLE IF NOT EXISTS channel_frames (
  id bigserial PRIMARY KEY,
  agent_id uuid NOT NULL REFERENCES agents(id) ON DELETE CASCADE,
  frame jsonb NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS channel_frames_agent_order
  ON channel_frames (agent_id, id);
