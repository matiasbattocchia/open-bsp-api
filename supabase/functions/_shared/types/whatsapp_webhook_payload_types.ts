import type { WebhookStatus } from "./status_types.ts";
import type {
  IncomingContextInfo,
  WebhookMessageBase,
} from "./whatsapp_webhook_message_types.ts";

// System/app/account-level, statuses and history error structure
export type WebhookError = {
  code: number;
  title: string;
  message: string;
  error_data: {
    details: string;
  };
  href: string;
};

// This is what Supabase webhooks send to functions
export type WebhookPayload<Record> = {
  type: "INSERT" | "UPDATE" | "DELETE";
  table: string;
  schema: string;
  record: Record | null;
  old_record: Record | null;
};

//===================================
// Meta Webhook Payload Types
//===================================

/**
 * Errors
 *
 * Errors in messages webhooks can be surfaced in four places:
 *
 * - System-, app-, and account-level errors appear as a value object property (entry.changes.value.errors). See the errors reference.
 * - Incoming message errors appear in the messages array (entry.changes.value.messages[].errors). These webhooks have type set to unsupported. See the unsupported reference.
 * - Outgoing message errors appear in the statuses array (entry.changes.value.statuses[].errors). See the status reference.
 * - History error, when history is declined (entry.changes.value.history[].errors).
 */

// Base metadata that appears in all webhook values
export type WebhookMetadata = {
  display_phone_number: string;
  phone_number_id: string;
};

// Contact profile information
export type WebhookContact = {
  profile: {
    name: string;
    username?: string; // The user's WhatsApp username, when adopted.
  };
  wa_id?: string; // Phone number. Omitted for username-only users outside the
  // 30-day interaction window / not in the contact book (see BSUID migration).
  user_id: string; // Business-scoped user ID (BSUID), e.g. "US.13491208...".
  // Always present in webhooks since April 2026, even without a username.
  parent_user_id?: string; // Parent BSUID; only if parent BSUIDs are enabled.
  identity_key_hash?: string; // only included if identity change check enabled
};

export type WebhookIncomingMessage = WebhookMessageBase & IncomingContextInfo;

export type WebhookValueMessages = {
  messaging_product: "whatsapp";
  metadata?: WebhookMetadata;
  contacts: WebhookContact[];
  messages: WebhookIncomingMessage[];
};

export type WebhookValueMessagesError = {
  messaging_product: "whatsapp";
  metadata: WebhookMetadata;
  errors: WebhookError[]; // System/app/account-level errors
};

// Value type for message statuses (sent/delivered/read/failed)
export type WebhookValueStatuses = {
  messaging_product: "whatsapp";
  metadata: WebhookMetadata;
  contacts?: WebhookContact[]; // Included for sent/delivered/read; omitted for failed.
  statuses: WebhookStatus[];
};

export type WebhookEchoMessage = WebhookMessageBase & {
  to?: string; // Recipient phone number. May be omitted for username-only users.
  to_user_id: string; // Recipient business-scoped user ID (BSUID).
  to_parent_user_id?: string; // Recipient parent BSUID; only if enabled.
};

// Value type for SMB message echoes
export type WebhookValueMessageEchoes = {
  messaging_product: "whatsapp";
  metadata: WebhookMetadata;
  contacts?: WebhookContact[];
  message_echoes: WebhookEchoMessage[];
};

// History metadata
export type WebhookHistoryMetadata = {
  phase: 0 | 1 | 2;
  chunk_order: number;
  progress: number;
};

export type WebhookHistoryMessage = WebhookMessageBase & {
  // SMB message echoes only. The threaded-history docs show just `to`, but the
  // BSUID identifiers are likely omitted there by mistake (every other echo
  // webhook carries them), so we accept them defensively.
  to?: string; // recipient phone number
  to_user_id?: string; // recipient BSUID
  to_parent_user_id?: string; // recipient parent BSUID
  history_context: {
    status: "DELIVERED" | "ERROR" | "PENDING" | "PLAYED" | "READ" | "SENT";
  };
};

