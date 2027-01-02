export type Json =
  | string
  | number
  | boolean
  | null
  | { [key: string]: Json | undefined }
  | Json[]

export type Database = {
  billing: {
    Tables: {
      accounts: {
        Row: {
          country: string | null
          created_at: string
          dodo_customer_id: string | null
          dodo_subscription_id: string | null
          email: string | null
          name: string
          organization_id: string
          tax_id: string | null
          updated_at: string
        }
        ComputedFields: never
        Insert: {
          country?: string | null
          created_at?: string
          dodo_customer_id?: string | null
          dodo_subscription_id?: string | null
          email?: string | null
          name: string
          organization_id: string
          tax_id?: string | null
          updated_at?: string
        }
        Update: {
          country?: string | null
          created_at?: string
          dodo_customer_id?: string | null
          dodo_subscription_id?: string | null
          email?: string | null
          name?: string
          organization_id?: string
          tax_id?: string | null
          updated_at?: string
        }
        Relationships: []
      }
      alerts: {
        Row: {
          cap: number
          created_at: string
          interval: string
          level: string
          organization_id: string
          period: string
          product_id: string
          quantity: number
        }
        ComputedFields: never
        Insert: {
          cap: number
          created_at?: string
          interval: string
          level: string
          organization_id: string
          period: string
          product_id: string
          quantity: number
        }
        Update: {
          cap?: number
          created_at?: string
          interval?: string
          level?: string
          organization_id?: string
          period?: string
          product_id?: string
          quantity?: number
        }
        Relationships: [
          {
            foreignKeyName: "alerts_usage_fkey"
            columns: ["organization_id", "product_id", "interval", "period"]
            isOneToOne: false
            referencedRelation: "usage"
            referencedColumns: [
              "organization_id",
              "product_id",
              "interval",
              "period",
            ]
          },
        ]
      }
      checkouts: {
        Row: {
          agent_id: string | null
          amount: number
          completed_at: string | null
          counted: Json | null
          created_at: string
          currency: string
          id: string
          invoice_id: string | null
          items: Json | null
          organization_id: string
          period_end: string | null
          period_start: string | null
          plan_id: string | null
          price: number | null
          quoted_at: string | null
          updated_at: string
        }
        ComputedFields: never
        Insert: {
          agent_id?: string | null
          amount: number
          completed_at?: string | null
          counted?: Json | null
          created_at?: string
          currency: string
          id?: string
          invoice_id?: string | null
          items?: Json | null
          organization_id: string
          period_end?: string | null
          period_start?: string | null
          plan_id?: string | null
          price?: number | null
          quoted_at?: string | null
          updated_at?: string
        }
        Update: {
          agent_id?: string | null
          amount?: number
          completed_at?: string | null
          counted?: Json | null
          created_at?: string
          currency?: string
          id?: string
          invoice_id?: string | null
          items?: Json | null
          organization_id?: string
          period_end?: string | null
          period_start?: string | null
          plan_id?: string | null
          price?: number | null
          quoted_at?: string | null
          updated_at?: string
        }
        Relationships: [
          {
            foreignKeyName: "checkouts_invoice_id_fkey"
            columns: ["invoice_id"]
            isOneToOne: false
            referencedRelation: "invoices"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "checkouts_plan_id_fkey"
            columns: ["plan_id"]
            isOneToOne: false
            referencedRelation: "plans"
            referencedColumns: ["id"]
          },
        ]
      }
      costs: {
        Row: {
          created_at: string
          effective_at: string
          offered_for: string[]
          pricing: Json | null
          product: string
          provider: string
          quantity: number
          unit: string
          updated_at: string
        }
        ComputedFields: never
        Insert: {
          created_at?: string
          effective_at?: string
          offered_for?: string[]
          pricing?: Json | null
          product: string
          provider: string
          quantity: number
          unit: string
          updated_at?: string
        }
        Update: {
          created_at?: string
          effective_at?: string
          offered_for?: string[]
          pricing?: Json | null
          product?: string
          provider?: string
          quantity?: number
          unit?: string
          updated_at?: string
        }
        Relationships: []
      }
      discounts: {
        Row: {
          amount: number | null
          created_at: string
          description: string | null
          ends_on: string
          id: string
          organization_id: string
          percent: number | null
          plan_id: string
          starts_on: string
          updated_at: string
        }
        ComputedFields: never
        Insert: {
          amount?: number | null
          created_at?: string
          description?: string | null
          ends_on: string
          id?: string
          organization_id: string
          percent?: number | null
          plan_id: string
          starts_on: string
          updated_at?: string
        }
        Update: {
          amount?: number | null
          created_at?: string
          description?: string | null
          ends_on?: string
          id?: string
          organization_id?: string
          percent?: number | null
          plan_id?: string
          starts_on?: string
          updated_at?: string
        }
        Relationships: [
          {
            foreignKeyName: "discounts_plan_id_fkey"
            columns: ["plan_id"]
            isOneToOne: false
            referencedRelation: "plans"
            referencedColumns: ["id"]
          },
        ]
      }
      invoices: {
        Row: {
          bill_to_country: string | null
          bill_to_name: string | null
          bill_to_tax_id: string | null
          created_at: string
          currency: string
          due_on: string
          ended_plan_id: string | null
          id: string
          issued_at: string
          number: number
          organization_id: string
          period_end: string | null
          period_start: string | null
          replaced_by: string | null
          status: string
          subscription_change_id: string | null
          subtotal: number
          updated_at: string
          awaits_payment: boolean | null
          is_replaceable: boolean | null
        }
        ComputedFields: "awaits_payment" | "is_replaceable"
        Insert: {
          bill_to_country?: string | null
          bill_to_name?: string | null
          bill_to_tax_id?: string | null
          created_at?: string
          currency?: string
          due_on?: string
          ended_plan_id?: string | null
          id?: string
          issued_at?: string
          number: number
          organization_id: string
          period_end?: string | null
          period_start?: string | null
          replaced_by?: string | null
          status?: string
          subscription_change_id?: string | null
          subtotal?: number
          updated_at?: string
        }
        Update: {
          bill_to_country?: string | null
          bill_to_name?: string | null
          bill_to_tax_id?: string | null
          created_at?: string
          currency?: string
          due_on?: string
          ended_plan_id?: string | null
          id?: string
          issued_at?: string
          number?: number
          organization_id?: string
          period_end?: string | null
          period_start?: string | null
          replaced_by?: string | null
          status?: string
          subscription_change_id?: string | null
          subtotal?: number
          updated_at?: string
        }
        Relationships: [
          {
            foreignKeyName: "invoices_ended_plan_id_fkey"
            columns: ["ended_plan_id"]
            isOneToOne: false
            referencedRelation: "plans"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "invoices_replaced_by_fkey"
            columns: ["replaced_by"]
            isOneToOne: false
            referencedRelation: "invoices"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "invoices_subscription_change_id_fkey"
            columns: ["subscription_change_id"]
            isOneToOne: false
            referencedRelation: "subscription_changes"
            referencedColumns: ["id"]
          },
        ]
      }
      invoices_items: {
        Row: {
          amount: number
          created_at: string
          description: string | null
          discount_id: string | null
          id: string
          invoice_id: string
          ledger_id: string | null
          period_end: string | null
          period_start: string | null
          plan_id: string | null
          product_id: string | null
          quantity: number
          type: string
          unit_price: number
          updated_at: string
        }
        ComputedFields: never
        Insert: {
          amount: number
          created_at?: string
          description?: string | null
          discount_id?: string | null
          id?: string
          invoice_id: string
          ledger_id?: string | null
          period_end?: string | null
          period_start?: string | null
          plan_id?: string | null
          product_id?: string | null
          quantity: number
          type: string
          unit_price: number
          updated_at?: string
        }
        Update: {
          amount?: number
          created_at?: string
          description?: string | null
          discount_id?: string | null
          id?: string
          invoice_id?: string
          ledger_id?: string | null
          period_end?: string | null
          period_start?: string | null
          plan_id?: string | null
          product_id?: string | null
          quantity?: number
          type?: string
          unit_price?: number
          updated_at?: string
        }
        Relationships: [
          {
            foreignKeyName: "invoices_items_discount_id_fkey"
            columns: ["discount_id"]
            isOneToOne: false
            referencedRelation: "discounts"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "invoices_items_invoice_id_fkey"
            columns: ["invoice_id"]
            isOneToOne: false
            referencedRelation: "invoices"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "invoices_items_ledger_id_fkey"
            columns: ["ledger_id"]
            isOneToOne: false
            referencedRelation: "ledger"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "invoices_items_plan_id_fkey"
            columns: ["plan_id"]
            isOneToOne: false
            referencedRelation: "plans"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "invoices_items_product_id_fkey"
            columns: ["product_id"]
            isOneToOne: false
            referencedRelation: "products"
            referencedColumns: ["id"]
          },
        ]
      }
      invoices_notices: {
        Row: {
          created_at: string
          due_on: string
          invoice_id: string
          kind: string
        }
        ComputedFields: never
        Insert: {
          created_at?: string
          due_on: string
          invoice_id: string
          kind: string
        }
        Update: {
          created_at?: string
          due_on?: string
          invoice_id?: string
          kind?: string
        }
        Relationships: [
          {
            foreignKeyName: "invoices_notices_invoice_id_fkey"
            columns: ["invoice_id"]
            isOneToOne: false
            referencedRelation: "invoices"
            referencedColumns: ["id"]
          },
        ]
      }
      ledger: {
        Row: {
          agent_id: string | null
          billable: boolean | null
          created_at: string
          id: string
          message_id: string | null
          metadata: Json | null
          model: string | null
          organization_id: string
          product_id: string
          provider: string | null
          quantity: number
          type: string
          updated_at: string
        }
        ComputedFields: never
        Insert: {
          agent_id?: string | null
          billable?: boolean | null
          created_at?: string
          id?: string
          message_id?: string | null
          metadata?: Json | null
          model?: string | null
          organization_id: string
          product_id: string
          provider?: string | null
          quantity: number
          type: string
          updated_at?: string
        }
        Update: {
          agent_id?: string | null
          billable?: boolean | null
          created_at?: string
          id?: string
          message_id?: string | null
          metadata?: Json | null
          model?: string | null
          organization_id?: string
          product_id?: string
          provider?: string | null
          quantity?: number
          type?: string
          updated_at?: string
        }
        Relationships: [
          {
            foreignKeyName: "ledger_product_id_fkey"
            columns: ["product_id"]
            isOneToOne: false
            referencedRelation: "products"
            referencedColumns: ["id"]
          },
        ]
      }
      payments: {
        Row: {
          amount: number
          created_at: string
          external_id: string | null
          id: string
          invoice_id: string
          method: string | null
          organization_id: string
          status: string
          updated_at: string
        }
        ComputedFields: never
        Insert: {
          amount: number
          created_at?: string
          external_id?: string | null
          id?: string
          invoice_id: string
          method?: string | null
          organization_id: string
          status?: string
          updated_at?: string
        }
        Update: {
          amount?: number
          created_at?: string
          external_id?: string | null
          id?: string
          invoice_id?: string
          method?: string | null
          organization_id?: string
          status?: string
          updated_at?: string
        }
        Relationships: [
          {
            foreignKeyName: "payments_invoice_id_fkey"
            columns: ["invoice_id"]
            isOneToOne: false
            referencedRelation: "invoices"
            referencedColumns: ["id"]
          },
        ]
      }
      plans: {
        Row: {
          active: boolean
          billing_cycle: string | null
          created_at: string
          currency: string
          id: string
          is_default: boolean
          min_tier: number
          price: number
          updated_at: string
        }
        ComputedFields: never
        Insert: {
          active?: boolean
          billing_cycle?: string | null
          created_at?: string
          currency?: string
          id: string
          is_default?: boolean
          min_tier: number
          price: number
          updated_at?: string
        }
        Update: {
          active?: boolean
          billing_cycle?: string | null
          created_at?: string
          currency?: string
          id?: string
          is_default?: boolean
          min_tier?: number
          price?: number
          updated_at?: string
        }
        Relationships: []
      }
      plans_products: {
        Row: {
          created_at: string
          included: number | null
          interval: string
          plan_id: string
          product_id: string
          unit_price: number | null
          updated_at: string
        }
        ComputedFields: never
        Insert: {
          created_at?: string
          included?: number | null
          interval: string
          plan_id: string
          product_id: string
          unit_price?: number | null
          updated_at?: string
        }
        Update: {
          created_at?: string
          included?: number | null
          interval?: string
          plan_id?: string
          product_id?: string
          unit_price?: number | null
          updated_at?: string
        }
        Relationships: [
          {
            foreignKeyName: "plans_products_plan_id_fkey"
            columns: ["plan_id"]
            isOneToOne: false
            referencedRelation: "plans"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "plans_products_product_id_fkey"
            columns: ["product_id"]
            isOneToOne: false
            referencedRelation: "products"
            referencedColumns: ["id"]
          },
        ]
      }
      products: {
        Row: {
          created_at: string
          id: string
          kind: string
          name: string
          unit: string
          updated_at: string
        }
        ComputedFields: never
        Insert: {
          created_at?: string
          id: string
          kind: string
          name: string
          unit: string
          updated_at?: string
        }
        Update: {
          created_at?: string
          id?: string
          kind?: string
          name?: string
          unit?: string
          updated_at?: string
        }
        Relationships: []
      }
      subscription_changes: {
        Row: {
          agent_id: string | null
          amount: number
          applied_at: string | null
          checkout_id: string | null
          created_at: string
          effective_at: string
          from_plan_id: string | null
          id: string
          organization_id: string
          status: string
          to_plan_id: string
          updated_at: string
        }
        ComputedFields: never
        Insert: {
          agent_id?: string | null
          amount?: number
          applied_at?: string | null
          checkout_id?: string | null
          created_at?: string
          effective_at: string
          from_plan_id?: string | null
          id?: string
          organization_id: string
          status?: string
          to_plan_id: string
          updated_at?: string
        }
        Update: {
          agent_id?: string | null
          amount?: number
          applied_at?: string | null
          checkout_id?: string | null
          created_at?: string
          effective_at?: string
          from_plan_id?: string | null
          id?: string
          organization_id?: string
          status?: string
          to_plan_id?: string
          updated_at?: string
        }
        Relationships: [
          {
            foreignKeyName: "subscription_changes_checkout_id_fkey"
            columns: ["checkout_id"]
            isOneToOne: false
            referencedRelation: "checkouts"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "subscription_changes_from_plan_id_fkey"
            columns: ["from_plan_id"]
            isOneToOne: false
            referencedRelation: "plans"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "subscription_changes_to_plan_id_fkey"
            columns: ["to_plan_id"]
            isOneToOne: false
            referencedRelation: "plans"
            referencedColumns: ["id"]
          },
        ]
      }
      subscriptions: {
        Row: {
          created_at: string
          cycle_anchor: string
          organization_id: string
          plan_id: string | null
          tier_id: string
          updated_at: string
          cycle_end: string | null
          cycle_start: string | null
        }
        ComputedFields: "cycle_end" | "cycle_start"
        Insert: {
          created_at?: string
          cycle_anchor?: string
          organization_id: string
          plan_id?: string | null
          tier_id: string
          updated_at?: string
        }
        Update: {
          created_at?: string
          cycle_anchor?: string
          organization_id?: string
          plan_id?: string | null
          tier_id?: string
          updated_at?: string
        }
        Relationships: [
          {
            foreignKeyName: "subscriptions_plan_id_fkey"
            columns: ["plan_id"]
            isOneToOne: false
            referencedRelation: "plans"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "subscriptions_tier_id_fkey"
            columns: ["tier_id"]
            isOneToOne: false
            referencedRelation: "tiers"
            referencedColumns: ["id"]
          },
        ]
      }
      tiers: {
        Row: {
          active: boolean
          created_at: string
          id: string
          level: number
          name: string
          updated_at: string
        }
        ComputedFields: never
        Insert: {
          active?: boolean
          created_at?: string
          id: string
          level?: number
          name: string
          updated_at?: string
        }
        Update: {
          active?: boolean
          created_at?: string
          id?: string
          level?: number
          name?: string
          updated_at?: string
        }
        Relationships: []
      }
      tiers_products: {
        Row: {
          cap: number | null
          created_at: string
          interval: string
          product_id: string
          tier_id: string
          updated_at: string
        }
        ComputedFields: never
        Insert: {
          cap?: number | null
          created_at?: string
          interval: string
          product_id: string
          tier_id: string
          updated_at?: string
        }
        Update: {
          cap?: number | null
          created_at?: string
          interval?: string
          product_id?: string
          tier_id?: string
          updated_at?: string
        }
        Relationships: [
          {
            foreignKeyName: "tiers_products_product_id_fkey"
            columns: ["product_id"]
            isOneToOne: false
            referencedRelation: "products"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "tiers_products_tier_id_fkey"
            columns: ["tier_id"]
            isOneToOne: false
            referencedRelation: "tiers"
            referencedColumns: ["id"]
          },
        ]
      }
      usage: {
        Row: {
          created_at: string
          interval: string
          organization_id: string
          period: string
          product_id: string
          quantity: number
          updated_at: string
        }
        ComputedFields: never
        Insert: {
          created_at?: string
          interval?: string
          organization_id: string
          period?: string
          product_id: string
          quantity?: number
          updated_at?: string
        }
        Update: {
          created_at?: string
          interval?: string
          organization_id?: string
          period?: string
          product_id?: string
          quantity?: number
          updated_at?: string
        }
        Relationships: [
          {
            foreignKeyName: "usage_product_id_fkey"
            columns: ["product_id"]
            isOneToOne: false
            referencedRelation: "products"
            referencedColumns: ["id"]
          },
        ]
      }
    }
    Views: {
      [_ in never]: never
    }
    Functions: {
      apply_due_dates: { Args: Record<PropertyKey, never>; Returns: number }
      apply_subscription_changes: {
        Args: { _organization_id?: string }
        Returns: number
      }
      awaits_payment: {
        Args: {
          _invoice: Omit<
            Database["billing"]["Tables"]["invoices"]["Row"],
            Database["billing"]["Tables"]["invoices"]["ComputedFields"]
          >
        }
        Returns: boolean
      }
      check_limit: {
        Args: {
          _amount?: number
          _organization_id: string
          _product_id: string
        }
        Returns: boolean
      }
      collections: {
        Args: Record<PropertyKey, never>
        Returns: {
          currency: string
          dodo_subscription_id: string
          due: number
          external_id: string
          invoice_id: string
          number: number
          organization_id: string
          payment_id: string
          tried_at: string
        }[]
      }
      complete_checkout: {
        Args: {
          _account: Json
          _checkout_id: string
          _method: string
          _payment_id: string
        }
        Returns: boolean
      }
      cycle_end: {
        Args: { "": Database["billing"]["Tables"]["subscriptions"]["Row"] }
        Returns: {
          error: true
        } & "the function billing.cycle_end with parameter or with a single unnamed json/jsonb parameter, but no matches were found in the schema cache"
      }
      cycle_lines: {
        Args: { _cycle_end: string; _organization_id: string }
        Returns: Json
      }
      cycle_start: {
        Args: { "": Database["billing"]["Tables"]["subscriptions"]["Row"] }
        Returns: {
          error: true
        } & "the function billing.cycle_start with parameter or with a single unnamed json/jsonb parameter, but no matches were found in the schema cache"
      }
      cycle_start_at: {
        Args: { _anchor: string; _cycles?: number; _on: string }
        Returns: string
      }
      discounted: {
        Args: { _lines: Json; _organization_id: string }
        Returns: Json
      }
      ensure_account: { Args: { _organization_id: string }; Returns: undefined }
      is_replaceable: {
        Args: {
          _invoice: Omit<
            Database["billing"]["Tables"]["invoices"]["Row"],
            Database["billing"]["Tables"]["invoices"]["ComputedFields"]
          >
        }
        Returns: boolean
      }
      issue_change_invoice: {
        Args: {
          _change_id: string
          _items: Json
          _period_end: string
          _period_start: string
        }
        Returns: string
      }
      issue_cycle_invoice: {
        Args: { _cycle_end: string; _organization_id: string }
        Returns: string
      }
      issue_cycle_invoices: {
        Args: { _organization_id?: string }
        Returns: number
      }
      issue_invoice: {
        Args: {
          _lines: Json
          _organization_id: string
          _period_end: string
          _period_start: string
          _subscription_change_id: string
        }
        Returns: string
      }
      lines_until: {
        Args: { _day: string; _invoice_id: string }
        Returns: Json
      }
      notify_due_invoices: { Args: Record<PropertyKey, never>; Returns: number }
      overage_lines: {
        Args: {
          _end: string
          _organization_id: string
          _plan_id: string
          _start: string
          _until: string
        }
        Returns: Json
      }
      plan_at: {
        Args: { _at: string; _organization_id: string }
        Returns: string
      }
      quota_level: {
        Args: { _cap: number; _grant: number; _kind: string; _quantity: number }
        Returns: string
      }
      reissue_invoice: { Args: { _invoice_id: string }; Returns: string }
      remaining: {
        Args: { _organization_id: string; _product_id: string }
        Returns: number
      }
      replace_invoice: {
        Args: { _invoice_id: string; _lines: Json }
        Returns: string
      }
      restart_usage: {
        Args: { _counted: Json; _organization_id: string; _start: string }
        Returns: undefined
      }
      undiscounted_lines: { Args: { _invoice_id: string }; Returns: Json }
      upcoming_invoice: {
        Args: { _organization_id: string }
        Returns: {
          currency: string
          items: Json
          period_end: string
          period_start: string
          subtotal: number
        }[]
      }
      update_usage: {
        Args: {
          _organization_id: string
          _product_id: string
          _quantity?: number
        }
        Returns: undefined
      }
      upgrade_invoice: {
        Args: { _organization_id: string; _plan_id: string }
        Returns: {
          blocked: string
          counted: Json
          currency: string
          items: Json
          period_end: string
          period_start: string
          quoted_at: string
          subtotal: number
        }[]
      }
    }
    Enums: {
      [_ in never]: never
    }
    CompositeTypes: {
      [_ in never]: never
    }
  }
  public: {
    Tables: {
      agent_calls: {
        Row: {
          attempts: number
          called_at: string
          message_id: string
          request_id: number
        }
        ComputedFields: never
        Insert: {
          attempts?: number
          called_at?: string
          message_id: string
          request_id: number
        }
        Update: {
          attempts?: number
          called_at?: string
          message_id?: string
          request_id?: number
        }
        Relationships: []
      }
      agents: {
        Row: {
          created_at: string
          deleted_at: string | null
          extra: Json | null
          id: string
          issue: Json | null
          name: string
          organization_id: string
          picture: string | null
          role: Database["public"]["Enums"]["role"]
          updated_at: string
          user_id: string | null
          vault: Json | null
          vault_id: string | null
          decrypted_vault: Json | null
        }
        ComputedFields: "decrypted_vault"
        Insert: {
          created_at?: string
          deleted_at?: string | null
          extra?: Json | null
          id?: string
          issue?: Json | null
          name: string
          organization_id: string
          picture?: string | null
          role?: Database["public"]["Enums"]["role"]
          updated_at?: string
          user_id?: string | null
          vault?: Json | null
          vault_id?: string | null
        }
        Update: {
          created_at?: string
          deleted_at?: string | null
          extra?: Json | null
          id?: string
          issue?: Json | null
          name?: string
          organization_id?: string
          picture?: string | null
          role?: Database["public"]["Enums"]["role"]
          updated_at?: string
          user_id?: string | null
          vault?: Json | null
          vault_id?: string | null
        }
        Relationships: [
          {
            foreignKeyName: "agents_organization_id_fkey"
            columns: ["organization_id"]
            isOneToOne: false
            referencedRelation: "organizations"
            referencedColumns: ["id"]
          },
        ]
      }
      api_keys: {
        Row: {
          created_at: string
          id: string
          key_hash: string
          name: string
          organization_id: string
          role: Database["public"]["Enums"]["role"]
          updated_at: string
          vault: Json | null
          vault_id: string | null
          decrypted_vault: Json | null
        }
        ComputedFields: "decrypted_vault"
        Insert: {
          created_at?: string
          id?: string
          key_hash: string
          name: string
          organization_id: string
          role?: Database["public"]["Enums"]["role"]
          updated_at?: string
          vault?: Json | null
          vault_id?: string | null
        }
        Update: {
          created_at?: string
          id?: string
          key_hash?: string
          name?: string
          organization_id?: string
          role?: Database["public"]["Enums"]["role"]
          updated_at?: string
          vault?: Json | null
          vault_id?: string | null
        }
        Relationships: [
          {
            foreignKeyName: "api_keys_organization_id_fkey"
            columns: ["organization_id"]
            isOneToOne: false
            referencedRelation: "organizations"
            referencedColumns: ["id"]
          },
        ]
      }
      campaigns: {
        Row: {
          agent_id: string | null
          content: NonNullable<Json>
          created_at: string
          daily_batch_ramp: number | null
          daily_batch_size: number | null
          id: string
          logs: NonNullable<Json>
          name: string
          organization_address: string
          organization_id: string
          service: Database["public"]["Enums"]["service"]
          start_at: string | null
          status: string
          stop_rate_threshold: number
          updated_at: string
          run_campaign: undefined | null
        }
        ComputedFields: "run_campaign"
        Insert: {
          agent_id?: string | null
          content: NonNullable<Json>
          created_at?: string
          daily_batch_ramp?: number | null
          daily_batch_size?: number | null
          id?: string
          logs?: NonNullable<Json>
          name: string
          organization_address: string
          organization_id: string
          service?: Database["public"]["Enums"]["service"]
          start_at?: string | null
          status?: string
          stop_rate_threshold?: number
          updated_at?: string
        }
        Update: {
          agent_id?: string | null
          content?: NonNullable<Json>
          created_at?: string
          daily_batch_ramp?: number | null
          daily_batch_size?: number | null
          id?: string
          logs?: NonNullable<Json>
          name?: string
          organization_address?: string
          organization_id?: string
          service?: Database["public"]["Enums"]["service"]
          start_at?: string | null
          status?: string
          stop_rate_threshold?: number
          updated_at?: string
        }
        Relationships: [
          {
            foreignKeyName: "campaigns_agent_id_fkey"
            columns: ["agent_id"]
            isOneToOne: false
            referencedRelation: "agents"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "campaigns_organization_address_fkey"
            columns: ["organization_id", "service", "organization_address"]
            isOneToOne: false
            referencedRelation: "organizations_addresses"
            referencedColumns: ["organization_id", "service", "address"]
          },
          {
            foreignKeyName: "campaigns_organization_id_fkey"
            columns: ["organization_id"]
            isOneToOne: false
            referencedRelation: "organizations"
            referencedColumns: ["id"]
          },
        ]
      }
      contacts: {
        Row: {
          addresses: NonNullable<Json>
          created_at: string
          id: string
          name: string
          notes: string | null
          organization_id: string
          updated_at: string
        }
        ComputedFields: never
        Insert: {
          addresses?: NonNullable<Json>
          created_at?: string
          id?: string
          name: string
          notes?: string | null
          organization_id: string
          updated_at?: string
        }
        Update: {
          addresses?: NonNullable<Json>
          created_at?: string
          id?: string
          name?: string
          notes?: string | null
          organization_id?: string
          updated_at?: string
        }
        Relationships: [
          {
            foreignKeyName: "contacts_organization_id_fkey"
            columns: ["organization_id"]
            isOneToOne: false
            referencedRelation: "organizations"
            referencedColumns: ["id"]
          },
        ]
      }
      contacts_addresses: {
        Row: {
          address: string
          created_at: string
          deleted_at: string | null
          erased_at: string | null
          extra: Json | null
          organization_address: string
          organization_id: string
          service: Database["public"]["Enums"]["service"]
          status: string
          updated_at: string
        }
        ComputedFields: never
        Insert: {
          address: string
          created_at?: string
          deleted_at?: string | null
          erased_at?: string | null
          extra?: Json | null
          organization_address: string
          organization_id: string
          service: Database["public"]["Enums"]["service"]
          status?: string
          updated_at?: string
        }
        Update: {
          address?: string
          created_at?: string
          deleted_at?: string | null
          erased_at?: string | null
          extra?: Json | null
          organization_address?: string
          organization_id?: string
          service?: Database["public"]["Enums"]["service"]
          status?: string
          updated_at?: string
        }
        Relationships: [
          {
            foreignKeyName: "contacts_addresses_organization_address_fkey"
            columns: ["organization_id", "service", "organization_address"]
            isOneToOne: false
            referencedRelation: "organizations_addresses"
            referencedColumns: ["organization_id", "service", "address"]
          },
          {
            foreignKeyName: "contacts_addresses_organization_id_fkey"
            columns: ["organization_id"]
            isOneToOne: false
            referencedRelation: "organizations"
            referencedColumns: ["id"]
          },
        ]
      }
      conversations: {
        Row: {
          address: string
          created_at: string
          external_id: string | null
          extra: Json | null
          id: string
          name: string | null
          organization_address: string
          organization_id: string
          service: Database["public"]["Enums"]["service"]
          type: string | null
          updated_at: string
        }
        ComputedFields: never
        Insert: {
          address: string
          created_at?: string
          external_id?: string | null
          extra?: Json | null
          id?: string
          name?: string | null
          organization_address: string
          organization_id: string
          service: Database["public"]["Enums"]["service"]
          type?: string | null
          updated_at?: string
        }
        Update: {
          address?: string
          created_at?: string
          external_id?: string | null
          extra?: Json | null
          id?: string
          name?: string | null
          organization_address?: string
          organization_id?: string
          service?: Database["public"]["Enums"]["service"]
          type?: string | null
          updated_at?: string
        }
        Relationships: [
          {
            foreignKeyName: "conversations_organization_address_fkey"
            columns: ["organization_id", "service", "organization_address"]
            isOneToOne: false
            referencedRelation: "organizations_addresses"
            referencedColumns: ["organization_id", "service", "address"]
          },
          {
            foreignKeyName: "conversations_organization_id_fkey"
            columns: ["organization_id"]
            isOneToOne: false
            referencedRelation: "organizations"
            referencedColumns: ["id"]
          },
        ]
      }
      conversations_agents: {
        Row: {
          agent_id: string
          conversation_id: string
          created_at: string
          extra: Json | null
          organization_address: string
          organization_id: string
          service: Database["public"]["Enums"]["service"]
          updated_at: string
        }
        ComputedFields: never
        Insert: {
          agent_id: string
          conversation_id: string
          created_at?: string
          extra?: Json | null
          organization_address: string
          organization_id: string
          service: Database["public"]["Enums"]["service"]
          updated_at?: string
        }
        Update: {
          agent_id?: string
          conversation_id?: string
          created_at?: string
          extra?: Json | null
          organization_address?: string
          organization_id?: string
          service?: Database["public"]["Enums"]["service"]
          updated_at?: string
        }
        Relationships: [
          {
            foreignKeyName: "conversations_agents_agent_id_fkey"
            columns: ["organization_id", "agent_id"]
            isOneToOne: false
            referencedRelation: "agents"
            referencedColumns: ["organization_id", "id"]
          },
          {
            foreignKeyName: "conversations_agents_conversation_id_fkey"
            columns: ["organization_id", "conversation_id"]
            isOneToOne: false
            referencedRelation: "conversations"
            referencedColumns: ["organization_id", "id"]
          },
          {
            foreignKeyName: "conversations_agents_organization_address_fkey"
            columns: ["organization_id", "service", "organization_address"]
            isOneToOne: false
            referencedRelation: "organizations_addresses"
            referencedColumns: ["organization_id", "service", "address"]
          },
          {
            foreignKeyName: "conversations_agents_organization_id_fkey"
            columns: ["organization_id"]
            isOneToOne: false
            referencedRelation: "organizations"
            referencedColumns: ["id"]
          },
        ]
      }
      dispatch_queue: {
        Row: {
          armed_at: string
          attempts: number
          claimed_at: string | null
          due_at: string
          last_error: string | null
          message_id: string
          organization_address: string
          organization_id: string
          priority: Database["public"]["Enums"]["dispatch_priority"]
          service: Database["public"]["Enums"]["service"]
        }
        ComputedFields: never
        Insert: {
          armed_at: string
          attempts?: number
          claimed_at?: string | null
          due_at: string
          last_error?: string | null
          message_id: string
          organization_address: string
          organization_id: string
          priority: Database["public"]["Enums"]["dispatch_priority"]
          service: Database["public"]["Enums"]["service"]
        }
        Update: {
          armed_at?: string
          attempts?: number
          claimed_at?: string | null
          due_at?: string
          last_error?: string | null
          message_id?: string
          organization_address?: string
          organization_id?: string
          priority?: Database["public"]["Enums"]["dispatch_priority"]
          service?: Database["public"]["Enums"]["service"]
        }
        Relationships: [
          {
            foreignKeyName: "dispatch_queue_message_id_fkey"
            columns: ["message_id"]
            isOneToOne: true
            referencedRelation: "messages"
            referencedColumns: ["id"]
          },
        ]
      }
      invitations: {
        Row: {
          created_at: string
          email: string
          id: string
          invited_by: string | null
          invited_by_email: string | null
          invited_by_name: string | null
          organization_id: string
          organization_name: string | null
          role: Database["public"]["Enums"]["role"]
          status: string
          updated_at: string
        }
        ComputedFields: never
        Insert: {
          created_at?: string
          email: string
          id?: string
          invited_by?: string | null
          invited_by_email?: string | null
          invited_by_name?: string | null
          organization_id: string
          organization_name?: string | null
          role?: Database["public"]["Enums"]["role"]
          status?: string
          updated_at?: string
        }
        Update: {
          created_at?: string
          email?: string
          id?: string
          invited_by?: string | null
          invited_by_email?: string | null
          invited_by_name?: string | null
          organization_id?: string
          organization_name?: string | null
          role?: Database["public"]["Enums"]["role"]
          status?: string
          updated_at?: string
        }
        Relationships: [
          {
            foreignKeyName: "invitations_invited_by_fkey"
            columns: ["invited_by"]
            isOneToOne: false
            referencedRelation: "agents"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "invitations_organization_id_fkey"
            columns: ["organization_id"]
            isOneToOne: false
            referencedRelation: "organizations"
            referencedColumns: ["id"]
          },
        ]
      }
      logs: {
        Row: {
          category: string
          created_at: string
          id: string
          level: Database["public"]["Enums"]["log_level"]
          message: string
          metadata: Json | null
          organization_address: string | null
          organization_id: string
          service: Database["public"]["Enums"]["service"] | null
        }
        ComputedFields: never
        Insert: {
          category: string
          created_at?: string
          id?: string
          level: Database["public"]["Enums"]["log_level"]
          message: string
          metadata?: Json | null
          organization_address?: string | null
          organization_id: string
          service?: Database["public"]["Enums"]["service"] | null
        }
        Update: {
          category?: string
          created_at?: string
          id?: string
          level?: Database["public"]["Enums"]["log_level"]
          message?: string
          metadata?: Json | null
          organization_address?: string | null
          organization_id?: string
          service?: Database["public"]["Enums"]["service"] | null
        }
        Relationships: [
          {
            foreignKeyName: "logs_organization_address_fkey"
            columns: ["organization_id", "service", "organization_address"]
            isOneToOne: false
            referencedRelation: "organizations_addresses"
            referencedColumns: ["organization_id", "service", "address"]
          },
          {
            foreignKeyName: "logs_organization_id_fkey"
            columns: ["organization_id"]
            isOneToOne: false
            referencedRelation: "organizations"
            referencedColumns: ["id"]
          },
        ]
      }
      messages: {
        Row: {
          agent_id: string | null
          content: NonNullable<Json>
          conversation_address: string | null
          conversation_id: string
          created_at: string
          external_id: string | null
          id: string
          organization_address: string
          organization_id: string
          sender_address: string | null
          service: Database["public"]["Enums"]["service"]
          status: NonNullable<Json>
          timestamp: string
          updated_at: string
        }
        ComputedFields: never
        Insert: {
          agent_id?: string | null
          content: NonNullable<Json>
          conversation_address?: string | null
          conversation_id: string
          created_at?: string
          external_id?: string | null
          id?: string
          organization_address: string
          organization_id: string
          sender_address?: string | null
          service: Database["public"]["Enums"]["service"]
          status?: NonNullable<Json>
          timestamp?: string
          updated_at?: string
        }
        Update: {
          agent_id?: string | null
          content?: NonNullable<Json>
          conversation_address?: string | null
          conversation_id?: string
          created_at?: string
          external_id?: string | null
          id?: string
          organization_address?: string
          organization_id?: string
          sender_address?: string | null
          service?: Database["public"]["Enums"]["service"]
          status?: NonNullable<Json>
          timestamp?: string
          updated_at?: string
        }
        Relationships: [
          {
            foreignKeyName: "messages_agent_id_fkey"
            columns: ["agent_id"]
            isOneToOne: false
            referencedRelation: "agents"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "messages_conversation_id_fkey"
            columns: ["conversation_id"]
            isOneToOne: false
            referencedRelation: "conversations"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "messages_organization_id_fkey"
            columns: ["organization_id"]
            isOneToOne: false
            referencedRelation: "organizations"
            referencedColumns: ["id"]
          },
        ]
      }
      messages_media: {
        Row: {
          message_id: string
          name: string
        }
        ComputedFields: never
        Insert: {
          message_id: string
          name: string
        }
        Update: {
          message_id?: string
          name?: string
        }
        Relationships: [
          {
            foreignKeyName: "messages_media_message_id_fkey"
            columns: ["message_id"]
            isOneToOne: false
            referencedRelation: "messages"
            referencedColumns: ["id"]
          },
        ]
      }
      metrics: {
        Row: {
          breakdown: string | null
          conversation_id: string | null
          created_at: string
          dimension: string | null
          id: number
          metric: string
          organization_address: string
          organization_id: string
          period: string
          service: Database["public"]["Enums"]["service"]
          timestamp: string
          unit: string
          value: number
        }
        ComputedFields: never
        Insert: {
          breakdown?: string | null
          conversation_id?: string | null
          created_at?: string
          dimension?: string | null
          id?: never
          metric: string
          organization_address: string
          organization_id: string
          period: string
          service: Database["public"]["Enums"]["service"]
          timestamp: string
          unit: string
          value: number
        }
        Update: {
          breakdown?: string | null
          conversation_id?: string | null
          created_at?: string
          dimension?: string | null
          id?: never
          metric?: string
          organization_address?: string
          organization_id?: string
          period?: string
          service?: Database["public"]["Enums"]["service"]
          timestamp?: string
          unit?: string
          value?: number
        }
        Relationships: [
          {
            foreignKeyName: "metrics_conversation_id_fkey"
            columns: ["conversation_id"]
            isOneToOne: false
            referencedRelation: "conversations"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "metrics_organization_address_fkey"
            columns: ["organization_id", "service", "organization_address"]
            isOneToOne: false
            referencedRelation: "organizations_addresses"
            referencedColumns: ["organization_id", "service", "address"]
          },
        ]
      }
      onboarding_tokens: {
        Row: {
          callback_url: string | null
          created_at: string
          expires_at: string
          id: string
          name: string
          organization_id: string
          service: Database["public"]["Enums"]["service"]
          status: string
          used_at: string | null
          verify_token: string | null
        }
        ComputedFields: never
        Insert: {
          callback_url?: string | null
          created_at?: string
          expires_at: string
          id?: string
          name: string
          organization_id: string
          service: Database["public"]["Enums"]["service"]
          status?: string
          used_at?: string | null
          verify_token?: string | null
        }
        Update: {
          callback_url?: string | null
          created_at?: string
          expires_at?: string
          id?: string
          name?: string
          organization_id?: string
          service?: Database["public"]["Enums"]["service"]
          status?: string
          used_at?: string | null
          verify_token?: string | null
        }
        Relationships: [
          {
            foreignKeyName: "onboarding_tokens_organization_id_fkey"
            columns: ["organization_id"]
            isOneToOne: false
            referencedRelation: "organizations"
            referencedColumns: ["id"]
          },
        ]
      }
      organizations: {
        Row: {
          created_at: string
          deleted_at: string | null
          domain: string | null
          extra: Json | null
          id: string
          name: string
          updated_at: string
          vault: Json | null
          vault_id: string | null
          decrypted_vault: Json | null
        }
        ComputedFields: "decrypted_vault"
        Insert: {
          created_at?: string
          deleted_at?: string | null
          domain?: string | null
          extra?: Json | null
          id?: string
          name: string
          updated_at?: string
          vault?: Json | null
          vault_id?: string | null
        }
        Update: {
          created_at?: string
          deleted_at?: string | null
          domain?: string | null
          extra?: Json | null
          id?: string
          name?: string
          updated_at?: string
          vault?: Json | null
          vault_id?: string | null
        }
        Relationships: []
      }
      organizations_addresses: {
        Row: {
          address: string
          agent_id: string | null
          created_at: string
          deleted_at: string | null
          extra: Json | null
          issue: Json | null
          organization_id: string
          service: Database["public"]["Enums"]["service"]
          status: string
          updated_at: string
          vault: Json | null
          vault_id: string | null
          decrypted_vault: Json | null
        }
        ComputedFields: "decrypted_vault"
        Insert: {
          address: string
          agent_id?: string | null
          created_at?: string
          deleted_at?: string | null
          extra?: Json | null
          issue?: Json | null
          organization_id: string
          service: Database["public"]["Enums"]["service"]
          status?: string
          updated_at?: string
          vault?: Json | null
          vault_id?: string | null
        }
        Update: {
          address?: string
          agent_id?: string | null
          created_at?: string
          deleted_at?: string | null
          extra?: Json | null
          issue?: Json | null
          organization_id?: string
          service?: Database["public"]["Enums"]["service"]
          status?: string
          updated_at?: string
          vault?: Json | null
          vault_id?: string | null
        }
        Relationships: [
          {
            foreignKeyName: "organizations_addresses_agent_id_fkey"
            columns: ["agent_id"]
            isOneToOne: false
            referencedRelation: "agents"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "organizations_addresses_organization_id_fkey"
            columns: ["organization_id"]
            isOneToOne: false
            referencedRelation: "organizations"
            referencedColumns: ["id"]
          },
        ]
      }
      recipients: {
        Row: {
          address: string
          campaign_id: string
          components: Json | null
          created_at: string
          message_id: string | null
          organization_id: string
          reason: string | null
          status: string
          updated_at: string
        }
        ComputedFields: never
        Insert: {
          address: string
          campaign_id: string
          components?: Json | null
          created_at?: string
          message_id?: string | null
          organization_id: string
          reason?: string | null
          status?: string
          updated_at?: string
        }
        Update: {
          address?: string
          campaign_id?: string
          components?: Json | null
          created_at?: string
          message_id?: string | null
          organization_id?: string
          reason?: string | null
          status?: string
          updated_at?: string
        }
        Relationships: [
          {
            foreignKeyName: "recipients_campaign_id_fkey"
            columns: ["organization_id", "campaign_id"]
            isOneToOne: false
            referencedRelation: "campaigns"
            referencedColumns: ["organization_id", "id"]
          },
        ]
      }
      webhook_deliveries: {
        Row: {
          action: Database["public"]["Enums"]["webhook_operation"]
          armed_at: string
          attempts: number
          claimed_at: string | null
          data: NonNullable<Json>
          due_at: string
          entity: Database["public"]["Enums"]["webhook_table"]
          event_id: string
          given_up_at: string | null
          id: string
          last_error: string | null
          organization_id: string
          row_key: NonNullable<Json>
          webhook_id: string
        }
        ComputedFields: never
        Insert: {
          action: Database["public"]["Enums"]["webhook_operation"]
          armed_at?: string
          attempts?: number
          claimed_at?: string | null
          data: NonNullable<Json>
          due_at?: string
          entity: Database["public"]["Enums"]["webhook_table"]
          event_id?: string
          given_up_at?: string | null
          id?: string
          last_error?: string | null
          organization_id: string
          row_key: NonNullable<Json>
          webhook_id: string
        }
        Update: {
          action?: Database["public"]["Enums"]["webhook_operation"]
          armed_at?: string
          attempts?: number
          claimed_at?: string | null
          data?: NonNullable<Json>
          due_at?: string
          entity?: Database["public"]["Enums"]["webhook_table"]
          event_id?: string
          given_up_at?: string | null
          id?: string
          last_error?: string | null
          organization_id?: string
          row_key?: NonNullable<Json>
          webhook_id?: string
        }
        Relationships: [
          {
            foreignKeyName: "webhook_deliveries_webhook_id_fkey"
            columns: ["webhook_id"]
            isOneToOne: false
            referencedRelation: "webhooks"
            referencedColumns: ["id"]
          },
        ]
      }
      webhooks: {
        Row: {
          created_at: string
          failing_since: string | null
          id: string
          last_delivered_at: string | null
          last_error: string | null
          last_failed_at: string | null
          operations: Database["public"]["Enums"]["webhook_operation"][]
          organization_id: string
          paused_at: string | null
          signing_secret_rotated_at: string | null
          table_name: Database["public"]["Enums"]["webhook_table"] | null
          tables: Database["public"]["Enums"]["webhook_table"][]
          token: string | null
          updated_at: string
          url: string
          vault: Json | null
          vault_id: string | null
          decrypted_vault: Json | null
        }
        ComputedFields: "decrypted_vault"
        Insert: {
          created_at?: string
          failing_since?: string | null
          id?: string
          last_delivered_at?: string | null
          last_error?: string | null
          last_failed_at?: string | null
          operations: Database["public"]["Enums"]["webhook_operation"][]
          organization_id: string
          paused_at?: string | null
          signing_secret_rotated_at?: string | null
          table_name?: Database["public"]["Enums"]["webhook_table"] | null
          tables: Database["public"]["Enums"]["webhook_table"][]
          token?: string | null
          updated_at?: string
          url: string
          vault?: Json | null
          vault_id?: string | null
        }
        Update: {
          created_at?: string
          failing_since?: string | null
          id?: string
          last_delivered_at?: string | null
          last_error?: string | null
          last_failed_at?: string | null
          operations?: Database["public"]["Enums"]["webhook_operation"][]
          organization_id?: string
          paused_at?: string | null
          signing_secret_rotated_at?: string | null
          table_name?: Database["public"]["Enums"]["webhook_table"] | null
          tables?: Database["public"]["Enums"]["webhook_table"][]
          token?: string | null
          updated_at?: string
          url?: string
          vault?: Json | null
          vault_id?: string | null
        }
        Relationships: [
          {
            foreignKeyName: "webhooks_organization_id_fkey"
            columns: ["organization_id"]
            isOneToOne: false
            referencedRelation: "organizations"
            referencedColumns: ["id"]
          },
        ]
      }
      whatsapp_templates: {
        Row: {
          category: string | null
          components: NonNullable<Json>
          id: string
          language: string
          name: string
          organization_id: string
          quality_score: string | null
          status: string
          updated_at: string
          waba_id: string
        }
        ComputedFields: never
        Insert: {
          category?: string | null
          components?: NonNullable<Json>
          id: string
          language: string
          name: string
          organization_id: string
          quality_score?: string | null
          status: string
          updated_at?: string
          waba_id: string
        }
        Update: {
          category?: string | null
          components?: NonNullable<Json>
          id?: string
          language?: string
          name?: string
          organization_id?: string
          quality_score?: string | null
          status?: string
          updated_at?: string
          waba_id?: string
        }
        Relationships: [
          {
            foreignKeyName: "whatsapp_templates_organization_id_fkey"
            columns: ["organization_id"]
            isOneToOne: false
            referencedRelation: "organizations"
            referencedColumns: ["id"]
          },
        ]
      }
    }
    Views: {
      [_ in never]: never
    }
    Functions: {
      accept_invitation: { Args: { invitation_id: string }; Returns: string }
      account_has_data: {
        Args: {
          address: string
          organization_id: string
          service: Database["public"]["Enums"]["service"]
        }
        Returns: boolean
      }
      call_agent: { Args: { message: Json }; Returns: number }
      campaign_message_content: {
        Args: {
          campaign: Omit<
            Database["public"]["Tables"]["campaigns"]["Row"],
            Database["public"]["Tables"]["campaigns"]["ComputedFields"]
          >
          components: Json
        }
        Returns: Json
      }
      campaign_stopping_error: { Args: { _error: Json }; Returns: string }
      commit_dispatched_message: {
        Args: { external_id?: string; message_id: string; status: Json }
        Returns: boolean
      }
      contact_addresses_valid: { Args: { addresses: Json }; Returns: boolean }
      decrypted_vault:
        | {
            Args: { "": Database["public"]["Tables"]["agents"]["Row"] }
            Returns: {
              error: true
            } & "the function public.decrypted_vault with parameter or with a single unnamed json/jsonb parameter, but no matches were found in the schema cache"
          }
        | {
            Args: { "": Database["public"]["Tables"]["api_keys"]["Row"] }
            Returns: {
              error: true
            } & "the function public.decrypted_vault with parameter or with a single unnamed json/jsonb parameter, but no matches were found in the schema cache"
          }
        | {
            Args: { "": Database["public"]["Tables"]["organizations"]["Row"] }
            Returns: {
              error: true
            } & "the function public.decrypted_vault with parameter or with a single unnamed json/jsonb parameter, but no matches were found in the schema cache"
          }
        | {
            Args: {
              "": Database["public"]["Tables"]["organizations_addresses"]["Row"]
            }
            Returns: {
              error: true
            } & "the function public.decrypted_vault with parameter or with a single unnamed json/jsonb parameter, but no matches were found in the schema cache"
          }
        | {
            Args: { "": Database["public"]["Tables"]["webhooks"]["Row"] }
            Returns: {
              error: true
            } & "the function public.decrypted_vault with parameter or with a single unnamed json/jsonb parameter, but no matches were found in the schema cache"
          }
      delete_inactive_organizations: {
        Args: { days?: number }
        Returns: number
      }
      deliver_webhooks: { Args: Record<PropertyKey, never>; Returns: undefined }
      dispatch_messages: {
        Args: Record<PropertyKey, never>
        Returns: undefined
      }
      dispatch_priority_of: {
        Args: {
          content: Json
          conversation_id: string
          organization_id: string
        }
        Returns: Database["public"]["Enums"]["dispatch_priority"]
      }
      dispatch_rate: {
        Args: { extra: Json; service: Database["public"]["Enums"]["service"] }
        Returns: number
      }
      fill_template_cards: {
        Args: { _cards: Json; _given: Json }
        Returns: Json
      }
      fill_template_parts: {
        Args: { _given: Json; _parts: Json }
        Returns: Json
      }
      fill_template_text: {
        Args: { _text: string; _values: Json }
        Returns: string
      }
      fill_whatsapp_template: {
        Args: {
          _content: Json
          _template: Omit<
            Database["public"]["Tables"]["whatsapp_templates"]["Row"],
            Database["public"]["Tables"]["whatsapp_templates"]["ComputedFields"]
          >
        }
        Returns: Json
      }
      finish_dispatches: {
        Args: { claimed_at: string; results: Json }
        Returns: undefined
      }
      finish_webhook_deliveries: {
        Args: { claimed_at: string; results: Json; webhook_id: string }
        Returns: undefined
      }
      init_data: {
        Args: {
          p_limit?: number
          p_organization_id: string
          p_per_conversation?: number
          p_since?: string
          p_until?: string
        }
        Returns: Json
      }
      media_files: { Args: { value: Json }; Returns: string[] }
      merge_update_jsonb: {
        Args: { object: Json; path: string[]; target: Json }
        Returns: Json
      }
      merge_vault: {
        Args: { held: Json; patch: Json; path?: string }
        Returns: Json
      }
      messaging_limit_count: { Args: { limit_value: string }; Returns: number }
      messaging_room: {
        Args: { organization_address: string; organization_id: string }
        Returns: number
      }
      metrics_accounts: {
        Args: Record<PropertyKey, never>
        Returns: {
          address: string
          organization_id: string
          service: Database["public"]["Enums"]["service"]
        }[]
      }
      metrics_publications_due: {
        Args: Record<PropertyKey, never>
        Returns: {
          publication: string
          service: Database["public"]["Enums"]["service"]
        }[]
      }
      newest_metrics: {
        Args: {
          p_address: string
          p_organization_id: string
          p_service: Database["public"]["Enums"]["service"]
          p_since: string
        }
        Returns: {
          breakdown: string | null
          conversation_id: string | null
          created_at: string
          dimension: string | null
          id: number
          metric: string
          organization_address: string
          organization_id: string
          period: string
          service: Database["public"]["Enums"]["service"]
          timestamp: string
          unit: string
          value: number
        }[]
        SetofOptions: {
          from: "*"
          to: "metrics"
          isOneToOne: false
          isSetofReturn: true
        }
      }
      quality_rank: { Args: { rating: string }; Returns: number }
      reap_data: { Args: { budget?: number }; Returns: number }
      recipient_address: { Args: { typed: string }; Returns: string }
      reject_invitation: { Args: { invitation_id: string }; Returns: undefined }
      retry_agent_calls: {
        Args: Record<PropertyKey, never>
        Returns: undefined
      }
      rotate_webhook_secret: { Args: { webhook_id: string }; Returns: string }
      run_campaign: {
        Args: {
          _campaign: Omit<
            Database["public"]["Tables"]["campaigns"]["Row"],
            Database["public"]["Tables"]["campaigns"]["ComputedFields"]
          >
        }
        Returns: undefined
      }
      run_campaigns: { Args: Record<PropertyKey, never>; Returns: undefined }
      stopped_marketing: {
        Args: {
          address: string
          organization_address: string
          organization_id: string
        }
        Returns: boolean
      }
      telegram_messages_numbered: {
        Args: {
          numbers: string[]
          organization_address: string
          organization_id: string
        }
        Returns: string[]
      }
      template_cards_problem: {
        Args: { _cards: Json; _given: Json; _template: string }
        Returns: string[]
      }
      template_link_value: {
        Args: { _components: Json; _index: number }
        Returns: string
      }
      template_parts_problem: {
        Args: { _given: Json; _parts: Json; _template: string }
        Returns: string[]
      }
      template_text_problem: {
        Args: { _part: string; _template: string; _text: string; _values: Json }
        Returns: string[]
      }
      template_value_text: { Args: { _value: Json }; Returns: string }
      text_limit: {
        Args: { service: Database["public"]["Enums"]["service"]; type: string }
        Returns: number
      }
      tidy_dispatch_queue: {
        Args: Record<PropertyKey, never>
        Returns: undefined
      }
      tidy_webhook_deliveries: {
        Args: Record<PropertyKey, never>
        Returns: undefined
      }
      tool_label_key: { Args: { label: string }; Returns: string }
      unreferenced_media: { Args: { n: number }; Returns: string[] }
      vault_markers: { Args: { held: Json }; Returns: Json }
      whatsapp_number: { Args: { typed: string }; Returns: string }
      whatsapp_template_of: {
        Args: {
          language: string
          name: string
          organization_address: string
          organization_id: string
        }
        Returns: {
          category: string | null
          components: NonNullable<Json>
          id: string
          language: string
          name: string
          organization_id: string
          quality_score: string | null
          status: string
          updated_at: string
          waba_id: string
        }
        SetofOptions: {
          from: "*"
          to: "whatsapp_templates"
          isOneToOne: true
          isSetofReturn: false
        }
      }
      whatsapp_template_problem: {
        Args: {
          _content: Json
          _template: Omit<
            Database["public"]["Tables"]["whatsapp_templates"]["Row"],
            Database["public"]["Tables"]["whatsapp_templates"]["ComputedFields"]
          >
        }
        Returns: string[]
      }
      whatsapp_templates_known: {
        Args: { organization_address: string; organization_id: string }
        Returns: boolean
      }
    }
    Enums: {
      dispatch_priority: "engaged" | "normal" | "bulk"
      log_level: "info" | "warning" | "error"
      role: "owner" | "admin" | "member"
      service:
        | "whatsapp"
        | "instagram"
        | "local"
        | "slack"
        | "discord"
        | "teams"
        | "whatsapp-web"
        | "tiktok"
        | "telegram"
      webhook_operation: "insert" | "update"
      webhook_table:
        | "messages"
        | "conversations"
        | "organizations_addresses"
        | "contacts_addresses"
        | "logs"
    }
    CompositeTypes: {
      [_ in never]: never
    }
  }
  storage: {
    Tables: {
      bucket_lifecycle_states: {
        Row: {
          bucket_id: string
          claim_id: string | null
          claim_until: string | null
          continuation: Json | null
          failure_count: number
          generation: string | null
          last_completed_at: string | null
          last_error: Json | null
          last_result: Json | null
          last_started_at: string | null
          last_success_at: string | null
          next_run_at: string | null
          updated_at: string
        }
        ComputedFields: never
        Insert: {
          bucket_id: string
          claim_id?: string | null
          claim_until?: string | null
          continuation?: Json | null
          failure_count?: number
          generation?: string | null
          last_completed_at?: string | null
          last_error?: Json | null
          last_result?: Json | null
          last_started_at?: string | null
          last_success_at?: string | null
          next_run_at?: string | null
          updated_at?: string
        }
        Update: {
          bucket_id?: string
          claim_id?: string | null
          claim_until?: string | null
          continuation?: Json | null
          failure_count?: number
          generation?: string | null
          last_completed_at?: string | null
          last_error?: Json | null
          last_result?: Json | null
          last_started_at?: string | null
          last_success_at?: string | null
          next_run_at?: string | null
          updated_at?: string
        }
        Relationships: [
          {
            foreignKeyName: "bucket_lifecycle_states_bucket_id_fkey"
            columns: ["bucket_id"]
            isOneToOne: true
            referencedRelation: "buckets"
            referencedColumns: ["id"]
          },
        ]
      }
      buckets: {
        Row: {
          allowed_mime_types: string[] | null
          avif_autodetection: boolean | null
          created_at: string | null
          file_size_limit: number | null
          id: string
          lifecycle_configuration: Json | null
          lifecycle_configuration_generation: string | null
          name: string
          owner: string | null
          owner_id: string | null
          public: boolean | null
          type: Database["storage"]["Enums"]["buckettype"]
          updated_at: string | null
          versioning_status: string
        }
        ComputedFields: never
        Insert: {
          allowed_mime_types?: string[] | null
          avif_autodetection?: boolean | null
          created_at?: string | null
          file_size_limit?: number | null
          id: string
          lifecycle_configuration?: Json | null
          lifecycle_configuration_generation?: string | null
          name: string
          owner?: string | null
          owner_id?: string | null
          public?: boolean | null
          type?: Database["storage"]["Enums"]["buckettype"]
          updated_at?: string | null
          versioning_status?: string
        }
        Update: {
          allowed_mime_types?: string[] | null
          avif_autodetection?: boolean | null
          created_at?: string | null
          file_size_limit?: number | null
          id?: string
          lifecycle_configuration?: Json | null
          lifecycle_configuration_generation?: string | null
          name?: string
          owner?: string | null
          owner_id?: string | null
          public?: boolean | null
          type?: Database["storage"]["Enums"]["buckettype"]
          updated_at?: string | null
          versioning_status?: string
        }
        Relationships: []
      }
      buckets_analytics: {
        Row: {
          created_at: string
          deleted_at: string | null
          format: string
          id: string
          name: string
          type: Database["storage"]["Enums"]["buckettype"]
          updated_at: string
        }
        ComputedFields: never
        Insert: {
          created_at?: string
          deleted_at?: string | null
          format?: string
          id?: string
          name: string
          type?: Database["storage"]["Enums"]["buckettype"]
          updated_at?: string
        }
        Update: {
          created_at?: string
          deleted_at?: string | null
          format?: string
          id?: string
          name?: string
          type?: Database["storage"]["Enums"]["buckettype"]
          updated_at?: string
        }
        Relationships: []
      }
      buckets_vectors: {
        Row: {
          created_at: string
          id: string
          type: Database["storage"]["Enums"]["buckettype"]
          updated_at: string
        }
        ComputedFields: never
        Insert: {
          created_at?: string
          id: string
          type?: Database["storage"]["Enums"]["buckettype"]
          updated_at?: string
        }
        Update: {
          created_at?: string
          id?: string
          type?: Database["storage"]["Enums"]["buckettype"]
          updated_at?: string
        }
        Relationships: []
      }
      iceberg_namespaces: {
        Row: {
          bucket_name: string
          catalog_id: string
          created_at: string
          id: string
          metadata: NonNullable<Json>
          name: string
          updated_at: string
        }
        ComputedFields: never
        Insert: {
          bucket_name: string
          catalog_id: string
          created_at?: string
          id?: string
          metadata?: NonNullable<Json>
          name: string
          updated_at?: string
        }
        Update: {
          bucket_name?: string
          catalog_id?: string
          created_at?: string
          id?: string
          metadata?: NonNullable<Json>
          name?: string
          updated_at?: string
        }
        Relationships: [
          {
            foreignKeyName: "iceberg_namespaces_catalog_id_fkey"
            columns: ["catalog_id"]
            isOneToOne: false
            referencedRelation: "buckets_analytics"
            referencedColumns: ["id"]
          },
        ]
      }
      iceberg_tables: {
        Row: {
          bucket_name: string
          catalog_id: string
          created_at: string
          id: string
          location: string
          name: string
          namespace_id: string
          remote_table_id: string | null
          shard_id: string | null
          shard_key: string | null
          updated_at: string
        }
        ComputedFields: never
        Insert: {
          bucket_name: string
          catalog_id: string
          created_at?: string
          id?: string
          location: string
          name: string
          namespace_id: string
          remote_table_id?: string | null
          shard_id?: string | null
          shard_key?: string | null
          updated_at?: string
        }
        Update: {
          bucket_name?: string
          catalog_id?: string
          created_at?: string
          id?: string
          location?: string
          name?: string
          namespace_id?: string
          remote_table_id?: string | null
          shard_id?: string | null
          shard_key?: string | null
          updated_at?: string
        }
        Relationships: [
          {
            foreignKeyName: "iceberg_tables_catalog_id_fkey"
            columns: ["catalog_id"]
            isOneToOne: false
            referencedRelation: "buckets_analytics"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "iceberg_tables_namespace_id_fkey"
            columns: ["namespace_id"]
            isOneToOne: false
            referencedRelation: "iceberg_namespaces"
            referencedColumns: ["id"]
          },
        ]
      }
      lifecycle_abandoned_artifacts: {
        Row: {
          attempted_at: string
          bucket_id: string
          key: string
          name: string
          version: string | null
        }
        ComputedFields: never
        Insert: {
          attempted_at?: string
          bucket_id: string
          key: string
          name: string
          version?: string | null
        }
        Update: {
          attempted_at?: string
          bucket_id?: string
          key?: string
          name?: string
          version?: string | null
        }
        Relationships: []
      }
      migrations: {
        Row: {
          executed_at: string | null
          hash: string
          id: number
          name: string
        }
        ComputedFields: never
        Insert: {
          executed_at?: string | null
          hash: string
          id: number
          name: string
        }
        Update: {
          executed_at?: string | null
          hash?: string
          id?: number
          name?: string
        }
        Relationships: []
      }
      objects: {
        Row: {
          archived_at: string | null
          bucket_id: string | null
          created_at: string | null
          id: string
          is_delete_marker: boolean
          is_versioned: boolean
          last_accessed_at: string | null
          metadata: Json | null
          name: string | null
          owner: string | null
          owner_id: string | null
          path_tokens: string[] | null
          updated_at: string | null
          user_metadata: Json | null
          version: string | null
        }
        ComputedFields: never
        Insert: {
          archived_at?: string | null
          bucket_id?: string | null
          created_at?: string | null
          id?: string
          is_delete_marker?: boolean
          is_versioned?: boolean
          last_accessed_at?: string | null
          metadata?: Json | null
          name?: string | null
          owner?: string | null
          owner_id?: string | null
          path_tokens?: never
          updated_at?: string | null
          user_metadata?: Json | null
          version?: string | null
        }
        Update: {
          archived_at?: string | null
          bucket_id?: string | null
          created_at?: string | null
          id?: string
          is_delete_marker?: boolean
          is_versioned?: boolean
          last_accessed_at?: string | null
          metadata?: Json | null
          name?: string | null
          owner?: string | null
          owner_id?: string | null
          path_tokens?: never
          updated_at?: string | null
          user_metadata?: Json | null
          version?: string | null
        }
        Relationships: [
          {
            foreignKeyName: "objects_bucketId_fkey"
            columns: ["bucket_id"]
            isOneToOne: false
            referencedRelation: "buckets"
            referencedColumns: ["id"]
          },
        ]
      }
      s3_multipart_uploads: {
        Row: {
          bucket_id: string
          created_at: string
          id: string
          in_progress_size: number
          key: string
          metadata: Json | null
          owner_id: string | null
          upload_signature: string
          user_metadata: Json | null
          version: string
        }
        ComputedFields: never
        Insert: {
          bucket_id: string
          created_at?: string
          id: string
          in_progress_size?: number
          key: string
          metadata?: Json | null
          owner_id?: string | null
          upload_signature: string
          user_metadata?: Json | null
          version: string
        }
        Update: {
          bucket_id?: string
          created_at?: string
          id?: string
          in_progress_size?: number
          key?: string
          metadata?: Json | null
          owner_id?: string | null
          upload_signature?: string
          user_metadata?: Json | null
          version?: string
        }
        Relationships: [
          {
            foreignKeyName: "s3_multipart_uploads_bucket_id_fkey"
            columns: ["bucket_id"]
            isOneToOne: false
            referencedRelation: "buckets"
            referencedColumns: ["id"]
          },
        ]
      }
      s3_multipart_uploads_parts: {
        Row: {
          bucket_id: string
          created_at: string
          etag: string
          id: string
          key: string
          owner_id: string | null
          part_number: number
          size: number
          upload_id: string
          version: string
        }
        ComputedFields: never
        Insert: {
          bucket_id: string
          created_at?: string
          etag: string
          id?: string
          key: string
          owner_id?: string | null
          part_number: number
          size?: number
          upload_id: string
          version: string
        }
        Update: {
          bucket_id?: string
          created_at?: string
          etag?: string
          id?: string
          key?: string
          owner_id?: string | null
          part_number?: number
          size?: number
          upload_id?: string
          version?: string
        }
        Relationships: [
          {
            foreignKeyName: "s3_multipart_uploads_parts_bucket_id_fkey"
            columns: ["bucket_id"]
            isOneToOne: false
            referencedRelation: "buckets"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "s3_multipart_uploads_parts_upload_id_fkey"
            columns: ["upload_id"]
            isOneToOne: false
            referencedRelation: "s3_multipart_uploads"
            referencedColumns: ["id"]
          },
        ]
      }
      vector_indexes: {
        Row: {
          bucket_id: string
          created_at: string
          data_type: string
          dimension: number
          distance_metric: string
          id: string
          metadata_configuration: Json | null
          name: string
          updated_at: string
        }
        ComputedFields: never
        Insert: {
          bucket_id: string
          created_at?: string
          data_type: string
          dimension: number
          distance_metric: string
          id?: string
          metadata_configuration?: Json | null
          name: string
          updated_at?: string
        }
        Update: {
          bucket_id?: string
          created_at?: string
          data_type?: string
          dimension?: number
          distance_metric?: string
          id?: string
          metadata_configuration?: Json | null
          name?: string
          updated_at?: string
        }
        Relationships: [
          {
            foreignKeyName: "vector_indexes_bucket_id_fkey"
            columns: ["bucket_id"]
            isOneToOne: false
            referencedRelation: "buckets_vectors"
            referencedColumns: ["id"]
          },
        ]
      }
    }
    Views: {
      [_ in never]: never
    }
    Functions: {
      allow_any_operation: {
        Args: { expected_operations: string[] }
        Returns: boolean
      }
      allow_only_operation: {
        Args: { expected_operation: string }
        Returns: boolean
      }
      can_insert_object: {
        Args: { bucketid: string; metadata: Json; name: string; owner: string }
        Returns: undefined
      }
      delete_lifecycle_objects: {
        Args: { object_ids: string[] }
        Returns: {
          id: string
          is_delete_marker: boolean
          metadata: Json
        }[]
      }
      extension: { Args: { name: string }; Returns: string }
      filename: { Args: { name: string }; Returns: string }
      foldername: { Args: { name: string }; Returns: string[] }
      get_common_prefix: {
        Args: { p_delimiter: string; p_key: string; p_prefix: string }
        Returns: string
      }
      get_size_by_bucket: {
        Args: { delete_markers?: string; noncurrent_versions?: string }
        Returns: {
          bucket_id: string
          size: number
        }[]
      }
      list_multipart_uploads_with_delimiter: {
        Args: {
          bucket_id: string
          delimiter_param: string
          max_keys?: number
          next_key_token?: string
          next_upload_token?: string
          prefix_param: string
          raw_prefix_param?: string
        }
        Returns: {
          created_at: string
          id: string
          key: string
        }[]
      }
      list_objects_with_delimiter: {
        Args: {
          _bucket_id: string
          delete_markers?: string
          delimiter_param: string
          max_keys?: number
          next_token?: string
          next_token_archived_at?: string
          next_token_version?: string
          noncurrent_versions?: string
          prefix_param: string
          sort_order?: string
          start_after?: string
        }
        Returns: {
          archived_at: string
          created_at: string
          id: string
          is_delete_marker: boolean
          is_versioned: boolean
          last_accessed_at: string
          metadata: Json
          name: string
          updated_at: string
          version: string
        }[]
      }
      operation: { Args: Record<PropertyKey, never>; Returns: string }
      reconcile_lifecycle_state: {
        Args: { policy_changed: boolean; target_bucket_id: string }
        Returns: undefined
      }
      search: {
        Args: {
          bucketname: string
          delete_markers?: string
          levels?: number
          limits?: number
          noncurrent_versions?: string
          offsets?: number
          prefix: string
          search?: string
          sortcolumn?: string
          sortorder?: string
        }
        Returns: {
          archived_at: string
          created_at: string
          id: string
          is_delete_marker: boolean
          is_versioned: boolean
          last_accessed_at: string
          metadata: Json
          name: string
          updated_at: string
          version: string
        }[]
      }
      search_by_timestamp: {
        Args: {
          delete_markers?: string
          noncurrent_versions?: string
          p_bucket_id: string
          p_level: number
          p_limit: number
          p_prefix: string
          p_sort_column: string
          p_sort_column_after: string
          p_sort_order: string
          p_start_after: string
          p_start_after_version?: string
        }
        Returns: {
          archived_at: string
          created_at: string
          id: string
          is_delete_marker: boolean
          is_versioned: boolean
          key: string
          last_accessed_at: string
          metadata: Json
          name: string
          updated_at: string
          version: string
        }[]
      }
      search_v2: {
        Args: {
          bucket_name: string
          delete_markers?: string
          levels?: number
          limits?: number
          noncurrent_versions?: string
          prefix: string
          sort_column?: string
          sort_column_after?: string
          sort_order?: string
          start_after?: string
          start_after_archived_at?: string
          start_after_is_continuation?: boolean
          start_after_version?: string
        }
        Returns: {
          archived_at: string
          created_at: string
          id: string
          is_delete_marker: boolean
          is_versioned: boolean
          key: string
          last_accessed_at: string
          metadata: Json
          name: string
          updated_at: string
          version: string
        }[]
      }
    }
    Enums: {
      buckettype: "STANDARD" | "ANALYTICS" | "VECTOR"
    }
    CompositeTypes: {
      [_ in never]: never
    }
  }
}

