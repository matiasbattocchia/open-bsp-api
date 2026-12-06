import readline from 'node:readline';
import { prisma } from '../prisma/client.js';
import { hashPassword } from '../utils/crypto.js';
import { rbacService } from '../services/rbac.service.js';
import { logger } from '../utils/logger.js';
import { UserStatus } from '@prisma/client';

async function promptInput(query: string, hide = false): Promise<string> {
  const rl = readline.createInterface({
    input: process.stdin,
    output: process.stdout,
  });

  return new Promise((resolve) => {
    rl.question(query, (ans) => {
      rl.close();
      resolve(ans.trim());
    });
  });
}

async function bootstrapAdmin() {
  console.log('\n======================================================');
  console.log('       SECURE FIRST-ADMIN PROVISIONING CLI            ');
  console.log('======================================================\n');

  // Ensure system permissions and roles exist
  await rbacService.seedRolesAndPermissions();

  const existingSuperAdmin = await prisma.user.findFirst({
    where: { isSuperAdmin: true },
  });

  if (existingSuperAdmin) {
    console.log(`⚠️  A Super Admin already exists: ${existingSuperAdmin.email}`);
    console.log('For security reasons, bootstrap provisioning can only be run once.');
    console.log('To add additional admins, log into the dashboard or use the management API.\n');
    process.exit(0);
  }

  // Parse command line arguments if provided: --email=<email> --password=<password> --name=<name>
  const args = process.argv.slice(2);
  let email = '';
  let password = '';
  let name = '';

  for (const arg of args) {
    if (arg.startsWith('--email=')) email = arg.split('=')[1];
    if (arg.startsWith('--password=')) password = arg.split('=')[1];
    if (arg.startsWith('--name=')) name = arg.split('=')[1];
  }

  if (!email) {
    email = await promptInput('Enter Super Admin Email: ');
  }
  if (!email || !email.includes('@')) {
    console.error('❌ Error: A valid email address is required.');
    process.exit(1);
  }

  if (!name) {
    name = (await promptInput('Enter Super Admin Name (optional): ')) || 'Super Administrator';
  }

  if (!password) {
    password = await promptInput('Enter Super Admin Password (min 8 chars): ', true);
  }

  if (!password || password.length < 8) {
    console.error('❌ Error: Password must be at least 8 characters long.');
    process.exit(1);
  }

  console.log('\nHashing password with Argon2id...');
  const passwordHash = await hashPassword(password);

  console.log('Provisioning Super Admin in database...');
  const user = await prisma.user.create({
    data: {
      email: email.toLowerCase(),
      name,
      passwordHash,
      emailVerified: new Date(),
      isSuperAdmin: true,
      status: UserStatus.ACTIVE,
    },
  });

  // Assign super_admin role
  const superAdminRole = await prisma.role.findFirst({
    where: { slug: 'super_admin' },
  });

  if (superAdminRole) {
    await prisma.userRole.create({
      data: {
        userId: user.id,
        roleId: superAdminRole.id,
      },
    });
  }

  await prisma.auditLog.create({
    data: {
      userId: user.id,
      userEmail: user.email,
      action: 'bootstrap.super_admin_created',
      details: { email: user.email, name },
    },
  });

  console.log('\n✅ Super Admin account created successfully!');
  console.log(`   User ID: ${user.id}`);
  console.log(`   Email:   ${user.email}`);
  console.log(`   Role:    Super Admin (all platform privileges)`);
  console.log('\nYou can now log in at your Admin Dashboard.\n');
}

bootstrapAdmin()
  .catch((err) => {
    logger.error({ err }, 'Bootstrap failed');
    process.exit(1);
  })
  .finally(async () => {
    await prisma.$disconnect();
  });
