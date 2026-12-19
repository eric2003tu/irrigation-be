import 'reflect-metadata';
import { NestFactory } from '@nestjs/core';
import { ValidationPipe } from '@nestjs/common';
import { DocumentBuilder, SwaggerModule } from '@nestjs/swagger';
import { AppModule } from './app.module';

async function bootstrap() {
  const app = await NestFactory.create(AppModule);
  app.enableCors();
  app.useGlobalPipes(new ValidationPipe({ whitelist: true, transform: true }));

  const config = new DocumentBuilder()
    .setTitle('Smart Agriculture IoT API')
    .setDescription('ESP32 readings, pump commands, predictions and statistics')
    .setVersion('1.1')
    .addApiKey({ type: 'apiKey', name: 'x-api-key', in: 'header' }, 'api-key')
    .build();
  SwaggerModule.setup('docs', app, SwaggerModule.createDocument(app, config));

  const port = Number(process.env.PORT ?? 3000);
  // 0.0.0.0 so the ESP32 can reach the laptop over Wi-Fi
  await app.listen(port, '0.0.0.0');
  console.log(`API:     http://localhost:${port}`);
  console.log(`Swagger: http://localhost:${port}/docs`);
  if (!process.env.API_KEY) {
    console.warn('API_KEY is not set in .env: anyone on this network can switch the pump.');
  }
}
bootstrap().catch((e) => {
  // P2021 = table does not exist
  console.error(e?.code === 'P2021' ? '\nThe database has no tables yet. Run this once: npx prisma migrate deploy\n' : e);
  process.exit(1);
});
