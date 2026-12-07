// Project-local pre-tool guard. Keep this self-contained: hooks are loaded in
// every issue worktree, while the Claude Code handover assets are gitignored.
const blockedCommands = [
  [
    /\bgit(?:\s+-C\s+\S+)?\s+push\b[^\n]*(?:--force(?:-with-lease)?\b|-f\b)/i,
    'Force pushes are forbidden',
  ],
  [/\bgit(?:\s+-C\s+\S+)?\s+reset\s+--hard\b/i, 'Hard reset is forbidden'],
  [/\bgit(?:\s+-C\s+\S+)?\s+clean\s+(?:-[a-z]*f[a-z]*\b|--force\b)/i, 'Force clean is forbidden'],
  [/\bgit(?:\s+-C\s+\S+)?\s+branch\s+-D(?=\s|$|[;&|])/, 'Force branch deletion is forbidden'],
  [/\bgit\s+(?:checkout|restore)\s+\.(?=\s|$|[;&|])/i, 'Discarding all changes is forbidden'],
  [/\bgit\s+stash\s+(?:drop|clear)\b/i, 'Discarding a stash is forbidden'],
  [
    /\brm\s+-(?=[a-z]*r)(?=[a-z]*f)[a-z]+\s+(?:\/|\*|~)(?=\s|$|[;&|])/i,
    'Recursive deletion of /, * or ~ is forbidden',
  ],
  [/\bchmod\s+-R\s+777\b/i, 'Recursive world-writable permissions are forbidden'],
  [/\b(?:curl|wget)\b[\s\S]*?\|\s*(?:ba)?sh\b/i, 'Piping a download to a shell is forbidden'],
  [/\bdd\b[^\n]*\bof=\/dev\//i, 'Writing to a block device is forbidden'],
  [/\bmkfs\./i, 'Formatting a filesystem is forbidden'],
  [/:\(\)\s*\{\s*:\s*\|\s*:\s*;/, 'Fork bomb is forbidden'],
  [/\bfork\s*\(\s*\)/i, 'Fork bomb is forbidden'],
  [
    /\b(?:kubectl|oc)\b[^\n;|]*\bdelete\b/i,
    'kubectl/oc delete requires the owner; do not run it',
    'sandbox-delete',
  ],
  [
    /\bhelm\b[^\n;|]*\b(?:uninstall|upgrade|rollback)\b/i,
    'Helm uninstall/deploy/rollback is owner-run only',
    'helm-mutation',
  ],
];

// #403 — the pilot seat's exception (owner decision 2026-12-03): the pilot
// may deploy/roll back the console in the DEVELOPMENT namespace and delete
// only the gate-prefixed agents it created there. It never uninstalls Helm,
// never touches another namespace and never deletes an object it did not
// create. The seat is declared by the orchestra loop (JUKEBOX_SEAT=pilot)
// and the namespace by JUKEBOX_DEV_NAMESPACE (default aj-dev). Read per call
// so a test can toggle them.
//
// The exception is evaluated PER SIMPLE COMMAND: a compound command that
// mixes an allowed mutation with a denied one (`… -n aj-dev && … -n prod`)
// is denied as a whole, and every namespace flag in a segment must name the
// development namespace (a trailing `--namespace=prod` wins at the CLI and
// must therefore never slip through). `oc` is treated exactly like
// `kubectl`.
const HELM_MUTATION = /\bhelm\b[^\n;|]*\b(?:uninstall|upgrade|rollback)\b/i;
const DELETE_MUTATION = /\b(?:kubectl|oc)\b[^\n;|]*\bdelete\b/i;

function isPilotSeat() {
  return process.env.JUKEBOX_SEAT === 'pilot';
}

function devNamespace() {
  return process.env.JUKEBOX_DEV_NAMESPACE || 'aj-dev';
}

function simpleCommands(command) {
  return command
    .split(/(?:&&|\|\||[;|\n])/)
    .map((segment) => segment.trim())
    .filter(Boolean);
}

/** Every namespace flag value in one simple command. */
function namespaceValues(segment) {
  const values = [];
  const pattern = /(?:^|\s)(?:-n|--namespace)(?:=|\s+)([^\s;&|]+)/g;
  let match = pattern.exec(segment);
  while (match !== null) {
    values.push(match[1]);
    match = pattern.exec(segment);
  }
  return values;
}

function devOnly(segment) {
  // The namespace name alone proves nothing if the command can point at a
  // different cluster or kubeconfig: `--context prod`/`--kubeconfig other`
  // can carry the same namespace name on another cluster, and a KUBECONFIG
  // assignment switches the whole process. A redirected target is never the
  // development namespace, so the exception does not apply (fail closed).
  if (/(?:^|\s)--context(?:=|\s)|(?:^|\s)--kubeconfig(?:=|\s)|(?:^|\s)KUBECONFIG=/i.test(segment))
    return false;
  const values = namespaceValues(segment);
  return values.length > 0 && values.every((value) => value === devNamespace());
}

function gatePrefixed(segment) {
  if (/--all\b|--selector\b|-l\b|--filename\b|-f\b|-k\b|--kustomize\b/i.test(segment)) return false;
  const tokens = segment.split(/\s+/).filter(Boolean);
  const at = tokens.findIndex((token) => token === 'delete');
  if (at === -1) return false;
  const namespaces = namespaceValues(segment);
  const rest = tokens
    .slice(at + 1)
    .filter((token) => !token.startsWith('-') && !namespaces.includes(token));
  // rest[0] is the resource kind: only sandboxes (an agent's runtime; the
  // console agent itself is deleted through the API), and every named
  // object must be gate-prefixed.
  return (
    rest.length >= 2 &&
    /^(?:sandbox|sandboxes)$/i.test(rest[0] ?? '') &&
    rest.slice(1).every((token) => /^gate-[a-z0-9][\w.-]*$/i.test(token))
  );
}

function pilotHelmAllowed(command) {
  if (!isPilotSeat()) return false;
  const mutations = simpleCommands(command).filter((segment) => HELM_MUTATION.test(segment));
  return (
    mutations.length > 0 &&
    mutations.every(
      (segment) =>
        /\b(?:upgrade|rollback)\b/i.test(segment) &&
        !/\buninstall\b/i.test(segment) &&
        devOnly(segment),
    )
  );
}

function pilotDeleteAllowed(command) {
  if (!isPilotSeat()) return false;
  const mutations = simpleCommands(command).filter((segment) => DELETE_MUTATION.test(segment));
  return (
    mutations.length > 0 && mutations.every((segment) => devOnly(segment) && gatePrefixed(segment))
  );
}

export function commandDenial(command) {
  for (const [pattern, reason, id] of blockedCommands) {
    if (!pattern.test(command)) continue;
    // The pilot's narrow exception covers its own deny class only; anything
    // else that matches (helm uninstall, another namespace, a non-gate
    // name, --all/-f/-k) still denies the whole command.
    if (id === 'helm-mutation' && pilotHelmAllowed(command)) continue;
    if (id === 'sandbox-delete' && pilotDeleteAllowed(command)) continue;
    return reason;
  }
  return undefined;
}

function protectedPath(path) {
  const parts = path.replaceAll('\\', '/').split('/');
  const basename = parts.at(-1);
  return (
    parts.includes('.git') ||
    basename === 'package-lock.json' ||
    basename === '.env' ||
    basename?.startsWith('.env.')
  );
}

export function editDenial(input) {
  const paths = [input.path, ...(Array.isArray(input.paths) ? input.paths : [])];
  const patch = typeof input.input === 'string' ? input.input : '';
  for (const match of patch.matchAll(
    /^\[([^#\r\n]+)#[0-9A-F]{4}\]|^\*\*\* (?:Add|Update|Delete|Move to) File: (.+)$|^MV\s+(.+)$/gm,
  )) {
    paths.push(match[1] ?? match[2] ?? match[3]);
  }
  const target = paths.find((path) => typeof path === 'string' && protectedPath(path));
  return target ? `Protected file cannot be edited: ${target}` : undefined;
}

export default function safety(pi) {
  pi.on('tool_call', (event) => {
    const { toolName, input } = event;
    if (toolName === 'bash' || toolName === 'eval') {
      const reason = commandDenial(
        String(toolName === 'bash' ? (input.command ?? '') : (input.code ?? '')),
      );
      if (reason) return { block: true, reason };
    }
    if (
      toolName === 'write' ||
      toolName === 'edit' ||
      toolName === 'apply_patch' ||
      toolName === 'ast_edit'
    ) {
      const reason = editDenial(input);
      if (reason) return { block: true, reason };
    }
  });
}
