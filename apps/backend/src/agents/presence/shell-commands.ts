/** tmux's `pane_current_command` words that mean an interactive shell.
 *  The collector counts them for the `shell_panes` log annotation only
 *  (never an exclusion — collector.ts's r2 HIGH note), and #198's read path
 *  rejects one as a catalog `argv[0]`: a `["bash"]` row would start a login
 *  shell instead of the harness and be counted as both a harness and a shell
 *  pane. Dependency-free so both the collector and `term/bootstrap.ts` import
 *  it without pulling either module graph. */
export const SHELL_COMMANDS: Readonly<Record<string, true>> = {
  bash: true,
  sh: true,
  zsh: true,
  dash: true,
  fish: true,
};

/** Command-position words bash treats specially: its reserved words (the
 *  grammar consumes them before any command runs) plus the builtins that
 *  terminate, replace, shadow or block the command (the stdin consumers
 *  read the pty to EOF, so the harness never starts without a C-d). #198's
 *  read path and the wrapper's `assertHarnessArgv` both reject one as an
 *  `argv[0]`: bash resolves a builtin before a binary of the same name, so
 *  such a word can never start the intended harness anyway — rejecting it
 *  is the truthful behavior, not a restriction. Reserved words are worse in
 *  the composed `bash -lc` script: `while`/`for`/`if` at command position is
 *  a parse error that kills the whole script before the tap, trap, exit hint
 *  and login shell can run, and `exit`/`logout` end the pane at that word.
 *  Dependency-free for the same reason as `SHELL_COMMANDS`; lookups compare
 *  to the literal `true`, so a prototype-chain member never matches. */
export const SHELL_SPECIAL_WORDS: Readonly<Record<string, true>> = {
  // bash reserved words — grammar at command position, not a command.
  if: true,
  // The value is the boolean `true`, never a function, so the table is not
  // thenable; only bracket lookups compare against it.
  // biome-ignore lint/suspicious/noThenProperty: `then` is a reserved word in a string-keyed table, not a thenable's callback.
  then: true,
  else: true,
  elif: true,
  fi: true,
  for: true,
  while: true,
  until: true,
  do: true,
  done: true,
  case: true,
  esac: true,
  in: true,
  select: true,
  function: true,
  time: true,
  coproc: true,
  // builtins that terminate, replace or shadow the command.
  exit: true,
  logout: true,
  return: true,
  exec: true,
  eval: true,
  source: true,
  cd: true,
  set: true,
  unset: true,
  trap: true,
  alias: true,
  unalias: true,
  shift: true,
  export: true,
  readonly: true,
  declare: true,
  typeset: true,
  local: true,
  read: true,
  // stdin consumers: at command position in the composed `bash -lc` script
  // they read the pty until EOF, so the pane hangs (harness never starts,
  // no hint) until the user presses C-d.
  mapfile: true,
  readarray: true,
  wait: true,
  break: true,
  continue: true,
  jobs: true,
  fg: true,
  bg: true,
  kill: true,
  echo: true,
};
