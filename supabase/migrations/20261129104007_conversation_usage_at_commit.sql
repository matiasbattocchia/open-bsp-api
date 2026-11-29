drop trigger if exists "update_billing_conversation_usage" on "public"."conversations";

CREATE CONSTRAINT TRIGGER update_billing_conversation_usage AFTER INSERT OR DELETE ON public.conversations DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION billing.update_product_usage();