// History thread containing messages
export type WebhookHistoryThread = {
  id?: string; // User phone number; omitted for username users w/o available phone.
  // The contact this thread/conversation is with; absent from a thread that
  // names no single contact.
  context?: {
    wa_id?: string; // User phone number, when available.
    user_id: string; // Business-scoped user ID (BSUID).
    parent_user_id?: string; // Only if parent BSUIDs are enabled.
    username?: string; // Only if the user has adopted a username.
  };
  messages: WebhookHistoryMessage[];
};

// Value type for history webhooks
export type WebhookValueHistory = {
  messaging_product: "whatsapp";
  metadata: WebhookMetadata;
  history: Array<{
    metadata: WebhookHistoryMetadata;
    threads: WebhookHistoryThread[];
  }>;
};

export type WebhookValueHistoryError = {
  messaging_product: "whatsapp";
  metadata: WebhookMetadata;
  history: Array<{
    errors: Omit<WebhookError, "href">[];
  }>;
};

// History webhook variant describing individual media assets rather than full
// threads. Shaped like a messages/smb_message_echoes payload: user → business
// arrives in `messages`, business → user in `message_echoes`.
export type WebhookValueHistoryMedia = {
  messaging_product: "whatsapp";
  metadata: WebhookMetadata;
  contacts?: WebhookContact[];
  messages?: WebhookIncomingMessage[];
  message_echoes?: WebhookEchoMessage[];
};

// State sync types (contact sync)
export type WebhookStateSyncContact = {
  full_name: string; // not included when removed
  first_name: string; // not included when removed
  phone_number?: string; // Can be omitted for username users without an
  // available phone number (see BSUID migration).
  user_id: string; // Business-scoped user ID (BSUID).
  parent_user_id?: string; // Only if parent BSUIDs are enabled.
  username?: string; // Only if the user has enabled the username feature.
};

export type WebhookStateSyncItem = {
  type: "contact";
  contact: WebhookStateSyncContact;
  action: "add" | "remove";
  metadata: {
    timestamp: string;
  };
};

export type WebhookValueStateSync = {
  messaging_product: "whatsapp";
  metadata: WebhookMetadata;
  state_sync: WebhookStateSyncItem[];
};

// Account update webhook types. Partner and app events name their WABA in
// waba_info; the rest carry none, and the WABA ID is found in entry.id.
export type WebhookAccountUpdate_Account = {
  event: "ACCOUNT_DELETED";
  waba_info?: {
    waba_id: string;
    owner_business_id: string;
  };
};

export type WebhookAccountUpdate_PartnerApp = {
  event: "PARTNER_APP_INSTALLED" | "PARTNER_APP_UNINSTALLED";
  waba_info: {
    waba_id: string;
    owner_business_id: string;
    partner_app_id: string;
  };
};

export type WebhookAccountUpdate_Partner = {
  event: "PARTNER_ADDED" | "PARTNER_REMOVED";
  waba_info: {
    waba_id: string;
    owner_business_id: string;
  };
  // Only for a coexistence number (WhatsApp Business app and Cloud API).
  disconnection_info?: {
    reason:
      | "ACCOUNT_DISCONNECTED"
      | "BUSINESS_DOWNGRADE"
      | "CHANGE_NUMBER"
      | "COMPANION_INACTIVITY"
      | "PRIMARY_INACTIVITY"
      | "USER_RE_REGISTERED";
    initiated_by: "SYSTEM" | "USER";
  };
};

// Coexistence lifecycle events. These payloads carry only `event`.
export type WebhookAccountUpdate_Coexistence = {
  event: "ACCOUNT_OFFBOARDED" | "ACCOUNT_RECONNECTED";
};

export type WebhookAccountUpdate_PhoneNumber = {
  event: "PHONE_NUMBER_ADDED" | "PHONE_NUMBER_REMOVED";
  phone_number: string; // display number, digits only
};

export type WebhookAccountUpdate_Violation = {
  event: "ACCOUNT_VIOLATION";
  violation_info: { violation_type: string }; // e.g. SCAM, ADULT
};

export type WebhookAccountUpdate_Restriction = {
  event: "ACCOUNT_RESTRICTION";
  restriction_info: {
    restriction_type: string; // e.g. RESTRICTED_BIZ_INITIATED_MESSAGING
    expiration: number; // unix seconds
  }[];
};

