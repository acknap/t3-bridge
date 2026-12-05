import { CronExpressionParser } from "cron-parser";

export interface ScheduleEntry {
  pluginId: string;
  cron: string;
  run: string;
}

export interface ScheduledJob extends ScheduleEntry {
  next: Date;
}

export function nextRun(cron: string, after: Date): Date {
  return CronExpressionParser.parse(cron, { currentDate: after }).next().toDate();
}

/**
 * Keeps the next fire time of each schedule entry. `due(now)` returns the jobs whose time has come and
 * moves each to its next time after `now`, so a job that missed several times (the host slept) fires once.
 * Times use the host's local time zone.
 */
export class Scheduler {
  readonly jobs: ScheduledJob[];

  constructor(entries: ScheduleEntry[], now: Date) {
    this.jobs = entries.map((entry) => ({ ...entry, next: nextRun(entry.cron, now) }));
  }

  due(now: Date): { job: ScheduleEntry; scheduledAt: Date }[] {
    const fired: { job: ScheduleEntry; scheduledAt: Date }[] = [];
    for (const job of this.jobs) {
      if (job.next.getTime() <= now.getTime()) {
        fired.push({ job: { pluginId: job.pluginId, cron: job.cron, run: job.run }, scheduledAt: job.next });
        job.next = nextRun(job.cron, now);
      }
    }
    return fired;
  }
}