type DatabaseWithoutInternals = Omit<Database, "__InternalSupabase">

type DefaultSchema = DatabaseWithoutInternals[Extract<keyof Database, "public">]

export type Tables<
  DefaultSchemaTableNameOrOptions extends
    | keyof (DefaultSchema["Tables"] & DefaultSchema["Views"])
    | { schema: keyof DatabaseWithoutInternals },
  TableName extends (DefaultSchemaTableNameOrOptions extends {
    schema: keyof DatabaseWithoutInternals
  }
    ? keyof (DatabaseWithoutInternals[DefaultSchemaTableNameOrOptions["schema"]]["Tables"] &
        DatabaseWithoutInternals[DefaultSchemaTableNameOrOptions["schema"]]["Views"])
    : never) = never,
> = DefaultSchemaTableNameOrOptions extends {
  schema: keyof DatabaseWithoutInternals
}
  ? (DatabaseWithoutInternals[DefaultSchemaTableNameOrOptions["schema"]]["Tables"] &
      DatabaseWithoutInternals[DefaultSchemaTableNameOrOptions["schema"]]["Views"])[TableName] extends {
      Row: infer R
    }
    ? R
    : never
  : DefaultSchemaTableNameOrOptions extends keyof (DefaultSchema["Tables"] &
        DefaultSchema["Views"])
    ? (DefaultSchema["Tables"] &
        DefaultSchema["Views"])[DefaultSchemaTableNameOrOptions] extends {
        Row: infer R
      }
      ? R
      : never
    : never