export type WebhookAccountUpdate_Ban = {
  event: "DISABLED_UPDATE";
  ban_info: {
    waba_ban_state: "SCHEDULE_FOR_DISABLE" | "DISABLE" | "REINSTATE";
    waba_ban_date: string; // e.g. "October 24, 2026"
  };
};

export type WebhookAccountUpdateValue =
  | WebhookAccountUpdate_Account
  | WebhookAccountUpdate_PartnerApp
  | WebhookAccountUpdate_Partner
  | WebhookAccountUpdate_Coexistence
  | WebhookAccountUpdate_PhoneNumber
  | WebhookAccountUpdate_Violation
  | WebhookAccountUpdate_Restriction
  | WebhookAccountUpdate_Ban;

// Value type for user_id_update webhooks (a user's BSUID changed).
export type WebhookUserIdUpdate = {
  wa_id?: string; // User phone number, when available.
  detail: string; // Human-readable description of the update.
  user_id: {
    previous: string; // Old BSUID.
    current: string; // New BSUID.
  };
  parent_user_id?: { // Only if parent BSUIDs are enabled.
    previous: string;
    current: string;
  };
  timestamp: string;
};

export type WebhookValueUserIdUpdate = {
  messaging_product: "whatsapp";
  metadata: WebhookMetadata;
  contacts?: WebhookContact[];
  user_id_update: WebhookUserIdUpdate[];
};

// A template changed at Meta. Each field adds its own details (a status
// update's event and reason, a category update's previous and new category);
// the template's copy is re-read whole, so only the template is named here.
export type WebhookTemplateUpdateValue = {
  message_template_id: number;
  message_template_name: string;
  message_template_language: string;
};

// A template's status changed: approved, rejected, paused, disabled...
export type WebhookTemplateStatusValue = WebhookTemplateUpdateValue & {
  event: string; // APPROVED, REJECTED, PAUSED, DISABLED, FLAGGED...
  reason?: string | null; // NONE, or why it was rejected
  other_info?: { title?: string; description?: string }; // why it was paused
};

// A template's quality score changed.
export type WebhookTemplateQualityValue = WebhookTemplateUpdateValue & {
  previous_quality_score: string;
  new_quality_score: string; // GREEN, YELLOW, RED, UNKNOWN
};

// Value type for user_preferences webhooks: a user stopped or resumed the
// account's marketing messages.
export type WebhookUserPreference = {
  wa_id?: string; // Omitted for a username whose phone number is not shared.
  user_id?: string; // BSUID, when enabled.
  parent_user_id?: string;
  detail: string;
  category: "marketing_messages";
  value: "stop" | "resume";
  timestamp: number; // Unix seconds
};

export type WebhookValueUserPreferences = {
  messaging_product: "whatsapp";
  metadata: WebhookMetadata;
  contacts?: WebhookContact[];
  user_preferences: WebhookUserPreference[];
};

// Value type for phone_number_quality_update webhooks: a number's throughput,
// or its portfolio's messaging limit, changed. Named by the display number.
export type WebhookPhoneNumberQualityValue = {
  display_phone_number: string;
  event: string; // ONBOARDING, THROUGHPUT_UPGRADE...
  max_daily_conversations_per_business?: string; // TIER_250 ... TIER_UNLIMITED
  current_limit?: string; // Deprecated by Meta for the field above.
  old_limit?: string; // Deprecated by Meta for the field above.
};

// Value type for business_capability_update webhooks: the portfolio's
// messaging limit and how many numbers it may have.
export type WebhookBusinessCapabilityValue = {
  max_daily_conversations_per_business?: string | number;
  max_phone_numbers_per_business?: number;
  max_phone_numbers_per_waba?: number;
  max_daily_conversation_per_phone?: number; // Deprecated by Meta.
};

// Value type for phone_number_name_update webhooks: Meta decided on a
// number's display name. Named by the display number.
export type WebhookPhoneNumberNameValue = {
  display_phone_number: string;
  decision: "APPROVED" | "DEFERRED" | "PENDING" | "REJECTED";
  requested_verified_name: string;
  rejection_reason?: string | null;
};

