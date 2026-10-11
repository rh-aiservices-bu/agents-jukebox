import Fastify, { type FastifyInstance } from 'fastify';

import { REPOS_MOUNT_PATH } from '@agents-jukebox/shared';
import { listRepos } from './repos.js';

export function createApp(): FastifyInstance {
  const app = Fastify();
  const reposRoot = process.env.REPOS_ROOT ?? REPOS_MOUNT_PATH;

  app.get('/health', async () => ({ status: 'ok' }));

  app.get('/api/repos', async (_request, reply) => {
    try {
      return await listRepos(reposRoot);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
        return reply.code(503).send({
          error: `repos root not accessible: ${reposRoot}`,
        });
      }
      throw err;
    }
  });

  return app;
}
