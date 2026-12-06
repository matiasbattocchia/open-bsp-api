import { prisma } from '../prisma/client.js';
import { seedDefaultData } from '../services/seed.service.js';
import { logger } from '../utils/logger.js';

async function seed() {
  logger.info('Starting database seed...');
  await seedDefaultData({ overwrite: true });
  logger.info('Seed completed successfully! ✨');
}

seed()
  .catch((err) => {
    logger.error({ err }, 'Seed failed');
    process.exit(1);
  })
  .finally(async () => {
    await prisma.$disconnect();
  });
