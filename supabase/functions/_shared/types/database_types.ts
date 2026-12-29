import type {
  Database as DatabaseGenerated,
  Json,
  Tables,
} from "../db_types.ts";
import { MergeDeep } from "https://esm.sh/type-fest@^4.11.1";
import type {
  IncomingMessage,
  InternalMessage,
  OutgoingMessage,
} from "./message_types.ts";
import type { IncomingStatus, OutgoingStatus } from "./status_types.ts";
import type { ConversationType } from "./conversation_types.ts";
import type {
  AgentVault,
  AIAgentExtra,
  ApiKeyVault,
  ContactAddressExtra,
  ConversationExtra,
  HumanAgentExtra,
  OrganizationAddressExtra,
  OrganizationAddressVault,
  OrganizationExtra,
  OrganizationVault,
  VaultKeys,
  VaultWrite,
  WebhookVault,
} from "./extra_types.ts";

export type { Json, Tables };

type AgentExtra = AIAgentExtra & HumanAgentExtra;

export type Database = MergeDeep<
  DatabaseGenerated,
  {
    public: {
      Tables: {
        organizations: {
          Row: {
            extra: OrganizationExtra | null;
            vault: VaultKeys<OrganizationVault> | null;
            // Only when selected: `select("*, decrypted_vault")`.
            decrypted_vault: OrganizationVault | null;
          };
          Insert: {
            extra?: OrganizationExtra;
            vault?: VaultWrite<OrganizationVault> | null;
          };
          Update: {
            extra?: OrganizationExtra;
            vault?: VaultWrite<OrganizationVault> | null;
          };
        };
        organizations_addresses: {
          Row: {
            extra: OrganizationAddressExtra | null;
            vault: VaultKeys<OrganizationAddressVault> | null;
            // Only when selected: `select("*, decrypted_vault")`.
            decrypted_vault: OrganizationAddressVault | null;
          };
          Insert: {
            extra?: OrganizationAddressExtra;
            vault?: VaultWrite<OrganizationAddressVault> | null;
          };
          Update: {
            extra?: OrganizationAddressExtra;
            vault?: VaultWrite<OrganizationAddressVault> | null;
          };
        };
        webhooks: {
          Row: {
            vault: VaultKeys<WebhookVault> | null;
            // Only when selected: `select("*, decrypted_vault")`.
            decrypted_vault: WebhookVault | null;
          };
          // Clients write the token; the signing secrets are OpenBSP's.
          Insert: {
            vault?: VaultWrite<Pick<WebhookVault, "token">> | null;
          };
          Update: {
            vault?: VaultWrite<Pick<WebhookVault, "token">> | null;
          };
        };
        api_keys: {
          Row: {
            vault: VaultKeys<ApiKeyVault> | null;
            // Only when selected: `select("*, decrypted_vault")`.
            decrypted_vault: ApiKeyVault | null;
          };
          // The key is OpenBSP's, made at insert (keep_api_key).
          Insert: {
            key?: string;
            key_hash?: never;
            vault?: never;
          };
        };
        conversations: {
          Row: {
            type: ConversationType | null;
            extra: ConversationExtra | null;
          };
          Insert: {
            type?: ConversationType;
            extra?: ConversationExtra;
          };
          Update: {
            type?: ConversationType;
            extra?: ConversationExtra;
          };
        };
        // There is no row-level discriminant. Who authored a row is
        // `sender_address` (a contact, or null = the account itself);
        // record-only rows carry `content.internal` (see
        // isInternal/isToolTrace). The content union is therefore plain:
        // narrow via content.type/kind, or via the guards.
        messages: {
          Row: {
            content: IncomingMessage | InternalMessage | OutgoingMessage;
            status: IncomingStatus | OutgoingStatus;
          };
          Insert: {
            conversation_id?: string;
            content: IncomingMessage | InternalMessage | OutgoingMessage;
            status?: IncomingStatus | OutgoingStatus;
          };
        };
        contacts_addresses: {
          Row: {
            extra: ContactAddressExtra | null;
          };
          Insert: {
            extra?: ContactAddressExtra;
          };
          Update: {
            extra?: ContactAddressExtra;
          };
        };
        agents: {
          Row: {
            extra: AgentExtra | null;
            vault: VaultKeys<AgentVault> | null;
            // Only when selected: `select("*, decrypted_vault")`.
            decrypted_vault: AgentVault | null;
          };
          Insert: {
            extra?: AgentExtra;
            vault?: VaultWrite<AgentVault> | null;
          };
          Update: {
            extra?: AgentExtra;
            vault?: VaultWrite<AgentVault> | null;
          };
        };
      };
    };
  }
>;

export type MessageRow = Database["public"]["Tables"]["messages"]["Row"];
export type MessageInsert = Database["public"]["Tables"]["messages"]["Insert"];
export type MessageUpdate = Database["public"]["Tables"]["messages"]["Update"];

export type ConversationRow =
  Database["public"]["Tables"]["conversations"]["Row"];
export type ConversationUpdate =
  Database["public"]["Tables"]["conversations"]["Update"];

/** As `select()` gives it: the vault's secrets come only when asked for. */
export type OrganizationRow = Omit<
  Database["public"]["Tables"]["organizations"]["Row"],
  "decrypted_vault"
>;

export type ContactAddressRow =
  Database["public"]["Tables"]["contacts_addresses"]["Row"];
export type ContactAddressInsert =
  Database["public"]["Tables"]["contacts_addresses"]["Insert"];

export type AgentRow = Database["public"]["Tables"]["agents"]["Row"];

export type OrganizationAddressRow =
  Database["public"]["Tables"]["organizations_addresses"]["Row"];

/** As `select()` gives it, as OrganizationRow. */
export type ApiKeyRow = Omit<
  Database["public"]["Tables"]["api_keys"]["Row"],
  "decrypted_vault"
>;
