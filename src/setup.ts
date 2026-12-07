import { INestApplication } from '@nestjs/common';
import { DocumentBuilder, SwaggerModule } from '@nestjs/swagger';

/** App-wide wiring shared by main.ts and the e2e tests. */
export function setup<T extends INestApplication>(app: T): T {
  app.enableShutdownHooks(); // Railway stops containers with SIGTERM; lets Prisma close its pool
  const doc = SwaggerModule.createDocument(
    app,
    new DocumentBuilder().setTitle('Vừa Ngon Vừa Hời API').setVersion('1').addBearerAuth().build(),
  );
  SwaggerModule.setup('docs', app, doc);
  return app;
}
