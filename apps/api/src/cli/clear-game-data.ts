import { readdir } from 'node:fs/promises';
import { prisma } from '../lib/db.js';
import { readSyncSettings } from '../lib/sync-settings.js';
import { deleteSourceImages, SOURCE_IMAGE_DIR } from '../lib/source-images.js';

const apply = process.argv.includes('--apply');

const removeOrphanPhotos = async (): Promise<number> => {
  const [files, linkedImages] = await Promise.all([
    readdir(SOURCE_IMAGE_DIR),
    prisma.listingImage.findMany({ select: { fileName: true } }),
  ]);
  const linked = new Set(linkedImages.map((image) => image.fileName));
  const orphans = files.filter((name) =>
    /^\d+-[1-4]\.(?:jpg|png|heic|heif)$/i.test(name) && !linked.has(name));
  for (let index = 0; index < orphans.length; index += 50) {
    await deleteSourceImages(orphans.slice(index, index + 50));
  }
  return orphans.length;
};

const main = async (): Promise<void> => {
  const [activeJobs, autoSync, published, sold, deletableInventory, sourceListings, saleSnapshots] =
    await Promise.all([
      prisma.collectionJob.count({ where: { status: { in: ['queued', 'running'] } } }),
      readSyncSettings(),
      prisma.marketplaceListing.count({ where: { marketplace: 'eldorado', status: 'published' } }),
      prisma.inventoryItem.count({ where: { status: 'sold' } }),
      prisma.inventoryItem.count({
        where: { status: { not: 'sold' }, listings: { none: { status: { in: ['published', 'sold'] } } } },
      }),
      prisma.listing.count(),
      prisma.eldoradoSaleSnapshot.count(),
    ]);
  console.log(JSON.stringify({
    mode: apply ? 'delete' : 'preview',
    activeJobs,
    autoSyncEnabled: autoSync.autoSyncEnabled,
    publishedProtected: published,
    soldInventoryPreserved: sold,
    deletableInventory,
    sourceListingsBefore: sourceListings,
    saleSnapshotsPreserved: saleSnapshots,
  }));
  if (!apply) return;
  if (activeJobs > 0 || autoSync.autoSyncEnabled) {
    throw new Error('Отключите автосбор и дождитесь завершения всех заданий');
  }

  // Keep sold items, sold offer records and anything still published remotely.
  // Their source rows carry the purchase cost used by sales and live offer links.
  const result = await prisma.$transaction(async (tx) => {
    const inventory = await tx.inventoryItem.deleteMany({
      where: { status: { not: 'sold' }, listings: { none: { status: { in: ['published', 'sold'] } } } },
    });
    const removable = await tx.listing.findMany({
      where: { inventories: { none: {} } },
      select: { id: true },
    });
    const ids = removable.map((listing) => listing.id);
    const events = ids.length > 0
      ? await tx.activityEvent.deleteMany({ where: { listingId: { in: ids } } })
      : { count: 0 };
    const listings = await tx.listing.deleteMany({ where: { inventories: { none: {} } } });
    const sellers = await tx.seller.deleteMany({ where: { listings: { none: {} } } });
    const runs = await tx.collectionRun.deleteMany();
    const jobs = await tx.collectionJob.deleteMany();
    const translations = await tx.translationObservation.deleteMany();
    return {
      inventory: inventory.count,
      events: events.count,
      listings: listings.count,
      sellers: sellers.count,
      runs: runs.count,
      jobs: jobs.count,
      translations: translations.count,
    };
  }, { maxWait: 10_000, timeout: 300_000 });
  const orphanPhotos = await removeOrphanPhotos();
  console.log(JSON.stringify({ ...result, orphanPhotosRemoved: orphanPhotos }));
};

main()
  .catch((error) => {
    console.error(error);
    process.exitCode = 1;
  })
  .finally(async () => prisma.$disconnect());