export type TablesInsert<
  DefaultSchemaTableNameOrOptions extends
    keyof DefaultSchema["Tables"] | { schema: keyof DatabaseWithoutInternals },
  TableName extends (DefaultSchemaTableNameOrOptions extends {
    schema: keyof DatabaseWithoutInternals
  }
    ? keyof DatabaseWithoutInternals[DefaultSchemaTableNameOrOptions["schema"]]["Tables"]
    : never) = never,
> = DefaultSchemaTableNameOrOptions extends {
  schema: keyof DatabaseWithoutInternals
}
  ? DatabaseWithoutInternals[DefaultSchemaTableNameOrOptions["schema"]]["Tables"][TableName] extends {
      Insert: infer I
    }
    ? I
    : never
  : DefaultSchemaTableNameOrOptions extends keyof DefaultSchema["Tables"]
    ? DefaultSchema["Tables"][DefaultSchemaTableNameOrOptions] extends {
        Insert: infer I
      }
      ? I
      : never
    : never

export type TablesUpdate<
  DefaultSchemaTableNameOrOptions extends
    keyof DefaultSchema["Tables"] | { schema: keyof DatabaseWithoutInternals },
  TableName extends (DefaultSchemaTableNameOrOptions extends {
    schema: keyof DatabaseWithoutInternals
  }
    ? keyof DatabaseWithoutInternals[DefaultSchemaTableNameOrOptions["schema"]]["Tables"]
    : never) = never,
