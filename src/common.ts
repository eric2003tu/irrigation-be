/** Convert Prisma BigInt ids to numbers so they can be sent as JSON. */
export function toJson<T>(value: T): T {
  return JSON.parse(
    JSON.stringify(value, (_k, v) => (typeof v === 'bigint' ? Number(v) : v)),
  );
}
