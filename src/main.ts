import { NestFactory } from '@nestjs/core';
import { AppModule } from './app.module';
import { ZodValidationPipe } from 'nestjs-zod';
import { DocumentBuilder, SwaggerModule } from '@nestjs/swagger';
import { ConfigService } from '@nestjs/config';
import { Logger } from 'nestjs-pino';
import helmet from 'helmet';

async function bootstrap() {
  // rawBody: true keeps the untouched request bytes on req.rawBody (in
  // addition to the parsed body) — required to verify the Stripe webhook
  // signature, which is computed over the exact bytes Stripe sent.
  const app = await NestFactory.create(AppModule, { rawBody: true });

  app.useLogger(app.get(Logger));

  app.use(helmet());

  const configService = app.get(ConfigService);

  const allowedOrigins = [
    'https://car-rental-app-woad-two.vercel.app',
    'http://localhost:3000',
  ];

  const frontendUrls = configService.get<string>('FRONTEND_URL');
  if (frontendUrls) {
    allowedOrigins.push(...frontendUrls.split(',').map((u) => u.trim()));
  }

  const devUrl = configService.get<string>('DEV_URL');
  if (devUrl) allowedOrigins.push(devUrl);

  app.enableCors({
    origin: allowedOrigins,
    credentials: true,
  });

  app.useGlobalPipes(new ZodValidationPipe());

  app.setGlobalPrefix('api/v1');

  const config = new DocumentBuilder()
    .setTitle('Lunar Carsharing API')
    .setDescription('Carsharing P2P platform')
    .setVersion('1.0')
    .addBearerAuth()
    .build();
  const documentFactory = () => SwaggerModule.createDocument(app, config);
  SwaggerModule.setup('api/docs', app, documentFactory());

  await app.listen(configService.get<number>('PORT') ?? 3000);
}
bootstrap();
