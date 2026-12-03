/** Takes a named lease if it is free. Returns true for exactly one caller per lease period. */
export async function acquireLease(db: D1Database, name: string, now: number, durationMs: number): Promise<boolean> {
  const result = await db
    .prepare(
      `INSERT INTO job_lease (name, leased_until) VALUES (?1, ?2)
       ON CONFLICT (name) DO UPDATE SET leased_until = ?2 WHERE job_lease.leased_until <= ?3`,
    )
    .bind(name, now + durationMs, now)
    .run();
  return result.meta.changes > 0;
}
