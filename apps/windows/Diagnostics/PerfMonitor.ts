import { app, powerMonitor } from "electron";
import { arch, availableParallelism, freemem, release, totalmem, version as osVersion } from "node:os";
import { Log } from "./Logging";

const megabytes = 1_048_576;

export type ProcessSample = { cpuPercent: number; footprintMB: number; availableMB: number; processCount: number };

export const ProcessStats = {
  sample(): ProcessSample {
    const metrics = app.getAppMetrics();
    return {
      cpuPercent: metrics.reduce((total, metric) => total + metric.cpu.percentCPUUsage, 0),
      footprintMB: metrics.reduce((total, metric) => total + (metric.memory.privateBytes ?? metric.memory.workingSetSize) / 1024, 0),
      availableMB: freemem() / megabytes,
      processCount: metrics.length,
    };
  },

  line(sample: ProcessSample) {
    return `cpu=${Math.trunc(sample.cpuPercent)}% mem=${Math.trunc(sample.footprintMB)}MB${sample.availableMB > 0 ? ` avail=${Math.trunc(sample.availableMB)}MB` : ""} processes=${sample.processCount}`;
  },
};

export class PerfMonitor {
  static readonly shared = new PerfMonitor();
  private readonly sampleIntervalMs = 2000;
  private readonly heartbeatIntervalMs = 600_000;
  private readonly cpuDeltaPercent = 10;
  private readonly memDeltaMB = 50;
  private timer?: ReturnType<typeof setInterval>;
  private lastLogged?: ProcessSample;
  private lastLoggedAt = 0;
  private pressure: "normal" | "warning" | "critical" = "normal";
  private onBattery?: boolean;

  start(host: string, mode: string) {
    if (this.timer) return;
    this.onBattery = this.batteryState();
    Log.app.info(`App.launch version=${app.getVersion()} electron=${process.versions.electron} host=${host} mode=${mode} os=${osVersion().replaceAll(" ", "_")}_${release()} machine=${arch()} cores=${availableParallelism()} memoryMB=${Math.trunc(totalmem() / megabytes)} thermal=unavailable onBattery=${this.onBattery}`);
    this.timer = setInterval(() => this.tick(), this.sampleIntervalMs);
    this.timer.unref();
    this.tick();
  }

  stop() {
    if (this.timer) clearInterval(this.timer);
    this.timer = undefined;
  }

  private tick() {
    const sample = ProcessStats.sample();
    this.watchMemoryPressure(sample);
    this.watchPowerState();
    if (!this.shouldLog(sample)) return;
    this.lastLogged = sample;
    this.lastLoggedAt = Date.now();
    Log.perf.info(`Perf.sample ${ProcessStats.line(sample)}`);
  }

  private shouldLog(sample: ProcessSample) {
    const last = this.lastLogged;
    if (!last) return true;
    if (Date.now() - this.lastLoggedAt >= this.heartbeatIntervalMs) return true;
    return Math.abs(sample.cpuPercent - last.cpuPercent) >= this.cpuDeltaPercent || Math.abs(sample.footprintMB - last.footprintMB) >= this.memDeltaMB;
  }

  private watchMemoryPressure(sample: ProcessSample) {
    const free = sample.availableMB / (totalmem() / megabytes);
    const level = free < 0.05 ? "critical" : free < 0.1 ? "warning" : "normal";
    if (level === this.pressure) return;
    this.pressure = level;
    if (level !== "normal") Log.perf.warning(`Perf.memoryPressure level=${level} ${ProcessStats.line(sample)}`);
  }

  private watchPowerState() {
    const onBattery = this.batteryState();
    if (onBattery === this.onBattery) return;
    this.onBattery = onBattery;
    Log.perf.info(`Perf.powerState onBattery=${onBattery}`);
  }

  private batteryState() {
    return powerMonitor.isOnBatteryPower();
  }
}
