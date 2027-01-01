import { NestFactory } from '@nestjs/core';
import { AppModule } from './app.module';
import { ValidationPipe } from '@nestjs/common';
import { json, urlencoded } from 'express';
import { processRole } from './workflows/process-role';

function parseCorsOrigins(): string[] | undefined {
  const raw = process.env.CORS_ORIGINS?.trim();
  if (!raw) {
    return undefined;
  }
  const origins = raw
    .split(',')
    .map((s) => s.trim())
    .filter((s) => s.length > 0);
  if (origins.length === 0) {
    return undefined;
  }
  for (const origin of origins) {
    if (origin === '*') {
      throw new Error('CORS_ORIGINS must not contain wildcard "*"');
    }
    try {
      new URL(origin);
    } catch {
      throw new Error(`CORS_ORIGINS contains invalid origin: ${origin}`);
    }
  }
  return origins;
}

function getCorsConfig() {
  const isProduction = process.env.NODE_ENV === 'production';
  const configuredOrigins = parseCorsOrigins();

  if (isProduction) {
    if (!configuredOrigins || configuredOrigins.length === 0) {
      console.warn(
        '[CORS] Production mode: CORS_ORIGINS is not set. Browser origins will be rejected. ' +
          'Set CORS_ORIGINS to a comma-separated list of allowed frontend origins (e.g., https://app.example.com). ' +
          'Native mobile and server-to-server clients without an Origin header will continue to work.',
      );
      return {
        origin: false,
        methods: ['GET', 'HEAD', 'PUT', 'PATCH', 'POST', 'DELETE', 'OPTIONS'],
        credentials: false,
        optionsSuccessStatus: 204,
      };
    }
    return {
      origin: configuredOrigins,
      methods: ['GET', 'HEAD', 'PUT', 'PATCH', 'POST', 'DELETE', 'OPTIONS'],
      credentials: false,
      optionsSuccessStatus: 204,
    };
  }

  const devOrigins = configuredOrigins ?? [
    'http://localhost:3000',
    'http://localhost:8081',
    'http://127.0.0.1:3000',
    'http://127.0.0.1:8081',
  ];
  return {
    origin: devOrigins,
    methods: ['GET', 'HEAD', 'PUT', 'PATCH', 'POST', 'DELETE', 'OPTIONS'],
    credentials: false,
    optionsSuccessStatus: 204,
  };
}

async function bootstrap() {
  if (processRole() === 'worker') {
    const context = await NestFactory.createApplicationContext(AppModule);
    context.enableShutdownHooks();
    return;
  }
  const app = await NestFactory.create(AppModule);
  app.use(json({ limit: '5mb' }));
  app.use(urlencoded({ extended: true, limit: '5mb' }));
  app.enableCors(getCorsConfig());
  // Render terminates TLS at its load balancer and sits behind Cloudflare.
  // The app sees the proxy IP by default; trust exactly one proxy hop so
  // req.ip resolves to the real client IP from X-Forwarded-For.
  // Render does not sanitize incoming X-Forwarded-For headers, so trust
  // proxy is set to 1 (one hop) rather than true, preventing blind trust
  // of every hop in the forwarded chain.
  app.getHttpAdapter().getInstance().set('trust proxy', 1);
  app.enableShutdownHooks();
  app.useGlobalPipes(new ValidationPipe({ whitelist: true, forbidNonWhitelisted: true, transform: true }));
  await app.listen(process.env.PORT || 3000, '0.0.0.0');
}
void bootstrap();
