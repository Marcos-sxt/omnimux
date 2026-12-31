import 'reflect-metadata';
import { config as loadDotenv } from 'dotenv';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { NestFactory } from '@nestjs/core';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { formatJsonLog, loadConfig } from '@omnibus/shared';
import { AppModule } from './app.module.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
loadDotenv({ path: resolve(__dirname, '../../../.env') });

async function bootstrap() {
  const config = loadConfig();
  const app = await NestFactory.create<NestExpressApplication>(AppModule, {
    logger: ['error', 'warn'],
  });
  app.useStaticAssets(resolve(__dirname, '../public'));
  app.enableShutdownHooks();
  await app.listen(config.apiPort, '127.0.0.1');
  console.log(
    formatJsonLog('INFO', 'api_listening', {
      url: `http://127.0.0.1:${config.apiPort}/`,
      consoleUrl: `http://127.0.0.1:${config.apiPort}/console`,
      network: config.stellarNetwork,
    }),
  );
}

bootstrap().catch((err) => {
  console.error('API bootstrap failed:', err);
  process.exit(1);
});
