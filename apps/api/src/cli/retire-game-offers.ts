import { prisma } from '../lib/db.js';
import { eldoradoClientForUser } from '../adapters/destination/eldorado/user-client.js';
import { EldoradoApiError, type EldoradoClient } from '../adapters/destination/eldorado/client.js';

const apply = process.argv.includes('--apply');
const limitArgument = process.argv.find((argument) => argument.startsWith('--limit='));
const limit = limitArgument ? Number(limitArgument.slice('--limit='.length)) : Number.POSITIVE_INFINITY;
const delayArgument = process.argv.find((argument) => argument.startsWith('--delay-ms='));
const delayMs = delayArgument ? Number(delayArgument.slice('--delay-ms='.length)) : 1_000;
if (!(limit > 0) || (!Number.isInteger(limit) && limit !== Number.POSITIVE_INFINITY)) {
  throw new Error('--limit must be a positive integer');
}
if (!Number.isInteger(delayMs) || delayMs < 500 || delayMs > 10_000) {
  throw new Error('--delay-ms must be between 500 and 10000');
}

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

const main = async (): Promise<void> => {
  const activeJobs = await prisma.collectionJob.count({ where: { status: { in: ['queued', 'running'] } } });
  if (activeJobs > 0) throw new Error('Дождитесь завершения сбора перед очисткой');

  // Only GameStock-created, unsold offers are in scope. Manual Eldorado offers
  // and sold orders remain untouched.
  const candidates = await prisma.marketplaceListing.findMany({
    where: {
      marketplace: 'eldorado',
      status: 'published',
      externalId: { not: null },
      item: { status: { not: 'sold' }, userId: { not: null } },
    },
    select: {
      id: true,
      externalId: true,
      itemId: true,
      item: { select: { userId: true } },
    },
    orderBy: { createdAt: 'asc' },
  });
  const userIds = [...new Set(candidates.flatMap((row) => row.item.userId ? [row.item.userId] : []))];
  const clients = new Map<string, EldoradoClient>();
  const protectedOffers = new Map<string, Set<string>>();

  const refreshOrders = async (userId: string): Promise<void> => {
    const client = clients.get(userId);
    if (!client) throw new Error('Для пользователя не найден клиент Eldorado');
    const orders = await client.listSellerOrders();
    // A received, delivered, completed, refunded or unknown order must never
    // lose its offer during this cleanup. Only canceled orders are releasable.
    protectedOffers.set(userId, new Set(
      orders.filter((order: { state: string }) => order.state !== 'Canceled')
        .map((order: { offerId: string }) => order.offerId),
    ));
  };

  for (const userId of userIds) {
    const client = await eldoradoClientForUser(userId);
    await client.verifyCredentials();
    clients.set(userId, client);
    await refreshOrders(userId);
  }

  const ready = candidates.filter((row) =>
    row.externalId && row.item.userId &&
    !protectedOffers.get(row.item.userId)?.has(row.externalId),
  );
  console.log(JSON.stringify({
    mode: apply ? 'delete' : 'preview',
    linkedPublished: candidates.length,
    protectedByOrders: candidates.length - ready.length,
    planned: Math.min(ready.length, limit),
  }));
  if (!apply) return;

  let deleted = 0;
  let missing = 0;
  let skipped = 0;
  let errors = 0;
  for (const row of candidates) {
    if (deleted + missing >= limit) break;
    if (!row.externalId || !row.item.userId) continue;
    if ((deleted + missing + skipped) % 100 === 0) await refreshOrders(row.item.userId);
    if (protectedOffers.get(row.item.userId)?.has(row.externalId)) {
      skipped += 1;
      continue;
    }
    const current = await prisma.marketplaceListing.findUnique({
      where: { id: row.id },
      select: { status: true, item: { select: { status: true } } },
    });
    if (current?.status !== 'published' || current.item.status === 'sold') {
      skipped += 1;
      continue;
    }

    try {
      const client = clients.get(row.item.userId);
      if (!client) throw new Error('Для пользователя не найден клиент Eldorado');
      await client.deleteAccountOffer(row.externalId);
      deleted += 1;
    } catch (error) {
      if (error instanceof EldoradoApiError && [404, 410].includes(error.status)) {
        missing += 1;
      } else {
        errors += 1;
        console.error(`Offer ${row.externalId}: ${error instanceof Error ? error.message : error}`);
        if (error instanceof EldoradoApiError && [401, 403, 429].includes(error.status)) throw error;
        if (errors >= 10) throw new Error('Слишком много ошибок Eldorado; очистка остановлена');
        await sleep(1_000);
        continue;
      }
    }

    await prisma.$transaction([
      prisma.marketplaceListing.update({ where: { id: row.id }, data: { status: 'deleted', error: null } }),
      prisma.inventoryItem.updateMany({
        where: { id: row.itemId, userId: row.item.userId, status: { not: 'sold' } },
        data: { status: 'purchased' },
      }),
    ]);
    if ((deleted + missing) % 25 === 0) {
      console.log(JSON.stringify({ deleted, alreadyMissing: missing, protectedOrChanged: skipped, errors }));
    }
    await sleep(delayMs);
  }
  console.log(JSON.stringify({ finished: true, deleted, alreadyMissing: missing, protectedOrChanged: skipped, errors }));
};

main()
  .catch((error) => {
    console.error(error);
    process.exitCode = 1;
  })
  .finally(async () => prisma.$disconnect());