// Value type for security webhooks: a number's PIN changed, or turning off its
// two-step verification was requested or done. Named by the display number.
// PIN_RESET_SUCCESS, which Meta's reference leaves out, follows each
// registration of a number: Meta clears the PIN it had.
export type WebhookSecurityValue = {
  display_phone_number: string;
  event:
    | "PIN_CHANGED"
    | "PIN_RESET_REQUEST"
    | "PIN_REQUEST_SUCCESS"
    | "PIN_RESET_SUCCESS";
  requester?: string; // Meta Business Suite user, on a reset request
};

// An account alert's own fields.
export type WebhookAccountAlertInfo = {
  alert_severity: "CRITICAL" | "WARNING" | "INFORMATIONAL";
  alert_status: "ACTIVE" | "NONE";
  alert_type: string; // OBA_APPROVED, PROFILE_PICTURE_LOST...
  alert_description?: string;
};

// Value type for account_alerts webhooks: the portfolio's messaging limit, a
// number's Official Business Account status or its profile picture. Meta's
// reference nests the alert's fields in alert_info; its webhooks send them
// beside entity_id.
export type WebhookAccountAlertsValue =
  & {
    entity_type: "BUSINESS" | "PHONE_NUMBER" | "CURRENT_STATUS_ID";
    entity_id: string; // The business portfolio, or the phone number id
  }
  & (
    | { alert_info: WebhookAccountAlertInfo }
    | (WebhookAccountAlertInfo & { alert_info?: undefined })
  );

// Value type for account_review_update webhooks: Meta reviewed the WABA.
export type WebhookAccountReviewValue = {
  decision: "APPROVED" | "REJECTED" | "PENDING" | "DEFERRED";
};

// Change object that discriminates based on field value
export type WebhookChange =
  | {
    field: "messages";
    value:
      | WebhookValueMessages // incoming
      | WebhookValueStatuses // outgoing
      | WebhookValueMessagesError; // error
  }
  | {
    field: "smb_message_echoes";
    value: WebhookValueMessageEchoes; // outgoing messages from connected devices
  }
  | {
    field: "history";
    value:
      | WebhookValueHistory
      | WebhookValueHistoryError // when history is declined
      | WebhookValueHistoryMedia; // flat media-asset history payload
  }
  | {
    field: "smb_app_state_sync";
    value: WebhookValueStateSync; // contact sync events
  }
  | {
    field: "account_update";
    value: WebhookAccountUpdateValue;
  }
  | {
    field: "user_id_update";
    value: WebhookValueUserIdUpdate;
  }
  | {
    // approved, rejected, paused, disabled...
    field: "message_template_status_update";
    value: WebhookTemplateStatusValue;
  }
  | {
    // edited in WhatsApp Manager
    field: "message_template_components_update";
    value: WebhookTemplateUpdateValue;
  }
  | {
    field: "template_category_update";
    value: WebhookTemplateUpdateValue;
  }
  | {
    field: "message_template_quality_update";
    value: WebhookTemplateQualityValue;
  }
  | {
    field: "user_preferences";
    value: WebhookValueUserPreferences;
  }
  | {
    field: "phone_number_quality_update";
    value: WebhookPhoneNumberQualityValue;
  }
  | {
    field: "business_capability_update";
    value: WebhookBusinessCapabilityValue;
  }
  | {
    field: "phone_number_name_update";
    value: WebhookPhoneNumberNameValue;
  }
  | {
    field: "security";
    value: WebhookSecurityValue;
  }
  | {
    field: "account_alerts";
    value: WebhookAccountAlertsValue;
  }
  | {
    field: "account_review_update";
    value: WebhookAccountReviewValue;
  };

// Entry object that contains one or more changes
export type WebhookEntry = {
  id: string; // WhatsApp Business Account ID
  time: number; // Unix timestamp
  changes: WebhookChange[];
};

// Complete Meta Webhook Payload
export type MetaWebhookPayload = {
  object: "whatsapp_business_account";
  entry: WebhookEntry[];
};
