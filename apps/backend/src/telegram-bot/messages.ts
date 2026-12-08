// The bot's fixed text vocabulary (#390, M28 28.5). The only dynamic text
// is the agent's NAME — never message text, thinking, a tool name, a file
// path, a session title or a permission description (invariant 9). Plain
// text only (the Bot API calls set no `parse_mode`), so an agent name can
// never inject markup.

export const LINK_CODE_ACCEPTED =
  'Code accepted. Confirm the link on your agent page in the console.';
export const LINK_CODE_INVALID =
  'That code is not valid or has expired. Mint a new code in the console and send it here.';
export const LINK_EXISTS =
  'This Telegram account already has an active or pending link for that agent. Check the console.';
export const CLAIM_LIMIT = 'Too many pending link claims for that agent. Check the console.';
export const THROTTLED = 'Too many attempts. Try again later.';
export const STATUS_LINKED =
  'This account is linked. I will notify you when your agent waits for an approval or finishes a turn.';
export const STATUS_PENDING =
  'A link claim from this account is waiting for confirmation in the console.';
export const STATUS_NONE =
  'This bot sends notifications only. Mint a link code on your agent page in the console, then send it here.';
export const CONSOLE_BUTTON = 'Open console';

/** `{agentName} is waiting for your approval.` */
export function permissionMessage(agentName: string): string {
  return `${agentName} is waiting for your approval.`;
}

/** `{agentName} has finished its turn.` */
export function turnFinishedMessage(agentName: string): string {
  return `${agentName} has finished its turn.`;
}
