// Runnable entry (#352): parse the composed env, wire the host, exit codes.
// `JUKEBOX_CHANNEL_TOKEN` is read as the provider placeholder and sent as the
// handshake bearer; the supervisor substitutes the real secret (S18,
// invariant 3/6).
import { ConfigError, type HostConfig, readConfig } from './config.js';
import { AlreadyRunningError, SessionHost } from './host.js';
import { createLogger, type Logger } from './log.js';

export interface RunOptions {
  env?: NodeJS.ProcessEnv;
  exit?: (code: number) => void;
  log?: Logger;
}

function loadConfig(log: Logger, env: NodeJS.ProcessEnv, exit: (code: number) => void): HostConfig {
  try {
    return readConfig(env);
  } catch (error) {
    const code = error instanceof ConfigError ? error.code : 'invalid_config';
    log({ level: 'error', code });
    exit(1);
    throw error;
  }
}

export function run(options: RunOptions = {}): void {
  const log = options.log ?? createLogger();
  const exit = options.exit ?? ((code: number) => process.exit(code));
  const config = loadConfig(log, options.env ?? process.env, exit);
  try {
    const memoryDir = (options.env ?? process.env).SESSION_HOST_MEMORY_DIR;
    const host = new SessionHost({
      ...config,
      log,
      onFatal: () => exit(1),
      ...(memoryDir === undefined || memoryDir === '' ? {} : { memoryDir }),
    });
    host.start();
    const shutdown = (): void => {
      host.stop();
      exit(0);
    };
    process.on('SIGTERM', shutdown);
    process.on('SIGINT', shutdown);
  } catch (error) {
    if (error instanceof AlreadyRunningError) {
      log({ level: 'info', code: 'already_running', agentId: config.agentId });
      exit(0);
      return;
    }
    // No stack, no path echo beyond the code (a journal/home error is not a
    // reason to print internals into the sandbox log).
    log({ level: 'error', code: 'host_start_failed', agentId: config.agentId });
    exit(1);
    throw error;
  }
}
