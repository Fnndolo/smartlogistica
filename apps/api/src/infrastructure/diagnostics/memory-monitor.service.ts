import { Injectable, Logger, type OnApplicationShutdown, type OnModuleInit } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Session } from 'node:inspector';
import { getHeapStatistics } from 'node:v8';

import { RealtimeService } from '../realtime/realtime.service';

interface CallFrame {
  functionName: string;
  url: string;
  lineNumber: number;
}
interface SamplingNode {
  callFrame: CallFrame;
  selfSize: number;
  children: SamplingNode[];
}

const MB = 1024 * 1024;
const TOP = 10;

/**
 * Registro periodico de la memoria del API.
 *
 * El 9-dic-2026 el API se cayo por falta de memoria (heap de JavaScript lleno).
 * La fuga no pasa siempre: arranca en algun momento y desde ahi retiene ~150 MB
 * por dia laboral hasta tumbar el proceso. Esto deja en los registros, cada
 * `MEMORY_MONITOR_MINUTES`, lo necesario para encontrarla cuando vuelva:
 *
 * - Memoria del proceso y del heap, y el limite.
 * - Recursos abiertos por tipo (temporizadores, sockets...): una fuga de
 *   timers o conexiones se ve como un numero que solo sube.
 * - Listeners del bus de tiempo real (uno por conexion en vivo abierta).
 * - Las lineas de codigo que reservaron la memoria que SIGUE VIVA, con el
 *   muestreador de heap de V8: cada ~`MEMORY_SAMPLING_KB` KB reservados anota
 *   donde se reservaron, y olvida lo que el GC libera. Solo guarda nombres de
 *   funcion y archivos: ningun dato de pedidos ni de clientes.
 *
 * El muestreo cuesta poco (V8 solo mira una reserva cada tantos KB) y se apaga
 * con `MEMORY_MONITOR=off` sin desplegar.
 */
@Injectable()
export class MemoryMonitorService implements OnModuleInit, OnApplicationShutdown {
  private readonly logger = new Logger('Memoria');
  private session: Session | null = null;
  private timer: NodeJS.Timeout | null = null;

  constructor(
    private readonly config: ConfigService,
    private readonly realtime: RealtimeService,
  ) {}

  onModuleInit(): void {
    if ((this.config.get<string>('MEMORY_MONITOR') ?? 'on').toLowerCase() === 'off') return;
    const minutes = Number(this.config.get<string>('MEMORY_MONITOR_MINUTES') ?? 30);
    const samplingKb = Number(this.config.get<string>('MEMORY_SAMPLING_KB') ?? 128);
    if (!(minutes > 0)) return;

    try {
      this.session = new Session();
      this.session.connect();
      this.session.post('HeapProfiler.startSampling', { samplingInterval: samplingKb * 1024 });
    } catch (err) {
      this.logger.warn({ err }, 'No se pudo iniciar el muestreo de memoria; se registra solo el total');
      this.session = null;
    }
    this.timer = setInterval(() => void this.report(), minutes * 60_000);
    this.timer.unref();
  }

  async report(): Promise<void> {
    try {
      const mem = process.memoryUsage();
      const heap = getHeapStatistics();
      const usedPct = Math.round((heap.used_heap_size / heap.heap_size_limit) * 100);
      const resources: Record<string, number> = {};
      for (const r of process.getActiveResourcesInfo()) resources[r] = (resources[r] ?? 0) + 1;

      const sites = await this.liveAllocationSites();
      const line = {
        heapUsadoMb: Math.round(mem.heapUsed / MB),
        heapLimiteMb: Math.round(heap.heap_size_limit / MB),
        heapPct: usedPct,
        rssMb: Math.round(mem.rss / MB),
        externoMb: Math.round(mem.external / MB),
        recursos: resources,
        listenersTiempoReal: this.realtime.listenerCount(),
        ...sites,
      };
      if (usedPct >= 70) this.logger.warn(line, `Memoria alta: ${usedPct}% del heap`);
      else this.logger.log(line, `Memoria: ${line.heapUsadoMb} MB de heap (${usedPct}%)`);
    } catch (err) {
      this.logger.warn({ err }, 'No se pudo registrar la memoria');
    }
  }

  /**
   * Memoria viva agrupada por donde se reservo. `porCodigo` agrupa por la linea
   * de NUESTRO codigo mas cercana (la que hay que mirar); `porFuncion`, por la
   * funcion exacta, que suele ser de Node o de una libreria.
   */
  private async liveAllocationSites(): Promise<{ porCodigo?: string[]; porFuncion?: string[] }> {
    const session = this.session;
    if (!session) return {};
    const profile = await new Promise<{ head: SamplingNode }>((resolve, reject) =>
      session.post('HeapProfiler.getSamplingProfile', (err, res) =>
        err ? reject(err) : resolve((res as { profile: { head: SamplingNode } }).profile),
      ),
    );

    const byApp = new Map<string, number>();
    const byLeaf = new Map<string, number>();
    const walk = (node: SamplingNode, nearestApp: string | null): void => {
      const here = isAppFrame(node.callFrame) ? frameLabel(node.callFrame) : nearestApp;
      if (node.selfSize > 0) {
        const app = here ?? '(fuera del codigo de la app)';
        byApp.set(app, (byApp.get(app) ?? 0) + node.selfSize);
        const leaf = frameLabel(node.callFrame);
        byLeaf.set(leaf, (byLeaf.get(leaf) ?? 0) + node.selfSize);
      }
      for (const child of node.children) walk(child, here);
    };
    walk(profile.head, null);

    const top = (m: Map<string, number>): string[] =>
      [...m]
        .sort((a, b) => b[1] - a[1])
        .slice(0, TOP)
        .map(([k, v]) => `${(v / MB).toFixed(1)} MB ${k}`);
    return { porCodigo: top(byApp), porFuncion: top(byLeaf) };
  }

  onApplicationShutdown(): void {
    if (this.timer) clearInterval(this.timer);
    try {
      this.session?.post('HeapProfiler.stopSampling');
      this.session?.disconnect();
    } catch {
      /* apagando */
    }
  }
}

function isAppFrame(f: CallFrame): boolean {
  return /[\\/]apps[\\/]api[\\/]dist[\\/]/.test(f.url) && !/memory-monitor/.test(f.url);
}

/** `funcion archivo:linea`, con la ruta acortada desde dist/ o node_modules/. */
function frameLabel(f: CallFrame): string {
  const url = f.url
    .replace(/^file:\/\//, '')
    .replace(/^.*[\\/]apps[\\/]api[\\/]dist[\\/]/, '')
    .replace(/^.*[\\/]node_modules[\\/](?:\.pnpm[\\/][^\\/]+[\\/]node_modules[\\/])?/, '');
  const fn = f.functionName || '(anonima)';
  return url ? `${fn} ${url}:${f.lineNumber + 1}` : fn;
}
