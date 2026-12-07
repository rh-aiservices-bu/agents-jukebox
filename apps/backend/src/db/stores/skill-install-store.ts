// Delivered offering skills (#368, M33 item 25.5; migration
// `032-agent-skill-installs.sql`). One confirmation per (agent, generation,
// skill): the channel records it when the session host answers
// `skill_installed`, and the next hello at the same generation skips the
// install. The row carries ids and a revision only, never skill content
// (invariant 9).
import type { Queryable } from '../connection.js';

export interface AgentSkillInstallInput {
  agentId: string;
  generation: number;
  skillId: string;
  revision: string;
}

/** The confirmed revision per skill id for one agent generation. */
export async function listAgentSkillInstalls(
  db: Queryable,
  agentId: string,
  generation: number,
): Promise<Map<string, string>> {
  const result = await db.query<{ skill_id: string; revision: string }>(
    'SELECT skill_id, revision FROM agent_skill_installs WHERE agent_id = $1 AND generation = $2',
    [agentId, generation],
  );
  return new Map(result.rows.map((row) => [row.skill_id, row.revision]));
}

/** Record (or refresh) one confirmation. A revision change on the same
 *  generation can only come from a hand-edited row; the install path always
 *  installs what it records, so the update keeps the table truthful. */
export async function recordAgentSkillInstall(
  db: Queryable,
  input: AgentSkillInstallInput,
): Promise<void> {
  await db.query(
    `INSERT INTO agent_skill_installs (agent_id, generation, skill_id, revision)
     VALUES ($1, $2, $3, $4)
     ON CONFLICT (agent_id, generation, skill_id)
     DO UPDATE SET revision = EXCLUDED.revision, installed_at = now()`,
    [input.agentId, input.generation, input.skillId, input.revision],
  );
}
