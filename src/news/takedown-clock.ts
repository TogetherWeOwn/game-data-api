/** Count Monday through Friday in UTC, including weekday holidays. */
export function businessDaysAfter(receivedAt: number, days: number): number {
  const date = new Date(receivedAt);
  while (days > 0) {
    date.setUTCDate(date.getUTCDate() + 1);
    if (date.getUTCDay() !== 0 && date.getUTCDay() !== 6) days--;
  }
  return date.getTime();
}
