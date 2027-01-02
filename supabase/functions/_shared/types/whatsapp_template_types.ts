import type {
  OutgoingDocument,
  OutgoingImage,
  OutgoingVideo,
} from "./whatsapp_endpoint_types.ts";

// TEMPLATE

// Template data, used to create or update a template message

export type TemplateData = {
  id: string;
  name: string;
  status:
    | "APPROVED"
    | "IN_APPEAL"
    | "PENDING"
    | "REJECTED"
    | "PENDING_DELETION"
    | "DELETED"
    | "DISABLED"
    | "PAUSED"
    | "LIMIT_EXCEEDED";
  category: "MARKETING"; // TODO: service and auth categories - cabra 2024/09/12
  language: string;
  components: (
    | BodyComponent
    | HeaderComponent
    | FooterComponent
    | ButtonsComponent
    | CarouselComponent
  )[];
  sub_category: "CUSTOM";
  // Named variables ({{first_name}}) or numbered ({{1}}), set at creation.
  parameter_format?: "NAMED" | "POSITIONAL";
  // GREEN, YELLOW, RED or UNKNOWN, and when Meta rated it (Unix seconds).
  quality_score?: { score: string; date?: number };
};

type HeaderComponent =
  | {
    type: "HEADER";
    format: "TEXT";
    text: string;
    example?: {
      header_text?: [string]; // numbered variables ({{1}})
      header_text_named_params?: NamedExample[]; // named ones ({{first_name}})
    };
  }
  // What it shows is given each time the template is sent.
  | {
    type: "HEADER";
    format: "IMAGE" | "VIDEO" | "DOCUMENT" | "LOCATION" | "PRODUCT";
    text?: undefined;
    example?: {
      // The sample Meta reviews: written as a stored file's uri
      // (internal://media/…) or the handle of an upload, read as a link.
      header_handle?: [string];
      header_text?: undefined;
      header_text_named_params?: undefined;
    };
  };

type NamedExample = {
  param_name: string;
  example: string;
};

type BodyComponent = {
  type: "BODY";
  text: string;
  example?: {
    body_text?: [string[]]; // numbered variables ({{1}})
    body_text_named_params?: NamedExample[]; // named ones ({{first_name}})
  };
};

type FooterComponent = {
  type: "FOOTER";
  text: string;
};

type ButtonsComponent = {
  type: "BUTTONS";
  buttons: TemplateDataButton[];
};

export type TemplateDataButton =
  // A url may end in a variable ({{1}}), whose example is what goes there or
  // the whole link.
  | { type: "URL"; text: string; url: string; example?: [string] }
  | { type: "PHONE_NUMBER"; text: string; phone_number: string }
  | { type: "COPY_CODE"; text: string; example?: [string] }
  | {
    type:
      | "QUICK_REPLY"
      | "FLOW"
      | "OTP"
      | "CATALOG"
      | "MPM"
      | "SPM"
      | "ORDER_DETAILS"
      | "VOICE_CALL";
    text: string;
  };

/** Cards side by side under the body, each with its own header and buttons. */
type CarouselComponent = {
  type: "CAROUSEL";
  cards: { components: TemplateData["components"] }[];
};

// Template message, used to send a template message

type CurrencyParameter = {
  type: "currency";
  currency: {
    fallback_value: string;
    code: string; // ISO 4217
    amount_1000: number;
  };
};

type DateTimeParameter = {
  type: "date_time";
  date_time: {
    fallback_value: string;
    // localization is not attempted by Cloud API, fallback_value is always used
  };
};

type TextParameter = {
  type: "text";
  text: string;
  parameter_name?: string; // a named variable's, {{first_name}}
};

type TemplateParameter =
  | CurrencyParameter
  | DateTimeParameter
  | TextParameter
  | OutgoingImage
  | OutgoingVideo
  | OutgoingDocument;

type TemplateHeader = {
  type: "header";
  parameters?: TemplateParameter[];
};

type TemplateBody = {
  type: "body";
  parameters?: TemplateParameter[];
};

type TemplateButton =
  & {
    type: "button";
    index: string; // 0-9
  }
  & (
    | {
      sub_type: "quick_reply";
      parameters: {
        type: "payload";
        payload: string;
      }[];
    }
    | {
      // What its link's variable takes: the end of the url, percent-encoded.
      sub_type: "url";
      parameters: {
        type: "text";
        text: string;
      }[];
    }
    | {
      sub_type: "copy_code";
      parameters: {
        type: "coupon_code";
        coupon_code: string; // 20 characters at most
      }[];
    }
  );

type TemplateComponent = TemplateHeader | TemplateBody | TemplateButton;

/** What each card of a carousel takes: one for each of the template's. */
type TemplateCarousel = {
  type: "carousel";
  cards: {
    card_index: number; // its place, from 0
    components: TemplateComponent[];
  }[];
};

export type Template = {
  components?: (TemplateComponent | TemplateCarousel)[];
  language: {
    code: string; // es, es_AR, etc
    policy: "deterministic";
  };
  name: string;
};

export type TemplateMessage = {
  type: "template";
  template: Template;
};

// TODO: InteractiveMessage