> = DefaultSchemaTableNameOrOptions extends {
  schema: keyof DatabaseWithoutInternals
}
  ? DatabaseWithoutInternals[DefaultSchemaTableNameOrOptions["schema"]]["Tables"][TableName] extends {
      Update: infer U
    }
    ? U
    : never
  : DefaultSchemaTableNameOrOptions extends keyof DefaultSchema["Tables"]
    ? DefaultSchema["Tables"][DefaultSchemaTableNameOrOptions] extends {
        Update: infer U
      }
      ? U
      : never
    : never

export type Enums<
  DefaultSchemaEnumNameOrOptions extends
    keyof DefaultSchema["Enums"] | { schema: keyof DatabaseWithoutInternals },
  EnumName extends (DefaultSchemaEnumNameOrOptions extends {
    schema: keyof DatabaseWithoutInternals
  }
    ? keyof DatabaseWithoutInternals[DefaultSchemaEnumNameOrOptions["schema"]]["Enums"]
    : never) = never,
> = DefaultSchemaEnumNameOrOptions extends {
  schema: keyof DatabaseWithoutInternals
}
  ? DatabaseWithoutInternals[DefaultSchemaEnumNameOrOptions["schema"]]["Enums"][EnumName]
  : DefaultSchemaEnumNameOrOptions extends keyof DefaultSchema["Enums"]
    ? DefaultSchema["Enums"][DefaultSchemaEnumNameOrOptions]
    : never

