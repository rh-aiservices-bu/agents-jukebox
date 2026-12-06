// The ONE offering-setup computation (#367): which required connection is
// missing, by id/binding only. Three callers — provisioning (the create
// response), `GET /api/agents/:id/setup`, and the credential-save auto-start
// hook — share this shape; a second copy is where the wire surfaces drift.
import type {
  AgentSetupMissingItem,
  AgentSetupResponse,
  OfferingConnection,
} from '@agents-jukebox/shared';

export interface OfferingSetupInput {
  connections: readonly OfferingConnection[];
  /** Logical bindingRef -> registered provider name, or undefined. */
  resolveBinding(bindingRef: string): Promise<string | undefined>;
  attachedProviderNames: readonly string[];
  credentialNames: readonly string[];
}

/** `ready` is true when no required connection is missing; declaring the
 *  offering's connections is the caller's job (the agent row records them). */
export async function computeOfferingSetup(input: OfferingSetupInput): Promise<AgentSetupResponse> {
  const attached = new Set(input.attachedProviderNames);
  const credentials = new Set(input.credentialNames);
  const missing: AgentSetupMissingItem[] = [];
  for (const connection of input.connections) {
    if (!connection.required) {
      continue;
    }
    if (connection.source === 'organization') {
      const bindingRef = connection.bindingRef;
      const provider =
        bindingRef === undefined ? undefined : await input.resolveBinding(bindingRef);
      if (provider === undefined) {
        missing.push({
          kind: 'shared-provider',
          name: bindingRef ?? connection.id,
          ...(bindingRef !== undefined ? { bindingRef } : {}),
        });
      } else if (!attached.has(provider)) {
        // The logical binding resolved to a provider name; the provider is
        // not attached yet (the follow-up `binding_ref` mapping lands as a
        // separate issue).
        missing.push({
          kind: 'binding',
          name: connection.id,
          bindingRef: bindingRef ?? '',
          sharedProvider: provider,
        });
      }
    } else if (!credentials.has(connection.id)) {
      // `agent_credentials` has no connectionId column; the documented
      // convention is a credential whose name is the connection id.
      missing.push({ kind: 'connection', name: connection.id });
    }
  }
  return { ready: missing.length === 0, missing };
}
