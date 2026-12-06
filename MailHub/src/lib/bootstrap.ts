import { syncEnvSmtpAccount } from "@/lib/smtp/provider";
import { syncEnvDiscordWebhooks } from "@/lib/discord/service";
import { seedDefaultTemplates } from "@/lib/templates/render";

const globalForBoot = globalThis as unknown as {
  bootstrapped: boolean | undefined;
};

export async function ensureBootstrapped(): Promise<void> {
  if (globalForBoot.bootstrapped) return;

  try {
    await syncEnvSmtpAccount();
    await syncEnvDiscordWebhooks();
    await seedDefaultTemplates();
    globalForBoot.bootstrapped = true;
  } catch (err) {
    console.error("[Mailhub Bootstrap] Warning:", err);
  }
}
