import { PrismaClient } from '@prisma/client';

const globalForPrisma = globalThis as unknown as {
  prisma?: PrismaClient;
  sqliteReady?: Promise<void>;
};

export const prisma = globalForPrisma.prisma ?? new PrismaClient();

if (process.env.NODE_ENV !== 'production') {
  globalForPrisma.prisma = prisma;
}

export function prepareDatabase() {
  if (!globalForPrisma.sqliteReady) {
    const init = (async () => {
      await prisma.$executeRawUnsafe('PRAGMA busy_timeout = 5000');
      await prisma.$queryRawUnsafe('PRAGMA journal_mode = WAL');
    })().catch((error) => {
      // Clear cached promise on transient error so a subsequent call retries.
      if (globalForPrisma.sqliteReady === init) globalForPrisma.sqliteReady = undefined;
      console.warn('[prisma] SQLite PRAGMA initialization failed', error);
    });
    globalForPrisma.sqliteReady = init;
  }
  return globalForPrisma.sqliteReady;
}
