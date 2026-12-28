import { Module } from '@nestjs/common';
import { OmnibusContext } from './omnibus.context.js';
import { OmnibusController } from './omnibus.controller.js';

@Module({
  controllers: [OmnibusController],
  providers: [OmnibusContext],
})
export class AppModule {}