export type CompositeTypes<
  PublicCompositeTypeNameOrOptions extends
    | keyof DefaultSchema["CompositeTypes"]
    | { schema: keyof DatabaseWithoutInternals },
  CompositeTypeName extends (PublicCompositeTypeNameOrOptions extends {
    schema: keyof DatabaseWithoutInternals
  }
    ? keyof DatabaseWithoutInternals[PublicCompositeTypeNameOrOptions["schema"]]["CompositeTypes"]
    : never) = never,
> = PublicCompositeTypeNameOrOptions extends {
  schema: keyof DatabaseWithoutInternals
}
  ? DatabaseWithoutInternals[PublicCompositeTypeNameOrOptions["schema"]]["CompositeTypes"][CompositeTypeName]
  : PublicCompositeTypeNameOrOptions extends keyof DefaultSchema["CompositeTypes"]
    ? DefaultSchema["CompositeTypes"][PublicCompositeTypeNameOrOptions]
    : never

export const Constants = {
  billing: {
    Enums: {},
  },
  public: {
    Enums: {
      dispatch_priority: ["engaged", "normal", "bulk"],
      log_level: ["info", "warning", "error"],
      role: ["owner", "admin", "member"],
      service: [
        "whatsapp",
        "instagram",
        "local",
        "slack",
        "discord",
        "teams",
        "whatsapp-web",
        "tiktok",
        "telegram",
      ],
      webhook_operation: ["insert", "update"],
      webhook_table: [
        "messages",
        "conversations",
        "organizations_addresses",
        "contacts_addresses",
        "logs",
      ],
    },
  },
  storage: {
    Enums: {
      buckettype: ["STANDARD", "ANALYTICS", "VECTOR"],
    },
  },
} as const
