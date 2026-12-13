import { InjectQueue } from '@nestjs/bullmq';
import { Injectable, Logger, type OnModuleInit } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Queue } from 'bullmq';

import { QUEUE_ALEGRA_MIRROR } from '../../../infrastructure/queue/queue.module';

/**
 * Cada 10 min: lo nuevo de las compras de Alegra casi siempre cabe en una
 * pagina, y el historial avanza por tramos sin cargar a Alegra. Ajustable con
 * ALEGRA_MIRROR_MS; 0 lo desactiva.
 */
const DEFAULT_ALEGRA_MIRROR_MS = 600_000;
const REPEAT_JOB_ID = 'alegra-mirror-tick';

@Injectable()
export class AlegraMirrorScheduler implements OnModuleInit {
  private readonly logger = new Logger(AlegraMirrorScheduler.name);

  constructor(
    @InjectQueue(QUEUE_ALEGRA_MIRROR) private readonly queue: Queue,
    private readonly config: ConfigService,
  ) {}

  async onModuleInit(): Promise<void> {
    const ms = Number(this.config.get<string>('ALEGRA_MIRROR_MS') ?? DEFAULT_ALEGRA_MIRROR_MS);

    // Limpiar repeatables previos (evita acumulacion al cambiar el intervalo).
    const existing = await this.queue.getRepeatableJobs().catch(() => []);
    for (const r of existing) {
      await this.queue.removeRepeatableByKey(r.key).catch(() => null);
    }

    if (!ms || ms <= 0) {
      this.logger.warn('Espejo de Alegra DESACTIVADO (ALEGRA_MIRROR_MS<=0)');
      return;
    }

    await this.queue.add(
      'tick',
      {},
      {
        repeat: { every: ms },
        jobId: REPEAT_JOB_ID,
        // Una pasada que falla no se reintenta: la siguiente ya la cubre.
        attempts: 1,
        removeOnComplete: true,
        removeOnFail: true,
      },
    );
    this.logger.log(`Espejo de Alegra programado cada ${ms}ms`);
  }
}
