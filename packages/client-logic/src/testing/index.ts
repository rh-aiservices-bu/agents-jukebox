// The shared test fakes both frontends use. A barrel is safe here: these
// modules export distinct names (the duplicate constants live in `agentApi`
// and `sessionApi`, which are subpath exports, never a barrel).
export * from './api';
export * from './stream';
