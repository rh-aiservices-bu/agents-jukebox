import { createApp } from './app.js';

createApp().listen({
  port: process.env.PORT ? Number(process.env.PORT) : 3000,
  host: '0.0.0.0',
});
