import { Injectable } from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service';
import { QueryReadingsDto } from '../readings/dto/query-readings.dto';

const VARS = ['tempC', 'humPct', 'lightLux', 'soilPct', 'tankPct'] as const;
type Var = (typeof VARS)[number];
const LABELS: Record<Var, string> = {
  tempC: 'temp_c',
  humPct: 'hum_pct',
  lightLux: 'light_lux',
  soilPct: 'soil_pct',
  tankPct: 'tank_pct',
};

/** Pearson r over the rows where both values exist. */
function pearson(xs: number[], ys: number[]): number | null {
  const n = xs.length;
  if (n < 3) return null;
  const mx = xs.reduce((a, b) => a + b, 0) / n;
  const my = ys.reduce((a, b) => a + b, 0) / n;
  let sxy = 0, sxx = 0, syy = 0;
  for (let i = 0; i < n; i++) {
    const dx = xs[i] - mx, dy = ys[i] - my;
    sxy += dx * dy; sxx += dx * dx; syy += dy * dy;
  }
  if (sxx === 0 || syy === 0) return null;
  return Math.round((sxy / Math.sqrt(sxx * syy)) * 1000) / 1000;
}

@Injectable()
export class StatsService {
  constructor(private prisma: PrismaService) {}

  async correlation(q: QueryReadingsDto) {
    const from = q.from ? new Date(q.from) : new Date(Date.now() - 7 * 24 * 3600_000);
    const rows = await this.prisma.reading.findMany({
      where: { deviceId: q.device_id, sensorFault: false, ts: { gte: from, lte: q.to ? new Date(q.to) : undefined } },
      select: { tempC: true, humPct: true, lightLux: true, soilPct: true, tankPct: true },
      orderBy: { ts: 'asc' },
    });

    const matrix: Record<string, Record<string, number | null>> = {};
    for (const a of VARS) {
      matrix[LABELS[a]] = {};
      for (const b of VARS) {
        const xs: number[] = [], ys: number[] = [];
        for (const r of rows) {
          const x = r[a], y = r[b];
          if (x != null && y != null) { xs.push(x); ys.push(y); }
        }
        matrix[LABELS[a]][LABELS[b]] = pearson(xs, ys);
      }
    }
    return {
      method: 'pearson',
      from,
      to: q.to ? new Date(q.to) : new Date(),
      samples: rows.length,
      variables: VARS.map((v) => LABELS[v]),
      matrix,
      note: 'Quick view for the dashboard. Full analysis (p-values, Spearman, drying rate) is done in Python.',
    };
  }
}
