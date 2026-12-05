import { CronExpressionParser } from "cron-parser";

export function nextSchedule(expression: string, after: number): number {
  if (expression.trim().split(/\s+/).length !== 5) throw new Error("expected a five-field cron expression");
  return CronExpressionParser.parse(expression, { currentDate: new Date(after) }).next().getTime();
}

export class Schedules {
  private due = new Map<string, number>();

  tick(now: number, entries: { key: string; cron: string; fire: (due: number) => void }[]) {
    const active = new Set(entries.map(entry => entry.key));
    for (const key of this.due.keys()) {
      if (!active.has(key)) this.due.delete(key);
    }
    for (const entry of entries) {
      const due = this.due.get(entry.key) ?? nextSchedule(entry.cron, now);
      if (due <= now) entry.fire(due);
      this.due.set(entry.key, due <= now ? nextSchedule(entry.cron, now) : due);
    }
  }
}
