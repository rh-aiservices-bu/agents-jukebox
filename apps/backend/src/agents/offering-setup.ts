// The ONE offering-setup computation (#367): which required connection is
// missing, by id/binding only. Three callers — provisioning (the create
// response), `GET /api/agents/:id/setup`, and the credential-save auto-start
// hook — share this shape; a second copy is where the wire surfaces drift.
import type {
  AgentSetupMissingItem,
  AgentSetupResponse,
  OfferingConnection,
} from '@agents-jukebox/shared';

/** One relayed credential as the setup computation needs it: its label and,
 *  when linked (#455), the offering connection it satisfies. */
export interface CredentialLink {
  name: string;
  connectionId?: string;
}

export interface OfferingSetupInput {
  connections: readonly OfferingConnection[];
  /** Logical bindingRef -> registered provider name, or undefined. */
  resolveBinding(bindingRef: string): Promise<string | undefined>;
  attachedProviderNames: readonly string[];
  credentials: readonly CredentialLink[];
}

/** `ready` is true when no required connection is missing; declaring the
 *  offering's connections is the caller's job (the agent row records them). */
export async function computeOfferingSetup(input: OfferingSetupInput): Promise<AgentSetupResponse> {
  const attached = new Set(input.attachedProviderNames);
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
    } else if (
      !input.credentials.some(
        (credential) =>
          credential.connectionId === connection.id ||
          // The pre-040 convention: a credential named after the connection.
          (credential.connectionId === undefined && credential.name === connection.id),
      )
    ) {
      missing.push({ kind: 'connection', name: connection.id });
    }
  }
  return { ready: missing.length === 0, missing };
}
